import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkPerfBudgets,
  perfReportValues,
  validateInteractivityReport,
  validateWorkloadBaseline,
  validateWorkloadProvenance,
} from '../../scripts/perf-budget.mjs';
import {
  INTERACTIVITY_REQUIRED_METRICS,
  INTERACTIVITY_SCENARIO,
  INTERACTIVITY_TRIALS,
  WORKLOAD_TRIALS,
  aggregateTrialMetrics,
} from '../../scripts/perf-workload-protocol.mjs';
import { summarizeLedgerSamples } from '../../scripts/perf-ledger-report.mjs';
import {
  INTERACTIVE_WORKER_TRANSCRIPT_ENTRIES,
  MAX_INTERACTIVE_COMPACT_ENTRIES,
  MAX_INTERACTIVE_WORKERS,
} from '../../server/src/transcript/interactive-budget.ts';

const budgets = JSON.parse(readFileSync(new URL('../perf/perf-budgets.json', import.meta.url), 'utf8'));
const replay = JSON.parse(readFileSync(new URL('../perf/perf-soak-replay.json', import.meta.url), 'utf8'));

function steadyTrend(slopePerHour = 0, sustainedDriftPerHour = 0) {
  return {
    method: 'median-bucket-ols',
    slopePerHour,
    sustainedDriftPerHour,
    zeroDrift: {
      baseline: 0,
      baselineBuckets: 5,
      confirmBuckets: 3,
      epsilon: 0,
      maxRisingRun: 0,
      sustainedLift: 0,
      sustained: sustainedDriftPerHour > 0,
    },
  };
}

function withSoakReport(
  report: Record<string, any>,
  { driftChecked = true, soak = {} }: { driftChecked?: boolean; soak?: Record<string, unknown> } = {},
) {
  const sourceSummary = (report.summary ?? {}) as Record<string, any>;
  const summary = Object.fromEntries(
    Object.entries(sourceSummary).map(([metric, stats]) => [
      metric,
      stats?.trend ? stats : { ...stats, trend: steadyTrend() },
    ]),
  ) as Record<string, any>;
  for (const metric of Object.keys(budgets.soak.ledger.driftPerHour)) {
    if (!summary[metric]) {
      summary[metric] = {
        first: 0,
        last: 0,
        min: 0,
        max: 0,
        median: 0,
        drift: 0,
        trend: steadyTrend(),
      };
    }
  }
  return { ...report, soak: { ...(report.soak ?? {}), driftChecked, ...soak }, summary };
}

function checkSoakLedger(
  report: Record<string, any>,
  options: { driftChecked?: boolean; soak?: Record<string, unknown> } = {},
) {
  return checkPerfBudgets('ledger', withSoakReport(report, options), budgets, 'soak');
}

test('frozen budgets record protocol, baseline, CI relative, nightly absolute and soak ceilings', () => {
  assert.equal(budgets.version, 1);
  assert.equal(budgets.protocol.soakHours, 8);
  assert.ok(budgets.baseline.renderer.staleSessionsMax >= 0);
  assert.ok(budgets.baseline.ledger['server.rssBytes'] > 0);
  assert.ok(Object.keys(budgets.ci.renderer.relative).length > 0);
  assert.ok(Object.keys(budgets.ci.ledger.relative).length > 0);
  assert.ok(Object.keys(budgets.nightly.renderer.absolute).length > 0);
  assert.ok(Object.keys(budgets.nightly.ledger.absolute).length > 0);
  assert.ok(budgets.soak.renderer.driftPerHour);
  assert.ok(budgets.soak.ledger.driftPerHour);
});

test('CI relative budgets pass at baseline and fail when a metric grows past its factor', () => {
  const base = budgets.baseline.ledger['client.heapUsedBytes'];
  const passing = {
    durationMs: 60_000,
    summary: {
      'client.heapUsedBytes': { max: Math.round(base * 1.2), drift: 0 },
    },
  };
  assert.equal(checkPerfBudgets('ledger', passing, budgets, 'ci').failures.length, 0);
  const failing = {
    durationMs: 60_000,
    summary: {
      'client.heapUsedBytes': { max: base * 2, drift: 0 },
    },
  };
  const result = checkPerfBudgets('ledger', failing, budgets, 'ci');
  assert.equal(result.pass, false);
  assert.equal(result.failures[0]?.metric, 'client.heapUsedBytes');
});

test('CI cost ledger budget checks total bytes instead of the WAL checkpoint split', () => {
  const relative = budgets.ci.ledger.relative;
  const baseline = budgets.baseline.ledger;
  assert.equal(relative['server.diskCostsBytes'], 1.5);
  assert.equal(relative['server.diskCostsShmBytes'], 1.5);
  assert.equal(relative['server.diskCostsDbBytes'], undefined);
  assert.equal(relative['server.diskCostsWalBytes'], undefined);

  const baseSummary = Object.fromEntries(Object.entries(baseline).map(([metric, max]) => [metric, { max, drift: 0 }]));
  const checkpointedDb = baseline['server.diskCostsDbBytes'] * 2;
  const checkpointedWal = baseline['server.diskCostsWalBytes'] * 0.5;
  const checkpointed = {
    durationMs: 60_000,
    summary: {
      ...baseSummary,
      'server.diskCostsDbBytes': { max: checkpointedDb, drift: 0 },
      'server.diskCostsWalBytes': { max: checkpointedWal, drift: 0 },
      'server.diskCostsBytes': {
        max: checkpointedDb + checkpointedWal + baseline['server.diskCostsShmBytes'],
        drift: 0,
      },
    },
  };
  assert.equal(checkPerfBudgets('ledger', checkpointed, budgets, 'ci').pass, true);

  const over = {
    durationMs: 60_000,
    summary: {
      ...baseSummary,
      'server.diskCostsBytes': { max: baseline['server.diskCostsBytes'] * 1.5 + 1, drift: 0 },
    },
  };
  const result = checkPerfBudgets('ledger', over, budgets, 'ci');
  assert.equal(result.pass, false);
  assert.equal(
    result.failures.some((failure) => failure.metric === 'server.diskCostsBytes'),
    true,
  );
});

test('frozen baselines match their saved source reports and hashes', () => {
  for (const kind of ['ledger', 'renderer']) {
    const source = budgets.baselineSources?.[kind];
    assert.ok(source, `missing baselineSources.${kind}`);
    const fixtureUrl = new URL(`../perf/perf-baseline-${kind}.json`, import.meta.url);
    const raw = readFileSync(fixtureUrl);
    assert.equal(createHash('sha256').update(raw).digest('hex'), source.sha256);
    const report = JSON.parse(raw.toString('utf8'));
    assert.equal(source.node, budgets.environment.node);
    assert.equal(source.platform, budgets.environment.platform);
    assert.equal(source.chromium, budgets.environment.chromium);
    if (kind === 'ledger') {
      for (const [metric, value] of Object.entries(budgets.baseline.ledger)) {
        assert.equal(report.summary[metric]?.max, value, `ledger baseline ${metric}`);
      }
    } else {
      const values = perfReportValues('renderer', report);
      for (const [metric, value] of Object.entries(budgets.baseline.renderer)) {
        assert.equal(values[metric], value, `renderer baseline ${metric}`);
      }
    }
  }
});

test('CI relative budgets skip metrics with a zero baseline', () => {
  const baseBudgets = {
    baseline: { ledger: { 'server.zeroBaseline': 0, 'client.heapUsedBytes': 100 } },
    ci: { ledger: { relative: { 'server.zeroBaseline': 2, 'client.heapUsedBytes': 1.5 } } },
  };
  const report = {
    durationMs: 60_000,
    summary: {
      'server.zeroBaseline': { max: 1, drift: 0 },
      'client.heapUsedBytes': { max: 120, drift: 0 },
    },
  };
  const result = checkPerfBudgets('ledger', report, baseBudgets, 'ci');
  assert.equal(result.pass, true);
  assert.equal(
    result.checked.some((item) => item.metric === 'server.zeroBaseline'),
    false,
  );
  assert.equal(
    result.checked.some((item) => item.metric === 'client.heapUsedBytes'),
    true,
  );
});

test('projection cache bytes and entries have nightly ceilings and CI relative baselines', () => {
  const absolute = budgets.nightly.ledger.absolute;
  for (const metric of [
    'server.projectionLayoutEntries',
    'server.projectionLayoutBytes',
    'server.projectionBaseOrderEntries',
    'server.projectionBaseOrderBytes',
    'server.projectionStatsEntries',
  ]) {
    assert.equal(typeof absolute[metric], 'number', metric);
    assert.equal(typeof budgets.baseline.ledger[metric], 'number', `${metric} has a frozen baseline`);
  }
  const summary = Object.fromEntries(
    [
      'server.projectionLayoutEntries',
      'server.projectionLayoutBytes',
      'server.projectionBaseOrderEntries',
      'server.projectionBaseOrderBytes',
      'server.projectionStatsEntries',
    ].map((metric) => [metric, { max: absolute[metric], drift: 0 }]),
  );
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary }, budgets, 'nightly').pass, true);
  const ciSummary = Object.fromEntries(
    [
      'server.projectionLayoutEntries',
      'server.projectionLayoutBytes',
      'server.projectionBaseOrderEntries',
      'server.projectionBaseOrderBytes',
      'server.projectionStatsEntries',
    ].map((metric) => [metric, { max: budgets.baseline.ledger[metric], drift: 0 }]),
  );
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary: ciSummary }, budgets, 'ci').pass, true);

  for (const [metric, factor] of [
    ['server.projectionLayoutBytes', 1],
    ['server.projectionLayoutEntries', 1],
    ['server.projectionBaseOrderBytes', 1],
    ['server.projectionBaseOrderEntries', 1],
    ['server.projectionStatsEntries', 1],
  ] as const) {
    const over = {
      durationMs: 60_000,
      summary: { ...summary, [metric]: { max: absolute[metric] * factor + 1, drift: 0 } },
    };
    const result = checkPerfBudgets('ledger', over, budgets, 'nightly');
    assert.equal(result.pass, false, metric);
    assert.equal(
      result.failures.some((failure) => failure.metric === metric),
      true,
      metric,
    );
  }
});

