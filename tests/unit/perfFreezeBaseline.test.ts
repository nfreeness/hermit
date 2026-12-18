import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

test('perf-workload checks the frozen Node version before starting the sandbox', () => {
  const source = readFileSync(path.join(repoRoot, 'scripts', 'perf-workload.mjs'), 'utf8');
  const guard = source.indexOf('enforcePerfNodeVersion({ repoRoot, budgetsFile: budgetFile })');
  const sandbox = source.indexOf("startPerfSandbox('workload'");
  assert.ok(guard > 0, 'perf-workload must invoke enforcePerfNodeVersion');
  assert.ok(sandbox > guard, 'Node version guard must run before sandbox sampling starts');
});

test('freezing a ledger report preserves chromium, viewport and corpus from budgets.environment', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hermit-perf-freeze-'));
  try {
    mkdirSync(path.join(dir, 'scripts'));
    mkdirSync(path.join(dir, 'tests', 'perf'), { recursive: true });
    for (const name of [
      'perf-freeze-baseline.mjs',
      'perf-budget.mjs',
      'perf-node-version.mjs',
      'perf-workload-protocol.mjs',
    ]) {
      copyFileSync(path.join(repoRoot, 'scripts', name), path.join(dir, 'scripts', name));
    }
    const node = process.version.replace(/^v/, '');
    writeFileSync(path.join(dir, '.node-version'), `${node}\n`);
    const budgetsFile = path.join(dir, 'tests', 'perf', 'perf-budgets.json');
    writeFileSync(
      budgetsFile,
      `${JSON.stringify(
        {
          version: 1,
          environment: {
            platform: process.platform,
            arch: process.arch,
            node: process.version,
            chromium: '159.0.8154.6',
            viewport: '1440x900',
            corpus: 'tests/e2e/corpus.ts',
          },
          baseline: {},
          baselineSources: {},
        },
        null,
        2,
      )}\n`,
    );
    const reportFile = path.join(dir, 'ledger-report.json');
    writeFileSync(
      reportFile,
      JSON.stringify({
        environment: {
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          commit: 'a'.repeat(40),
          dirty: false,
        },
        summary: { 'client.heapUsedBytes': { max: 42, drift: 0 } },
      }),
    );
    execFileSync(
      process.execPath,
      [path.join(dir, 'scripts', 'perf-freeze-baseline.mjs'), '--ledger-report', reportFile],
      { cwd: dir, encoding: 'utf8' },
    );
    const budgets = JSON.parse(readFileSync(budgetsFile, 'utf8'));
    assert.equal(budgets.environment.chromium, '159.0.8154.6');
    assert.equal(budgets.environment.viewport, '1440x900');
    assert.equal(budgets.environment.corpus, 'tests/e2e/corpus.ts');
    assert.equal(budgets.environment.node, process.version);
    assert.equal(budgets.baseline.ledger['client.heapUsedBytes'], 42);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('freezing a workload report without the five-trial protocol fails closed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hermit-perf-freeze-'));
  try {
    mkdirSync(path.join(dir, 'scripts'));
    mkdirSync(path.join(dir, 'tests', 'perf'), { recursive: true });
    for (const name of [
      'perf-freeze-baseline.mjs',
      'perf-budget.mjs',
      'perf-node-version.mjs',
      'perf-workload-protocol.mjs',
    ]) {
      copyFileSync(path.join(repoRoot, 'scripts', name), path.join(dir, 'scripts', name));
    }
    const node = process.version.replace(/^v/, '');
    writeFileSync(path.join(dir, '.node-version'), `${node}\n`);
    const budgetsFile = path.join(dir, 'tests', 'perf', 'perf-budgets.json');
    writeFileSync(
      budgetsFile,
      `${JSON.stringify({ version: 1, environment: { node: process.version, platform: process.platform }, baseline: {}, baselineSources: {} })}\n`,
    );
    const reportFile = path.join(dir, 'workload-report.json');
    writeFileSync(
      reportFile,
      JSON.stringify({
        kind: 'workload',
        ok: true,
        protocol: { trials: 1 },
        provenance: { commit: 'a'.repeat(40), dirty: false },
        server: { label: 'main', commit: 'a'.repeat(40), dirty: false, dir: 'server' },
        environment: { platform: process.platform, arch: process.arch, node: process.version },
        metrics: { 'workload.listMs': 1 },
      }),
    );
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [path.join(dir, 'scripts', 'perf-freeze-baseline.mjs'), '--workload-report', reportFile],
        { cwd: dir, encoding: 'utf8', stdio: 'pipe' },
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
