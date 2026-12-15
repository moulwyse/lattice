#!/usr/bin/env node
// Pre-registered SWE-bench Lite evaluation harness for Lattice.
//
// Zero-cost local smoke verification (no API key required):
//   node benchmarks/swebench-lite.mjs --smoke-mock --output .lattice/swebench-smoke.json
//
// Live evaluation on a SWE-bench Lite JSONL slice (requires --confirm-live):
//   LATTICE_OPENAI_BASE_URL=... LATTICE_OPENAI_API_KEY=... \
//   node benchmarks/swebench-lite.mjs \
//     --dataset path/to/swe-bench-lite.jsonl \
//     --repos-dir path/to/local-repo-mirrors \
//     --worker openai-compat --model <model-id> \
//     --limit 50 --confirm-live \
//     --predictions .lattice/swebench-predictions.jsonl \
//     --output .lattice/swebench-summary.json
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execa } from 'execa';
import { runTask } from '../dist/runtime.js';

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
const flag = (name, fallback = undefined) => {
  const index = args.indexOf(name);
  return index < 0 ? fallback : args[index + 1];
};

const smokeMock = hasFlag('--smoke-mock');
const confirmLive = hasFlag('--confirm-live');
const datasetPath = flag('--dataset');
const reposDir = flag('--repos-dir');
const worker = smokeMock ? 'mock' : flag('--worker', 'claude');
const model = flag('--model');
const baseUrl = flag('--base-url');
const reasoningEffort = flag('--reasoning-effort');
const limit = Number(flag('--limit', '30'));
const predictionsPath = flag('--predictions');
const outputPath = flag('--output');

if (!['mock', 'claude', 'codex', 'openai-compat'].includes(worker)) {
  throw new Error(`Unsupported --worker: ${worker}`);
}
if (!smokeMock && !confirmLive) {
  throw new Error(
    'Refusing live model calls without --confirm-live. Pass --smoke-mock for a 0-USD local verification run.',
  );
}
if (!smokeMock && !datasetPath) {
  throw new Error('Pass --dataset <swe-bench-lite.jsonl> or use --smoke-mock.');
}