test('interactive compact and stream metrics use absolute ceilings instead of CI relative', () => {
  const interactiveMetrics = [
    'server.interactiveWorkersMaxMs',
    'server.interactiveWorkersCanceled',
    'server.interactiveWorkersFailures',
    'server.interactiveWorkersCompactEntries',
    'server.interactiveWorkersCompactBytes',
    'server.interactiveWorkersOversizedCompact',
    'server.interactiveWorkersQueued',
    'server.interactiveWorkersMaxQueued',
    'server.interactiveWorkersCacheBytes',
    'server.interactiveWorkersPeakHeapBytes',
    'server.interactiveStreamsActive',
    'server.interactiveStreamsQueued',
    'server.interactiveStreamsMaxStreams',
    'server.interactiveStreamHighWaterBytes',
    'server.interactiveStreamBytesTotal',
    'server.interactiveStreamCount',
    'server.interactiveWorkersSpawns',
    'server.interactiveWorkersSpawnFailures',
    'server.interactiveWorkersSpawnBackoffs',
    'server.interactiveWorkersSpawnMsMax',
    'server.interactiveWorkersColdRequests',
    'server.interactiveWorkersHotRequests',
    'server.interactiveWorkersRequestWaitMsMax',
    'server.interactiveWorkersTimeouts',
    'server.interactiveWorkersRestarts',
    'server.cacheCompactEntries',
    'server.cacheCompactBytes',
    'server.cacheCompactOversized',
    'server.liveRuns',
    'server.liveRunItems',
    'server.liveRunBytes',
  ];
  for (const metric of interactiveMetrics) {
    assert.equal(typeof budgets.ci.ledger.absolute[metric], 'number', `ci absolute ${metric}`);
    assert.equal(typeof budgets.nightly.ledger.absolute[metric], 'number', `nightly absolute ${metric}`);
    assert.equal(typeof budgets.soak.ledger.absolute[metric], 'number', `soak absolute ${metric}`);
    assert.equal(typeof budgets.ci.ledger.relative?.[metric], 'undefined', `${metric} is not in CI relative`);
  }
  const summary = Object.fromEntries(
    interactiveMetrics.map((metric) => [metric, { max: budgets.nightly.ledger.absolute[metric], drift: 0 }]),
  );
  const ciSummary = Object.fromEntries(
    interactiveMetrics.map((metric) => [metric, { max: budgets.ci.ledger.absolute[metric], drift: 0 }]),
  );
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary }, budgets, 'nightly').pass, true);
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary: ciSummary }, budgets, 'ci').pass, true);
  assert.equal(checkSoakLedger({ durationMs: 3_600_000, summary }).pass, true);
  for (const metric of interactiveMetrics) {
    const over = {
      durationMs: 60_000,
      summary: { ...summary, [metric]: { max: budgets.nightly.ledger.absolute[metric] + 1, drift: 0 } },
    };
    const result = checkPerfBudgets('ledger', over, budgets, 'nightly');
    assert.equal(result.pass, false, metric);
    assert.equal(
      result.failures.some((failure) => failure.metric === metric && failure.kind === 'absolute'),
      true,
      metric,
    );
  }
});

test('live run metrics have absolute ceilings in ci, nightly and soak and reject over-limit samples', () => {
  const liveRunMetrics = {
    'server.liveRuns': 4,
    'server.liveRunItems': 10000,
    'server.liveRunBytes': 67108864,
  };
  for (const [metric, ceiling] of Object.entries(liveRunMetrics)) {
    for (const mode of ['ci', 'nightly', 'soak'] as const) {
      const absolute = budgets[mode].ledger.absolute;
      assert.equal(typeof absolute[metric], 'number', `${mode} absolute ${metric} must be defined`);
      assert.equal(absolute[metric], ceiling, `${mode} ${metric}`);
    }
    assert.equal(typeof budgets.ci.ledger.relative?.[metric], 'undefined', `${metric} is not in CI relative`);
  }
  const atCeiling = Object.fromEntries(
    Object.keys(liveRunMetrics).map((metric) => [metric, { max: budgets.ci.ledger.absolute[metric], drift: 0 }]),
  );
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const report = { durationMs: 3_600_000, summary: atCeiling };
    const result = mode === 'soak' ? checkSoakLedger(report) : checkPerfBudgets('ledger', report, budgets, mode);
    assert.equal(result.pass, true, `${mode} at ceiling`);
  }
  for (const [metric, ceiling] of Object.entries(liveRunMetrics)) {
    const over = {
      durationMs: 3_600_000,
      summary: { ...atCeiling, [metric]: { max: ceiling + 1, drift: 0 } },
    };
    for (const mode of ['ci', 'nightly', 'soak'] as const) {
      const result = mode === 'soak' ? checkSoakLedger(over) : checkPerfBudgets('ledger', over, budgets, mode);
      assert.equal(result.pass, false, `${mode} must reject over-limit ${metric}`);
      assert.equal(
        result.failures.some((failure) => failure.metric === metric && failure.kind === 'absolute'),
        true,
        `${mode} ${metric}`,
      );
    }
  }
});

test('W3 scheduling, write, cache and terminal metrics use absolute ceilings instead of CI relative', () => {
  const w3Metrics = [
    'server.terminalManagerRingLimitPerTerminal',
    'server.terminalManagerRingBytes',
    'server.terminalOutboundHighWaterBytes',
    'server.terminalOutboundLowWaterBytes',
    'server.terminalOutboundHardLimitBytes',
    'server.terminalOutboundQueuedBytes',
    'server.terminalOutboundMaxQueuedBytes',
    'server.terminalPausedTerminals',
    'server.terminalHardDisconnects',
    'server.terminalManagerPaused',
    'server.workerIndexConfiguredWorkers',
    'server.workerCostConfiguredWorkers',
    'server.workerIndexActive',
    'server.workerCostActive',
    'server.workerIndexQueued',
    'server.workerCostQueued',
    'server.workerIndexMaxQueue',
    'server.workerCostMaxQueue',
    'server.appStateQueued',
    'server.costQueryMaxMs',
    'server.costQueryMaxWindowRows',
    'server.sessionSearchMaxMs',
    'server.fileSearchEntries',
    'server.fileSearchBytes',
    'server.gitCacheEntries',
    'server.gitCacheBytes',
    'server.extensionCacheEntries',
    'server.extensionCacheBytes',
    'server.extensionCacheMaxEntries',
    'server.extensionCacheMaxBytes',
    'server.fileSearchRunnerActive',
    'server.fileSearchRunnerQueued',
    'server.fileSearchRunnerMaxQueue',
    'server.gitRunnerActive',
    'server.gitRunnerQueued',
    'server.gitRunnerMaxQueue',
    'server.diskCostsReaderCacheKib',
    'server.diskCostsWriterCacheKib',
    'server.diskCostsMmapBytes',
  ];
  for (const metric of w3Metrics) {
    for (const mode of ['ci', 'nightly', 'soak'] as const) {
      assert.equal(typeof budgets[mode].ledger.absolute[metric], 'number', `${mode} absolute ${metric}`);
    }
    assert.equal(typeof budgets.ci.ledger.relative?.[metric], 'undefined', `${metric} is not in CI relative`);
  }
  const atCeiling = Object.fromEntries(
    w3Metrics.map((metric) => [metric, { max: budgets.ci.ledger.absolute[metric], drift: 0 }]),
  );
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const summary = Object.fromEntries(
      w3Metrics.map((metric) => [metric, { max: budgets[mode].ledger.absolute[metric], drift: 0 }]),
    );
    const report = { durationMs: 60_000, summary };
    const result = mode === 'soak' ? checkSoakLedger(report) : checkPerfBudgets('ledger', report, budgets, mode);
    assert.equal(result.pass, true, mode);
  }
  for (const metric of [
    'server.terminalManagerRingLimitPerTerminal',
    'server.terminalOutboundHardLimitBytes',
    'server.terminalHardDisconnects',
    'server.workerIndexMaxQueue',
    'server.costQueryMaxWindowRows',
    'server.fileSearchBytes',
    'server.gitCacheBytes',
    'server.extensionCacheBytes',
    'server.diskCostsMmapBytes',
  ]) {
    for (const mode of ['ci', 'nightly', 'soak'] as const) {
      const over = {
        durationMs: 60_000,
        summary: { ...atCeiling, [metric]: { max: budgets[mode].ledger.absolute[metric] + 1, drift: 0 } },
      };
      const result = mode === 'soak' ? checkSoakLedger(over) : checkPerfBudgets('ledger', over, budgets, mode);
      assert.equal(result.pass, false, `${mode} must reject ${metric}`);
      assert.equal(
        result.failures.some((failure) => failure.metric === metric && failure.kind === 'absolute'),
        true,
        `${mode} ${metric}`,
      );
    }
  }
});

