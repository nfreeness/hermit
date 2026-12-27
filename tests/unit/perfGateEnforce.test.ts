import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  loadTrustedPerfRules,
  TRUSTED_GATE_PATHS,
  TRUSTED_HARNESS_PATHS,
  validateInteractivityBudgetTightening,
} from '../../scripts/perf-trusted-rules.mjs';
import {
  compareInteractivityBaselines,
  extractInteractivityGuard,
} from '../../scripts/check-interactivity-baseline.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const actualBudgets = JSON.parse(readFileSync(path.join(repoRoot, 'tests/perf/perf-budgets.json'), 'utf8'));
const actualGuard = readFileSync(path.join(repoRoot, 'server/src/interactivity-boundary.test.ts'), 'utf8');

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test('trusted gate paths include the WebSocket keepalive probe module', () => {
  assert.ok(TRUSTED_GATE_PATHS.includes('scripts/perf-ws-probe.mjs'));
  assert.equal(TRUSTED_GATE_PATHS.includes('scripts/perf-interactivity.mjs'), true);
});

test('budget tightening allows lower interactivity ceilings and other section changes, rejects loosening or key changes', () => {
  const tightened = clone(actualBudgets);
  tightened.ci.interactivity.absolute['interactivity.health.p50Ms'] =
    tightened.ci.interactivity.absolute['interactivity.health.p50Ms'] - 10;
  tightened.updatedAt = '2030-01-01';
  assert.equal(validateInteractivityBudgetTightening(actualBudgets, tightened).pass, true);

  const loosened = clone(actualBudgets);
  loosened.ci.interactivity.absolute['interactivity.health.p50Ms'] += 1;
  const loosenedResult = validateInteractivityBudgetTightening(actualBudgets, loosened);
  assert.equal(loosenedResult.pass, false);
  assert.match(loosenedResult.failures.join('\n'), /loosens base threshold/);

  const removed = clone(actualBudgets);
  delete removed.ci.interactivity.absolute['interactivity.health.p50Ms'];
  assert.equal(validateInteractivityBudgetTightening(actualBudgets, removed).pass, false);

  const added = clone(actualBudgets);
  added.ci.interactivity.absolute['interactivity.newMetricMs'] = 1;
  assert.equal(validateInteractivityBudgetTightening(actualBudgets, added).pass, false);

  const otherSectionsChanged = clone(actualBudgets);
  otherSectionsChanged.ci.renderer.p50Ms = 99999;
  otherSectionsChanged.ci.workload.someField = 're-frozen';
  otherSectionsChanged.environment = { node: 'v99.0.0' };
  otherSectionsChanged.updatedAt = '2031-01-01';
  otherSectionsChanged.ci.interactivity.absolute['interactivity.health.p50Ms'] -= 1;
  assert.equal(validateInteractivityBudgetTightening(actualBudgets, otherSectionsChanged).pass, true);

  const nightlyOnly = clone(actualBudgets);
  nightlyOnly.nightly.interactivity.absolute['interactivity.health.p50Ms'] += 1;
  const nightlyResult = validateInteractivityBudgetTightening(actualBudgets, nightlyOnly);
  assert.equal(nightlyResult.pass, false);
  assert.match(nightlyResult.failures.join('\n'), /nightly\.interactivity\.absolute/);

  const missingSection = clone(actualBudgets);
  delete missingSection.nightly.interactivity;
  assert.equal(validateInteractivityBudgetTightening(actualBudgets, missingSection).pass, false);
});

