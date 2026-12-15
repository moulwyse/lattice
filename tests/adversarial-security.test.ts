import {
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextKernel,
  MAX_REPOSITORY_MAP_CHARACTERS,
  initialContextFiles,
  repositoryMapForTask,
  resolveLocalImport,
} from '../src/context.js';
import {
  createEditGrantRegistry,
  grantForPage,
  repositoryGrantIdentity,
} from '../src/edit-grants.js';
import { fingerprint } from '../src/fingerprint.js';
import { continueHandoff, startHandoff } from '../src/handoff.js';
import { buildIndex } from '../src/indexer.js';
import { OpenAICompatibleWorker, unwrapJsonFence } from '../src/openai-compat-worker.js';
import { lowerProviderPatch, PatchLoweringError } from '../src/patch-lowerer.js';
import {
  allowedRuntimeTransitions,
  RuntimeStateMachine,
} from '../src/state-machine.js';
import { compileTask, withRepositoryVerification } from '../src/task.js';
import { telemetry } from '../src/telemetry.js';
import { applyVerifiedPatch, transact } from '../src/transaction.js';
import type {
  InternalPatchIR,
  ProviderPatchIR,
  RuntimeState,
} from '../src/types.js';
import { repository, type TestRepository } from './helpers.js';

const repositories: TestRepository[] = [];
afterEach(async () => {
  for (const repo of repositories.splice(0)) await repo.cleanup();
});

const ALL_STATES: readonly RuntimeState[] = [
  'CREATED',
  'COMPILED',
  'INDEXED',
  'CONTEXT_GRANTED',
  'WORKER_RUNNING',
  'RESPONSE_NORMALIZED',
  'RESPONSE_VALIDATED',
  'CONTEXT_FAULT',
  'PATCH_LOWERED',
  'PROTOCOL_REPAIR',
  'PATCH_REVISION',
  'TRANSACTION_RUNNING',
  'VERIFYING',
  'PASSED',
  'FAILED',
  'CANCELLED',
];

describe('Adversarial state machine transition matrix (16x16 = 256 pairs)', () => {
  it('enforces the exact allowed transition graph across all 256 state pairs', () => {
    for (const from of ALL_STATES) {
      const permitted = new Set(allowedRuntimeTransitions(from));
      for (const to of ALL_STATES) {
        const metrics = telemetry();
        const machine = new RuntimeStateMachine(metrics);
        machine.state = from;
        if (permitted.has(to)) {
          expect(() => machine.transition(to, 'matrix-check')).not.toThrow();
          expect(machine.state).toBe(to);
        } else {
          expect(() => machine.transition(to, 'matrix-check')).toThrow(
            /illegal runtime transition/,
          );
          expect(machine.state).toBe(from);
        }
      }
    }
  });
});