test('nightly absolute and soak drift ceilings are enforced', () => {
  const nightly = {
    durationMs: 60_000,
    summary: {
      'server.rssBytes': { max: budgets.nightly.ledger.absolute['server.rssBytes'] + 1, drift: 0 },
    },
  };
  const failed = checkPerfBudgets('ledger', nightly, budgets, 'nightly');
  assert.equal(failed.failures[0]?.metric, 'server.rssBytes');

  const soak = {
    durationMs: 3_600_000,
    summary: {
      'client.heapUsedBytes': {
        max: 1,
        drift: 3 * 1024 * 1024,
        trend: steadyTrend(3 * 1024 * 1024),
      },
    },
  };
  const soakResult = checkSoakLedger(soak);
  assert.equal(soakResult.pass, false);
  assert.equal(soakResult.failures[0]?.kind, 'drift');
  assert.equal(soakResult.failures[0]?.metric, 'client.heapUsedBytes#drift/h');

  const shrinking = {
    durationMs: 3_600_000,
    summary: {
      'client.heapUsedBytes': {
        max: 1,
        drift: -3 * 1024 * 1024,
        trend: steadyTrend(-3 * 1024 * 1024),
      },
    },
  };
  assert.equal(checkSoakLedger(shrinking).pass, true);
});

test('renderer report values expose stale generations, heap and listener drift', () => {
  const report = {
    durationMs: 10_000,
    samples: [
      {
        snapshots: { alive: 3, staleAliveByKind: { context: 0, sessions: 0, detail: 1 } },
        heap: { usedBytes: 10 },
        domNodes: 100,
        listeners: { active: 10 },
        timers: { timeouts: 1, intervals: 2, animationFrames: 0 },
        longTasks: { count: 0 },
      },
      {
        snapshots: { alive: 5, staleAliveByKind: { context: 1, sessions: 2, detail: 3 } },
        heap: { usedBytes: 30 },
        domNodes: 120,
        listeners: { active: 12 },
        timers: { timeouts: 2, intervals: 2, animationFrames: 0 },
        longTasks: { count: 1 },
      },
    ],
  };
  const values = perfReportValues('renderer', report);
  assert.equal(values.staleContextsMax, 1);
  assert.equal(values.staleSessionsMax, 2);
  assert.equal(values.staleDetailsMax, 3);
  assert.equal(values.heapDriftBytes, 20);
  assert.equal(values.listenersDrift, 2);
  assert.equal(values['staleSessionsMax#drift'], 2);
});

test('SQLite store metrics have absolute ceilings instead of CI relative', () => {
  const storeMetrics = [
    'server.readModelStoreBytes',
    'server.readModelStoreWalBytes',
    'server.readModelStoreShmBytes',
    'server.readModelStoreCacheBytes',
    'server.readModelStoreMmapBytes',
    'server.readModelStoreQueuedSessions',
    'server.readModelStoreQueuedIgnored',
    'server.readModelStoreQueuedPaths',
    'server.readModelStoreQueuedTouch',
    'server.readModelStorePersistRunning',
    'server.readModelStoreLoading',
    'server.readModelStoreFallback',
    'server.readModelWriteBytesPerHour',
    'server.readModelStoreWriteBytesPerHour',
    'server.readModelStoreWritesPerHour',
  ];
  for (const metric of storeMetrics) {
    assert.equal(typeof budgets.ci.ledger.absolute[metric], 'number', `ci absolute ${metric}`);
    assert.equal(typeof budgets.nightly.ledger.absolute[metric], 'number', `nightly absolute ${metric}`);
    assert.equal(typeof budgets.ci.ledger.relative?.[metric], 'undefined', `${metric} is not in CI relative`);
  }
  const atCeiling = Object.fromEntries(
    storeMetrics.map((metric) => [metric, { max: budgets.nightly.ledger.absolute[metric], drift: 0 }]),
  );
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary: atCeiling }, budgets, 'nightly').pass, true);
  // CI relative does not list these metrics, so the CI absolute ceilings enforce them.
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary: atCeiling }, budgets, 'ci').pass, true);

  for (const metric of [
    'server.readModelStoreBytes',
    'server.readModelStoreWalBytes',
    'server.readModelStoreFallback',
    'server.readModelStoreLoading',
    'server.readModelWriteBytesPerHour',
    'server.readModelStoreWriteBytesPerHour',
    'server.readModelStoreWritesPerHour',
  ]) {
    const over = {
      durationMs: 60_000,
      summary: {
        ...atCeiling,
        [metric]: { max: budgets.nightly.ledger.absolute[metric] + 1, drift: 0 },
      },
    };
    for (const mode of ['ci', 'nightly'] as const) {
      const result = checkPerfBudgets('ledger', over, budgets, mode);
      assert.equal(result.pass, false, `${mode} ${metric}`);
      assert.equal(
        result.failures.some((failure) => failure.metric === metric && failure.kind === 'absolute'),
        true,
        `${mode} ${metric}`,
      );
    }
  }
});

test('renderer CI relative budgets catch stale-detail growth', () => {
  const passing = {
    durationMs: 10_000,
    samples: [
      {
        snapshots: { alive: 3, staleAliveByKind: { context: 0, sessions: 0, detail: 0 } },
        heap: { usedBytes: 1 },
        domNodes: 10,
        listeners: { active: 1 },
        timers: {},
        longTasks: {},
      },
    ],
  };
  assert.equal(checkPerfBudgets('renderer', passing, budgets, 'ci').failures.length, 0);
  const stale = {
    durationMs: 10_000,
    samples: [
      {
        snapshots: { alive: 3, staleAliveByKind: { context: 0, sessions: 0, detail: 100 } },
        heap: { usedBytes: 1 },
        domNodes: 10,
        listeners: { active: 1 },
        timers: {},
        longTasks: {},
      },
    ],
  };
  const result = checkPerfBudgets('renderer', stale, budgets, 'ci');
  assert.equal(result.pass, false);
  assert.ok(result.failures.some((failure) => failure.metric === 'staleDetailsMax'));
});

test('interactive compact entries budget covers the legal maximum across all workers and rejects over-limit samples', () => {
  const legalMax = INTERACTIVE_WORKER_TRANSCRIPT_ENTRIES * MAX_INTERACTIVE_WORKERS;
  assert.equal(MAX_INTERACTIVE_COMPACT_ENTRIES, legalMax);
  assert.equal(legalMax, 8 * 4);
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const absolute = budgets[mode].ledger.absolute;
    assert.equal(typeof absolute['server.interactiveWorkersCompactEntries'], 'number', mode);
    assert.equal(absolute['server.interactiveWorkersCompactEntries'], legalMax, mode);
  }
  const summary = {
    'server.interactiveWorkersCompactEntries': { max: legalMax, drift: 0 },
  };
  const over = {
    'server.interactiveWorkersCompactEntries': { max: legalMax + 1, drift: 0 },
  };
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const base = { durationMs: 3_600_000, summary };
    const overReport = { durationMs: 3_600_000, summary: over };
    const baseResult = mode === 'soak' ? checkSoakLedger(base) : checkPerfBudgets('ledger', base, budgets, mode);
    assert.equal(baseResult.pass, true, `${mode} legal maximum`);
    const result =
      mode === 'soak' ? checkSoakLedger(overReport) : checkPerfBudgets('ledger', overReport, budgets, mode);
    assert.equal(result.pass, false, `${mode} over limit`);
    assert.equal(
      result.failures.some(
        (failure) => failure.metric === 'server.interactiveWorkersCompactEntries' && failure.kind === 'absolute',
      ),
      true,
      `${mode} rejects over-limit compact entries`,
    );
  }
});

test('interactive queue budget covers the legal maximum and rejects over-limit samples', () => {
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const absolute = budgets[mode].ledger.absolute;
    assert.equal(typeof absolute['server.interactiveWorkersMaxQueued'], 'number', mode);
    assert.equal(absolute['server.interactiveWorkersMaxQueued'], 64 * 4, mode);
    assert.ok(absolute['server.interactiveWorkersQueued'] >= absolute['server.interactiveWorkersMaxQueued'], mode);
    assert.equal(typeof absolute['server.interactiveWorkersCacheBytes'], 'number', mode);
    assert.equal(typeof absolute['server.interactiveWorkersPeakHeapBytes'], 'number', mode);
  }
  const summary = {
    'server.interactiveWorkersQueued': { max: 256, drift: 0 },
    'server.interactiveWorkersMaxQueued': { max: 256, drift: 0 },
  };
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary }, budgets, 'nightly').pass, true);
  const over = {
    'server.interactiveWorkersQueued': { max: 257, drift: 0 },
    'server.interactiveWorkersMaxQueued': { max: 257, drift: 0 },
  };
  const result = checkPerfBudgets('ledger', { durationMs: 60_000, summary: over }, budgets, 'nightly');
  assert.equal(result.pass, false);
  assert.deepEqual(result.failures.map((failure) => failure.metric).sort(), [
    'server.interactiveWorkersMaxQueued',
    'server.interactiveWorkersQueued',
  ]);
});

