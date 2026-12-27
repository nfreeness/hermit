import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  cleanupBaseCheckout,
  createBaseCheckoutDir,
  extractBaseCheckout,
  installBaseDependencies,
  verifyBaseWorkspaceResolution,
} from '../../scripts/perf-interactivity-base.mjs';
import {
  buildPairingOrder,
  computePairingDecision,
  evaluateAbsoluteSlo,
  evaluatePairingTrigger,
  maxTrialMetrics,
  PAIRING_ALPHA,
  PAIRING_BOOTSTRAP_SEED,
  PAIRING_CENTERED_PRACTICAL_RATIO,
  PAIRING_COMPOSITE_DECISIVE_METRIC,
  PAIRING_COMPOSITE_PRACTICAL_RATIO,
  PAIRING_DEFERRABLE_METRICS,
  PAIRING_LANE_METRICS,
  PAIRING_LANE_MIN_ABSOLUTE_DELTA,
  PAIRING_MIN_ABSOLUTE_DELTA_FRACTION,
  PAIRING_MIN_ABSOLUTE_DELTA_MS,
  PAIRING_PAIRS,
  PAIRING_POWER_EFFECT_RATIO,
  PAIRING_PRACTICAL_RATIO,
  PAIRING_TIMEOUT_MS,
  validatePairEnvironment,
  validatePairProvenance,
  validatePairScenario,
  validatePairTrials,
} from '../../scripts/perf-interactivity-pairing.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const actualBudgets = JSON.parse(readFileSync(path.join(repoRoot, 'tests/perf/perf-budgets.json'), 'utf8'));
const thresholds: Record<string, number> = actualBudgets.ci.interactivity.absolute;
const requiredMetrics = Object.keys(thresholds).sort();
const laneMetrics = ['interactivity.laneBackgroundActiveMax', 'interactivity.laneQueuedMax'];
const nonPairedMetrics = ['interactivity.requestErrors', 'interactivity.wsDisconnects'];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function wallClockMetrics() {
  return requiredMetrics.filter((metric) => !nonPairedMetrics.includes(metric) && !laneMetrics.includes(metric));
}

function pairedMetrics() {
  return requiredMetrics.filter((metric) => !nonPairedMetrics.includes(metric)).sort();
}

function metricSet(scale: number, overrides: Record<string, number> = {}) {
  const metrics: Record<string, number> = {};
  for (const metric of requiredMetrics) {
    if (metric === 'interactivity.requestErrors' || metric === 'interactivity.wsDisconnects') {
      metrics[metric] = 0;
    } else if (metric === 'interactivity.laneBackgroundActiveMax' || metric === 'interactivity.laneQueuedMax') {
      metrics[metric] = 1;
    } else {
      metrics[metric] = 100 * scale;
    }
  }
  for (const [metric, value] of Object.entries(overrides)) metrics[metric] = value;
  return metrics;
}

function makePairs(overrides: Array<Record<string, number>> = []) {
  const pairs: Array<{ base: Record<string, number>; candidate: Record<string, number> }> = [];
  for (let index = 0; index < PAIRING_PAIRS; index += 1) {
    pairs.push({
      base: metricSet(1),
      candidate: metricSet(1, overrides[index] ?? {}),
    });
  }
  return pairs;
}

function makeUniformPairs(scale: number) {
  return Array.from({ length: PAIRING_PAIRS }, () => ({
    base: metricSet(1),
    candidate: metricSet(scale),
  }));
}

function makeSingleMetricPairs(metric: string, baseValue: number, candidateValue: number) {
  return Array.from({ length: PAIRING_PAIRS }, () => ({
    base: metricSet(1, { [metric]: baseValue }),
    candidate: metricSet(1, { [metric]: candidateValue }),
  }));
}

// Build pairs from per-metric log ratios (base is 100ms for wall-clock metrics).
function makePairsFromLogs(logs: Record<string, number[]>) {
  return Array.from({ length: PAIRING_PAIRS }, (_, index) => ({
    base: metricSet(1),
    candidate: metricSet(
      1,
      Object.fromEntries(wallClockMetrics().map((metric) => [metric, 100 * Math.exp(logs[metric]?.[index] ?? 0)])),
    ),
  }));
}

// Build pairs with explicit per-pair lane counts and optional wall-clock log ratios.
function makeLanePairs(
  overrides: Record<string, { base: number[]; candidate: number[] }>,
  logs: Record<string, number[]> = {},
) {
  return Array.from({ length: PAIRING_PAIRS }, (_, index) => ({
    base: metricSet(
      1,
      Object.fromEntries(Object.entries(overrides).map(([metric, values]) => [metric, values.base[index] ?? 0])),
    ),
    candidate: metricSet(1, {
      ...Object.fromEntries(wallClockMetrics().map((metric) => [metric, 100 * Math.exp(logs[metric]?.[index] ?? 0)])),
      ...Object.fromEntries(
        Object.entries(overrides).map(([metric, values]) => [metric, values.candidate[index] ?? 0]),
      ),
    }),
  }));
}

test('pairing constants cover the closed load-sensitive set and fixed order', () => {
  assert.equal(PAIRING_PAIRS, 6);
  assert.equal(PAIRING_TIMEOUT_MS, 18 * 60 * 1000);
  assert.equal(PAIRING_ALPHA, 0.05);
  assert.equal(PAIRING_PRACTICAL_RATIO, 1.25);
  assert.equal(PAIRING_CENTERED_PRACTICAL_RATIO, 1.35);
  assert.equal(PAIRING_COMPOSITE_PRACTICAL_RATIO, 1.4);
  assert.equal(PAIRING_POWER_EFFECT_RATIO, 1.5);
  assert.equal(PAIRING_COMPOSITE_DECISIVE_METRIC, 'aggregate.medianLogRatio');
  assert.equal(PAIRING_MIN_ABSOLUTE_DELTA_MS, 10);
  assert.equal(PAIRING_LANE_MIN_ABSOLUTE_DELTA, 3);
  assert.equal(PAIRING_MIN_ABSOLUTE_DELTA_FRACTION, 0.05);
  assert.equal(PAIRING_DEFERRABLE_METRICS.length, 37);
  assert.equal(new Set(PAIRING_DEFERRABLE_METRICS).size, 37);
  assert.equal(wallClockMetrics().length, 35);
  assert.deepEqual([...PAIRING_LANE_METRICS].sort(), [...laneMetrics].sort());
  assert.deepEqual([...PAIRING_DEFERRABLE_METRICS].sort(), pairedMetrics());
  for (const metric of laneMetrics) {
    assert.equal(PAIRING_DEFERRABLE_METRICS.includes(metric), true, metric);
  }
  assert.deepEqual([...PAIRING_DEFERRABLE_METRICS], [...PAIRING_DEFERRABLE_METRICS].sort());
  assert.deepEqual(buildPairingOrder(), [
    'base',
    'candidate',
    'candidate',
    'base',
    'base',
    'candidate',
    'candidate',
    'base',
    'base',
    'candidate',
    'candidate',
    'base',
  ]);
  assert.deepEqual(buildPairingOrder(4), [
    'base',
    'candidate',
    'candidate',
    'base',
    'base',
    'candidate',
    'candidate',
    'base',
  ]);
  assert.throws(() => buildPairingOrder(0));
});