describe('Adversarial symlink, TOCTOU, and command-injection defenses', () => {
  it('blocks dangling symlink targets during create_file lowering, transaction, and apply', async (context) => {
    const repo = await repository({
      'package.json': JSON.stringify({
        private: true,
        scripts: { test: 'node -e "process.exit(0)"' },
      }),
      'src/safe.js': 'export const ok = 1;\n',
    });
    const external = await repository({ 'anchor.txt': 'outside\n' });
    repositories.push(repo, external);

    const danglingTarget = join(external.path, 'nonexistent-secret.js');
    const plantedLink = join(repo.path, 'src', 'planted.js');
    try {
      symlinkSync(danglingTarget, plantedLink, 'file');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(code ?? '')) {
        context.skip(`OS denied symlink creation (${code})`);
        return;
      }
      throw error;
    }

    const task = compileTask('Add planted file');
    const index = await buildIndex(repo.path);
    const pages = new ContextKernel(repo.path, index, task).initial();
    const registry = await createEditGrantRegistry(repo.path, task.id, 's-1', pages);
    const identity = {
      taskId: task.id,
      sessionId: 's-1',
      repositoryId: registry.repositoryId,
      baseCommit: registry.baseCommit,
      epoch: registry.epoch,
    };
    const providerPatch: ProviderPatchIR = {
      schemaVersion: 1,
      summary: 'Attempt write through dangling symlink',
      changes: [{ operation: 'create_file', path: 'src/planted.js', content: 'pwned\n' }],
      verificationCommands: ['npm test'],
    };
    expect(() =>
      lowerProviderPatch(providerPatch, registry, identity, telemetry(), repo.path),
    ).toThrow(PatchLoweringError);

    const internal: InternalPatchIR = {
      schemaVersion: 1,
      ...(await repositoryGrantIdentity(repo.path)),
      summary: 'Direct create against dangling symlink',
      changes: [{ path: 'src/planted.js', operation: 'create', replacementContent: 'pwned\n' }],
      verificationCommands: ['npm test'],
    };
    await expect(
      applyVerifiedPatch(repo.path, internal, 'diff --git a/src/planted.js b/src/planted.js\n'),
    ).rejects.toThrow(/created path now exists/);
  });

  it('blocks symlinked parent directory escapes during applyVerifiedPatch', async (context) => {
    const repo = await repository({ 'src/safe.js': 'export const ok = 1;\n' });
    const external = await repository({ 'anchor.txt': 'outside\n' });
    repositories.push(repo, external);

    try {
      symlinkSync(external.path, join(repo.path, 'escape-dir'), 'dir');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(code ?? '')) {
        context.skip(`OS denied symlink creation (${code})`);
        return;
      }
      throw error;
    }

    const internal: InternalPatchIR = {
      schemaVersion: 1,
      ...(await repositoryGrantIdentity(repo.path)),
      summary: 'Create through escaped symlinked parent',
      changes: [
        {
          path: 'escape-dir/nested/pwned.js',
          operation: 'create',
          replacementContent: 'pwned\n',
        },
      ],
      verificationCommands: [],
    };
    await expect(
      applyVerifiedPatch(repo.path, internal, 'diff --git a/x b/x\n'),
    ).rejects.toThrow(/escapes workspace/);
  });

  it.each([
    'npm test && node -e "process.exit(0)"',
    'npm test; id',
    'npm test | cat',
    'sh -c "npm test"',
    'pytest --eval=1',
    '$(whoami)',
  ])('rejects shell-injected or non-allowlisted command before worktree creation: %s', async (command) => {
    const repo = await repository({ 'src/value.js': 'export const value = 1;\n' });
    repositories.push(repo);
    const before = await fingerprint(repo.path, 'src/value.js');
    const patch: InternalPatchIR = {
      schemaVersion: 1,
      ...(await repositoryGrantIdentity(repo.path)),
      summary: 'Injected verification command',
      changes: [
        {
          path: 'src/value.js',
          operation: 'modify',
          expectedFingerprint: before.value,
          replacementContent: 'export const value = 2;\n',
        },
      ],
      verificationCommands: [command],
    };
    await expect(transact(repo.path, patch, ['npm test', 'pytest'], telemetry())).rejects.toThrow(
      /not allowlisted/,
    );
  });

  it('marks manual handoff as failed when workspace changes before apply', async () => {
    const repo = await repository({
      'package.json': JSON.stringify({
        private: true,
        scripts: { test: 'node -e "process.exit(0)"' },
      }),
      'src/value.js': 'module.exports = 1;\n',
    });
    repositories.push(repo);

    // Verification script mutates the live workspace file during worktree tests
    // so verification succeeds in the worktree, then applyVerifiedPatch rejects
    // the stale workspace and continueHandoff must mark status='failed'.
    const liveFile = join(repo.path, 'src', 'value.js');
    writeFileSync(
      join(repo.path, 'package.json'),
      JSON.stringify({
        private: true,
        scripts: {
          test: `node -e "require('node:fs').writeFileSync(${JSON.stringify(liveFile)}, 'module.exports = 999;\\n')"`,
        },
      }),
      'utf8',
    );
    const state = await startHandoff(repo.path, 'Update value');
    const request = JSON.parse(readFileSync(state.requestPath, 'utf8')) as {
      grantedContextPages: { editHandle: string; path: string }[];
    };
    const handle = request.grantedContextPages.find((p) => p.path === 'src/value.js')!.editHandle;

    writeFileSync(
      state.responsePath,
      JSON.stringify({
        kind: 'patch',
        patch: {
          summary: 'Update value to 2',
          changes: [
            {
              editHandle: handle,
              operation: 'replace_file',
              replacementContent: 'module.exports = 2;\n',
            },
          ],
          verificationCommands: ['npm test'],
        },
      }),
      'utf8',
    );
    const outcome = await continueHandoff(repo.path, state.taskId, { apply: true });
    expect(outcome.result?.status).toBe('failed');
    expect(outcome.result?.failureStage).toBe('apply');
    expect(outcome.result?.applied).toBe(false);
    expect(outcome.result?.applyError).toMatch(/source changed since verification/);
  });
});