test('W4 outbound queue, resync and run spool metrics have absolute ceilings instead of CI relative', () => {
  const w4Metrics = [
    'server.wsOutboundQueuedBytes',
    'server.wsOutboundQueuedFrames',
    'server.wsOutboundMaxQueuedBytes',
    'server.wsOutboundMaxQueuedFrames',
    'server.wsOutboundCoalescedFrames',
    'server.wsResyncActive',
    'server.runSpoolRuns',
    'server.runSpoolBytes',
    'server.runSpoolPendingBytes',
    'server.runSpoolGlobalBytes',
    'server.runSpoolCompactions',
    'server.runSpoolHardTerminations',
    'server.runSpoolWriteFailures',
    'server.runSpoolResyncActive',
  ];
  for (const metric of w4Metrics) {
    for (const mode of ['ci', 'nightly', 'soak'] as const) {
      assert.equal(typeof budgets[mode].ledger.absolute[metric], 'number', `${mode} absolute ${metric}`);
    }
    assert.equal(typeof budgets.ci.ledger.relative?.[metric], 'undefined', `${metric} is not in CI relative`);
  }
  const summary = Object.fromEntries(
    w4Metrics.map((metric) => [metric, { max: budgets.ci.ledger.absolute[metric], drift: 0 }]),
  );
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary }, budgets, 'ci').pass, true);
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary }, budgets, 'nightly').pass, true);
  assert.equal(checkSoakLedger({ durationMs: 3_600_000, summary }).pass, true);
  // Missing metrics are skipped, not treated as zero failures.
  assert.equal(checkPerfBudgets('ledger', { durationMs: 60_000, summary: {} }, budgets, 'ci').pass, true);
  for (const metric of w4Metrics) {
    for (const mode of ['ci', 'nightly', 'soak'] as const) {
      const ceiling = budgets[mode].ledger.absolute[metric];
      const over = {
        durationMs: mode === 'soak' ? 3_600_000 : 60_000,
        summary: { [metric]: { max: ceiling + 1, drift: 0 } },
      };
      const result = mode === 'soak' ? checkSoakLedger(over) : checkPerfBudgets('ledger', over, budgets, mode);
      assert.equal(result.pass, false, `${mode} over limit ${metric}`);
      assert.equal(
        result.failures.some((failure) => failure.metric === metric && failure.kind === 'absolute'),
        true,
        `${mode} ${metric}`,
      );
    }
  }
});

test('W5/W6 desktop, startup, mobile and multi-window budgets pass at ceiling and fail over it in all tiers', () => {
  const kinds = ['desktop', 'desktopStartup', 'mobile', 'multiWindow'] as const;
  for (const kind of kinds) {
    for (const mode of ['ci', 'nightly', 'soak'] as const) {
      const absolute = budgets[mode][kind]?.absolute;
      assert.ok(absolute && Object.keys(absolute).length > 0, `${mode}.${kind}.absolute`);
      const summary = Object.fromEntries(
        Object.keys(absolute).map((metric) => [metric, { max: absolute[metric], drift: 0 }]),
      );
      assert.equal(
        checkPerfBudgets(kind, { durationMs: 3_600_000, summary }, budgets, mode).pass,
        true,
        `${mode}.${kind} at ceiling`,
      );
      for (const [metric, ceilingValue] of Object.entries(absolute)) {
        const ceiling = Number(ceilingValue);
        const over = {
          durationMs: 3_600_000,
          summary: { ...summary, [metric]: { max: ceiling + 1, drift: 0 } },
        };
        const result = checkPerfBudgets(kind, over, budgets, mode);
        assert.equal(result.pass, false, `${mode}.${kind} over limit ${metric}`);
        assert.equal(
          result.failures.some((failure) => failure.metric === metric && failure.kind === 'absolute'),
          true,
          `${mode}.${kind} ${metric}`,
        );
      }
    }
  }
  // Desktop working-set drift is only configured for nightly/soak.
  const driftOver = {
    durationMs: 3_600_000,
    summary: { 'desktop.rendererWorkingSetMaxMb': { max: 1600, drift: 200 } },
  };
  const soakResult = checkPerfBudgets('desktop', driftOver, budgets, 'soak');
  assert.equal(soakResult.pass, false);
  assert.ok(soakResult.failures.some((failure) => failure.metric === 'desktop.rendererWorkingSetMaxMb#drift/h'));
  assert.equal(checkPerfBudgets('desktop', driftOver, budgets, 'ci').pass, true);
});

test('W5 ledger metrics for stale contexts, broadcast fanout and changes coalescing use absolute ceilings instead of CI relative', () => {
  const w5Metrics = [
    'client.staleContexts',
    'server.wsBroadcasts',
    'server.wsBroadcastFrames',
    'server.wsBroadcastBytes',
    'server.sessionsChangesBuilds',
    'server.sessionsChangesProjectsCalls',
    'server.sessionsChangesInFlight',
    'server.sessionsChangesMaxInFlight',
  ];
  for (const metric of w5Metrics) {
    for (const mode of ['ci', 'nightly', 'soak'] as const) {
      assert.equal(typeof budgets[mode].ledger.absolute[metric], 'number', `${mode} absolute ${metric}`);
    }
    assert.equal(typeof budgets.ci.ledger.relative?.[metric], 'undefined', `${metric} is not in CI relative`);
  }
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const summary = Object.fromEntries(
      w5Metrics.map((metric) => [metric, { max: budgets[mode].ledger.absolute[metric], drift: 0 }]),
    );
    const base = { durationMs: 3_600_000, summary };
    const baseResult = mode === 'soak' ? checkSoakLedger(base) : checkPerfBudgets('ledger', base, budgets, mode);
    assert.equal(baseResult.pass, true, `${mode} at ceiling`);
    for (const metric of w5Metrics) {
      const over = {
        durationMs: 3_600_000,
        summary: { ...summary, [metric]: { max: budgets[mode].ledger.absolute[metric] + 1, drift: 0 } },
      };
      const result = mode === 'soak' ? checkSoakLedger(over) : checkPerfBudgets('ledger', over, budgets, mode);
      assert.equal(result.pass, false, `${mode} over limit ${metric}`);
      assert.ok(result.failures.some((failure) => failure.metric === metric && failure.kind === 'absolute'));
    }
  }
  assert.equal(budgets.soak.ledger.driftPerHour['client.staleContexts'], 0);
});

test('soak drift tracks in-process allocation ceilings instead of RSS and keeps RSS absolute', () => {
  const drift = budgets.soak.ledger.driftPerHour as Record<string, number>;
  const tracked = [
    'client.heapTotalBytes',
    'server.heapTotalBytes',
    'server.externalBytes',
    'server.workerIndexPeakHeapBytes',
    'server.interactiveWorkersPeakHeapBytes',
  ];
  for (const metric of tracked) {
    assert.equal(drift[metric], 16777216, `${metric} drift ceiling`);
  }
  assert.equal('server.rssBytes' in drift, false);
  assert.equal('client.rssBytes' in drift, false);
  // Existing thresholds stay unchanged.
  assert.equal(drift['client.heapUsedBytes'], 2097152);
  assert.equal(drift['server.heapUsedBytes'], 8388608);
  assert.equal(budgets.soak.ledger.absolute['server.rssBytes'], 1610612736);
  assert.equal(budgets.soak.ledger.absolute['client.rssBytes'], 536870912);

  // RSS drift above the old 16 MiB/h ceiling is diagnostic only and still passes.
  const rssOnly = checkSoakLedger({
    durationMs: 8 * 3_600_000,
    summary: {
      'server.rssBytes': {
        max: budgets.soak.ledger.absolute['server.rssBytes'] - 1,
        drift: 30 * 1024 * 1024,
        trend: steadyTrend(30 * 1024 * 1024),
      },
      'client.rssBytes': {
        max: 1,
        drift: 20 * 1024 * 1024,
        trend: steadyTrend(20 * 1024 * 1024),
      },
    },
  });
  assert.equal(rssOnly.pass, true);
  // RSS absolute ceilings still fail.
  const rssAbsolute = checkSoakLedger({
    durationMs: 8 * 3_600_000,
    summary: {
      'server.rssBytes': {
        max: budgets.soak.ledger.absolute['server.rssBytes'] + 1,
        drift: 0,
        trend: steadyTrend(0),
      },
    },
  });
  assert.equal(rssAbsolute.pass, false);
  assert.ok(
    rssAbsolute.failures.some((failure) => failure.metric === 'server.rssBytes' && failure.kind === 'absolute'),
  );

  for (const metric of tracked) {
    const result = checkSoakLedger({
      durationMs: 8 * 3_600_000,
      summary: {
        [metric]: { max: 1, drift: 17 * 1024 * 1024, trend: steadyTrend(17 * 1024 * 1024) },
      },
    });
    assert.equal(result.pass, false, metric);
    assert.ok(
      result.failures.some((failure) => failure.metric === `${metric}#drift/h` && failure.kind === 'drift'),
      metric,
    );
  }

  // Missing steady trends stay fail-closed for the new tracked keys.
  const missingTrend = checkPerfBudgets(
    'ledger',
    {
      durationMs: 8 * 3_600_000,
      soak: { driftChecked: true },
      summary: { 'server.externalBytes': { max: 1, drift: 17 * 1024 * 1024 } },
    },
    budgets,
    'soak',
  );
  assert.equal(missingTrend.pass, false);
  assert.ok(
    missingTrend.failures.some(
      (failure) => failure.metric === 'server.externalBytes#drift/h' && failure.reason === 'missingSteadyTrend',
    ),
  );
});

test('soak absolute ceilings cover the tracked drift metrics with the existing nightly values', () => {
  const expected: Record<string, number> = {
    'client.heapTotalBytes': 134217728,
    'server.heapTotalBytes': 536870912,
    'server.externalBytes': 268435456,
    'server.workerIndexPeakHeapBytes': 268435456,
    'server.interactiveWorkersPeakHeapBytes': 268435456,
  };
  for (const [metric, ceiling] of Object.entries(expected)) {
    assert.equal(budgets.soak.ledger.absolute[metric], ceiling, `${metric} soak absolute`);
    assert.equal(budgets.nightly.ledger.absolute[metric], ceiling, `${metric} matches nightly`);
    const atCeiling = checkSoakLedger({
      durationMs: 3_600_000,
      summary: { [metric]: { max: ceiling, drift: 0, trend: steadyTrend() } },
    });
    assert.equal(atCeiling.pass, true, `${metric} at ceiling`);
    const over = checkSoakLedger({
      durationMs: 3_600_000,
      summary: { [metric]: { max: ceiling + 1, drift: 0, trend: steadyTrend() } },
    });
    assert.equal(over.pass, false, `${metric} over ceiling`);
    assert.ok(
      over.failures.some((failure) => failure.metric === metric && failure.kind === 'absolute'),
      metric,
    );
  }
});

