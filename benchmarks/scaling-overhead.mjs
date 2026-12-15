#!/usr/bin/env node
// Credential-free repository scaling & bounded-context overhead benchmark.
// Measures indexing latency, capped repository map size, initial context token
// budget adherence, and isolated Git worktree roundtrip latency across
// synthetic multi-language repositories (10 -> 1,000 files) or a local repo.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execa } from 'execa';
import {
  ContextKernel,
  MAX_REPOSITORY_MAP_CHARACTERS,
  repositoryMapForTask,
} from '../dist/context.js';
import {
  createEditGrantRegistry,
  grantForPage,
  repositoryGrantIdentity,
} from '../dist/edit-grants.js';
import { buildIndex } from '../dist/indexer.js';
import { compileTask, withRepositoryVerification } from '../dist/task.js';
import { telemetry } from '../dist/telemetry.js';
import { transact } from '../dist/transaction.js';

const args = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
};

const targetRepo = flag('--repo');
const outputPath = flag('--output');
const sizes = (flag('--sizes', '10,50,200,500,1000'))
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isInteger(value) && value >= 2 && value <= 5000);

async function initSyntheticRepo(root, fileCount) {
  mkdirSync(join(root, 'src', 'auth'), { recursive: true });
  mkdirSync(join(root, 'src', 'modules'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.lattice/\nnode_modules/\n', 'utf8');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      private: true,
      scripts: { test: 'node -e "process.exit(0)"' },
    }),
    'utf8',
  );
  writeFileSync(
    join(root, 'src', 'auth', 'token-store.js'),
    'export function consumeResetToken(id) {\n  return id;\n}\n',
    'utf8',
  );
  writeFileSync(
    join(root, 'tests', 'token-store.test.js'),
    "import { consumeResetToken } from '../src/auth/token-store.js';\nconsumeResetToken('demo');\n",
    'utf8',
  );

  const extra = Math.max(0, fileCount - 2);
  for (let i = 0; i < extra; i += 1) {
    const dir = join(root, 'src', 'modules', `pkg-${String(i % 20).padStart(2, '0')}`);
    mkdirSync(dir, { recursive: true });
    const ext = i % 3 === 0 ? '.py' : '.ts';
    const content =
      ext === '.py'
        ? `class WorkerModule${i}:\n    def compute_${i}(self, x):\n        return x + ${i}\n`
        : `export class ServiceModule${i} {\n  compute${i}(value: number) {\n    return value + ${i};\n  }\n}\n`;
    writeFileSync(join(dir, `module-${String(i).padStart(4, '0')}${ext}`), content, 'utf8');
  }

  await execa('git', ['init'], { cwd: root });
  await execa('git', ['config', 'user.name', 'Lattice Benchmark'], { cwd: root });
  await execa('git', ['config', 'user.email', 'lattice-local'], { cwd: root });
  await execa('git', ['config', 'core.autocrlf', 'false'], { cwd: root });
  await execa('git', ['add', '.'], { cwd: root });
  await execa('git', ['-c', 'core.hooksPath=', 'commit', '-m', 'scaling baseline'], {
    cwd: root,
  });
}

async function measureWorkspace(workspace, label, runWorktree) {
  const task = compileTask('Fix consumeResetToken validation and preserve auth behavior');

  const indexStart = performance.now();
  const index = await buildIndex(workspace);
  const indexMs = Number((performance.now() - indexStart).toFixed(2));
  withRepositoryVerification(task, index.scripts, index.ecosystems);

  const contextStart = performance.now();
  const kernel = new ContextKernel(workspace, index, task);
  const pages = kernel.initial();
  const repoMap = repositoryMapForTask(
    index,
    task,
    new Set(pages.map((page) => page.path)),
  );
  const contextMs = Number((performance.now() - contextStart).toFixed(2));

  const registryStart = performance.now();
  const registry = await createEditGrantRegistry(workspace, task.id, 'scale-session', pages);
  const grantMs = Number((performance.now() - registryStart).toFixed(2));

  let worktreeMs = null;
  if (runWorktree) {
    const targetPage = pages.find((page) => grantForPage(registry, page)?.permissions.includes('replace_file'));
    if (targetPage) {
      const identity = await repositoryGrantIdentity(workspace);
      const wtStart = performance.now();
      const tx = await transact(
        workspace,
        {
          schemaVersion: 1,
          ...identity,
          summary: 'scaling worktree verification probe',
          changes: [
            {
              path: targetPage.path,
              operation: 'modify',
              expectedFingerprint: targetPage.fingerprint.value,
              replacementContent: `${targetPage.content}\n// verified\n`,
            },
          ],
          verificationCommands: ['npm test'],
        },
        task.allowedVerificationCommands,
        telemetry(),
      );
      worktreeMs = Number((performance.now() - wtStart).toFixed(2));
      if (tx.status !== 'passed') {
        throw new Error(`Worktree scaling probe failed for ${label}`);
      }
    }
  }

  const repoMapChars = JSON.stringify(
    repoMap.map((entry) => [entry.path, entry.symbols]),
  ).length;
  const initialTokens = pages.reduce((sum, page) => sum + page.estimatedTokens, 0);
  const rawRepoChars = index.files.reduce((sum, file) => sum + file.size, 0);

  return {
    label,
    indexedFiles: index.files.length,
    rawRepoChars,
    indexMs,
    contextMs,
    grantMs,
    worktreeMs,
    initialPages: pages.length,
    initialEstimatedTokens: initialTokens,
    repositoryMapEntries: repoMap.length,
    repositoryMapChars: repoMapChars,
    mapCapRespected: repoMapChars <= MAX_REPOSITORY_MAP_CHARACTERS,
    tokenCapRespected: initialTokens <= task.budget.maxTokens,
    peakRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
  };
}

const temporary = mkdtempSync(join(tmpdir(), 'lattice-scaling-bench-'));
try {
  const rows = [];
  if (targetRepo) {
    rows.push(await measureWorkspace(resolve(targetRepo), 'target-repo', false));
  } else {
    for (const count of sizes) {
      const dir = join(temporary, `repo-${count}`);
      mkdirSync(dir, { recursive: true });
      await initSyntheticRepo(dir, count);
      rows.push(await measureWorkspace(dir, `${count}-files`, true));
    }
  }

  const report = {
    schemaVersion: 1,
    kind: 'lattice-scaling-overhead',
    createdAt: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    modelCalls: 0,
    maxRepositoryMapCharacters: MAX_REPOSITORY_MAP_CHARACTERS,
    rows,
    limitations: [
      'Deterministic local infrastructure benchmark with zero model calls.',
      'Measures indexing, context-budget enforcement, grant hashing, and Git worktree overhead; does not measure LLM resolve rate.',
    ],
  };

  if (outputPath) {
    writeFileSync(resolve(outputPath), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  console.log('| Scale | Indexed files | Raw repo bytes | Index (ms) | Context (ms) | Worktree+Test (ms) | Repo map chars | Initial est. tokens |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of rows) {
    console.log(
      `| ${row.label} | ${row.indexedFiles} | ${row.rawRepoChars} | ${row.indexMs} | ${row.contextMs} | ${row.worktreeMs ?? 'n/a'} | ${row.repositoryMapChars} | ${row.initialEstimatedTokens} |`,
    );
  }
} finally {
  await rm(temporary, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 });
}