function loadJsonl(path) {
  return readFileSync(resolve(path), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function createSmokeFixture(root) {
  mkdirSync(join(root, 'src', 'auth'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.lattice/\nnode_modules/\n', 'utf8');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      private: true,
      scripts: { test: 'node --test tests/*.test.js' },
    }),
    'utf8',
  );
  writeFileSync(
    join(root, 'src', 'auth', 'audit.js'),
    'const events = [];\nfunction recordAudit(event) { events.push(event); }\nmodule.exports = { events, recordAudit };\n',
    'utf8',
  );
  writeFileSync(
    join(root, 'src', 'auth', 'token-repository.js'),
    [
      'class TokenRepository {',
      '  constructor(now = () => Date.now()) { this.now = now; this.tokens = new Map(); }',
      '  issue(value, expiresAt) { this.tokens.set(value, { value, expiresAt }); }',
      '  consume(value) {',
      '    return this.tokens.get(value);',
      '  }',
      '}',
      'module.exports = { TokenRepository };',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(root, 'src', 'auth', 'service.js'),
    [
      "const { TokenRepository } = require('./token-repository.js');",
      'class ResetService {',
      '  constructor(tokens = new TokenRepository()) { this.tokens = tokens; }',
      '  reset(value) {',
      '    return this.tokens.consume(value);',
      '  }',
      '}',
      'module.exports = { ResetService };',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(root, 'tests', 'reset.test.js'),
    [
      "const assert = require('node:assert/strict');",
      "const test = require('node:test');",
      "const { TokenRepository } = require('../src/auth/token-repository.js');",
      "const { ResetService } = require('../src/auth/service.js');",
      "const { events } = require('../src/auth/audit.js');",
      "test('single use and audit', () => {",
      '  let now = 100;',
      '  const repo = new TokenRepository(() => now);',
      "  repo.issue('tok', 200);",
      '  const svc = new ResetService(repo);',
      "  assert.ok(svc.reset('tok'));",
      "  assert.equal(svc.reset('tok'), undefined);",
      '  assert.equal(events.length, 1);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  await execa('git', ['init'], { cwd: root });
  await execa('git', ['config', 'user.name', 'Lattice Benchmark'], { cwd: root });
  await execa('git', ['config', 'user.email', 'lattice-local'], { cwd: root });
  await execa('git', ['config', 'core.autocrlf', 'false'], { cwd: root });
  await execa('git', ['add', '.'], { cwd: root });
  await execa('git', ['-c', 'core.hooksPath=', 'commit', '-m', 'smoke baseline'], { cwd: root });
  const head = (await execa('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  return {
    instance_id: 'lattice__smoke-reset-token-0001',
    repo: 'local/smoke-reset-token',
    base_commit: head,
    problem_statement:
      'Fix reset token behavior: consume a valid token once, reject reuse and expired tokens, and record a password-reset audit event.',
    localRepoPath: root,
  };
}

async function prepareInstanceWorkspace(instance, scratchRoot) {
  const workspace = join(scratchRoot, instance.instance_id.replace(/[^A-Za-z0-9_.-]/g, '_'));
  const sourceRepo =
    instance.localRepoPath ??
    (reposDir ? join(resolve(reposDir), instance.repo.replace('/', '__')) : null);
  if (!sourceRepo || !existsSync(sourceRepo)) {
    throw new Error(
      `Missing local repository mirror for ${instance.repo}. Pass --repos-dir containing <owner>__<repo> clones.`,
    );
  }
  await execa('git', ['clone', '--quiet', '--no-hardlinks', sourceRepo, workspace]);
  await execa('git', ['checkout', '--quiet', '--force', instance.base_commit], { cwd: workspace });
  return workspace;
}

const temporary = mkdtempSync(join(tmpdir(), 'lattice-swebench-'));
try {
  const instances = smokeMock
    ? [await createSmokeFixture(join(temporary, 'smoke-seed'))]
    : loadJsonl(datasetPath).slice(0, Math.max(1, limit));

  const predictions = [];
  const results = [];

  for (const instance of instances) {
    const workspace = await prepareInstanceWorkspace(instance, temporary);
    const started = performance.now();
    const run = await runTask(workspace, instance.problem_statement, {
      worker,
      model,
      baseUrl,
      reasoningEffort,
      useVerifiedCache: false,
      apply: false,
    });
    const elapsedMs = Number((performance.now() - started).toFixed(1));
    const freshTokens =
      run.telemetry.nonCachedInputTokens !== null && run.telemetry.outputTokens !== null
        ? run.telemetry.nonCachedInputTokens + run.telemetry.outputTokens
        : null;

    predictions.push({
      instance_id: instance.instance_id,
      model_name_or_path: `lattice-${worker}${model ? `-${model}` : ''}`,
      model_patch: typeof run.unifiedDiff === 'string' ? run.unifiedDiff : '',
    });

    results.push({
      instance_id: instance.instance_id,
      status: run.status,
      failureStage: run.failureStage ?? null,
      workerTurns: run.telemetry.workerTurns,
      pageFaults: run.telemetry.pageFaults,
      protocolRepairTurns: run.telemetry.protocolRepairTurns,
      freshTokens,
      cachedInputTokens: run.telemetry.cachedInputTokens,
      costUsd: run.telemetry.costUsd,
      elapsedMs,
      patchNonEmpty: typeof run.unifiedDiff === 'string' && run.unifiedDiff.trim().length > 0,
    });
  }

  const passed = results.filter((entry) => entry.status === 'passed').length;
  const freshTokenSamples = results
    .map((entry) => entry.freshTokens)
    .filter((value) => typeof value === 'number');
  const summary = {
    schemaVersion: 1,
    kind: 'lattice-swebench-lite-evaluation',
    mode: smokeMock ? 'smoke-mock' : 'live',
    worker,
    model: model ?? null,
    createdAt: new Date().toISOString(),
    attempted: results.length,
    verifiedPassed: passed,
    verifiedPassRate: Number((passed / Math.max(1, results.length)).toFixed(4)),
    medianFreshTokens: median(freshTokenSamples),
    medianElapsedMs: median(results.map((entry) => entry.elapsedMs)),
    results,
    note: 'Feed the emitted predictions JSONL into the official SWE-bench evaluation harness (swebench.harness.run_evaluation) for independent gold-test grading.',
  };

  if (predictionsPath) {
    mkdirSync(dirname(resolve(predictionsPath)), { recursive: true });
    writeFileSync(
      resolve(predictionsPath),
      `${predictions.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    );
  }
  if (outputPath) {
    mkdirSync(dirname(resolve(outputPath)), { recursive: true });
    writeFileSync(resolve(outputPath), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await rm(temporary, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 });
}