test('soak event-loop absolute ceilings use sustainedMax while ci and nightly keep raw max', () => {
  assert.deepEqual(budgets.soak.ledger.sustainedAbsolute, ['server.eventLoopP99Ms', 'server.eventLoopMaxMs']);
  const passing = checkSoakLedger({
    durationMs: 8 * 3_600_000,
    summary: {
      'server.eventLoopP99Ms': { max: 161.61, sustainedMax: 24.77, drift: 0 },
      'server.eventLoopMaxMs': { max: 583.53, sustainedMax: 94.83, drift: 0 },
    },
  });
  assert.equal(passing.pass, true);
  const p99Checked = passing.checked.find((entry) => entry.metric === 'server.eventLoopP99Ms');
  assert.equal(p99Checked?.actual, 24.77);
  assert.equal(p99Checked?.rawMax, 161.61);
  assert.equal(p99Checked?.sustainedWindowSamples, 3);

  const atBoundary = checkSoakLedger({
    durationMs: 8 * 3_600_000,
    summary: {
      'server.eventLoopP99Ms': { max: 100, sustainedMax: 100, drift: 0 },
      'server.eventLoopMaxMs': { max: 250, sustainedMax: 250, drift: 0 },
    },
  });
  assert.equal(atBoundary.pass, true);

  const failed = checkSoakLedger({
    durationMs: 8 * 3_600_000,
    summary: {
      'server.eventLoopP99Ms': { max: 150, sustainedMax: 150, drift: 0 },
      'server.eventLoopMaxMs': { max: 94.83, sustainedMax: 94.83, drift: 0 },
    },
  });
  assert.equal(failed.pass, false);
  const p99Failure = failed.failures.find((failure) => failure.metric === 'server.eventLoopP99Ms');
  assert.equal(p99Failure?.kind, 'absolute');
  assert.equal(p99Failure?.actual, 150);
  assert.equal(p99Failure?.allowed, 100);
  assert.equal(p99Failure?.rawMax, 150);

  const rawOver = {
    durationMs: 60_000,
    summary: {
      'server.eventLoopP99Ms': { max: 101, sustainedMax: 24.77, drift: 0, trend: steadyTrend() },
      'server.eventLoopMaxMs': { max: 251, sustainedMax: 20, drift: 0, trend: steadyTrend() },
    },
  };
  const nightly = checkPerfBudgets('ledger', rawOver, budgets, 'nightly');
  assert.ok(
    nightly.failures.some((failure) => failure.metric === 'server.eventLoopP99Ms' && failure.kind === 'absolute'),
  );
  assert.ok(
    nightly.failures.some((failure) => failure.metric === 'server.eventLoopMaxMs' && failure.kind === 'absolute'),
  );
  const ci = checkPerfBudgets(
    'ledger',
    {
      durationMs: 60_000,
      summary: {
        'server.eventLoopP99Ms': {
          max: budgets.baseline.ledger['server.eventLoopP99Ms'] * 2 + 1,
          sustainedMax: 1,
          drift: 0,
        },
      },
    },
    budgets,
    'ci',
  );
  assert.ok(ci.failures.some((failure) => failure.metric === 'server.eventLoopP99Ms' && failure.kind === 'relative'));
});

test('soak sustainedAbsolute fails closed on missing sustainedMax but keeps partial-summary compatibility', () => {
  const rawPresent = checkSoakLedger({
    durationMs: 8 * 3_600_000,
    summary: { 'server.eventLoopP99Ms': { max: 50, drift: 0 } },
  });
  assert.equal(rawPresent.pass, false);
  const failure = rawPresent.failures.find((entry) => entry.metric === 'server.eventLoopP99Ms');
  assert.equal(failure?.kind, 'absolute');
  assert.equal(failure?.reason, 'missingSustainedMax');
  assert.equal(failure?.actual, null);
  assert.equal(failure?.rawMax, 50);
  assert.equal(failure?.sustainedWindowSamples, 3);
  assert.ok(
    rawPresent.missing.some(
      (entry) => entry.metric === 'server.eventLoopP99Ms' && entry.reason === 'missingSustainedMax',
    ),
  );

  const nonFinite = checkSoakLedger({
    durationMs: 8 * 3_600_000,
    summary: {
      'server.eventLoopP99Ms': { max: 50, sustainedMax: null, drift: 0 },
      'server.eventLoopMaxMs': { max: 260, sustainedMax: Number.NaN, drift: 0 },
    },
  });
  assert.equal(nonFinite.pass, false);
  assert.ok(
    nonFinite.failures.some(
      (entry) =>
        entry.metric === 'server.eventLoopP99Ms' && entry.kind === 'absolute' && entry.reason === 'missingSustainedMax',
    ),
  );
  assert.ok(
    nonFinite.failures.some(
      (entry) =>
        entry.metric === 'server.eventLoopMaxMs' && entry.kind === 'absolute' && entry.reason === 'missingSustainedMax',
    ),
  );

  // Partial fixtures whose summary omits the metric entirely only record missingValue.
  const partial = checkSoakLedger({ durationMs: 8 * 3_600_000, summary: {} });
  assert.equal(partial.pass, true);
  assert.ok(
    partial.missing.some((entry) => entry.metric === 'server.eventLoopP99Ms' && entry.reason === 'missingValue'),
  );
  assert.equal(
    partial.failures.some((entry) => entry.metric === 'server.eventLoopP99Ms'),
    false,
  );
});

test('real soak event-loop replay passes the soak gate and exposes sustainedMax', () => {
  const expected = {
    new: { p99: 24.77, max: 94.83, rawP99: 161.61, rawMax: 583.53 },
    old: { p99: 23.13, max: 61.83, rawP99: 86.57, rawMax: 180.22 },
  } as const;
  for (const [name, run] of Object.entries(replay.runs) as Array<[keyof typeof expected, any]>) {
    const samples = run.eventLoop.p99.map((p99: number, index: number) => ({
      at: new Date(run.startAtMs + index * 10_000).toISOString(),
      p99,
      max: run.eventLoop.max[index],
    }));
    const summary = summarizeLedgerSamples(
      samples,
      {
        'server.eventLoopP99Ms': (sample: { p99?: number }) => sample.p99 ?? null,
        'server.eventLoopMaxMs': (sample: { max?: number }) => sample.max ?? null,
      },
      {},
    );
    const p99 = summary['server.eventLoopP99Ms'];
    const max = summary['server.eventLoopMaxMs'];
    assert.ok(Math.abs((p99.sustainedMax ?? -1) - expected[name].p99) < 0.01, `${name} p99 sustainedMax`);
    assert.ok(Math.abs((max.sustainedMax ?? -1) - expected[name].max) < 0.01, `${name} max sustainedMax`);
    assert.equal(p99.max, expected[name].rawP99);
    assert.equal(max.max, expected[name].rawMax);

    const values = perfReportValues('ledger', { summary });
    assert.equal(values['server.eventLoopP99Ms#sustainedMax'], p99.sustainedMax);
    assert.equal(values['server.eventLoopMaxMs#sustainedMax'], max.sustainedMax);

    const result = checkSoakLedger({ durationMs: 8 * 3_600_000, summary });
    assert.equal(result.pass, true, name);
    const checkedP99 = result.checked.find((entry) => entry.metric === 'server.eventLoopP99Ms');
    assert.equal(checkedP99?.actual, p99.sustainedMax);
    assert.equal(checkedP99?.rawMax, expected[name].rawP99);
    const checkedMax = result.checked.find((entry) => entry.metric === 'server.eventLoopMaxMs');
    assert.equal(checkedMax?.actual, max.sustainedMax);
    assert.equal(checkedMax?.rawMax, expected[name].rawMax);
  }
  assert.equal(perfReportValues('ledger', { summary: { m: { max: 1, drift: 0 } } })['m#sustainedMax'], undefined);
});

test('missing metrics and baselines are reported explicitly instead of silently treated as zero', () => {
  const result = checkPerfBudgets('ledger', { durationMs: 3_600_000, summary: {} }, budgets, 'ci');
  assert.equal(result.pass, true);
  assert.ok(
    result.missing.some(
      (entry: { metric: string; reason: string }) =>
        entry.metric === 'client.heapUsedBytes' && entry.reason === 'missingValue',
    ),
  );
  assert.ok(
    result.missing.some(
      (entry: { metric: string; reason: string }) =>
        entry.metric === 'client.staleContexts' && entry.reason === 'missingValue',
    ),
  );
  const partial = checkPerfBudgets(
    'ledger',
    {
      durationMs: 3_600_000,
      summary: { 'server.cacheTranscriptBytes': { max: 1, drift: 0 } },
    },
    budgets,
    'ci',
  );
  assert.equal(partial.pass, true);
  assert.ok(
    partial.missing.some(
      (entry: { metric: string; reason: string }) =>
        entry.metric === 'server.cacheTranscriptBytes' && entry.reason === 'missingOrZeroBaseline',
    ),
  );
  assert.equal(
    partial.checked.some((entry: { metric: string }) => entry.metric === 'server.cacheTranscriptBytes'),
    false,
  );
  const absoluteOnly = checkPerfBudgets(
    'ledger',
    { durationMs: 3_600_000, summary: { 'client.staleContexts': { max: 0, drift: 0 } } },
    budgets,
    'ci',
  );
  assert.equal(absoluteOnly.pass, true);
  assert.ok(absoluteOnly.checked.some((entry: { metric: string }) => entry.metric === 'client.staleContexts'));
});