test('pairing trigger accepts only load-sensitive absolute failures in trusted check mode', () => {
  const base = {
    check: true,
    observe: false,
    trusted: true,
    report: { ok: true, errors: [] as string[] },
    validation: { pass: true, failures: [] as string[] },
    budgetResult: {
      pass: false,
      failures: [{ kind: 'absolute', metric: 'interactivity.health.p50Ms' }],
    },
  };
  const trigger = evaluatePairingTrigger(base);
  assert.equal(trigger.trigger, true);
  assert.equal(trigger.reason, 'deferrable-absolute-failures');
  assert.deepEqual(trigger.metrics, ['interactivity.health.p50Ms']);

  // Lane occupancy counts are load-sensitive: their absolute overruns enter
  // the same paired decision instead of blocking the candidate outright.
  for (const metric of laneMetrics) {
    const laneTrigger = evaluatePairingTrigger({
      ...base,
      budgetResult: { pass: false, failures: [{ kind: 'absolute', metric }] },
    });
    assert.equal(laneTrigger.trigger, true, metric);
    assert.deepEqual(laneTrigger.metrics, [metric]);
  }
  const mixedDeferrable = evaluatePairingTrigger({
    ...base,
    budgetResult: {
      pass: false,
      failures: [
        { kind: 'absolute', metric: 'interactivity.health.p50Ms' },
        { kind: 'absolute', metric: 'interactivity.laneQueuedMax' },
      ],
    },
  });
  assert.equal(mixedDeferrable.trigger, true);
  assert.deepEqual(mixedDeferrable.metrics, ['interactivity.health.p50Ms', 'interactivity.laneQueuedMax']);

  assert.equal(evaluatePairingTrigger({ ...base, check: false }).reason, 'not-check');
  assert.equal(evaluatePairingTrigger({ ...base, observe: true }).reason, 'observe');
  assert.equal(evaluatePairingTrigger({ ...base, trusted: false }).reason, 'not-trusted');
  assert.equal(evaluatePairingTrigger({ ...base, report: { ok: false, errors: [] } }).reason, 'report-not-ok');
  assert.equal(
    evaluatePairingTrigger({ ...base, report: { ok: true, errors: ['trial failed'] } }).reason,
    'report-errors',
  );
  assert.equal(
    evaluatePairingTrigger({ ...base, validation: { pass: false, failures: ['protocol'] } }).reason,
    'validation-failed',
  );
  assert.equal(
    evaluatePairingTrigger({ ...base, budgetResult: { pass: true, failures: [] } }).reason,
    'budgets-passed',
  );
  assert.equal(
    evaluatePairingTrigger({
      ...base,
      budgetResult: { pass: false, failures: [{ kind: 'missing', metric: 'interactivity.health.p50Ms' }] },
    }).reason,
    'non-absolute-failure:missing',
  );
  for (const metric of [...nonPairedMetrics, 'interactivity.unknownMs']) {
    const result = evaluatePairingTrigger({
      ...base,
      budgetResult: { pass: false, failures: [{ kind: 'absolute', metric }] },
    });
    assert.equal(result.trigger, false, metric);
    assert.match(result.reason, /non-deferrable-failure/);
  }
  assert.equal(
    evaluatePairingTrigger({
      ...base,
      budgetResult: {
        pass: false,
        failures: [
          { kind: 'absolute', metric: 'interactivity.health.p50Ms' },
          { kind: 'absolute', metric: 'interactivity.requestErrors' },
        ],
      },
    }).trigger,
    false,
  );
  assert.equal(evaluatePairingTrigger({ ...base, budgetResult: { pass: false, failures: [] } }).reason, 'no-failures');
  assert.equal(evaluatePairingTrigger({ ...base, budgetResult: null }).reason, 'missing-budget-result');
});

test('same-round absolute SLO records load-sensitive overruns as diagnostics only and still blocks non-deferrable overruns', () => {
  const withinCandidate = metricSet(1);
  const withinBase = metricSet(1, { 'interactivity.health.p95Ms': 350 });
  const within = evaluateAbsoluteSlo({ candidateMax: withinCandidate, baseMax: withinBase, thresholds });
  assert.equal(within.pass, true);
  assert.equal(within.failures.length, 0);
  assert.equal(within.diagnostics.length, requiredMetrics.length);
  const withinHealth = within.diagnostics.find((entry) => entry.metric === 'interactivity.health.p95Ms');
  assert.equal(withinHealth?.deferrable, true);
  assert.equal(withinHealth?.candidateOver, false);
  assert.equal(withinHealth?.baseOver, true);
  assert.equal(withinHealth?.classification, 'base-over-candidate-within');

  // A wall-clock metric above its absolute ceiling is diagnostic only: the
  // paired decision is the final judge for all 37 load-sensitive metrics.
  const candidateOnlyOver = metricSet(1, {
    'interactivity.health.p95Ms': thresholds['interactivity.health.p95Ms'] + 50,
  });
  const over = evaluateAbsoluteSlo({ candidateMax: candidateOnlyOver, baseMax: metricSet(1), thresholds });
  assert.equal(over.pass, true);
  assert.equal(over.failures.length, 0);
  const candidateOnlyDiag = over.diagnostics.find((entry) => entry.metric === 'interactivity.health.p95Ms');
  assert.equal(candidateOnlyDiag?.deferrable, true);
  assert.equal(candidateOnlyDiag?.candidateOver, true);
  assert.equal(candidateOnlyDiag?.baseOver, false);
  assert.equal(candidateOnlyDiag?.classification, 'candidate-over-base-within');

  const bothOverHealth = metricSet(1, {
    'interactivity.health.p95Ms': thresholds['interactivity.health.p95Ms'] + 50,
  });
  const bothOver = evaluateAbsoluteSlo({ candidateMax: bothOverHealth, baseMax: bothOverHealth, thresholds });
  assert.equal(bothOver.pass, true);
  assert.equal(bothOver.failures.length, 0);
  assert.equal(
    bothOver.diagnostics.find((entry) => entry.metric === 'interactivity.health.p95Ms')?.classification,
    'both-over-threshold',
  );

  const baseOnlyOver = evaluateAbsoluteSlo({
    candidateMax: metricSet(1),
    baseMax: bothOverHealth,
    thresholds,
  });
  assert.equal(baseOnlyOver.pass, true);
  assert.equal(
    baseOnlyOver.diagnostics.find((entry) => entry.metric === 'interactivity.health.p95Ms')?.classification,
    'base-over-candidate-within',
  );

  const allWallClockOverrides: Record<string, number> = {};
  for (const metric of [...wallClockMetrics(), ...laneMetrics]) {
    allWallClockOverrides[metric] = thresholds[metric] + 100;
  }
  const allWallClockOver = evaluateAbsoluteSlo({
    candidateMax: metricSet(1, allWallClockOverrides),
    baseMax: metricSet(1, allWallClockOverrides),
    thresholds,
  });
  assert.equal(allWallClockOver.pass, true);
  assert.equal(allWallClockOver.failures.length, 0);
  for (const metric of [...wallClockMetrics(), ...laneMetrics]) {
    const diagnostic = allWallClockOver.diagnostics.find((entry) => entry.metric === metric);
    assert.equal(diagnostic?.deferrable, true, metric);
    assert.equal(diagnostic?.classification, 'both-over-threshold', metric);
  }

  // Lane occupancy overruns (e.g. candidate 182 vs base 2 against ceiling 64)
  // are diagnostics only when the paired decision judges them.
  for (const metric of laneMetrics) {
    const laneOver = metricSet(1, { [metric]: thresholds[metric] + 100 });
    const result = evaluateAbsoluteSlo({ candidateMax: laneOver, baseMax: metricSet(1), thresholds });
    assert.equal(result.pass, true, metric);
    assert.equal(result.failures.length, 0, metric);
    const diagnostic = result.diagnostics.find((entry) => entry.metric === metric);
    assert.equal(diagnostic?.deferrable, true, metric);
    assert.equal(diagnostic?.candidateOver, true, metric);
    assert.equal(diagnostic?.baseOver, false, metric);
  }

  for (const metric of nonPairedMetrics) {
    const candidateOver = metricSet(1, { [metric]: thresholds[metric] + 1 });
    const result = evaluateAbsoluteSlo({ candidateMax: candidateOver, baseMax: metricSet(1), thresholds });
    assert.equal(result.pass, false, metric);
    assert.ok(
      result.failures.some((entry) => entry.metric === metric && entry.reason === 'non-deferrable-over-threshold'),
      metric,
    );
    assert.equal(result.diagnostics.find((entry) => entry.metric === metric)?.deferrable, false, metric);

    const bothOverNonDeferrable = evaluateAbsoluteSlo({
      candidateMax: candidateOver,
      baseMax: candidateOver,
      thresholds,
    });
    assert.equal(bothOverNonDeferrable.pass, false, metric);
    assert.equal(bothOverNonDeferrable.failures[0]?.reason, 'non-deferrable-over-threshold', metric);

    const baseOnly = evaluateAbsoluteSlo({
      candidateMax: metricSet(1),
      baseMax: candidateOver,
      thresholds,
    });
    assert.equal(baseOnly.pass, true, metric);
    assert.equal(
      baseOnly.diagnostics.find((entry) => entry.metric === metric)?.classification,
      'base-over-candidate-within',
      metric,
    );
  }

  const unknownOverThresholds = { ...thresholds, 'interactivity.unknownMax': 10 };
  const unknownResult = evaluateAbsoluteSlo({
    candidateMax: { ...metricSet(1), 'interactivity.unknownMax': 11 },
    baseMax: { ...metricSet(1), 'interactivity.unknownMax': 1 },
    thresholds: unknownOverThresholds,
  });
  assert.equal(unknownResult.pass, false);
  assert.equal(unknownResult.failures[0]?.metric, 'interactivity.unknownMax');
  assert.equal(unknownResult.failures[0]?.reason, 'non-deferrable-over-threshold');

  const missingCandidate = metricSet(1);
  delete missingCandidate['interactivity.health.p50Ms'];
  const missingResult = evaluateAbsoluteSlo({
    candidateMax: missingCandidate,
    baseMax: metricSet(1),
    thresholds,
  });
  assert.equal(missingResult.pass, false);
  assert.equal(missingResult.failures[0]?.reason, 'missingCandidateValue');

  const missingBase = metricSet(1);
  missingBase['interactivity.health.p50Ms'] = Number.NaN;
  const missingBaseResult = evaluateAbsoluteSlo({
    candidateMax: metricSet(1),
    baseMax: missingBase,
    thresholds,
  });
  assert.equal(missingBaseResult.pass, false);
  assert.equal(missingBaseResult.failures[0]?.reason, 'missingBaseValue');

  for (const metric of laneMetrics) {
    const negativeCandidate = metricSet(1, { [metric]: -1 });
    const negativeResult = evaluateAbsoluteSlo({
      candidateMax: negativeCandidate,
      baseMax: metricSet(1),
      thresholds,
    });
    assert.equal(negativeResult.pass, false, metric);
    assert.equal(negativeResult.failures[0]?.reason, 'invalidCandidateValue', metric);

    const negativeBase = metricSet(1, { [metric]: -2 });
    const negativeBaseResult = evaluateAbsoluteSlo({
      candidateMax: metricSet(1),
      baseMax: negativeBase,
      thresholds,
    });
    assert.equal(negativeBaseResult.pass, false, metric);
    assert.equal(negativeBaseResult.failures[0]?.reason, 'invalidBaseValue', metric);
  }

  const badThresholds = { ...thresholds, 'interactivity.health.p50Ms': -1 };
  const badThresholdResult = evaluateAbsoluteSlo({
    candidateMax: metricSet(1),
    baseMax: metricSet(1),
    thresholds: badThresholds,
  });
  assert.equal(badThresholdResult.pass, false);
  assert.equal(badThresholdResult.failures[0]?.reason, 'invalidThreshold');

  const missingThresholds = evaluateAbsoluteSlo({
    candidateMax: metricSet(1),
    baseMax: metricSet(1),
    thresholds: null as unknown as Record<string, number>,
  });
  assert.equal(missingThresholds.pass, false);
  assert.equal(missingThresholds.failures[0]?.reason, 'missingThresholds');
});

