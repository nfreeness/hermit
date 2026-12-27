/**
 * Trusted rules for the interactivity gate.
 *
 * A PR must not be able to certify itself by loosening a threshold or
 * rewriting the frozen protocol/checker that judges its report. In trusted
 * mode the protocol constants and budget checker are read from the base commit
 * (`git show <base>:<path>`) and imported from a temp copy; the worktree
 * budgets may only tighten the interactivity absolute ceilings relative to
 * that base. Other budget sections (baseline re-freezes, other gates) and
 * `.node-version` are deliberately left to their own gates.
 *
 * Gate execution scripts are part of the trusted surface too: if any of them
 * differ from base, the worktree must be a rule-change change set (only gate
 * scripts, perf fixtures/tests, docs, CI/package plumbing and the guard test),
 * so a product PR cannot rewrite a script to pass itself.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TRUSTED_PROTOCOL_PATH = 'scripts/perf-workload-protocol.mjs';
export const TRUSTED_CHECKER_PATH = 'scripts/perf-budget.mjs';
export const TRUSTED_PAIRING_PATH = 'scripts/perf-interactivity-pairing.mjs';
export const TRUSTED_BASE_HELPER_PATH = 'scripts/perf-interactivity-base.mjs';
export const TRUSTED_BUDGETS_PATH = 'tests/perf/perf-budgets.json';
export const TRUSTED_NODE_VERSION_PATH = '.node-version';

/**
 * Harness modules loaded or spawned by the interactivity gate that are read
 * from the base commit and imported/spawned from a temp copy in trusted mode.
 * They may change with normal product/e2e work, so they are not part of the
 * rule-change diff gate; the gate simply never executes the candidate copies.
 */
export const TRUSTED_HARNESS_PATHS = Object.freeze({
  fixture: 'server/src/read-model/bench/fixture.ts',
  corpus: 'tests/e2e/corpus.ts',
  codexCorpus: 'tests/e2e/codex-corpus.ts',
  serverScript: 'scripts/perf-server.mjs',
});

/** Gate scripts whose content must match the trusted base for a product PR. */
export const TRUSTED_GATE_PATHS = Object.freeze([
  'scripts/perf-interactivity.mjs',
  'scripts/perf-trusted-rules.mjs',
  'scripts/perf-sandbox.mjs',
  'scripts/perf-ws-probe.mjs',
  'scripts/perf-node-version.mjs',
  'scripts/check-interactivity-baseline.mjs',
  TRUSTED_PROTOCOL_PATH,
  TRUSTED_CHECKER_PATH,
  TRUSTED_PAIRING_PATH,
  TRUSTED_BASE_HELPER_PATH,
]);

/** Files a rule-change PR may touch without tripping the trusted script check. */
export const RULE_CHANGE_ALLOWED_PATTERNS = Object.freeze([
  /^scripts\/perf-[^/]+\.mjs$/,
  /^scripts\/perf-[^/]+\.d\.mts$/,
  /^scripts\/check-interactivity-baseline\.(?:mjs|d\.mts)$/,
  /^scripts\/verify-gate\.mjs$/,
  /^tests\/perf\//,
  /^tests\/unit\/perf[^/]*\.test\.ts$/,
  /^server\/src\/interactivity-boundary\.test\.ts$/,
  /^docs\//,
  /^\.github\/workflows\/ci\.yml$/,
  /^package\.json$/,
  /^\.node-version$/,
]);

const INTERACTIVITY_TIERS = ['ci', 'nightly', 'soak'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateBudgetNumberMap(section, label, failures) {
  if (!isPlainObject(section) || Object.keys(section).length === 0) {
    failures.push(`${label} must be a non-empty object`);
    return false;
  }
  let ok = true;
  for (const [metric, value] of Object.entries(section)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      failures.push(`${label}.${metric} must be a non-negative finite number`);
      ok = false;
    }
  }
  return ok;
}

/**
 * Check that candidate budgets keep the interactivity absolute threshold keys
 * of the trusted base and never raise any ceiling (lowering is allowed).
 * Other budget sections are not compared here; their own gates judge them.
 */