test('workload protocol aggregates timing by min, RSS/disk by median, throughput and anomalies by max', () => {
  const trials = [
    {
      'workload.detailFirstMs': 40,
      'workload.exportMBps': 30,
      'workload.readyRssBytes': 700,
      'workload.loadRssBytes': 600,
      'workload.idleRssBytes': 300,
      'workload.stateBytes': 900,
      'workload.exportBytes': 100,
      'workload.workerTimeouts': 0,
      'workload.workerRestarts': 0,
    },
    {
      'workload.detailFirstMs': 12,
      'workload.exportMBps': 55,
      'workload.readyRssBytes': 500,
      'workload.loadRssBytes': 520,
      'workload.idleRssBytes': 360,
      'workload.stateBytes': 700,
      'workload.exportBytes': 100,
      'workload.workerTimeouts': 1,
      'workload.workerRestarts': 0,
    },
    {
      'workload.detailFirstMs': 25,
      'workload.exportMBps': 40,
      'workload.readyRssBytes': 600,
      'workload.loadRssBytes': 560,
      'workload.idleRssBytes': 320,
      'workload.stateBytes': 800,
      'workload.exportBytes': 100,
      'workload.workerTimeouts': 0,
      'workload.workerRestarts': 2,
    },
  ];
  const result = aggregateTrialMetrics(trials);
  assert.equal(result['workload.detailFirstMs'], 12);
  assert.equal(result['workload.exportMBps'], 55);
  assert.equal(result['workload.readyRssBytes'], 600);
  assert.equal(result['workload.loadRssBytes'], 560);
  assert.equal(result['workload.idleRssBytes'], 320);
  assert.equal(result['workload.stateBytes'], 800);
  assert.equal(result['workload.exportBytes'], 100);
  assert.equal(result['workload.workerTimeouts'], 1);
  assert.equal(result['workload.workerRestarts'], 2);
  assert.equal(WORKLOAD_TRIALS, 5);
});

test('workload and export frozen baselines match saved reports and provenance', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  for (const kind of ['workload', 'export'] as const) {
    const source = budgets.baselineSources?.[kind];
    assert.ok(source, `missing baselineSources.${kind}`);
    assert.equal(source.label, kind === 'workload' ? 'main' : 'reference');
    assert.match(source.commit, /^[0-9a-f]{40}$/);
    assert.equal(source.dirty, false);
    assert.equal(source.trials, WORKLOAD_TRIALS);
    const fixtureUrl = new URL(`../perf/perf-baseline-${kind}.json`, import.meta.url);
    const raw = readFileSync(fixtureUrl);
    assert.equal(createHash('sha256').update(raw).digest('hex'), source.sha256);
    assert.equal(validateWorkloadBaseline(budgets, repoRoot, kind).pass, true, kind);
  }
  const tampered = structuredClone(budgets);
  tampered.baselineSources.workload.sha256 = '0'.repeat(64);
  const tamperedCheck = validateWorkloadBaseline(tampered, repoRoot, 'workload');
  assert.equal(tamperedCheck.pass, false);
  assert.ok(tamperedCheck.failures.some((item: string) => item.includes('sha256')));

  const badCommit = structuredClone(budgets);
  badCommit.baselineSources.export.commit = 'deadbeef';
  const badCommitCheck = validateWorkloadBaseline(badCommit, repoRoot, 'export');
  assert.equal(badCommitCheck.pass, false);

  const missing = structuredClone(budgets);
  delete missing.baselineSources.export;
  const missingCheck = validateWorkloadBaseline(missing, repoRoot, 'export');
  assert.equal(missingCheck.pass, false);
  assert.ok(missingCheck.failures.some((item: string) => item.includes('missing baselineSources.export')));
});

test('workload CI relative budgets pass at improved candidate values and reject regressions', () => {
  const candidate: Record<string, number> = {
    ...budgets.baseline.workload,
    'workload.detailDistinctMedianMs': 2.5,
    'workload.detailDistinctMaxMs': 8,
    'workload.detailHotMaxMs': 2.5,
    'workload.workerSpawnMsMax': 105,
    'workload.workerRequestWaitMsMax': 100,
    'workload.workerTimeouts': 0,
    'workload.workerRestarts': 0,
    ...budgets.baseline.export,
    'workload.detailHotMedianMs': 1.6,
    'workload.exportFirstByteMs': 25,
    'workload.exportTotalMs': 35,
    'workload.exportRepeatMs': 8,
    'workload.exportRepeatFirstByteMs': 5,
    'workload.exportRepeatPrepareMs': 2.2,
    'workload.exportMBps': 45,
    'workload.exportRepeatMBps': 200,
  };
  const report = { kind: 'workload', ok: true, metrics: candidate };
  assert.equal(checkPerfBudgets('workload', report, budgets, 'ci').pass, true);
  assert.equal(checkPerfBudgets('export', report, budgets, 'ci').pass, true);
  assert.equal(checkPerfBudgets('workload', report, budgets, 'nightly').pass, true);
  assert.equal(checkPerfBudgets('export', report, budgets, 'nightly').pass, true);
  assert.equal(checkPerfBudgets('workload', report, budgets, 'soak').pass, true);
  assert.equal(checkPerfBudgets('export', report, budgets, 'soak').pass, true);

  const slowRss = {
    ...report,
    metrics: {
      ...candidate,
      'workload.loadRssBytes': budgets.baseline.workload['workload.loadRssBytes'] * 1.5,
    },
  };
  const rssResult = checkPerfBudgets('workload', slowRss, budgets, 'ci');
  assert.equal(rssResult.pass, false);
  assert.ok(rssResult.failures.some((failure: { metric: string }) => failure.metric === 'workload.loadRssBytes'));
  for (const metric of ['workload.readyRssBytes', 'workload.loadRssBytes', 'workload.idleRssBytes'] as const) {
    const regressed = {
      ...report,
      metrics: { ...candidate, [metric]: budgets.baseline.workload[metric] * 1.2 },
    };
    const result = checkPerfBudgets('workload', regressed, budgets, 'ci');
    assert.equal(result.pass, false, metric);
    assert.ok(
      result.failures.some((failure: { metric: string }) => failure.metric === metric),
      metric,
    );
  }
  const knownCold = { ...report, metrics: { ...candidate, 'workload.detailFirstMs': 300 } };
  assert.equal(checkPerfBudgets('workload', knownCold, budgets, 'ci').pass, false);
  const knownRepeat = { ...report, metrics: { ...candidate, 'workload.exportRepeatMs': 467 } };
  assert.equal(checkPerfBudgets('export', knownRepeat, budgets, 'ci').pass, false);
  const slowRepeatPrepare = {
    ...report,
    metrics: {
      ...candidate,
      'workload.exportRepeatPrepareMs': budgets.baseline.export['workload.exportRepeatPrepareMs'] * 4,
    },
  };
  assert.equal(checkPerfBudgets('export', slowRepeatPrepare, budgets, 'ci').pass, false);
  const slowTotal = {
    ...report,
    metrics: { ...candidate, 'workload.exportTotalMs': budgets.baseline.export['workload.exportTotalMs'] * 2 },
  };
  assert.equal(checkPerfBudgets('export', slowTotal, budgets, 'ci').pass, false);

  const slowRepeat = {
    ...report,
    metrics: { ...candidate, 'workload.exportRepeatMs': budgets.baseline.export['workload.exportRepeatMs'] * 2 },
  };
  const repeatResult = checkPerfBudgets('export', slowRepeat, budgets, 'ci');
  assert.equal(repeatResult.pass, false);
  assert.ok(repeatResult.failures.some((failure: { metric: string }) => failure.metric === 'workload.exportRepeatMs'));

  // Repeat export used to be capped at 0.5x the frozen baseline, which left
  // almost no room for runner noise (observed 19-27ms vs 92ms baseline).
  // The 1.0x factor absorbs that jitter while still rejecting a main-like
  // 1.4x path and the pre-fix 5x repeat regression.
  const noisyRepeat = {
    ...report,
    metrics: {
      ...candidate,
      'workload.exportRepeatMs': budgets.baseline.export['workload.exportRepeatMs'] * 0.85,
      // The lower throughput floor is 1.2x; 40 MBps still passes.
      'workload.exportRepeatMBps': 40,
    },
  };
  assert.equal(checkPerfBudgets('export', noisyRepeat, budgets, 'ci').pass, true);
  const mainLikeRepeat = {
    ...report,
    metrics: {
      ...candidate,
      'workload.exportRepeatMs': budgets.baseline.export['workload.exportRepeatMs'] * 1.4,
    },
  };
  assert.equal(checkPerfBudgets('export', mainLikeRepeat, budgets, 'ci').pass, false);
  const slowRepeatThroughput = {
    ...report,
    metrics: { ...candidate, 'workload.exportRepeatMBps': 25 },
  };
  const repeatThroughput = checkPerfBudgets('export', slowRepeatThroughput, budgets, 'ci');
  assert.equal(repeatThroughput.pass, false);
  assert.ok(
    repeatThroughput.failures.some(
      (failure: { metric: string; kind: string }) =>
        failure.metric === 'workload.exportRepeatMBps' && failure.kind === 'relativeMin',
    ),
  );

  const slowFirstByte = {
    ...report,
    metrics: { ...candidate, 'workload.exportFirstByteMs': budgets.baseline.export['workload.exportFirstByteMs'] * 3 },
  };
  assert.equal(checkPerfBudgets('export', slowFirstByte, budgets, 'ci').pass, false);

  const slowCold = {
    ...report,
    metrics: { ...candidate, 'workload.detailFirstMs': 150 },
  };
  const coldResult = checkPerfBudgets('workload', slowCold, budgets, 'ci');
  assert.equal(coldResult.pass, false);
  assert.ok(coldResult.failures.some((failure: { metric: string }) => failure.metric === 'workload.detailFirstMs'));

  // Substitute-session spread is recorded as median and max; the old
  // last-iteration-only metric must not be what the gates require.
  const slowDistinctMax = {
    ...report,
    metrics: { ...candidate, 'workload.detailDistinctMaxMs': 501 },
  };
  const distinctMaxResult = checkPerfBudgets('workload', slowDistinctMax, budgets, 'ci');
  assert.equal(distinctMaxResult.pass, false);
  assert.ok(
    distinctMaxResult.failures.some((failure: { metric: string }) => failure.metric === 'workload.detailDistinctMaxMs'),
  );
  const oldDistinctReport = { ...report, metrics: { ...candidate } };
  delete oldDistinctReport.metrics['workload.detailDistinctMedianMs'];
  oldDistinctReport.metrics['workload.detailDistinctMs'] = 1;
  assert.equal(checkPerfBudgets('workload', oldDistinctReport, budgets, 'ci').pass, false);

  const slowThroughput = {
    ...report,
    metrics: { ...candidate, 'workload.exportMBps': 10, 'workload.exportRepeatMBps': 20 },
  };
  const throughput = checkPerfBudgets('export', slowThroughput, budgets, 'ci');
  assert.equal(throughput.pass, false);
  assert.equal(throughput.failures.filter((failure: { kind: string }) => failure.kind === 'relativeMin').length, 2);

  const missingMetric = { ...report, metrics: { ...candidate } };
  delete missingMetric.metrics['workload.exportTotalMs'];
  const missingResult = checkPerfBudgets('export', missingMetric, budgets, 'ci');
  assert.equal(missingResult.pass, false);
  assert.ok(
    missingResult.failures.some(
      (failure: { metric: string; kind: string }) =>
        failure.metric === 'workload.exportTotalMs' && failure.kind === 'missing',
    ),
  );

  const noBaseline = structuredClone(budgets);
  delete noBaseline.baseline.export['workload.exportRepeatMs'];
  const baselineResult = checkPerfBudgets('export', report, noBaseline, 'ci');
  assert.equal(baselineResult.pass, false);
  assert.ok(
    baselineResult.failures.some(
      (failure: { metric: string; kind: string }) =>
        failure.metric === 'workload.exportRepeatMs' && failure.kind === 'baseline',
    ),
  );
});