test('paired decision is deterministic, covers all 37 load-sensitive metrics, and keeps bootstrap diagnostic', () => {
  const nullDecision = computePairingDecision({ pairs: makePairs(), thresholds });
  assert.equal(nullDecision.ok, true);
  assert.equal(nullDecision.regression, false);
  assert.equal(nullDecision.k, PAIRING_PAIRS);
  assert.equal(nullDecision.alpha, 0.05);
  assert.equal(nullDecision.oneSided, 'candidate-slower');
  assert.equal(nullDecision.pValue, 1);
  assert.equal(nullDecision.permutationPatterns, 64);
  assert.equal(nullDecision.permutationCount, 64);
  assert.equal(nullDecision.observedEffect, null);
  assert.equal(nullDecision.maxEffect, 0);
  assert.equal(nullDecision.decisiveMetric, 'interactivity.backfillMs');
  assert.equal(nullDecision.decisiveKind, 'metric');
  assert.equal(nullDecision.medianRatio, 1);
  assert.equal(nullDecision.centeredMedianRatio, 1);
  assert.equal(nullDecision.medianDeltaMs, 0);
  assert.equal(nullDecision.meanLogRatio, 0);
  assert.equal(nullDecision.medianLogRatio, 0);
  assert.deepEqual(nullDecision.consistency, { positivePairs: 0, requiredPairs: PAIRING_PAIRS, pass: false });
  assert.equal(nullDecision.practicalThreshold?.ratio, PAIRING_PRACTICAL_RATIO);
  assert.equal(nullDecision.practicalThreshold?.centeredRatio, PAIRING_CENTERED_PRACTICAL_RATIO);
  assert.equal(
    nullDecision.practicalThreshold?.minAbsoluteDeltaMs,
    Math.max(
      PAIRING_MIN_ABSOLUTE_DELTA_MS,
      PAIRING_MIN_ABSOLUTE_DELTA_FRACTION * thresholds['interactivity.backfillMs'],
    ),
  );
  assert.equal(nullDecision.practicalThreshold?.pass, false);
  assert.equal(nullDecision.composite?.medianRatio, 1);
  assert.equal(nullDecision.composite?.positivePairs, 0);
  assert.equal(nullDecision.composite?.eligible, false);
  assert.deepEqual(Object.keys(nullDecision.metrics ?? {}).sort(), pairedMetrics());
  const nullMetrics = nullDecision.metrics ?? {};
  for (const metric of pairedMetrics()) {
    const entry = nullMetrics[metric];
    assert.ok(Number.isFinite(entry.effect), metric);
    assert.equal(entry.effect, 0, metric);
    assert.equal(entry.meanLogRatio, 0, metric);
    assert.equal(entry.centeredMeanLogRatio, 0, metric);
    assert.equal(entry.medianRatio, 1, metric);
    assert.equal(entry.centeredMedianRatio, 1, metric);
    assert.equal(entry.medianDeltaMs, 0, metric);
    assert.equal(entry.eligible, false, metric);
  }
  assert.equal(nullDecision.composite?.effect, 0);
  assert.equal(nullDecision.composite?.meanLogRatio, 0);
  assert.equal(nullDecision.composite?.medianRatio, 1);
  assert.equal(nullDecision.composite?.positivePairs, 0);
  assert.equal(nullDecision.ci95?.statistic, 'median-ratio-bootstrap-percentile');
  assert.equal(nullDecision.ci95?.seed, PAIRING_BOOTSTRAP_SEED);
  assert.equal(nullDecision.ci95?.lowerRatio, 1);
  assert.equal(nullDecision.ci95?.upperRatio, 1);

  const repeatedNull = computePairingDecision({ pairs: makePairs(), thresholds });
  assert.deepEqual(repeatedNull, nullDecision);
});

