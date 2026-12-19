import assert from 'node:assert/strict';
import test from 'node:test';
import type { LedgerFailureReportInput } from '../../scripts/perf-ledger-report.mjs';
import {
  buildLedgerFailureReport,
  createLedgerNumericPaths,
  summarizeLedgerSamples,
} from '../../scripts/perf-ledger-report.mjs';

const driftCfg = {
  method: 'median-bucket-ols',
  warmupHours: 2,
  minWindowHours: 4,
  bucketMinutes: 5,
  zeroDrift: { baselineBuckets: 5, confirmBuckets: 3, epsilon: 0 },
};

type TinySample = {
  client?: {
    rssBytes?: number;
    snapshot?: { listeners?: { active?: number } };
  };
  server?: { process?: { memory?: { rssBytes?: number } } };
};

const tinyPaths = {
  'client.rssBytes': (sample: TinySample) => sample.client?.rssBytes ?? null,
  'client.listeners': (sample: TinySample) => sample.client?.snapshot?.listeners?.active ?? null,
  'server.rssBytes': (sample: TinySample) => sample.server?.process?.memory?.rssBytes ?? null,
};

function baseInput(overrides: Partial<LedgerFailureReportInput> = {}): LedgerFailureReportInput {
  return {
    numericPaths: tinyPaths,
    driftCfg,
    mode: 'soak',
    soakSmoke: false,
    samplesCount: 8,
    intervalMs: 10_000,
    warmupMs: 2000,
    steadyEnabled: true,
    steadyReady: true,
    steadyDiag: { enabled: true },
    setupFailure: null,
    observerReady: false,
    indexStatus: null,
    sessionIds: [],
    activeId: null,
    pageErrors: [],
    startedAtMs: null,
    startedAt: null,
    initialServer: null,
    initialDiskBytes: 0,
    initialReadModelWrites: 0,
    initialReadModelWriteBytes: 0,
    initialStoreWrites: 0,
    initialStoreWriteBytes: 0,
    platform: 'darwin',
    arch: 'arm64',
    node: 'v24.24.0',
    chromium: null,
    git: { commit: 'abc123', dirty: true },
    budgetFile: '/tmp/budgets.json',
    ...overrides,
  };
}

test('createLedgerNumericPaths exposes the expected core metrics', () => {
  const paths = createLedgerNumericPaths();
  assert.equal(typeof paths['client.staleSessions'], 'function');
  assert.equal(typeof paths['server.rssBytes'], 'function');
  assert.equal(typeof paths.diskTotalBytes, 'function');
});

test('setup-phase failure builds a minimal failure report with object steady diagnostics and no partial field', () => {
  const errorAtMs = Date.parse('2026-12-19T00:00:00.000Z');
  const report = buildLedgerFailureReport(
    baseInput({
      error: new Error('setup boom'),
      errorAtMs,
      samples: [],
    }),
  );
  assert.equal(report.kind, 'perf-ledger');
  assert.equal(report.version, 1);
  assert.equal(report.pass, false);
  assert.equal(report.budgets.pass, false);
  assert.equal(report.budgets.mode, 'soak');
  assert.equal(report.budgets.file, '/tmp/budgets.json');
  assert.equal(report.soak.stoppedEarly, true);
  assert.equal(report.soak.completed, false);
  assert.equal(report.soak.stop.kind, 'runnerError');
  assert.equal(report.soak.stop.reason, 'setup boom');
  assert.equal(report.soak.stop.collectedSamples, 0);
  assert.equal(report.soak.collectedSamples, 0);
  assert.equal(report.runnerError.name, 'Error');
  assert.equal(report.runnerError.message, 'setup boom');
  assert.ok(String(report.runnerError.stack).includes('setup boom'));
  assert.deepEqual(report.samples, []);
  assert.equal(report.setup.steady !== null && typeof report.setup.steady === 'object', true);
  assert.equal(report.setup.steady.enabled, true);
  assert.equal(report.checks.observerReady, false);
  assert.equal(report.checks.clientRssMeasured, false);
  assert.equal(report.checks.steadyStateReady, false);
  assert.equal(report.checks.earlyStopClean, false);
  assert.equal(report.checks.soakDurationSatisfied, false);
  assert.equal(report.checks.pageErrorsClean, true);
  assert.equal('partial' in report, false);
  const failures = report.budgets.failures as Array<{ metric: string }>;
  assert.ok(failures.some((entry) => entry.metric === 'runnerError'));
  assert.ok(failures.some((entry) => entry.metric === 'soakEarlyStop'));
  assert.ok(failures.some((entry) => entry.metric === 'observerReady'));
  assert.ok(failures.some((entry) => entry.metric === 'client.rssBytes'));
  assert.ok(report.summary['server.readModelWriteBytesPerHour']);
  assert.equal(report.summary['server.readModelWriteBytesPerHour'].trend, null);
});