function makeTrustedRepo(options: { includePairing?: boolean } = {}) {
  const includePairing = options.includePairing !== false;
  const dir = mkdtempSync(path.join(tmpdir(), 'hermit-perf-trusted-repo-'));
  mkdirSync(path.join(dir, 'tests', 'perf'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(path.join(dir, 'tests', 'perf', 'perf-budgets.json'), `${JSON.stringify(actualBudgets, null, 2)}\n`);
  const baseScripts = ['perf-workload-protocol.mjs', 'perf-budget.mjs'];
  if (includePairing) baseScripts.push('perf-interactivity-pairing.mjs', 'perf-interactivity-base.mjs');
  for (const name of baseScripts) {
    writeFileSync(path.join(dir, 'scripts', name), readFileSync(path.join(repoRoot, 'scripts', name), 'utf8'));
  }
  writeFileSync(path.join(dir, '.node-version'), readFileSync(path.join(repoRoot, '.node-version'), 'utf8'));
  for (const relative of Object.values(TRUSTED_HARNESS_PATHS)) {
    mkdirSync(path.dirname(path.join(dir, relative)), { recursive: true });
    writeFileSync(path.join(dir, relative), readFileSync(path.join(repoRoot, relative), 'utf8'));
  }
  mkdirSync(path.join(dir, 'server', 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'server', 'src', 'product.ts'), 'export const value = 1;\n');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  return { dir, baseSha: git('rev-parse', 'HEAD'), git };
}

test('loadTrustedPerfRules accepts unchanged/tightened/other-section budgets and rule-only gate edits, rejects loosening and missing base', async () => {
  const repo = makeTrustedRepo();
  try {
    const unchanged = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    try {
      assert.equal(unchanged.ok, true);
      assert.equal(typeof unchanged.budgetApi?.checkPerfBudgets, 'function');
      assert.equal(typeof unchanged.pairingApi?.computePairingDecision, 'function');
      assert.equal(typeof unchanged.baseHelper?.verifyBaseWorkspaceResolution, 'function');
      assert.ok(unchanged.baseNodeVersionFile);
      assert.equal(
        readFileSync(unchanged.baseNodeVersionFile, 'utf8'),
        readFileSync(path.join(repoRoot, '.node-version'), 'utf8'),
      );
      assert.equal(unchanged.baseEnvironment?.node, 'v24.24.0');
    } finally {
      unchanged.cleanup?.();
    }

    const budgetsPath = path.join(repo.dir, 'tests', 'perf', 'perf-budgets.json');
    const loosened = clone(actualBudgets);
    loosened.ci.interactivity.absolute['interactivity.health.p50Ms'] += 5;
    writeFileSync(budgetsPath, `${JSON.stringify(loosened, null, 2)}\n`);
    const loosenedResult = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    assert.equal(loosenedResult.ok, false);
    assert.match(loosenedResult.failures.join('\n'), /loosens base threshold/);

    const tightened = clone(actualBudgets);
    tightened.ci.interactivity.absolute['interactivity.health.p50Ms'] -= 5;
    writeFileSync(budgetsPath, `${JSON.stringify(tightened, null, 2)}\n`);
    const tightenedResult = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    try {
      assert.equal(tightenedResult.ok, true);
      assert.equal(
        tightenedResult.budgets?.ci.interactivity.absolute['interactivity.health.p50Ms'],
        actualBudgets.ci.interactivity.absolute['interactivity.health.p50Ms'] - 5,
      );
    } finally {
      tightenedResult.cleanup?.();
    }

    writeFileSync(budgetsPath, `${JSON.stringify(actualBudgets, null, 2)}\n`);
    writeFileSync(path.join(repo.dir, '.node-version'), 'v99.0.0\n');
    const nodeResult = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    try {
      assert.equal(nodeResult.ok, true);
      assert.equal(nodeResult.nodeVersionFile, path.join(repo.dir, '.node-version'));
    } finally {
      nodeResult.cleanup?.();
    }
    writeFileSync(path.join(repo.dir, '.node-version'), readFileSync(path.join(repoRoot, '.node-version'), 'utf8'));

    const otherBudgets = clone(actualBudgets);
    otherBudgets.ci.renderer.p50Ms = 9999;
    writeFileSync(budgetsPath, `${JSON.stringify(otherBudgets, null, 2)}\n`);
    const otherBudgetsResult = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    try {
      assert.equal(otherBudgetsResult.ok, true);
      assert.equal(otherBudgetsResult.budgets?.ci.renderer.p50Ms, 9999);
    } finally {
      otherBudgetsResult.cleanup?.();
    }
    writeFileSync(budgetsPath, `${JSON.stringify(actualBudgets, null, 2)}\n`);

    // A rule-change PR may update a trusted gate script when only rule-change
    // files are in the diff; the same script edit with a product file change
    // must fail closed.
    const checkerPath = path.join(repo.dir, 'scripts', 'perf-budget.mjs');
    const baseChecker = readFileSync(checkerPath, 'utf8');
    const protocolPath = path.join(repo.dir, 'scripts', 'perf-workload-protocol.mjs');
    const baseProtocol = readFileSync(protocolPath, 'utf8');
    writeFileSync(checkerPath, `${baseChecker}\n// rule change\n`);
    writeFileSync(protocolPath, `${baseProtocol}\nexport const CANDIDATE_ONLY = true;\n`);
    const ruleOnly = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    try {
      assert.equal(ruleOnly.ok, true);
      assert.equal(ruleOnly.ruleChange, true);
      assert.deepEqual(ruleOnly.differingGateFiles, ['scripts/perf-workload-protocol.mjs', 'scripts/perf-budget.mjs']);
      assert.equal((ruleOnly.protocol as Record<string, unknown> | undefined)?.CANDIDATE_ONLY, undefined);
    } finally {
      ruleOnly.cleanup?.();
    }
    writeFileSync(path.join(repo.dir, 'server', 'src', 'product.ts'), 'export const value = 2;\n');
    const mixed = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    assert.equal(mixed.ok, false);
    assert.match(mixed.failures.join('\n'), /product change must not modify gate scripts/);
    writeFileSync(checkerPath, baseChecker);
    writeFileSync(protocolPath, baseProtocol);

    // A product change must not modify the new WS probe gate module either.
    writeFileSync(path.join(repo.dir, 'server', 'src', 'product.ts'), 'export const value = 1;\n');
    const wsProbePath = path.join(repo.dir, 'scripts', 'perf-ws-probe.mjs');
    writeFileSync(wsProbePath, readFileSync(path.join(repoRoot, 'scripts', 'perf-ws-probe.mjs'), 'utf8'));
    const probeRuleOnly = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    try {
      assert.equal(probeRuleOnly.ok, true, probeRuleOnly.failures?.join('\n'));
      assert.equal(probeRuleOnly.ruleChange, true);
      assert.ok((probeRuleOnly.differingGateFiles ?? []).includes('scripts/perf-ws-probe.mjs'));
    } finally {
      probeRuleOnly.cleanup?.();
    }
    writeFileSync(path.join(repo.dir, 'server', 'src', 'product.ts'), 'export const value = 4;\n');
    const probeMixed = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    assert.equal(probeMixed.ok, false);
    assert.match(probeMixed.failures.join('\n'), /product change must not modify gate scripts/);
    writeFileSync(path.join(repo.dir, 'server', 'src', 'product.ts'), 'export const value = 2;\n');
    rmSync(wsProbePath);

    const missing = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: 'refs/heads/does-not-exist' });
    assert.equal(missing.ok, false);
    assert.match(missing.failures.join('\n'), /cannot resolve trusted base ref/);

    const empty = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: '' });
    assert.equal(empty.ok, false);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('trusted mode extracts base harness copies and ignores candidate fixture/corpus edits', async () => {
  const repo = makeTrustedRepo();
  try {
    const baseFixture = readFileSync(path.join(repo.dir, TRUSTED_HARNESS_PATHS.fixture), 'utf8');
    for (const relative of [TRUSTED_HARNESS_PATHS.fixture, TRUSTED_HARNESS_PATHS.corpus]) {
      const file = path.join(repo.dir, relative);
      writeFileSync(file, `${readFileSync(file, 'utf8')}\nexport const CANDIDATE_ONLY = true;\n`);
    }
    writeFileSync(path.join(repo.dir, 'server', 'src', 'product.ts'), 'export const value = 3;\n');
    const rules = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    try {
      assert.equal(rules.ok, true, rules.failures?.join('\n'));
      assert.ok(rules.harness);
      assert.equal(readFileSync(rules.harness.fixtureFile, 'utf8'), baseFixture);
      assert.equal(readFileSync(rules.harness.fixtureFile, 'utf8').includes('CANDIDATE_ONLY'), false);
      assert.equal(readFileSync(rules.harness.corpusFile, 'utf8').includes('CANDIDATE_ONLY'), false);
      assert.equal(readFileSync(rules.harness.codexCorpusFile, 'utf8').includes('CANDIDATE_ONLY'), false);
      assert.equal(existsSync(rules.harness.serverScript), true);
      assert.match(rules.harness.serverScript, /perf-server\.mjs$/);
    } finally {
      rules.cleanup?.();
    }
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('pairing modules prefer base copies and bootstrap from candidate only for an allowed rule change', async () => {
  const repo = makeTrustedRepo();
  try {
    const pairingPath = path.join(repo.dir, 'scripts', 'perf-interactivity-pairing.mjs');
    const basePairing = readFileSync(pairingPath, 'utf8');
    writeFileSync(pairingPath, `${basePairing}\nexport const CANDIDATE_BROKEN = (;\n`);
    const fromBase = await loadTrustedPerfRules({ repoRoot: repo.dir, baseRef: repo.baseSha });
    try {
      assert.equal(fromBase.ok, true, fromBase.failures?.join('\n'));
      assert.equal(fromBase.ruleChange, true);
      assert.equal(typeof fromBase.pairingApi?.computePairingDecision, 'function');
      assert.equal(readFileSync(fromBase.pairingFile as string, 'utf8').includes('CANDIDATE_BROKEN'), false);
    } finally {
      fromBase.cleanup?.();
    }
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }

  const bootstrap = makeTrustedRepo({ includePairing: false });
  try {
    for (const name of ['perf-interactivity-pairing.mjs', 'perf-interactivity-base.mjs']) {
      writeFileSync(
        path.join(bootstrap.dir, 'scripts', name),
        readFileSync(path.join(repoRoot, 'scripts', name), 'utf8'),
      );
    }
    const bootstrapped = await loadTrustedPerfRules({ repoRoot: bootstrap.dir, baseRef: bootstrap.baseSha });
    try {
      assert.equal(bootstrapped.ok, true, bootstrapped.failures?.join('\n'));
      assert.equal(bootstrapped.ruleChange, true);
      assert.equal(typeof bootstrapped.pairingApi?.evaluateAbsoluteSlo, 'function');
      assert.equal(typeof bootstrapped.baseHelper?.createBaseCheckoutDir, 'function');
    } finally {
      bootstrapped.cleanup?.();
    }

    writeFileSync(path.join(bootstrap.dir, 'server', 'src', 'product.ts'), 'export const value = 2;\n');
    const mixed = await loadTrustedPerfRules({ repoRoot: bootstrap.dir, baseRef: bootstrap.baseSha });
    assert.equal(mixed.ok, false);
    assert.match(mixed.failures.join('\n'), /product change must not modify gate scripts/);
  } finally {
    rmSync(bootstrap.dir, { recursive: true, force: true });
  }
});

test('CLI entrypoints still run main() through symlinked paths', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hermit-perf-cli-symlink-'));
  try {
    const realDir = path.join(dir, 'real');
    mkdirSync(realDir);
    const linkDir = path.join(dir, 'link');
    symlinkSync(realDir, linkDir);
    const cases: Array<[string, RegExp]> = [
      ['scripts/perf-trusted-rules.mjs', /trusted base ref is empty/],
      ['scripts/check-interactivity-baseline.mjs', /--base <ref> is required/],
    ];
    for (const [script, expected] of cases) {
      const name = path.basename(script);
      symlinkSync(path.join(repoRoot, script), path.join(realDir, name));
      const result = spawnSync(process.execPath, [path.join(linkDir, name)], { encoding: 'utf8' });
      assert.equal(result.status, 1, `${script}: ${result.stderr}`);
      assert.match(result.stderr, expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard baseline ratchet rejects new exemptions or counts and accepts tightening', () => {
  const base = extractInteractivityGuard(actualGuard);
  const unchanged = compareInteractivityBaselines(base, extractInteractivityGuard(actualGuard));
  assert.equal(unchanged.pass, true, unchanged.failures.join('\n'));

  const tightenedSource = actualGuard.replace(
    /('agent\/capabilities\.ts': \{\s*sinks: \{ realpathSync: )1(\s*\})/,
    (_match, prefix: string, suffix: string) => `${prefix}0${suffix}`,
  );
  assert.notEqual(tightenedSource, actualGuard);
  const candidateTightened = extractInteractivityGuard(tightenedSource);
  assert.equal(compareInteractivityBaselines(base, candidateTightened).pass, true);

  const addedExemption = actualGuard.replace(
    'const REVIEWED_SINKS: Record<string, SinkExemption> = {',
    "const REVIEWED_SINKS: Record<string, SinkExemption> = {\n  'http/new-hot-path.ts': { sinks: { readFileSync: 1 }, reason: 'x', owner: 'y' },",
  );
  const addedResult = compareInteractivityBaselines(base, extractInteractivityGuard(addedExemption));
  assert.equal(addedResult.pass, false);
  assert.match(addedResult.failures.join('\n'), /new sync sink exemption: http\/new-hot-path\.ts/);

  const raisedCount = actualGuard.replace(
    /('agent\/capabilities\.ts': \{\s*sinks: \{ realpathSync: )1(\s*\})/,
    (_match, prefix: string, suffix: string) => `${prefix}3${suffix}`,
  );
  const raisedResult = compareInteractivityBaselines(base, extractInteractivityGuard(raisedCount));
  assert.equal(raisedResult.pass, false);
  assert.match(raisedResult.failures.join('\n'), /exceeds base 1/);

  const addedBoundary = actualGuard.replace(
    'const BOUNDARY: Record<string, { reason: string; owner: string }> = {',
    "const BOUNDARY: Record<string, { reason: string; owner: string }> = {\n  'server.ts#newBoundary': { reason: 'x', owner: 'y' },",
  );
  const boundaryResult = compareInteractivityBaselines(base, extractInteractivityGuard(addedBoundary));
  assert.equal(boundaryResult.pass, false);
  assert.match(boundaryResult.failures.join('\n'), /new boundary helper exemption/);

  const removedHot = actualGuard.replace("  'http/auth.ts#authenticate',\n", '');
  const removedResult = compareInteractivityBaselines(base, extractInteractivityGuard(removedHot));
  assert.equal(removedResult.pass, false);
  assert.match(removedResult.failures.join('\n'), /hot root removed from guard/);

  const removedTest = actualGuard.replace(
    "test('hot request and broadcast roots have no reachable synchronous fs/SQLite/process sinks'",
    "test('renamed'",
  );
  const removedTestResult = compareInteractivityBaselines(base, extractInteractivityGuard(removedTest));
  assert.equal(removedTestResult.pass, false);
  assert.match(removedTestResult.failures.join('\n'), /guard test is missing/);

  const emptiedTest = actualGuard.replace(
    /test\('direct synchronous fs\/SQLite\/process sink census matches the reviewed allowlist', \(\) => \{[\s\S]*?\n\}\);/,
    "test('direct synchronous fs/SQLite/process sink census matches the reviewed allowlist', () => {});",
  );
  assert.notEqual(emptiedTest, actualGuard);
  const emptiedResult = compareInteractivityBaselines(base, extractInteractivityGuard(emptiedTest));
  assert.equal(emptiedResult.pass, false);
  assert.match(emptiedResult.failures.join('\n'), /guard test logic outside the reviewed allowlists changed/);

  const skippedTest = actualGuard.replace(
    "test('direct synchronous fs/SQLite/process sink census matches the reviewed allowlist'",
    "test.skip('direct synchronous fs/SQLite/process sink census matches the reviewed allowlist'",
  );
  assert.notEqual(skippedTest, actualGuard);
  const skippedResult = compareInteractivityBaselines(base, extractInteractivityGuard(skippedTest));
  assert.equal(skippedResult.pass, false);
  assert.match(skippedResult.failures.join('\n'), /guard test logic outside the reviewed allowlists changed/);

  const removedSyncApi = actualGuard.replace("  'existsSync',\n", '');
  assert.notEqual(removedSyncApi, actualGuard);
  const removedSyncApiResult = compareInteractivityBaselines(base, extractInteractivityGuard(removedSyncApi));
  assert.equal(removedSyncApiResult.pass, false);
  assert.match(removedSyncApiResult.failures.join('\n'), /guard test logic outside the reviewed allowlists changed/);
});