test('paired decision flags consistent real regressions and rejects old false-positive, spikes, side bias, and inconsistency', () => {
  // Uniform +50% is a whole-machine composite regression.
  const strong = computePairingDecision({ pairs: makeUniformPairs(1.5), thresholds });
  assert.equal(strong.ok, true);
  assert.equal(strong.regression, true);
  assert.equal(strong.pValue, 1 / 64);
  assert.equal(strong.permutationCount, 1);
  assert.equal(strong.decisiveMetric, PAIRING_COMPOSITE_DECISIVE_METRIC);
  assert.equal(strong.decisiveKind, 'composite');
  assert.equal(strong.medianRatio, 1.5);
  assert.equal(strong.centeredMedianRatio, null);
  assert.equal(strong.medianDeltaMs, null);
  assert.deepEqual(strong.consistency, { positivePairs: PAIRING_PAIRS, requiredPairs: PAIRING_PAIRS, pass: true });
  assert.deepEqual(strong.practicalThreshold, {
    ratio: PAIRING_COMPOSITE_PRACTICAL_RATIO,
    centeredRatio: null,
    minAbsoluteDeltaMs: null,
    pass: true,
  });
  assert.equal(strong.composite?.medianRatio, 1.5);
  assert.equal(strong.composite?.positivePairs, PAIRING_PAIRS);
  assert.equal(strong.composite?.eligible, true);
  assert.equal(strong.observedEffect, 1e9);
  assert.equal(strong.ci95?.lowerRatio, 1.5);
  assert.equal(strong.ci95?.upperRatio, 1.5);

  const stronger = computePairingDecision({
    pairs: makePairs().map((pair) => ({ base: pair.base, candidate: metricSet(2) })),
    thresholds,
  });
  assert.equal(stronger.regression, true);
  assert.equal(stronger.medianRatio, 2);
  assert.equal(stronger.practicalThreshold?.pass, true);

  // The composite practical gate is exactly 1.40.
  const boundary = computePairingDecision({ pairs: makeUniformPairs(1.4), thresholds });
  assert.equal(boundary.regression, true);
  assert.equal(boundary.medianRatio, 1.4);
  assert.equal(boundary.practicalThreshold?.pass, true);

  // Faster is never a regression.
  const fasterPairs = makePairs().map((pair) => ({ base: pair.base, candidate: metricSet(0.5) }));
  const faster = computePairingDecision({ pairs: fasterPairs, thresholds });
  assert.equal(faster.ok, true);
  assert.equal(faster.pValue, 1);
  assert.equal(faster.observedEffect, null);
  assert.equal(faster.regression, false);
  assert.equal(faster.consistency?.pass, false);
  assert.equal(faster.practicalThreshold?.pass, false);

  // Whole-machine +10% / +25% / +30% are consistent but below the composite
  // practical gate, so no candidate is eligible and the gated p-value is 1.
  for (const scale of [1.1, 1.25, 1.3]) {
    const small = computePairingDecision({ pairs: makeUniformPairs(scale), thresholds });
    assert.equal(small.pValue, 1, `scale ${scale}`);
    assert.equal(small.permutationCount, 64, `scale ${scale}`);
    assert.equal(small.observedEffect, null, `scale ${scale}`);
    assert.equal(small.consistency?.pass, true, `scale ${scale}`);
    assert.equal(small.decisiveKind, 'composite', `scale ${scale}`);
    assert.equal(small.practicalThreshold?.pass, false, `scale ${scale}`);
    assert.equal(small.regression, false, `scale ${scale}`);
  }

  // A 15% machine-wide side bias must not be reported as a candidate regression.
  const sideBias = computePairingDecision({ pairs: makeUniformPairs(1.15), thresholds });
  assert.equal(sideBias.pValue, 1);
  assert.equal(sideBias.observedEffect, null);
  assert.equal(sideBias.consistency?.pass, true);
  assert.equal(sideBias.medianRatio, 1.15);
  assert.equal(sideBias.practicalThreshold?.pass, false);
  assert.equal(sideBias.regression, false);

  // Exact synthetic reproduction of the old K=8 event-loop false positive
  // (medianRatio 1.48, decisive eventLoopMaxMs). The consistency gate makes it
  // ineligible, so the gated test reports p = 1 and no regression.
  const oldFalsePositiveRatios = [0.78, 1.44, 1.48, 0.85, 1.77, 1.48, 1.64, 1.58];
  const oldFalsePositivePairs = oldFalsePositiveRatios.map((ratio) => ({
    base: metricSet(1, {
      'interactivity.eventLoopMaxMs': 200,
      'interactivity.eventLoopP95Ms': 200,
      'interactivity.eventLoopP99Ms': 200,
    }),
    candidate: metricSet(1, {
      'interactivity.eventLoopMaxMs': 200 * ratio,
      'interactivity.eventLoopP95Ms': 200 * ratio,
      'interactivity.eventLoopP99Ms': 200 * ratio,
    }),
  }));
  const oldFalsePositive = computePairingDecision({ pairs: oldFalsePositivePairs, thresholds });
  assert.equal(oldFalsePositive.ok, true);
  assert.equal(oldFalsePositive.pValue, 1);
  assert.equal(oldFalsePositive.observedEffect, null);
  assert.equal(oldFalsePositive.permutationPatterns, 256);
  assert.equal(oldFalsePositive.permutationCount, 256);
  assert.ok(Math.abs((oldFalsePositive.medianRatio ?? 0) - 1.48) < 1e-9);
  assert.equal(oldFalsePositive.decisiveMetric, 'interactivity.eventLoopMaxMs');
  assert.equal(oldFalsePositive.metrics?.['interactivity.eventLoopMaxMs']?.eligible, false);
  assert.equal(oldFalsePositive.practicalThreshold?.pass, true);
  assert.deepEqual(oldFalsePositive.consistency, { positivePairs: 6, requiredPairs: 8, pass: false });
  assert.equal(oldFalsePositive.regression, false);

  const oldSixPairs = computePairingDecision({ pairs: oldFalsePositivePairs.slice(0, PAIRING_PAIRS), thresholds });
  assert.equal(oldSixPairs.pValue, 1);
  assert.equal(oldSixPairs.regression, false);

  // One pair spikes massively on one metric while the rest stay near baseline.
  const spikePairs = makePairs().map((pair, index) => ({
    base: pair.base,
    candidate: metricSet(1, { 'interactivity.health.p50Ms': index === 0 ? 500 : 100 }),
  }));
  const spike = computePairingDecision({ pairs: spikePairs, thresholds });
  assert.equal(spike.ok, true);
  assert.equal(spike.pValue, 1);
  assert.equal(spike.observedEffect, null);
  assert.equal(spike.regression, false);
  assert.equal(spike.decisiveMetric, 'interactivity.health.p50Ms');
  assert.equal(spike.metrics?.['interactivity.health.p50Ms']?.eligible, false);
  assert.equal(spike.medianRatio, 1);
  assert.equal(spike.centeredMedianRatio, 1);
  assert.equal(spike.medianDeltaMs, 0);
  assert.deepEqual(spike.consistency, { positivePairs: 1, requiredPairs: PAIRING_PAIRS, pass: false });
  assert.equal(spike.practicalThreshold?.pass, false);
  assert.equal(spike.ci95?.statistic, 'median-ratio-bootstrap-percentile');

  // Five of six pairs +50% is practically significant, but the all-pair
  // consistency gate makes every candidate ineligible: gated p = 1, no regression.
  const inconsistent = computePairingDecision({
    pairs: makePairs().map((pair, index) => ({ base: pair.base, candidate: metricSet(index === 0 ? 1 : 1.5) })),
    thresholds,
  });
  assert.equal(inconsistent.pValue, 1);
  assert.equal(inconsistent.permutationCount, 64);
  assert.equal(inconsistent.observedEffect, null);
  assert.equal(inconsistent.decisiveMetric, PAIRING_COMPOSITE_DECISIVE_METRIC);
  assert.equal(inconsistent.medianRatio, 1.5);
  assert.equal(inconsistent.practicalThreshold?.pass, true);
  assert.deepEqual(inconsistent.consistency, { positivePairs: 5, requiredPairs: 6, pass: false });
  assert.equal(inconsistent.regression, false);

  // A single stable p50 metric consistently +50% is a real metric regression.
  const singleMetric = computePairingDecision({
    pairs: makeSingleMetricPairs('interactivity.changes.p50Ms', 100, 150),
    thresholds,
  });
  assert.equal(singleMetric.regression, true);
  assert.equal(singleMetric.decisiveKind, 'metric');
  assert.equal(singleMetric.decisiveMetric, 'interactivity.changes.p50Ms');
  assert.equal(singleMetric.pValue, 1 / 64);
  assert.equal(singleMetric.permutationCount, 1);
  assert.equal(singleMetric.observedEffect, 1e9);
  assert.equal(singleMetric.medianRatio, 1.5);
  assert.equal(singleMetric.centeredMedianRatio, 1.5);
  assert.equal(singleMetric.medianDeltaMs, 50);
  assert.equal(singleMetric.consistency?.pass, true);
  assert.equal(singleMetric.practicalThreshold?.pass, true);
  assert.equal(singleMetric.metrics?.['interactivity.changes.p50Ms']?.eligible, true);
  assert.equal(
    singleMetric.practicalThreshold?.minAbsoluteDeltaMs,
    Math.max(
      PAIRING_MIN_ABSOLUTE_DELTA_MS,
      PAIRING_MIN_ABSOLUTE_DELTA_FRACTION * thresholds['interactivity.changes.p50Ms'],
    ),
  );

  // A fixed +200ms delay on health.p50 is a real regression despite noise.
  const fixedDelay = computePairingDecision({
    pairs: makeSingleMetricPairs('interactivity.health.p50Ms', 20, 220),
    thresholds,
  });
  assert.equal(fixedDelay.regression, true);
  assert.equal(fixedDelay.decisiveMetric, 'interactivity.health.p50Ms');
  assert.equal(fixedDelay.medianDeltaMs, 200);
  assert.equal(fixedDelay.pValue, 1 / 64);
  assert.equal(fixedDelay.practicalThreshold?.pass, true);
});