test('workload provenance fails closed on dirty trees and bad commits but allows explicit dev override', () => {
  const base = {
    kind: 'workload',
    ok: true,
    protocol: { trials: WORKLOAD_TRIALS },
    provenance: { commit: 'a'.repeat(40), dirty: false },
    server: { label: 'candidate', commit: 'a'.repeat(40), dirty: false },
    environment: {
      node: budgets.environment.node,
      platform: budgets.environment.platform,
    },
  };
  assert.equal(validateWorkloadProvenance(base, budgets).pass, true);
  const dirty = structuredClone(base);
  dirty.provenance.dirty = true;
  dirty.server.dirty = true;
  assert.equal(validateWorkloadProvenance(dirty, budgets).pass, false);
  assert.equal(validateWorkloadProvenance(dirty, budgets, { allowDirty: true }).pass, true);
  const badCommit = structuredClone(base);
  badCommit.provenance.commit = 'not-a-sha';
  assert.equal(validateWorkloadProvenance(badCommit, budgets).pass, false);
  const notOk = { ...base, ok: false };
  assert.equal(validateWorkloadProvenance(notOk, budgets).pass, false);
  const wrongEnv = { ...base, environment: { ...base.environment, node: 'v22.0.0' } };
  assert.equal(validateWorkloadProvenance(wrongEnv, budgets).pass, false);
  const wrongTrials = { ...base, protocol: { trials: 1 } };
  assert.equal(validateWorkloadProvenance(wrongTrials, budgets).pass, false);
  const missingTrials = { ...base, protocol: undefined };
  assert.equal(validateWorkloadProvenance(missingTrials, budgets).pass, false);
});

test('soak ledger reports fail closed on missing header or skipped drift with configured ceilings', () => {
  const minimal = { soak: { ledger: { absolute: {}, driftPerHour: { m: 0 } } } };
  const missingHeader = checkPerfBudgets('ledger', { durationMs: 3_600_000, summary: {} }, budgets, 'soak');
  assert.equal(missingHeader.pass, false);
  assert.ok(
    missingHeader.failures.some(
      (failure) => failure.metric === 'soak.driftChecked' && failure.reason === 'missingOrInvalidSoakHeader',
    ),
  );

  const skipped = checkPerfBudgets(
    'ledger',
    { durationMs: 3_600_000, soak: { driftChecked: false }, summary: {} },
    minimal,
    'soak',
  );
  assert.equal(skipped.pass, false);
  assert.ok(
    skipped.failures.some(
      (failure) => failure.metric === 'soakDriftChecked' && failure.reason === 'soakDriftSkippedWithConfiguredBudgets',
    ),
  );

  // Smoke explicitly clears the configured drift map and skips drift.
  const smokeOk = checkPerfBudgets(
    'ledger',
    { durationMs: 6_000, soak: { driftChecked: false }, summary: {} },
    { soak: { ledger: { absolute: {}, driftPerHour: {} } } },
    'soak',
  );
  assert.equal(smokeOk.pass, true);
});

test('soak missing or partial trends fail closed with the matching drift rule', () => {
  const zeroBudgets = { soak: { ledger: { absolute: {}, driftPerHour: { m: 0 } } } };
  const missingZero = checkPerfBudgets(
    'ledger',
    { durationMs: 3_600_000, soak: { driftChecked: true }, summary: { m: { max: 1, drift: 0 } } },
    zeroBudgets,
    'soak',
  );
  assert.equal(missingZero.pass, false);
  assert.equal(missingZero.failures[0]?.metric, 'm#drift/h');
  assert.equal(missingZero.failures[0]?.reason, 'missingSteadyTrend');
  assert.equal(missingZero.failures[0]?.driftRule, 'sustained-zero');
  assert.ok(missingZero.missing.some((entry) => entry.metric === 'm#drift/h' && entry.reason === 'missingSteadyTrend'));

  const missingPositive = checkPerfBudgets(
    'ledger',
    { durationMs: 3_600_000, soak: { driftChecked: true }, summary: { m: { max: 1, drift: 0 } } },
    { soak: { ledger: { absolute: {}, driftPerHour: { m: 16 } } } },
    'soak',
  );
  assert.equal(missingPositive.failures[0]?.reason, 'missingSteadyTrend');
  assert.equal(missingPositive.failures[0]?.driftRule, 'median-bucket-ols');
});

test('soak drift budgets use sustained rate for zero ceilings and slope for positive ceilings', () => {
  const zero = checkPerfBudgets(
    'ledger',
    {
      durationMs: 3_600_000,
      soak: { driftChecked: true },
      summary: { m: { max: 1, drift: 0, trend: steadyTrend(100, 0) } },
    },
    { soak: { ledger: { absolute: {}, driftPerHour: { m: 0 } } } },
    'soak',
  );
  assert.equal(zero.pass, true);

  const zeroFail = checkPerfBudgets(
    'ledger',
    {
      durationMs: 3_600_000,
      soak: { driftChecked: true },
      summary: { m: { max: 1, drift: 0, trend: steadyTrend(0, 2) } },
    },
    { soak: { ledger: { absolute: {}, driftPerHour: { m: 0 } } } },
    'soak',
  );
  assert.equal(zeroFail.pass, false);
  const zeroEntry = zeroFail.failures.find((failure) => failure.metric === 'm#drift/h');
  assert.equal(zeroEntry?.kind, 'drift');
  assert.equal(zeroEntry?.actual, 2);
  assert.equal(zeroEntry?.rawDriftPerHour, 2);
  assert.equal(zeroEntry?.driftRule, 'sustained-zero');

  const positiveFail = checkPerfBudgets(
    'ledger',
    {
      durationMs: 3_600_000,
      soak: { driftChecked: true },
      summary: { m: { max: 1, drift: 0, trend: steadyTrend(20, 0) } },
    },
    { soak: { ledger: { absolute: {}, driftPerHour: { m: 16 } } } },
    'soak',
  );
  assert.equal(positiveFail.pass, false);
  const positiveEntry = positiveFail.failures.find((failure) => failure.metric === 'm#drift/h');
  assert.equal(positiveEntry?.actual, 20);
  assert.equal(positiveEntry?.rawDriftPerHour, 20);
  assert.equal(positiveEntry?.driftRule, 'median-bucket-ols');

  const negativeSlope = checkPerfBudgets(
    'ledger',
    {
      durationMs: 3_600_000,
      soak: { driftChecked: true },
      summary: { m: { max: 1, drift: 0, trend: steadyTrend(-20, 0) } },
    },
    { soak: { ledger: { absolute: {}, driftPerHour: { m: 16 } } } },
    'soak',
  );
  assert.equal(negativeSlope.pass, true);
  const checked = negativeSlope.checked.find((entry) => entry.metric === 'm#drift/h');
  assert.equal(checked?.actual, 0);
  assert.equal(checked?.rawDriftPerHour, -20);
});