export function validateInteractivityBudgetTightening(baseBudgets, candidateBudgets) {
  const failures = [];
  if (!isPlainObject(baseBudgets)) return { pass: false, failures: ['base budgets must be an object'] };
  if (!isPlainObject(candidateBudgets)) return { pass: false, failures: ['candidate budgets must be an object'] };

  for (const tier of INTERACTIVITY_TIERS) {
    const baseAbsolute = baseBudgets?.[tier]?.interactivity?.absolute;
    validateBudgetNumberMap(baseAbsolute, `base ${tier}.interactivity.absolute`, failures);
    if (!isPlainObject(baseAbsolute)) continue;

    const candidateSection = candidateBudgets?.[tier]?.interactivity;
    if (!isPlainObject(candidateSection)) {
      failures.push(`candidate ${tier}.interactivity is missing`);
      continue;
    }
    const candidateAbsolute = candidateSection.absolute;
    if (!isPlainObject(candidateAbsolute)) {
      failures.push(`candidate ${tier}.interactivity.absolute is missing`);
      continue;
    }
    const baseKeys = Object.keys(baseAbsolute).sort();
    const candidateKeys = Object.keys(candidateAbsolute).sort();
    if (baseKeys.join('\0') !== candidateKeys.join('\0')) {
      failures.push(`candidate ${tier}.interactivity.absolute must keep the same metric keys as base`);
      continue;
    }
    for (const metric of baseKeys) {
      const candidateValue = candidateAbsolute[metric];
      const baseValue = baseAbsolute[metric];
      if (typeof candidateValue !== 'number' || !Number.isFinite(candidateValue) || candidateValue < 0) {
        failures.push(`candidate ${tier}.interactivity.absolute.${metric} must be a non-negative finite number`);
        continue;
      }
      if (candidateValue > baseValue) {
        failures.push(
          `candidate ${tier}.interactivity.absolute.${metric}=${candidateValue} loosens base threshold ${baseValue}`,
        );
      }
    }
  }

  return { pass: failures.length === 0, failures };
}