test('moderate single-endpoint regression is detected under unrelated busy-host spikes', () => {
  // Reproduces the observed busy-host failure mode: a consistent moderate
  // regression on one endpoint while unrelated metrics carry single-pair
  // spikes (health.max / pin.max / pin.p99 / eventLoopMax). A weighted-mean
  // max-T statistic let those spikes raise the permutation maximum and mask
  // the regression (p ~ 0.09); the studentized statistic keeps the moderate
  // regression decisive and reaches the minimum one-sided p-value.
  const unrelatedSpikes = {
    'interactivity.health.maxMs': [1.89, 0.47, 1.16, 0.85, -1.11, 0.26],
    'interactivity.pin.maxMs': [-0.74, 1.49, -0.2, -0.86, 0.61, 0.27],
    'interactivity.pin.p99Ms': [-0.71, 1.42, -0.17, -0.85, 0.61, 0.25],
    'interactivity.eventLoopMaxMs': [-0.77, -0.55, 1.02, -0.06, -0.33, -0.06],
  };
  const moderateRatio = computePairingDecision({
    pairs: makePairsFromLogs({
      ...unrelatedSpikes,
      'interactivity.changes.p50Ms': [0.16, 0.21, 0.39, 0.42, 0.75, 0.44],
    }),
    thresholds,
  });
  assert.equal(moderateRatio.ok, true);
  assert.equal(moderateRatio.regression, true);
  assert.equal(moderateRatio.decisiveMetric, 'interactivity.changes.p50Ms');
  assert.equal(moderateRatio.decisiveKind, 'metric');
  assert.equal(moderateRatio.pValue, 1 / 64);
  assert.equal(moderateRatio.consistency?.pass, true);
  assert.equal(moderateRatio.practicalThreshold?.pass, true);
  assert.ok((moderateRatio.medianRatio ?? 0) > 1.4);
  assert.ok((moderateRatio.medianDeltaMs ?? 0) >= 15);

  // Fixed +60ms delay shape on changes.p50 with the same unrelated spikes.
  const fixedDelay = computePairingDecision({
    pairs: makePairsFromLogs({
      ...unrelatedSpikes,
      'interactivity.changes.p50Ms': [0.45, 0.48, 0.44, 0.47, 0.46, 0.49],
    }),
    thresholds,
  });
  assert.equal(fixedDelay.ok, true);
  assert.equal(fixedDelay.regression, true);
  assert.equal(fixedDelay.decisiveMetric, 'interactivity.changes.p50Ms');
  assert.equal(fixedDelay.pValue, 1 / 64);
  assert.ok((fixedDelay.medianDeltaMs ?? 0) > 50);

  // The same unrelated spikes without a consistent endpoint regression must
  // not be reported as a regression.
  const cleanNoise = computePairingDecision({
    pairs: makePairsFromLogs(unrelatedSpikes),
    thresholds,
  });
  assert.equal(cleanNoise.ok, true);
  assert.equal(cleanNoise.regression, false);
  assert.equal(cleanNoise.consistency?.pass, false);
});

test('gated max-T detects a moderate regression even when a noisy metric has a larger t statistic', () => {
  // Exact reproduction of real busy-host verification: changes.p50 is
  // consistently +110%/+78% with t=2.865 and passes every practical gate,
  // while the noisier changes.p95 has a larger t (4.973) but is inconsistent
  // (one pair -38%). An ungated max-T let the noisy metric decide; the gated
  // test evaluates eligibility in every sign pattern instead.
  const comp = [-0.1686, 1.1392, -0.2429, -0.0673, -0.1458, -0.52];
  const p50 = [0.7467, 0.7808, 0.4785, 0.5311, 0.4303, 0.5755];
  const p95 = [0.0456, 1.5586, 0.1516, 0.299, 0.2054, -0.4836];
  const healthMax = [-0.2107, 1.5444, -0.5317, -0.2609, -0.3691, -0.3423];
  const special = new Set(['interactivity.changes.p50Ms', 'interactivity.changes.p95Ms', 'interactivity.health.maxMs']);
  const logs: Record<string, number[]> = {};
  for (const metric of wallClockMetrics()) {
    if (metric === 'interactivity.changes.p50Ms') logs[metric] = p50;
    else if (metric === 'interactivity.changes.p95Ms') logs[metric] = p95;
    else if (metric === 'interactivity.health.maxMs') logs[metric] = healthMax;
    else if (!special.has(metric)) logs[metric] = comp;
  }
  const moderate = computePairingDecision({ pairs: makePairsFromLogs(logs), thresholds });
  assert.equal(moderate.ok, true);
  assert.equal(moderate.regression, true);
  assert.equal(moderate.decisiveMetric, 'interactivity.changes.p50Ms');
  assert.equal(moderate.decisiveKind, 'metric');
  assert.equal(moderate.pValue, 2 / 64);
  assert.equal(moderate.permutationCount, 2);
  assert.equal(moderate.metrics?.['interactivity.changes.p50Ms']?.eligible, true);
  assert.equal(moderate.metrics?.['interactivity.changes.p95Ms']?.eligible, false);
  assert.ok(Math.abs((moderate.observedEffect ?? 0) - 2.865) < 0.03);
  assert.ok((moderate.maxEffect ?? 0) > 4.9);
  assert.ok((moderate.maxEffect ?? 0) > (moderate.observedEffect ?? Number.POSITIVE_INFINITY));
  assert.ok((moderate.centeredMedianRatio ?? 0) > 1.9);

  // Removing the consistent endpoint leaves only the noisy metrics: no regression.
  const noisyLogs: Record<string, number[]> = {};
  for (const metric of wallClockMetrics()) {
    if (metric === 'interactivity.changes.p95Ms') noisyLogs[metric] = p95;
    else if (metric === 'interactivity.health.maxMs') noisyLogs[metric] = healthMax;
    else if (!special.has(metric)) noisyLogs[metric] = comp;
  }
  const noisy = computePairingDecision({ pairs: makePairsFromLogs(noisyLogs), thresholds });
  assert.equal(noisy.regression, false);
  assert.equal(noisy.observedEffect, null);
  assert.equal(noisy.pValue, 1);
  assert.ok((noisy.maxEffect ?? 0) > 4.9);
});

test('lane metrics tolerate a single-pair spike and still detect sustained count regressions', () => {
  // Real verify3-clean1 lane shapes: laneQueued 2->182 in one pair and
  // laneBackgroundActive 4->7 in another. Neither is consistent or repeated.
  const realClean = computePairingDecision({
    pairs: makeLanePairs({
      'interactivity.laneQueuedMax': {
        base: [1, 1, 2, 2, 1, 1],
        candidate: [2, 2, 1, 182, 1, 1],
      },
      'interactivity.laneBackgroundActiveMax': {
        base: [4, 4, 4, 4, 4, 4],
        candidate: [4, 4, 4, 7, 4, 4],
      },
    }),
    thresholds,
  });
  assert.equal(realClean.ok, true);
  assert.equal(realClean.regression, false);
  assert.equal(realClean.pValue, 1);
  assert.equal(realClean.observedEffect, null);
  assert.equal(realClean.metrics?.['interactivity.laneQueuedMax']?.eligible, false);
  assert.equal(realClean.metrics?.['interactivity.laneBackgroundActiveMax']?.eligible, false);
  assert.equal(realClean.composite?.eligible, false);

  // A single-pair spike on an otherwise quiet lane endpoint is not a regression.
  const laneSpike = computePairingDecision({
    pairs: makeLanePairs({
      'interactivity.laneQueuedMax': {
        base: [2, 2, 2, 2, 2, 2],
        candidate: [2, 2, 2, 182, 2, 2],
      },
    }),
    thresholds,
  });
  assert.equal(laneSpike.regression, false);
  assert.equal(laneSpike.pValue, 1);
  assert.equal(laneSpike.observedEffect, null);
  assert.equal(laneSpike.medianRatio, 1);
  assert.equal(laneSpike.medianDeltaMs, 0);
  assert.equal(laneSpike.metrics?.['interactivity.laneQueuedMax']?.eligible, false);

  // Sustained lane regression: laneQueued 1->5 (+4 counts) and
  // laneBackgroundActive 4->7 (+3 counts) both clear the count-scale floor.
  const laneQueued = computePairingDecision({
    pairs: makeLanePairs({
      'interactivity.laneQueuedMax': { base: [1, 1, 1, 1, 1, 1], candidate: [5, 5, 5, 5, 5, 5] },
    }),
    thresholds,
  });
  assert.equal(laneQueued.ok, true);
  assert.equal(laneQueued.regression, true);
  assert.equal(laneQueued.decisiveMetric, 'interactivity.laneQueuedMax');
  assert.equal(laneQueued.decisiveKind, 'metric');
  assert.equal(laneQueued.pValue, 1 / 64);
  assert.equal(laneQueued.metrics?.['interactivity.laneQueuedMax']?.eligible, true);
  assert.equal(laneQueued.medianDeltaMs, 4);
  assert.ok(Math.abs((laneQueued.medianRatio ?? 0) - 3) < 1e-9);
  assert.equal(laneQueued.practicalThreshold?.minAbsoluteDeltaMs, 3.2);
  assert.ok((laneQueued.medianDeltaMs ?? 0) >= 3.2);

  const laneBackground = computePairingDecision({
    pairs: makeLanePairs({
      'interactivity.laneBackgroundActiveMax': {
        base: [4, 4, 4, 4, 4, 4],
        candidate: [7, 7, 7, 7, 7, 7],
      },
    }),
    thresholds,
  });
  assert.equal(laneBackground.ok, true);
  assert.equal(laneBackground.regression, true);
  assert.equal(laneBackground.decisiveMetric, 'interactivity.laneBackgroundActiveMax');
  assert.equal(laneBackground.pValue, 1 / 64);
  assert.equal(laneBackground.medianDeltaMs, 3);

  // Zero-base lane counts are valid and detected on the log1p scale.
  const laneFromZero = computePairingDecision({
    pairs: makeLanePairs({
      'interactivity.laneQueuedMax': { base: [0, 0, 0, 0, 0, 0], candidate: [4, 4, 4, 4, 4, 4] },
    }),
    thresholds,
  });
  assert.equal(laneFromZero.regression, true);
  assert.equal(laneFromZero.decisiveMetric, 'interactivity.laneQueuedMax');
  assert.ok(Math.abs((laneFromZero.medianRatio ?? 0) - 5) < 1e-9);

  // On the lane count scale, small changes below the count floor must not fire:
  // laneQueued 1->2 (+1), 1->4 (+3 but under 5% of 64 = 3.2), and
  // laneBackgroundActive 4->6 (+2 under the 3-count floor).
  for (const [metric, before, after] of [
    ['interactivity.laneQueuedMax', 1, 2],
    ['interactivity.laneQueuedMax', 1, 4],
    ['interactivity.laneBackgroundActiveMax', 4, 6],
  ] as const) {
    const small = computePairingDecision({
      pairs: makeLanePairs({
        [metric]: {
          base: [before, before, before, before, before, before],
          candidate: [after, after, after, after, after, after],
        },
      }),
      thresholds,
    });
    assert.equal(small.regression, false, `${metric} ${before}->${after}`);
    assert.equal(small.pValue, 1, `${metric} ${before}->${after}`);
    assert.equal(small.observedEffect, null, `${metric} ${before}->${after}`);
    assert.equal(small.metrics?.[metric]?.eligible, false, `${metric} ${before}->${after}`);
  }

  // A sustained lane regression is still detected under unrelated wall-clock spikes.
  const laneWithSpikes = computePairingDecision({
    pairs: makeLanePairs(
      { 'interactivity.laneQueuedMax': { base: [1, 1, 1, 1, 1, 1], candidate: [5, 5, 5, 5, 5, 5] } },
      {
        'interactivity.health.maxMs': [1.89, 0.47, 1.16, 0.85, -1.11, 0.26],
        'interactivity.pin.maxMs': [-0.74, 1.49, -0.2, -0.86, 0.61, 0.27],
      },
    ),
    thresholds,
  });
  assert.equal(laneWithSpikes.regression, true);
  assert.equal(laneWithSpikes.decisiveMetric, 'interactivity.laneQueuedMax');
  assert.ok((laneWithSpikes.pValue ?? 1) <= PAIRING_ALPHA);
});