test('setupFailure is carried into setup/setup.steady and failures without becoming runtime early stop', () => {
  const setupFailure = {
    metric: 'steadyStateReady',
    detail: 'initialRenderTimeout',
    message: 'soak 稳态未就绪：initialRenderTimeout',
  };
  const report = buildLedgerFailureReport(
    baseInput({
      error: new Error('probe crashed'),
      errorAtMs: Date.parse('2026-12-19T00:00:10.000Z'),
      samples: [],
      observerReady: true,
      setupFailure,
      steadyDiag: { enabled: true, failure: 'initialRenderTimeout' },
      steadyReady: false,
    }),
  );
  assert.equal(typeof report.setup.steady, 'object');
  assert.equal(report.setup.steady.enabled, true);
  assert.equal(report.setup.steady.failure, 'initialRenderTimeout');
  assert.deepEqual(report.setup.setupFailure, setupFailure);
  assert.equal(report.checks.steadyStateReady, false);
  assert.ok(
    (report.budgets.failures as Array<{ metric: string }>).some((entry) => entry.metric === 'steadyStateReady'),
  );
  assert.equal(report.checks.earlyStopClean, false);
  assert.equal(report.soak.stoppedEarly, true);
});

test('sampling-phase failure carries collected samples, summary and steady trend diagnostics', () => {
  const start = Date.parse('2026-12-19T00:00:00.000Z');
  const samples = Array.from({ length: 73 }, (_, index) => {
    const atMs = start + index * 5 * 60_000;
    return {
      index,
      at: new Date(atMs).toISOString(),
      client: {
        rssBytes: 1000 + index,
        snapshot: { listeners: { active: 430 + index } },
      },
      server: {
        process: { memory: { rssBytes: 2000 + index } },
        disk: { readModelWrites: index },
        readModelStore: { writes: index, writeBytes: index * 10 },
      },
      diskStateBytes: 100 + index,
    };
  });
  const errorAtMs = start + 6 * 3_600_000;
  const report = buildLedgerFailureReport(
    baseInput({
      error: new Error('sample collector failed'),
      errorAtMs,
      samples,
      startedAtMs: start,
      startedAt: new Date(start).toISOString(),
      observerReady: true,
      driftMetricKeys: ['client.listeners'],
      initialServer: samples[0].server,
      initialReadModelWrites: 0,
      initialReadModelWriteBytes: 0,
      initialStoreWrites: 0,
      initialStoreWriteBytes: 0,
      pageErrors: ['pageerror text'],
    }),
  );
  assert.equal(report.pass, false);
  assert.equal(report.samples.length, 73);
  assert.equal(report.soak.stoppedEarly, true);
  assert.equal(report.soak.stop.kind, 'runnerError');
  assert.equal(report.soak.stop.reason, 'sample collector failed');
  assert.equal(report.soak.stop.collectedSamples, 73);
  assert.equal(report.soak.collectedSamples, 73);
  assert.equal(report.soak.elapsedHours, 6);
  assert.equal(report.checks.steadyStateReady, true);
  assert.equal(report.checks.pageErrorsClean, false);
  assert.equal(report.checks.clientRssMeasured, true);
  assert.equal(report.checks.earlyStopClean, false);
  assert.equal(report.checks.soakDurationSatisfied, false);
  assert.equal('partial' in report, false);
  const listeners = report.summary['client.listeners'];
  assert.equal(listeners.first, 430);
  assert.equal(listeners.last, 502);
  assert.equal(listeners.drift, 72);
  assert.ok(listeners.trend);
  assert.equal(listeners.trend.windowHours, 4);
  assert.ok(Math.abs(listeners.trend.slopePerHour - 12) < 1e-6);
  assert.equal(report.soak.driftWindow.metrics['client.listeners']?.slopePerHour, listeners.trend.slopePerHour);
  assert.ok(report.summary['server.rssBytes']);
  assert.equal(report.setup.initialDiskBytes, 0);
  assert.equal(report.setup.finalDiskBytes, 172);
  assert.equal(report.setup.readModelWrites, 72);
});