function gitShow(repoRoot, ref, file) {
  return execFileSync('git', ['show', `${ref}:${file}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function gitTryShow(repoRoot, ref, file) {
  try {
    return { exists: true, text: gitShow(repoRoot, ref, file) };
  } catch {
    return { exists: false, text: null };
  }
}

function changedFiles(repoRoot, baseCommit) {
  const tracked = execFileSync('git', ['diff', '--name-only', baseCommit, '--'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return [...new Set([...tracked, ...untracked])].sort();
}

function isAllowedRuleChangeFile(file) {
  const normalized = file.replace(/\\/g, '/');
  return RULE_CHANGE_ALLOWED_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Load trusted budgets/protocol/checker from `baseRef` and verify the
 * worktree budgets only tighten and gate scripts come from a rule-change or
 * unchanged change set. Returns failures instead of throwing for rule
 * problems; the caller must fail closed before sampling.
 */
export async function loadTrustedPerfRules({ repoRoot, baseRef }) {
  const failures = [];
  const allowedTmp = tmpdir();
  let tempDir = null;
  const cleanup = () => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  };

  if (typeof baseRef !== 'string' || baseRef.trim() === '') {
    return { ok: false, failures: ['trusted base ref is empty'], cleanup };
  }

  let baseCommit = null;
  try {
    baseCommit = execFileSync('git', ['rev-parse', '--verify', `${baseRef}^{commit}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return { ok: false, failures: [`cannot resolve trusted base ref ${baseRef} (fetch it first)`], cleanup };
  }

  let baseBudgetsText;
  let baseProtocolText;
  let baseCheckerText;
  let baseNodeVersionText;
  const baseHarnessTexts = {};
  try {
    baseBudgetsText = gitShow(repoRoot, baseCommit, TRUSTED_BUDGETS_PATH);
    baseProtocolText = gitShow(repoRoot, baseCommit, TRUSTED_PROTOCOL_PATH);
    baseCheckerText = gitShow(repoRoot, baseCommit, TRUSTED_CHECKER_PATH);
    baseNodeVersionText = gitShow(repoRoot, baseCommit, TRUSTED_NODE_VERSION_PATH);
    for (const [key, file] of Object.entries(TRUSTED_HARNESS_PATHS)) {
      baseHarnessTexts[key] = gitShow(repoRoot, baseCommit, file);
    }
  } catch (error) {
    return {
      ok: false,
      failures: [
        `cannot read trusted rules from ${baseRef}: ${error instanceof Error ? error.message : String(error)}`,
      ],
      cleanup,
    };
  }

  let baseBudgets;
  let candidateBudgets;
  try {
    baseBudgets = JSON.parse(baseBudgetsText);
  } catch (error) {
    return { ok: false, failures: [`cannot parse base budgets: ${String(error)}`], cleanup };
  }
  try {
    candidateBudgets = JSON.parse(readFileSync(path.join(repoRoot, TRUSTED_BUDGETS_PATH), 'utf8'));
  } catch (error) {
    return { ok: false, failures: [`cannot read candidate budgets: ${String(error)}`], cleanup };
  }

  const tightening = validateInteractivityBudgetTightening(baseBudgets, candidateBudgets);
  failures.push(...tightening.failures);

  // Gate scripts (including this loader and the checker) must match the base
  // unless the entire change set is a rule change. A product PR that also
  // edits any trusted gate script is rejected.
  const differingGateFiles = [];
  for (const file of TRUSTED_GATE_PATHS) {
    const baseFile = gitTryShow(repoRoot, baseCommit, file);
    const candidatePath = path.join(repoRoot, file);
    if (!existsSync(candidatePath)) {
      if (baseFile.exists) differingGateFiles.push(file);
      continue;
    }
    const candidateText = readFileSync(candidatePath, 'utf8');
    if (!baseFile.exists || baseFile.text !== candidateText) differingGateFiles.push(file);
  }
  let ruleChange = false;
  if (differingGateFiles.length > 0) {
    let changed = [];
    try {
      changed = changedFiles(repoRoot, baseCommit);
    } catch (error) {
      failures.push(`cannot list changed files against ${baseRef}: ${String(error)}`);
    }
    const disallowed = changed.filter((file) => !isAllowedRuleChangeFile(file));
    if (disallowed.length > 0) {
      failures.push(
        `trusted gate files differ from base (${differingGateFiles.join(', ')}) while non-rule files changed (${disallowed.join(', ')}); a product change must not modify gate scripts`,
      );
    } else if (changed.length === 0) {
      failures.push(
        `trusted gate files differ from base without a committed change set (${differingGateFiles.join(', ')})`,
      );
    } else {
      ruleChange = true;
    }
  }

  if (failures.length > 0) return { ok: false, failures, cleanup };

  // Pairing statistics and base checkout helpers are trusted gate modules.
  // After this lands in base, base copies always win. Before the first merge
  // (base lacks them) only a rule-change change set may bootstrap from the
  // candidate copies; a product change keeps them missing and fails closed.
  const pairingModuleTexts = {};
  for (const file of [TRUSTED_PAIRING_PATH, TRUSTED_BASE_HELPER_PATH]) {
    const baseFile = gitTryShow(repoRoot, baseCommit, file);
    if (baseFile.exists) {
      pairingModuleTexts[file] = baseFile.text;
      continue;
    }
    const candidatePath = path.join(repoRoot, file);
    if (!ruleChange || !existsSync(candidatePath)) {
      cleanup();
      return {
        ok: false,
        failures: [`trusted module ${file} is missing from base and the change set is not an allowed rule change`],
        cleanup,
      };
    }
    pairingModuleTexts[file] = readFileSync(candidatePath, 'utf8');
  }

  tempDir = mkdtempSync(path.join(allowedTmp, 'hermit-perf-trusted-'));
  const protocolFile = path.join(tempDir, 'perf-workload-protocol.mjs');
  const checkerFile = path.join(tempDir, 'perf-budget.mjs');
  const pairingFile = path.join(tempDir, 'perf-interactivity-pairing.mjs');
  const baseHelperFile = path.join(tempDir, 'perf-interactivity-base.mjs');
  const budgetsFile = path.join(tempDir, 'perf-budgets.json');
  const baseBudgetsFile = path.join(tempDir, 'base-perf-budgets.json');
  const baseNodeVersionFile = path.join(tempDir, 'base-node-version');
  const harness = {
    fixtureFile: path.join(tempDir, 'fixture.ts'),
    corpusFile: path.join(tempDir, 'corpus.ts'),
    codexCorpusFile: path.join(tempDir, 'codex-corpus.ts'),
    serverScript: path.join(tempDir, 'perf-server.mjs'),
  };
  writeFileSync(protocolFile, baseProtocolText);
  writeFileSync(checkerFile, baseCheckerText);
  writeFileSync(pairingFile, pairingModuleTexts[TRUSTED_PAIRING_PATH]);
  writeFileSync(baseHelperFile, pairingModuleTexts[TRUSTED_BASE_HELPER_PATH]);
  writeFileSync(budgetsFile, `${JSON.stringify(candidateBudgets, null, 2)}\n`);
  writeFileSync(baseBudgetsFile, baseBudgetsText);
  writeFileSync(baseNodeVersionFile, baseNodeVersionText);
  writeFileSync(harness.fixtureFile, baseHarnessTexts.fixture);
  writeFileSync(harness.corpusFile, baseHarnessTexts.corpus);
  writeFileSync(harness.codexCorpusFile, baseHarnessTexts.codexCorpus);
  writeFileSync(harness.serverScript, baseHarnessTexts.serverScript);

  let protocol;
  let budgetApi;
  let pairingApi;
  let baseHelper;
  try {
    [protocol, budgetApi, pairingApi, baseHelper] = await Promise.all([
      import(pathToFileURL(protocolFile).href),
      import(pathToFileURL(checkerFile).href),
      import(pathToFileURL(pairingFile).href),
      import(pathToFileURL(baseHelperFile).href),
    ]);
  } catch (error) {
    cleanup();
    return {
      ok: false,
      failures: [
        `cannot load trusted rules from ${baseRef}: ${error instanceof Error ? error.message : String(error)}`,
      ],
      cleanup,
    };
  }
  const pairingFunctions = [
    'buildPairingOrder',
    'evaluatePairingTrigger',
    'validatePairTrials',
    'validatePairScenario',
    'validatePairEnvironment',
    'validatePairProvenance',
    'maxTrialMetrics',
    'evaluateAbsoluteSlo',
    'computePairingDecision',
  ];
  const baseHelperFunctions = [
    'createBaseCheckoutDir',
    'extractBaseCheckout',
    'installBaseDependencies',
    'verifyBaseWorkspaceResolution',
    'cleanupBaseCheckout',
  ];
  if (
    typeof budgetApi.validateInteractivityReport !== 'function' ||
    typeof budgetApi.checkPerfBudgets !== 'function' ||
    !protocol.INTERACTIVITY_SCENARIO ||
    typeof protocol.INTERACTIVITY_TRIALS !== 'number' ||
    !Array.isArray(protocol.INTERACTIVITY_REQUIRED_METRICS) ||
    typeof protocol.aggregateTrialMetrics !== 'function' ||
    typeof pairingApi.PAIRING_PAIRS !== 'number' ||
    typeof pairingApi.PAIRING_TIMEOUT_MS !== 'number' ||
    !Array.isArray(pairingApi.PAIRING_DEFERRABLE_METRICS) ||
    pairingFunctions.some((name) => typeof pairingApi[name] !== 'function') ||
    baseHelperFunctions.some((name) => typeof baseHelper[name] !== 'function')
  ) {
    cleanup();
    return { ok: false, failures: [`trusted rules from ${baseRef} are incomplete`], cleanup };
  }

  return {
    ok: true,
    failures: [],
    baseRef,
    baseCommit,
    budgets: candidateBudgets,
    baseBudgets,
    baseEnvironment: baseBudgets?.environment ?? null,
    protocol,
    budgetApi,
    pairingApi,
    baseHelper,
    budgetsFile,
    baseBudgetsFile,
    baseNodeVersionFile,
    pairingFile,
    baseHelperFile,
    harness,
    nodeVersionFile: path.join(repoRoot, TRUSTED_NODE_VERSION_PATH),
    ruleChange,
    differingGateFiles,
    cleanup,
  };
}

function argValue(argv, name) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

/**
 * Import the base-copy harness modules for trusted sampling. Must be called
 * from a process that can load TypeScript (tsx); the CLI preflight does not
 * call it.
 */
export async function importTrustedPerfHarness(harness) {
  if (!harness) throw new Error('trusted harness files are missing');
  const [fixtureApi, corpus, codexCorpus] = await Promise.all([
    import(pathToFileURL(harness.fixtureFile).href),
    import(pathToFileURL(harness.corpusFile).href),
    import(pathToFileURL(harness.codexCorpusFile).href),
  ]);
  if (typeof fixtureApi.writeDenseTextTranscript !== 'function') {
    throw new Error('trusted fixture module is incomplete');
  }
  if (
    typeof corpus.writeCorpus !== 'function' ||
    typeof corpus.projectPaths !== 'function' ||
    !corpus.PROJECT_NAMES ||
    !corpus.SESSION_IDS
  ) {
    throw new Error('trusted corpus module is incomplete');
  }
  if (typeof codexCorpus.codexHomeFor !== 'function' || typeof codexCorpus.writeCodexCorpus !== 'function') {
    throw new Error('trusted codex corpus module is incomplete');
  }
  if (typeof harness.serverScript !== 'string' || !existsSync(harness.serverScript)) {
    throw new Error('trusted perf server script is missing');
  }
  return { fixtureApi, corpus, codexCorpus, serverScript: harness.serverScript };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/**
 * CLI preflight. CI runs the base commit's copy of this file (falling back to
 * the worktree copy before the first merge) so a candidate that rewrites the
 * gate scripts, including this loader, is still checked by trusted code before
 * any gate script is executed.
 */
async function main() {
  const argv = process.argv.slice(2);
  const repoRoot = path.resolve(
    argValue(argv, 'repo-root') ?? fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, ''),
  );
  const baseRef = argValue(argv, 'base');
  const result = await loadTrustedPerfRules({ repoRoot, baseRef });
  try {
    if (!result.ok) {
      for (const failure of result.failures) console.error(`perf-trusted-rules: ${failure}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `perf-trusted-rules: trusted gate scripts unchanged vs ${baseRef}${
        result.ruleChange ? ' (rule-change change set)' : ''
      }`,
    );
  } finally {
    result.cleanup?.();
  }
}

if (isDirectRun()) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