test('whole-machine drift and isolated spikes do not fire, but drift plus a consistent endpoint does', () => {
  const drift = [0.012, 0.015, 0.01, 0.018, 0.008, 0.014];
  const driftLogs: Record<string, number[]> = {};
  for (const metric of wallClockMetrics()) driftLogs[metric] = drift;
  const driftDecision = computePairingDecision({ pairs: makePairsFromLogs(driftLogs), thresholds });
  assert.equal(driftDecision.ok, true);
  assert.equal(driftDecision.regression, false);
  assert.equal(driftDecision.pValue, 1);
  assert.equal(driftDecision.observedEffect, null);
  assert.equal(driftDecision.composite?.eligible, false);

  const spikeLogs: Record<string, number[]> = { ...driftLogs };
  spikeLogs['interactivity.health.maxMs'] = [0.012, 0.015, 0.01, 1.8, 0.008, 0.014];
  const spikeDecision = computePairingDecision({ pairs: makePairsFromLogs(spikeLogs), thresholds });
  assert.equal(spikeDecision.regression, false);
  assert.equal(spikeDecision.pValue, 1);
  assert.equal(spikeDecision.observedEffect, null);

  const endpointLogs: Record<string, number[]> = { ...driftLogs };
  endpointLogs['interactivity.changes.p50Ms'] = drift.map((value) => value + 0.45);
  const endpointDecision = computePairingDecision({ pairs: makePairsFromLogs(endpointLogs), thresholds });
  assert.equal(endpointDecision.regression, true);
  assert.equal(endpointDecision.decisiveMetric, 'interactivity.changes.p50Ms');
  assert.equal(endpointDecision.pValue, 1 / 64);
  assert.equal(endpointDecision.metrics?.['interactivity.changes.p50Ms']?.eligible, true);
});

test('paired decision practical gates check ratio, centered ratio, and minimum absolute delta', () => {
  // Ratio 1.4 and centered ratio 1.4 pass, but +2000ms is below max(10ms, 5% of 60000ms).
  const belowAbsoluteDelta = computePairingDecision({
    pairs: makeSingleMetricPairs('interactivity.backfillMs', 5000, 7000),
    thresholds,
  });
  assert.equal(belowAbsoluteDelta.pValue, 1);
  assert.equal(belowAbsoluteDelta.observedEffect, null);
  assert.equal(belowAbsoluteDelta.medianRatio, 1.4);
  assert.equal(belowAbsoluteDelta.centeredMedianRatio, 1.4);
  assert.equal(belowAbsoluteDelta.medianDeltaMs, 2000);
  assert.equal(belowAbsoluteDelta.practicalThreshold?.minAbsoluteDeltaMs, 3000);
  assert.equal(belowAbsoluteDelta.practicalThreshold?.pass, false);
  assert.equal(belowAbsoluteDelta.regression, false);

  // Ratio 1.3 >= 1.25 and +30ms >= 15ms pass, but centered ratio 1.3 < 1.35 fails.
  const belowCenteredRatio = computePairingDecision({
    pairs: makeSingleMetricPairs('interactivity.changes.p50Ms', 100, 130),
    thresholds,
  });
  assert.equal(belowCenteredRatio.pValue, 1);
  assert.equal(belowCenteredRatio.observedEffect, null);
  assert.ok((belowCenteredRatio.medianRatio ?? 0) >= PAIRING_PRACTICAL_RATIO);
  assert.ok(
    (belowCenteredRatio.medianDeltaMs ?? 0) >=
      (belowCenteredRatio.practicalThreshold?.minAbsoluteDeltaMs ?? Number.POSITIVE_INFINITY),
  );
  assert.ok((belowCenteredRatio.centeredMedianRatio ?? 0) < PAIRING_CENTERED_PRACTICAL_RATIO);
  assert.equal(belowCenteredRatio.practicalThreshold?.pass, false);
  assert.equal(belowCenteredRatio.regression, false);

  // Ratio 1.2 < 1.25 fails even though centered ratio is 1.71 and +20ms >= 15ms.
  const belowRatioPairs = Array.from({ length: PAIRING_PAIRS }, () => ({
    base: metricSet(1, { 'interactivity.changes.p50Ms': 100 }),
    candidate: metricSet(0.7, { 'interactivity.changes.p50Ms': 120 }),
  }));
  const belowRatio = computePairingDecision({ pairs: belowRatioPairs, thresholds });
  assert.equal(belowRatio.pValue, 1);
  assert.equal(belowRatio.observedEffect, null);
  assert.equal(belowRatio.decisiveMetric, 'interactivity.changes.p50Ms');
  assert.ok(Math.abs((belowRatio.medianRatio ?? 0) - 1.2) < 1e-9);
  assert.ok((belowRatio.centeredMedianRatio ?? 0) > PAIRING_CENTERED_PRACTICAL_RATIO);
  assert.ok(
    (belowRatio.medianDeltaMs ?? 0) >= (belowRatio.practicalThreshold?.minAbsoluteDeltaMs ?? Number.POSITIVE_INFINITY),
  );
  assert.equal(belowRatio.practicalThreshold?.minAbsoluteDeltaMs, 15);
  assert.equal(belowRatio.practicalThreshold?.pass, false);
  assert.equal(belowRatio.regression, false);
});