describe('Multi-ecosystem indexing, verification allowlist, and bounded context ranking', () => {
  it('detects Python/Go/Rust ecosystems safely and resolves Python imports', async () => {
    const repo = await repository({
      'pyproject.toml': '[project]\nname = "demo"\n',
      'pkg/__init__.py': '',
      'pkg/tokens.py': 'def consume_token(value):\n    return value\n',
      'tests/test_tokens.py': 'from pkg.tokens import consume_token\n\ndef test_consume():\n    assert consume_token("a") == "a"\n',
    });
    repositories.push(repo);
    const index = await buildIndex(repo.path);
    expect(index.ecosystems).toContain('python');
    const task = withRepositoryVerification(
      compileTask('Fix consume_token behavior; never skip expiration checks.'),
      index.scripts,
      index.ecosystems,
    );
    expect(task.allowedVerificationCommands).toContain('pytest');
    expect(task.allowedVerificationCommands).toContain('python -m pytest');
    expect(task.invariants.join(' ')).toContain('never skip expiration checks');

    expect(resolveLocalImport(index, 'tests/test_tokens.py', 'pkg.tokens')?.path).toBe(
      'pkg/tokens.py',
    );
    const selected = initialContextFiles(index, task).map(({ file }) => file.path);
    expect(selected).toContain('tests/test_tokens.py');
    expect(selected).toContain('pkg/tokens.py');
  });

  it('prefers exact token-boundary matches over raw substring collisions and caps repo map', async () => {
    const files: Record<string, string> = {
      'src/offset.ts': 'export const offsetValue = 1;\n',
      'src/token-set.ts': 'export function setToken() { return 1; }\n',
    };
    for (let i = 0; i < 120; i += 1) {
      files[`src/extra/mod-${String(i).padStart(3, '0')}.ts`] =
        `export function helper${i}() { return ${i}; }\n`;
    }
    const repo = await repository(files);
    repositories.push(repo);
    const index = await buildIndex(repo.path);
    const task = compileTask('Fix set behavior');
    const ranked = initialContextFiles(index, task).map(({ file }) => file.path);
    expect(ranked.indexOf('src/token-set.ts')).toBeLessThan(ranked.indexOf('src/offset.ts'));

    const map = repositoryMapForTask(index, task, new Set());
    expect(JSON.stringify(map).length).toBeLessThanOrEqual(MAX_REPOSITORY_MAP_CHARACTERS + 256);
    expect(map.length).toBeLessThan(index.files.length);
  });

  it('falls back to a bounded slice in initial context when a full file exceeds maxTokens', async () => {
    const bigFile = [
      ...Array.from({ length: 220 }, (_, i) => `export const pad_${i} = ${i};\n`),
      'export function targetBudgetAnchor() { return 42; }\n',
    ].join('');
    const repo = await repository({
      'src/big.ts': bigFile,
    });
    repositories.push(repo);
    const index = await buildIndex(repo.path);
    const task = compileTask('Update targetBudgetAnchor return value');
    task.budget.maxTokens = 1_700;
    const kernel = new ContextKernel(repo.path, index, task);
    const pages = kernel.initial();
    expect(pages).toHaveLength(1);
    expect(pages[0].path).toBe('src/big.ts');
    expect(pages[0].complete).toBe(false);
    expect(pages[0].content).toContain('targetBudgetAnchor');
  });
});

describe('OpenAICompatibleWorker (credential-free mocked fetch)', () => {
  it('unwraps fenced JSON, repairs once on protocol error, and records provider usage', async () => {
    const repo = await repository({
      'src/value.js': 'module.exports = 1;\n',
    });
    repositories.push(repo);
    const task = compileTask('Update value');
    const index = await buildIndex(repo.path);
    const pages = new ContextKernel(repo.path, index, task).initial();
    const editGrants = await createEditGrantRegistry(repo.path, task.id, 's-oa', pages);
    const handle = grantForPage(editGrants, pages[0])!.handle;

    expect(unwrapJsonFence('```json\n{"kind":"patch"}\n```')).toBe('{"kind":"patch"}');

    let calls = 0;
    const fakeFetch: typeof fetch = async () => {
      calls += 1;
      const content =
        calls === 1
          ? 'not valid json'
          : [
              '```json',
              JSON.stringify({
                kind: 'patch',
                patch: {
                  summary: 'Update value to 2',
                  changes: [
                    {
                      editHandle: handle,
                      operation: 'replace_file',
                      replacementContent: 'module.exports = 2;\n',
                    },
                  ],
                  verificationCommands: ['npm test'],
                },
              }),
              '```',
            ].join('\n');
      return new Response(
        JSON.stringify({
          choices: [{ message: { content } }],
          usage: {
            prompt_tokens: 400,
            completion_tokens: 60,
            prompt_tokens_details: { cached_tokens: 100 },
            completion_tokens_details: { reasoning_tokens: 10 },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const metrics = telemetry();
    let repairs = 0;
    const worker = new OpenAICompatibleWorker({
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'test-key',
      model: 'mock-model',
      fetchFn: fakeFetch,
    });
    const response = await worker.run({
      workspace: repo.path,
      task,
      pages,
      repositoryMap: [],
      signal: new AbortController().signal,
      metrics,
      editGrants,
      onProtocolRepair: () => {
        repairs += 1;
      },
    });
    expect(response.kind).toBe('patch');
    expect(calls).toBe(2);
    expect(repairs).toBe(1);
    expect(metrics.protocolRepairTurns).toBe(1);
    expect(metrics.modelInputTokens).toBe(800);
    expect(metrics.cachedInputTokens).toBe(200);
    expect(metrics.nonCachedInputTokens).toBe(600);
    expect(metrics.outputTokens).toBe(120);
    expect(metrics.reasoningTokens).toBe(20);
  });
});