test('summarizeLedgerSamples computes sustainedMax in raw sample order without filling gaps', () => {
  const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
  const make = (values: Array<number | null>) =>
    values.map((value, index) => ({ at: new Date(baseMs + index * 10_000).toISOString(), value }));
  const paths = { m: (sample: { value: number | null }) => sample.value };

  const summary = summarizeLedgerSamples(make([10, 20, 30, 40, 50]), paths, driftCfg);
  assert.equal(summary.m.max, 50);
  assert.equal(summary.m.sustainedMax, 30);

  // Missing values stay as gaps in raw order instead of being compacted.
  const gapped = summarizeLedgerSamples(make([10, null, 20, 30, 40, 50]), paths, driftCfg);
  assert.equal(gapped.m.max, 50);
  assert.equal(gapped.m.sustainedMax, 30);

  const trailingGap = summarizeLedgerSamples(make([40, 40, 40, null]), paths, driftCfg);
  assert.equal(trailingGap.m.sustainedMax, 40);

  const short = summarizeLedgerSamples(make([10, 20]), paths, driftCfg);
  assert.equal(short.m.sustainedMax, null);

  const windowTwo = summarizeLedgerSamples(make([10, 20, 30, 40, 50]), paths, driftCfg, null, 2);
  assert.equal(windowTwo.m.sustainedMax, 40);

  const rates = summarizeLedgerSamples(make([1, 1, 1, 1]), paths, driftCfg, { rate: 12 });
  assert.equal(rates.rate.sustainedMax, 12);
});

test('buildLedgerFailureReport passes the protocol absolute window into sustainedMax', () => {
  const start = Date.parse('2026-12-19T00:00:00.000Z');
  const values = [40, 40, 10, 40];
  const samples = values.map((value, index) => ({
    at: new Date(start + index * 10_000).toISOString(),
    value,
  }));
  const paths = {
    ...tinyPaths,
    m: (sample: { value?: number }) => sample.value ?? null,
  };

  const windowed = buildLedgerFailureReport(
    baseInput({
      error: new Error('boom'),
      errorAtMs: start + 60_000,
      samples,
      numericPaths: paths,
      startedAtMs: start,
      startedAt: new Date(start).toISOString(),
      observerReady: true,
      protocol: { soakHours: 8, earlyStop: { ledger: { absoluteConsecutiveSamples: 2 } } },
    }),
  );
  assert.equal(windowed.summary.m.sustainedMax, 40);

  const defaulted = buildLedgerFailureReport(
    baseInput({
      error: new Error('boom'),
      errorAtMs: start + 60_000,
      samples,
      numericPaths: paths,
      startedAtMs: start,
      startedAt: new Date(start).toISOString(),
      observerReady: true,
    }),
  );
  assert.equal(defaulted.summary.m.sustainedMax, 10);
});

test('soak smoke failure marks drift skipped while keeping the runner error failure', () => {
  const report = buildLedgerFailureReport(
    baseInput({
      error: new Error('smoke boom'),
      soakSmoke: true,
      errorAtMs: Date.parse('2026-12-19T00:00:00.000Z'),
      samplesCount: 6,
    }),
  );
  assert.equal(report.soak.smoke, true);
  assert.equal(report.soak.driftChecked, false);
  assert.equal(report.budgets.driftSkipped, true);
  assert.equal(report.soak.stoppedEarly, true);
  assert.equal(report.checks.soakDurationSatisfied, false);
  assert.equal(report.checks.earlyStopClean, false);
  assert.equal(report.pass, false);
});