test('pairing decision fails closed on missing, non-finite, non-positive, or invalid threshold input', () => {
  const missing = makePairs();
  delete missing[2].candidate['interactivity.health.p50Ms'];
  const missingDecision = computePairingDecision({ pairs: missing, thresholds });
  assert.equal(missingDecision.ok, false);
  assert.equal(missingDecision.regression, false);
  assert.match(missingDecision.failures?.join('\n') ?? '', /must be positive finite/);

  const zero = clone(makePairs());
  zero[0].base['interactivity.health.p50Ms'] = 0;
  const zeroDecision = computePairingDecision({ pairs: zero, thresholds });
  assert.equal(zeroDecision.ok, false);
  assert.match(zeroDecision.failures?.join('\n') ?? '', /must be positive finite/);

  const nan = clone(makePairs());
  nan[1].candidate['interactivity.health.p50Ms'] = Number.NaN;
  const nanDecision = computePairingDecision({ pairs: nan, thresholds });
  assert.equal(nanDecision.ok, false);
  assert.equal(nanDecision.regression, false);

  for (const metric of laneMetrics) {
    const missingLane = makePairs();
    delete missingLane[2].candidate[metric];
    const missingLaneDecision = computePairingDecision({ pairs: missingLane, thresholds });
    assert.equal(missingLaneDecision.ok, false, metric);
    assert.equal(missingLaneDecision.regression, false, metric);
    assert.match(missingLaneDecision.failures?.join('\n') ?? '', /must be non-negative finite/, metric);

    const negativeLane = clone(makePairs());
    negativeLane[0].base[metric] = -1;
    const negativeLaneDecision = computePairingDecision({ pairs: negativeLane, thresholds });
    assert.equal(negativeLaneDecision.ok, false, metric);
    assert.match(negativeLaneDecision.failures?.join('\n') ?? '', /must be non-negative finite/, metric);

    const nanLane = clone(makePairs());
    nanLane[1].candidate[metric] = Number.NaN;
    const nanLaneDecision = computePairingDecision({ pairs: nanLane, thresholds });
    assert.equal(nanLaneDecision.ok, false, metric);
    assert.match(nanLaneDecision.failures?.join('\n') ?? '', /must be non-negative finite/, metric);

    const invalidLaneThreshold = { ...thresholds, [metric]: 0 };
    const invalidLaneThresholdDecision = computePairingDecision({
      pairs: makePairs(),
      thresholds: invalidLaneThreshold,
    });
    assert.equal(invalidLaneThresholdDecision.ok, false, metric);
    assert.match(invalidLaneThresholdDecision.failures?.join('\n') ?? '', new RegExp(`threshold for ${metric}`));
  }

  // Lane counts of 0 are valid (the log1p scale keeps them finite).
  const zeroLane = clone(makePairs());
  for (const pair of zeroLane) {
    for (const metric of laneMetrics) {
      pair.base[metric] = 0;
      pair.candidate[metric] = 0;
    }
  }
  const zeroLaneDecision = computePairingDecision({ pairs: zeroLane, thresholds });
  assert.equal(zeroLaneDecision.ok, true);
  assert.equal(zeroLaneDecision.regression, false);
  assert.equal(zeroLaneDecision.metrics?.['interactivity.laneQueuedMax']?.medianRatio, 1);
  assert.equal(zeroLaneDecision.metrics?.['interactivity.laneQueuedMax']?.eligible, false);

  const negativeThreshold = { ...thresholds, 'interactivity.health.p50Ms': 0 };
  const thresholdDecision = computePairingDecision({ pairs: makePairs(), thresholds: negativeThreshold });
  assert.equal(thresholdDecision.ok, false);
  assert.match(thresholdDecision.failures?.join('\n') ?? '', /threshold for interactivity\.health\.p50Ms/);

  const empty = computePairingDecision({ pairs: [], thresholds });
  assert.equal(empty.ok, false);
  assert.equal(empty.regression, false);
  const noPairs = computePairingDecision({
    pairs: null as unknown as Array<{ base: Record<string, number>; candidate: Record<string, number> }>,
    thresholds,
  });
  assert.equal(noPairs.ok, false);
  const noThresholds = computePairingDecision({
    pairs: makePairs(),
    thresholds: null as unknown as Record<string, number>,
  });
  assert.equal(noThresholds.ok, false);

  const unknownKeyPairs = makePairs();
  for (const pair of unknownKeyPairs) {
    pair.base['interactivity.unbudgetedMs'] = 1;
    pair.candidate['interactivity.unbudgetedMs'] = 2;
  }
  const unknownKeyDecision = computePairingDecision({ pairs: unknownKeyPairs, thresholds });
  assert.equal(unknownKeyDecision.ok, true);
  assert.equal(unknownKeyDecision.regression, false);
  assert.equal(Object.keys(unknownKeyDecision.metrics ?? {}).length, 37);
  assert.equal('interactivity.unbudgetedMs' in (unknownKeyDecision.metrics ?? {}), false);
  assert.equal(unknownKeyDecision.metrics?.['interactivity.backfillMs']?.medianRatio, 1);
});

test('paired side validators fail closed on missing, non-positive, dirty, and mismatched fields', () => {
  const validTrial = { errors: [] as string[], metrics: metricSet(1) };
  const trials = Array.from({ length: PAIRING_PAIRS }, () => clone(validTrial));
  assert.deepEqual(validatePairTrials({ side: 'base', trials, requiredMetrics }), []);
  assert.match(validatePairTrials({ side: 'base', trials: trials.slice(1), requiredMetrics }).join('\n'), /must be 6/);
  const missingMetric = clone(trials);
  delete missingMetric[3].metrics['interactivity.health.p50Ms'];
  assert.match(
    validatePairTrials({ side: 'candidate', trials: missingMetric, requiredMetrics }).join('\n'),
    /missing required metric interactivity\.health\.p50Ms/,
  );
  const zeroMetric = clone(trials);
  zeroMetric[0].metrics['interactivity.backfillMs'] = 0;
  assert.match(
    validatePairTrials({ side: 'base', trials: zeroMetric, requiredMetrics }).join('\n'),
    /must be positive/,
  );
  for (const metric of laneMetrics) {
    const zeroLane = clone(trials);
    zeroLane[0].metrics[metric] = 0;
    assert.deepEqual(validatePairTrials({ side: 'base', trials: zeroLane, requiredMetrics }), [], metric);
    const negativeLane = clone(trials);
    negativeLane[0].metrics[metric] = -1;
    assert.match(
      validatePairTrials({ side: 'base', trials: negativeLane, requiredMetrics }).join('\n'),
      /must be non-negative/,
      metric,
    );
    const missingLane = clone(trials);
    delete missingLane[0].metrics[metric];
    assert.match(
      validatePairTrials({ side: 'base', trials: missingLane, requiredMetrics }).join('\n'),
      new RegExp(`missing required metric ${metric}`),
      metric,
    );
    const nanLane = clone(trials);
    nanLane[0].metrics[metric] = Number.NaN;
    assert.match(
      validatePairTrials({ side: 'base', trials: nanLane, requiredMetrics }).join('\n'),
      new RegExp(`missing required metric ${metric}`),
      metric,
    );
  }
  const errorTrial = clone(trials);
  errorTrial[1].errors = ['probe failed'];
  assert.match(validatePairTrials({ side: 'base', trials: errorTrial, requiredMetrics }).join('\n'), /reported errors/);
  const badRequestErrors = clone(trials);
  badRequestErrors[0].metrics['interactivity.requestErrors'] = 1;
  assert.match(
    validatePairTrials({ side: 'candidate', trials: badRequestErrors, requiredMetrics }).join('\n'),
    /requestErrors must be 0/,
  );
  const badWs = clone(trials);
  badWs[0].metrics['interactivity.wsDisconnects'] = 1;
  assert.match(
    validatePairTrials({ side: 'candidate', trials: badWs, requiredMetrics }).join('\n'),
    /wsDisconnects must be 0/,
  );

  const scenario = {
    trials: PAIRING_PAIRS,
    probeIntervalMs: 100,
    steadyMs: 5000,
    diagIntervalMs: 500,
    corpus: { sessions: 800, projects: 40, minMiB: 1, maxMiB: 5, oversizedMiB: 12, bytes: 1 },
    backfill: { staleParserVersion: 0, clearedTailTables: true },
  };
  const expectedScenario = {
    sessions: 800,
    projects: 40,
    minMiB: 1,
    maxMiB: 5,
    oversizedMiB: 12,
    probeIntervalMs: 100,
    steadyMs: 5000,
    diagIntervalMs: 500,
  };
  assert.deepEqual(validatePairScenario({ protocol: scenario, expectedScenario }), []);
  assert.match(
    validatePairScenario({ protocol: { ...scenario, trials: 3 }, expectedScenario }).join('\n'),
    /protocol\.trials must be 6/,
  );
  assert.match(
    validatePairScenario({
      protocol: { ...scenario, corpus: { ...scenario.corpus, sessions: 10 } },
      expectedScenario,
    }).join('\n'),
    /protocol\.corpus\.sessions must be 800/,
  );
  assert.match(
    validatePairScenario({
      protocol: { ...scenario, backfill: { staleParserVersion: 1, clearedTailTables: true } },
      expectedScenario,
    }).join('\n'),
    /staleParserVersion must be 0/,
  );
  assert.match(
    validatePairScenario({
      protocol: { ...scenario, backfill: { staleParserVersion: 0, clearedTailTables: false } },
      expectedScenario,
    }).join('\n'),
    /clearedTailTables must be true/,
  );

  assert.deepEqual(
    validatePairEnvironment({
      environment: { node: 'v24.24.0', platform: 'darwin' },
      expectedEnvironment: { node: 'v24.24.0', platform: 'darwin' },
    }),
    [],
  );
  assert.match(
    validatePairEnvironment({
      environment: { node: 'v22.0.0', platform: 'darwin' },
      expectedEnvironment: { node: 'v24.24.0', platform: 'darwin' },
    }).join('\n'),
    /environment\.node/,
  );
  assert.match(
    validatePairEnvironment({
      environment: { node: 'v24.24.0', platform: 'linux' },
      expectedEnvironment: { node: 'v24.24.0', platform: 'darwin' },
    }).join('\n'),
    /environment\.platform/,
  );

  const commit = 'a'.repeat(40);
  assert.deepEqual(
    validatePairProvenance({
      side: 'base',
      commit,
      dirty: false,
      expectedCommit: commit,
    }),
    [],
  );
  assert.match(
    validatePairProvenance({ side: 'base', commit, dirty: true, expectedCommit: commit }).join('\n'),
    /base checkout is dirty/,
  );
  assert.match(
    validatePairProvenance({ side: 'base', commit: 'b'.repeat(40), dirty: false, expectedCommit: commit }).join('\n'),
    /commit .* != expected/,
  );
  assert.match(
    validatePairProvenance({ side: 'base', commit: 'short', dirty: false, expectedCommit: commit }).join('\n'),
    /not a full SHA-1/,
  );
  assert.match(
    validatePairProvenance({
      side: 'candidate',
      commit,
      dirty: true,
      expectedCommit: commit,
      allowDirty: false,
    }).join('\n'),
    /candidate checkout is dirty/,
  );
  assert.deepEqual(
    validatePairProvenance({
      side: 'candidate',
      commit,
      dirty: true,
      expectedCommit: commit,
      allowDirty: true,
    }),
    [],
  );

  const aggregated = maxTrialMetrics([
    { metrics: { a: 1, b: 5 } },
    { metrics: { a: 3, b: 2 } },
    { metrics: { a: Number.NaN, b: -1 } },
    { metrics: {} },
  ] as unknown as Array<{ errors?: string[]; metrics?: Record<string, number> }>);
  assert.deepEqual(aggregated, { a: 3, b: 5 });
});