test('non-soak legacy drift budgets still use drift/hours and ignore steady trends', () => {
  const legacy = checkPerfBudgets(
    'desktop',
    {
      durationMs: 3_600_000,
      summary: {
        'desktop.rendererWorkingSetMaxMb': { max: 1600, drift: 200, trend: steadyTrend(0, 0) },
      },
    },
    budgets,
    'nightly',
  );
  assert.equal(legacy.pass, false);
  const failure = legacy.failures.find((item) => item.metric === 'desktop.rendererWorkingSetMaxMb#drift/h');
  assert.equal(failure?.kind, 'drift');
  assert.equal(failure?.driftRule, 'legacy');
  assert.equal(failure?.rawDriftPerHour, 200);

  const trendOnly = checkPerfBudgets(
    'desktop',
    {
      durationMs: 3_600_000,
      summary: {
        'desktop.rendererWorkingSetMaxMb': {
          max: 1600,
          drift: 0,
          trend: steadyTrend(50 * 1024 * 1024, 0),
        },
      },
    },
    budgets,
    'nightly',
  );
  assert.equal(trendOnly.pass, true);
});

test('desktop startup budgets are tightened below the old 2s/2s/10s/15s ceilings', () => {
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const absolute = budgets[mode].desktopStartup.absolute;
    assert.ok(absolute['desktopStartup.skeletonLoadedMs'] <= 1000);
    assert.ok(absolute['desktopStartup.readyToShowMs'] <= 1000);
    assert.ok(absolute['desktopStartup.serverReadyMs'] <= 3000);
    assert.ok(absolute['desktopStartup.windowLoadedMs'] <= 5000);
  }
});

function interactivityReport(metrics: Record<string, number>, overrides: Record<string, any> = {}) {
  return {
    kind: 'interactivity',
    ok: true,
    metrics,
    protocol: {
      trials: INTERACTIVITY_TRIALS,
      probeIntervalMs: INTERACTIVITY_SCENARIO.probeIntervalMs,
      steadyMs: INTERACTIVITY_SCENARIO.steadyMs,
      diagIntervalMs: INTERACTIVITY_SCENARIO.diagIntervalMs,
      corpus: {
        sessions: INTERACTIVITY_SCENARIO.sessions,
        projects: INTERACTIVITY_SCENARIO.projects,
        minMiB: INTERACTIVITY_SCENARIO.minMiB,
        maxMiB: INTERACTIVITY_SCENARIO.maxMiB,
        oversizedMiB: INTERACTIVITY_SCENARIO.oversizedMiB,
      },
      backfill: { staleParserVersion: 0, clearedTailTables: true },
    },
    provenance: { commit: 'b'.repeat(40), dirty: false },
    server: { label: 'candidate', commit: 'b'.repeat(40), dirty: false },
    environment: {
      node: budgets.environment.node,
      platform: budgets.environment.platform,
    },
    ...overrides,
  };
}

test('interactivity budgets are absolute-only, pass at ceiling and fail closed over or missing in all tiers', () => {
  for (const mode of ['ci', 'nightly', 'soak'] as const) {
    const section = budgets[mode].interactivity;
    assert.ok(section?.absolute, `${mode}.interactivity.absolute`);
    assert.equal(section.relative, undefined, `${mode}.interactivity.relative must stay absent`);
    assert.equal(section.relativeMin, undefined, `${mode}.interactivity.relativeMin must stay absent`);
    for (const metric of INTERACTIVITY_REQUIRED_METRICS) {
      assert.equal(typeof section.absolute[metric], 'number', `${mode} absolute ${metric}`);
      assert.ok(section.absolute[metric] >= 0, `${mode} ${metric} is non-negative`);
    }
    const atCeiling = Object.fromEntries(
      INTERACTIVITY_REQUIRED_METRICS.map((metric) => [metric, section.absolute[metric]]),
    );
    const passReport = interactivityReport(atCeiling);
    assert.equal(checkPerfBudgets('interactivity', passReport, budgets, mode).pass, true, `${mode} at ceiling`);
    for (const metric of INTERACTIVITY_REQUIRED_METRICS) {
      const over = interactivityReport({ ...atCeiling, [metric]: section.absolute[metric] + 1 });
      const result = checkPerfBudgets('interactivity', over, budgets, mode);
      assert.equal(result.pass, false, `${mode} over ${metric}`);
      assert.ok(
        result.failures.some((failure: { metric: string; kind: string }) => {
          return failure.metric === metric && failure.kind === 'absolute';
        }),
        `${mode} rejects over-limit ${metric}`,
      );
    }
    const missingMetric = { ...atCeiling };
    delete missingMetric['interactivity.tail.p99Ms'];
    const missingResult = checkPerfBudgets('interactivity', interactivityReport(missingMetric), budgets, mode);
    assert.equal(missingResult.pass, false, `${mode} missing metric`);
    assert.ok(
      missingResult.failures.some(
        (failure: { metric: string; kind: string }) =>
          failure.metric === 'interactivity.tail.p99Ms' && failure.kind === 'missing',
      ),
    );
    const withoutSection = structuredClone(budgets);
    delete withoutSection[mode].interactivity;
    const missingBudget = checkPerfBudgets('interactivity', passReport, withoutSection, mode);
    assert.equal(missingBudget.pass, false, `${mode} missing budget section`);
    assert.ok(
      missingBudget.failures.some(
        (failure: { metric: string; kind: string }) =>
          failure.metric === `budgets.${mode}.interactivity` && failure.kind === 'budget',
      ),
    );
  }
  const notOk = interactivityReport(Object.fromEntries(INTERACTIVITY_REQUIRED_METRICS.map((metric) => [metric, 0])), {
    ok: false,
  });
  assert.equal(checkPerfBudgets('interactivity', notOk, budgets, 'ci').pass, false);
});

test('interactivity report validation rejects reduced scenarios, dirty trees and wrong provenance', () => {
  const metrics = Object.fromEntries(INTERACTIVITY_REQUIRED_METRICS.map((metric) => [metric, 0]));
  const base = interactivityReport(metrics);
  assert.equal(validateInteractivityReport(base, budgets).pass, true);

  const dirty = interactivityReport(metrics, {
    provenance: { commit: 'b'.repeat(40), dirty: true },
    server: { label: 'candidate', commit: 'b'.repeat(40), dirty: true },
  });
  assert.equal(validateInteractivityReport(dirty, budgets).pass, false);
  assert.equal(validateInteractivityReport(dirty, budgets, { allowDirty: true }).pass, true);

  const badCommit = interactivityReport(metrics, {
    provenance: { commit: 'not-a-sha', dirty: false },
    server: { label: 'candidate', commit: 'not-a-sha', dirty: false },
  });
  assert.equal(validateInteractivityReport(badCommit, budgets).pass, false);

  const mismatchedServer = interactivityReport(metrics, {
    server: { label: 'candidate', commit: 'c'.repeat(40), dirty: false },
  });
  assert.equal(validateInteractivityReport(mismatchedServer, budgets).pass, false);

  for (const [section, mutate] of [
    ['protocol', (report: any) => (report.protocol.trials = INTERACTIVITY_TRIALS - 1)],
    ['corpus sessions', (report: any) => (report.protocol.corpus.sessions = 80)],
    [
      'corpus oversized',
      (report: any) => (report.protocol.corpus.oversizedMiB = INTERACTIVITY_SCENARIO.oversizedMiB + 1),
    ],
    ['probe interval', (report: any) => (report.protocol.probeIntervalMs = 500)],
    ['steady window', (report: any) => (report.protocol.steadyMs = 100)],
    ['diag interval', (report: any) => (report.protocol.diagIntervalMs = 100)],
    ['stale parser', (report: any) => (report.protocol.backfill.staleParserVersion = 2)],
    ['tail tables', (report: any) => (report.protocol.backfill.clearedTailTables = false)],
    ['node', (report: any) => (report.environment.node = 'v22.0.0')],
    ['platform', (report: any) => (report.environment.platform = 'linux')],
    ['ok', (report: any) => (report.ok = false)],
    ['kind', (report: any) => (report.kind = 'workload')],
  ] as const) {
    const report = structuredClone(base);
    mutate(report);
    assert.equal(validateInteractivityReport(report, budgets).pass, false, section);
  }
});

test('interactivity trial metrics aggregate by worst trial (max) including latency, event loop and lanes', () => {
  const metric = (values: Record<string, number>) => values;
  const trials = [
    metric({
      'interactivity.health.p99Ms': 10,
      'interactivity.tail.p99Ms': 100,
      'interactivity.eventLoopP99Ms': 30,
      'interactivity.laneBackgroundActiveMax': 2,
      'interactivity.requestErrors': 0,
    }),
    metric({
      'interactivity.health.p99Ms': 30,
      'interactivity.tail.p99Ms': 40,
      'interactivity.eventLoopP99Ms': 12,
      'interactivity.laneBackgroundActiveMax': 4,
      'interactivity.requestErrors': 1,
    }),
    metric({
      'interactivity.health.p99Ms': 20,
      'interactivity.tail.p99Ms': 70,
      'interactivity.eventLoopP99Ms': 25,
      'interactivity.laneBackgroundActiveMax': 3,
      'interactivity.requestErrors': 0,
    }),
  ];
  const aggregated = aggregateTrialMetrics(trials);
  assert.equal(aggregated['interactivity.health.p99Ms'], 30);
  assert.equal(aggregated['interactivity.tail.p99Ms'], 100);
  assert.equal(aggregated['interactivity.eventLoopP99Ms'], 30);
  assert.equal(aggregated['interactivity.laneBackgroundActiveMax'], 4);
  assert.equal(aggregated['interactivity.requestErrors'], 1);
  assert.deepEqual(perfReportValues('interactivity', { metrics: aggregated }), aggregated);
});