function makeFakeBase(root: string) {
  mkdirSync(path.join(root, 'packages', 'protocol', 'src'), { recursive: true });
  mkdirSync(path.join(root, 'packages', 'export', 'src'), { recursive: true });
  mkdirSync(path.join(root, 'server', 'node_modules', '@hermit'), { recursive: true });
  writeFileSync(
    path.join(root, 'packages', 'protocol', 'package.json'),
    `${JSON.stringify({ name: '@hermit/protocol', exports: { '.': './src/index.ts' } })}\n`,
  );
  writeFileSync(path.join(root, 'packages', 'protocol', 'src', 'index.ts'), 'export const protocol = 1;\n');
  writeFileSync(
    path.join(root, 'packages', 'export', 'package.json'),
    `${JSON.stringify({ name: '@hermit/export', exports: { '.': './src/index.ts' } })}\n`,
  );
  writeFileSync(path.join(root, 'packages', 'export', 'src', 'index.ts'), 'export const exporter = 1;\n');
  writeFileSync(path.join(root, 'server', 'package.json'), `${JSON.stringify({ name: '@hermit/server' })}\n`);
  symlinkSync(
    path.join(root, 'packages', 'protocol'),
    path.join(root, 'server', 'node_modules', '@hermit', 'protocol'),
    'dir',
  );
  symlinkSync(
    path.join(root, 'packages', 'export'),
    path.join(root, 'server', 'node_modules', '@hermit', 'export'),
    'dir',
  );
}

test('base workspace resolution accepts base links and rejects links escaping to candidate workspace', () => {
  const root = path.join(tmpdir(), `hermit-base-workspace-${process.pid}-${Date.now()}`);
  try {
    makeFakeBase(root);
    const ok = verifyBaseWorkspaceResolution({ baseDir: root });
    assert.equal(ok.ok, true, ok.failures.join('\n'));
    assert.match(ok.packages['@hermit/protocol'], /packages[\\/]protocol[\\/]src[\\/]index\.ts$/);
    assert.match(ok.packages['@hermit/export'], /packages[\\/]export[\\/]src[\\/]index\.ts$/);

    const candidate = path.join(root, 'candidate-packages');
    mkdirSync(path.join(candidate, 'export', 'src'), { recursive: true });
    writeFileSync(
      path.join(candidate, 'export', 'package.json'),
      `${JSON.stringify({ name: '@hermit/export', exports: { '.': './src/index.ts' } })}\n`,
    );
    writeFileSync(path.join(candidate, 'export', 'src', 'index.ts'), 'export const exporter = 2;\n');
    const exportLink = path.join(root, 'server', 'node_modules', '@hermit', 'export');
    rmSync(exportLink, { recursive: true, force: true });
    symlinkSync(path.join(candidate, 'export'), exportLink, 'dir');
    const escaped = verifyBaseWorkspaceResolution({ baseDir: root });
    assert.equal(escaped.ok, false);
    assert.match(escaped.failures.join('\n'), /resolves outside base checkout packages/);

    rmSync(exportLink, { recursive: true, force: true });
    symlinkSync(path.join(candidate, 'export'), exportLink, 'dir');
    symlinkSync(
      path.join(tmpdir(), 'does-not-exist-hermit'),
      path.join(root, 'server', 'node_modules', '@hermit', 'broken'),
      'dir',
    );
    const broken = verifyBaseWorkspaceResolution({ baseDir: root });
    assert.equal(broken.ok, false);
    assert.match(broken.failures.join('\n'), /broken @hermit link/);

    rmSync(path.join(root, 'server', 'node_modules', '@hermit'), { recursive: true, force: true });
    const missing = verifyBaseWorkspaceResolution({ baseDir: root });
    assert.equal(missing.ok, false);
    assert.match(missing.failures.join('\n'), /cannot resolve @hermit\/protocol/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('base checkout extraction is isolated under tmp, rejects invalid destinations, and cleans up', async () => {
  const destDir = createBaseCheckoutDir(repoRoot);
  try {
    assert.match(destDir, /[\\/]tmp[\\/]perf-pair-base-/);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const extracted = await extractBaseCheckout({ repoRoot, baseCommit: head, destDir });
    assert.equal(extracted.ok, true, extracted.failures.join('\n'));
    assert.equal(existsSync(path.join(destDir, 'package.json')), true);
    assert.equal(existsSync(path.join(destDir, 'tests', 'perf', 'perf-budgets.json')), true);
    assert.equal(realpathSync(path.join(destDir, 'packages')).startsWith(`${realpathSync(destDir)}${path.sep}`), true);
    assert.equal(cleanupBaseCheckout(destDir), true);
    assert.equal(existsSync(destDir), false);
  } finally {
    cleanupBaseCheckout(destDir);
  }

  const outside = path.join(tmpdir(), `hermit-base-outside-${process.pid}-${Date.now()}`);
  try {
    const rejected = await extractBaseCheckout({ repoRoot, baseCommit: 'a'.repeat(40), destDir: outside });
    assert.equal(rejected.ok, false);
    assert.match(rejected.failures.join('\n'), /refusing to use base checkout directory/);
    assert.equal(existsSync(outside), false);

    const badCommitDir = createBaseCheckoutDir(repoRoot);
    try {
      const badCommit = await extractBaseCheckout({ repoRoot, baseCommit: 'not-a-sha', destDir: badCommitDir });
      assert.equal(badCommit.ok, false);
      assert.match(badCommit.failures.join('\n'), /full SHA-1/);
    } finally {
      cleanupBaseCheckout(badCommitDir);
    }

    const expiredDir = createBaseCheckoutDir(repoRoot);
    try {
      const expired = await extractBaseCheckout({
        repoRoot,
        baseCommit: 'a'.repeat(40),
        destDir: expiredDir,
        deadlineAt: Date.now() - 1,
      });
      assert.equal(expired.ok, false);
      assert.equal(expired.timedOut, true);
    } finally {
      cleanupBaseCheckout(expiredDir);
    }

    const installExpired = await installBaseDependencies({ baseDir: repoRoot, deadlineAt: Date.now() - 1 });
    assert.equal(installExpired.ok, false);
    assert.equal(installExpired.timedOut, true);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
