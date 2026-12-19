import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { SteadyTrend } from '../../scripts/perf-drift.mjs';
import { computeSteadyTrend } from '../../scripts/perf-drift.mjs';
import type { GuardStop } from '../../scripts/perf-soak-guard.mjs';
import {
  createGuardState,
  driftEvaluationDue,
  soakDurationSatisfied,
  soakPasses,
  sustainedPeak,
  updateGuard,
} from '../../scripts/perf-soak-guard.mjs';

const replay = JSON.parse(readFileSync(new URL('../perf/perf-soak-replay.json', import.meta.url), 'utf8'));

function trend(slopePerHour: number, sustainedDriftPerHour = 0): SteadyTrend {
  return {
    method: 'median-bucket-ols',
    warmupHours: 2,
    bucketMinutes: 5,
    windowStartAt: '2026-01-01T02:00:00.000Z',
    windowEndAt: '2026-01-01T06:00:00.000Z',
    windowHours: 4,
    sampleCount: 50,
    bucketCount: 48,
    slopePerHour,
    sustainedDriftPerHour,
    zeroDrift: {
      baseline: 0,
      baselineBuckets: 5,
      confirmBuckets: 3,
      epsilon: 0,
      maxRisingRun: sustainedDriftPerHour > 0 ? 3 : 0,
      sustained: sustainedDriftPerHour > 0,
      sustainedStartAt: null,
      sustainedEndAt: null,
      sustainedLift: sustainedDriftPerHour > 0 ? 1 : 0,
      sustainedDriftPerHour,
    },
    first: 0,
    last: 0,
  };
}

test('hard failures take priority and stay idempotent for a repeated sample key', () => {
  let state = createGuardState();
  const first = updateGuard(state, {
    sampleKey: 'a',
    absoluteValues: { m: 100 },
    absoluteAllowed: { m: 0 },
    hard: [{ reason: 'pageCrash', detail: 'boom' }],
  });
  assert.equal(first.stop?.kind, 'hard');
  assert.equal(first.stop?.reason, 'pageCrash');
  assert.equal(first.stop?.detail, 'boom');
  state = first.state;
  const repeated = updateGuard(state, {
    sampleKey: 'a',
    absoluteValues: { m: 100 },
    absoluteAllowed: { m: 0 },
    hard: [{ reason: 'pageCrash' }],
  });
  assert.equal(repeated.stop?.kind, 'hard');
});

test('absolute ceilings require consecutive distinct samples and reset on a normal sample', () => {
  let state = createGuardState();
  const allowed = { m: 10 };
  const feed = (sampleKey: string, value: number | null) =>
    updateGuard(state, {
      sampleKey,
      nowMs: 1000,
      absoluteValues: { m: value as number },
      absoluteAllowed: allowed,
    });

  let result = feed('1', 15);
  assert.equal(result.stop, null);
  state = result.state;
  // Same sample key polled repeatedly never advances the counter.
  for (let poll = 0; poll < 5; poll += 1) {
    result = feed('1', 15);
    assert.equal(result.stop, null);
    state = result.state;
  }
  assert.equal(state.absolute.m.count, 1);
  result = feed('2', 15);
  assert.equal(result.stop, null);
  state = result.state;
  assert.equal(state.absolute.m.count, 2);
  // A compliant sample resets the run.
  result = feed('3', 5);
  assert.equal(result.stop, null);
  state = result.state;
  assert.equal(state.absolute.m.count, 0);
  state = feed('4', 15).state;
  state = feed('5', 15).state;
  result = feed('6', 15);
  assert.equal(result.stop?.kind, 'absolute-sustained');
  assert.equal(result.stop?.metric, 'm');
  assert.equal(result.stop?.actual, 15);
  assert.equal(result.stop?.allowed, 10);
  assert.equal(result.stop?.sampleKey, '6');
});

test('null and non-finite readings do not clear or advance absolute counters', () => {
  let state = createGuardState();
  const allowed = { m: 10 };
  state = updateGuard(state, {
    sampleKey: '1',
    absoluteValues: { m: 15 },
    absoluteAllowed: allowed,
  }).state;
  state = updateGuard(state, {
    sampleKey: '2',
    absoluteValues: { m: 15 },
    absoluteAllowed: allowed,
  }).state;
  state = updateGuard(state, {
    sampleKey: '3',
    absoluteValues: { m: null },
    absoluteAllowed: allowed,
  }).state;
  assert.equal(state.absolute.m.count, 2);
  state = updateGuard(state, {
    sampleKey: '4',
    absoluteValues: { m: Number.NaN },
    absoluteAllowed: allowed,
  }).state;
  assert.equal(state.absolute.m.count, 2);
  const result = updateGuard(state, {
    sampleKey: '5',
    absoluteValues: { m: 11 },
    absoluteAllowed: allowed,
  });
  assert.equal(result.stop?.kind, 'absolute-sustained');
});

test('only configured absolute metrics are evaluated', () => {
  let state = createGuardState();
  for (let index = 0; index < 5; index += 1) {
    const result = updateGuard(state, {
      sampleKey: String(index),
      absoluteValues: { configured: 0, unconfigured: 9999 },
      absoluteAllowed: { configured: 10 },
    });
    assert.equal(result.stop, null);
    state = result.state;
  }
  assert.equal(state.absolute.unconfigured, undefined);
});

test('drift ceilings advance only on due evaluations and stop after three consecutive violations', () => {
  assert.equal(driftEvaluationDue(null, 100, 10), true);
  assert.equal(driftEvaluationDue(100, 105, 10), false);
  assert.equal(driftEvaluationDue(100, 110, 10), true);
  assert.equal(driftEvaluationDue(100, Number.NaN, 10), false);

  let state = createGuardState();
  const allowed = { 'server.rssBytes': 16 };
  for (let evaluation = 0; evaluation < 2; evaluation += 1) {
    const result = updateGuard(state, {
      sampleKey: `sample-${evaluation}`,
      nowMs: 1000 + evaluation * 600_000,
      driftTrends: { 'server.rssBytes': trend(30) },
      driftAllowed: allowed,
    });
    assert.equal(result.stop, null);
    state = result.state;
  }
  assert.equal(state.drift['server.rssBytes'].count, 2);
  // A non-due sample without drift trends keeps the counter untouched.
  state = updateGuard(state, {
    sampleKey: 'between',
    nowMs: 1_000_000,
    absoluteValues: { 'server.rssBytes': 1 },
    absoluteAllowed: { 'server.rssBytes': 100 },
  }).state;
  assert.equal(state.drift['server.rssBytes'].count, 2);
  // A missing/null trend does not advance or reset the counter.
  state = updateGuard(state, {
    sampleKey: 'missing-trend',
    nowMs: 1_100_000,
    driftTrends: { 'server.rssBytes': null },
    driftAllowed: allowed,
  }).state;
  assert.equal(state.drift['server.rssBytes'].count, 2);
  const result = updateGuard(state, {
    sampleKey: 'sample-2',
    nowMs: 1_200_000,
    driftTrends: { 'server.rssBytes': trend(30) },
    driftAllowed: allowed,
  });
  assert.equal(result.stop?.kind, 'drift-sustained');
  assert.equal(result.stop?.metric, 'server.rssBytes');
  assert.equal(result.stop?.actual, 30);
  assert.equal(result.stop?.allowed, 16);
});

test('repeating the same sample key does not advance drift evaluations', () => {
  let state = createGuardState();
  for (let poll = 0; poll < 4; poll += 1) {
    const result = updateGuard(state, {
      sampleKey: 'same',
      nowMs: 1000,
      driftTrends: { m: trend(50) },
      driftAllowed: { m: 10 },
    });
    assert.equal(result.stop, null);
    state = result.state;
  }
  assert.equal(state.drift.m.count, 1);
});

test('zero drift ceilings use the sustained-bucket rate instead of the raw slope', () => {
  let state = createGuardState();
  const allowed = { m: 0 };
  // Huge slope but no sustained lift: no violation under the zero rule.
  for (let index = 0; index < 4; index += 1) {
    const result = updateGuard(state, {
      sampleKey: `slope-${index}`,
      nowMs: 1000 * (index + 1),
      driftTrends: { m: trend(100, 0) },
      driftAllowed: allowed,
    });
    assert.equal(result.stop, null);
    state = result.state;
  }
  assert.equal(state.drift.m.count, 0);
  for (let index = 0; index < 2; index += 1) {
    state = updateGuard(state, {
      sampleKey: `sustained-${index}`,
      nowMs: 10_000 * (index + 1),
      driftTrends: { m: trend(0.1, 5) },
      driftAllowed: allowed,
    }).state;
  }
  const result = updateGuard(state, {
    sampleKey: 'sustained-2',
    nowMs: 30_000,
    driftTrends: { m: trend(0.1, 5) },
    driftAllowed: allowed,
  });
  assert.equal(result.stop?.kind, 'drift-sustained');
  assert.equal(result.stop?.actual, 5);
});

test('sustainedPeak tolerates isolated spikes and fails only when a full window is over the ceiling', () => {
  assert.equal(sustainedPeak([10, 20, 10, 10], 3), 10);
  // Only the trailing three-sample window is above 25; equality is not over the ceiling.
  assert.equal(sustainedPeak([10, 25, 26, 27], 3), 25);
  assert.ok((sustainedPeak([10, 26, 26, 27], 3) ?? 0) > 25);
  // A low sample in the middle breaks the run.
  assert.equal(sustainedPeak([30, 30, 1, 30, 30], 3), 1);
  // Missing or non-finite samples skip windows without filling gaps.
  assert.equal(sustainedPeak([30, 30, null, 30, 30, 30], 3), 30);
  assert.equal(sustainedPeak([30, 30, null, 30, 30], 3), null);
  assert.equal(sustainedPeak([Number.NaN, Infinity, 40, 40, 40], 3), 40);
  // Short reports and invalid windows yield null.
  assert.equal(sustainedPeak([30, 30], 3), null);
  assert.equal(sustainedPeak([], 3), null);
  assert.equal(sustainedPeak([30, 30, 30], 0), null);
  // Custom window widths.
  assert.equal(sustainedPeak([10, 20, 30], 2), 20);
});

test('real soak event-loop replay: isolated spikes stay under sustained ceilings', () => {
  const expected = {
    new: { p99: 24.77, max: 94.83, rawP99: 161.61, rawMax: 583.53 },
    old: { p99: 23.13, max: 61.83, rawP99: 86.57, rawMax: 180.22 },
  } as const;
  for (const [name, run] of Object.entries(replay.runs) as Array<[keyof typeof expected, any]>) {
    const p99 = sustainedPeak(run.eventLoop.p99, 3);
    const max = sustainedPeak(run.eventLoop.max, 3);
    assert.ok(p99 !== null && Math.abs(p99 - expected[name].p99) < 0.01, `${name} p99=${p99}`);
    assert.ok(max !== null && Math.abs(max - expected[name].max) < 0.01, `${name} max=${max}`);
    assert.equal(Math.max(...run.eventLoop.p99), expected[name].rawP99, `${name} raw p99`);
    assert.equal(Math.max(...run.eventLoop.max), expected[name].rawMax, `${name} raw max`);
    assert.ok(p99 <= 100, `${name} p99 sustained ceiling`);
    assert.ok(max <= 250, `${name} max sustained ceiling`);
  }
  // Raising three consecutive samples above the p99 ceiling trips the sustained gate,
  // while the original isolated single-sample spike does not.
  const raised = [...replay.runs.new.eventLoop.p99];
  for (let index = 100; index < 103; index += 1) raised[index] = 150;
  assert.ok((sustainedPeak(raised, 3) ?? 0) > 100);
  const single = [...replay.runs.new.eventLoop.p99];
  single[100] = 150;
  assert.ok((sustainedPeak(single, 3) ?? 0) < 100);
});

test('soak duration and pass predicates distinguish normal, smoke and early stop', () => {
  assert.equal(
    soakDurationSatisfied({ mode: 'soak', soakSmoke: true, soak: { completed: false, stoppedEarly: false } }),
    true,
  );
  assert.equal(
    soakDurationSatisfied({ mode: 'soak', soakSmoke: false, soak: { completed: false, stoppedEarly: false } }),
    false,
  );
  assert.equal(
    soakDurationSatisfied({ mode: 'soak', soakSmoke: false, soak: { completed: true, stoppedEarly: false } }),
    true,
  );
  assert.equal(
    soakDurationSatisfied({ mode: 'soak', soakSmoke: true, soak: { completed: true, stoppedEarly: true } }),
    false,
  );
  assert.equal(
    soakDurationSatisfied({ mode: 'ci', soakSmoke: false, soak: { completed: false, stoppedEarly: false } }),
    true,
  );

  const checks = { observerReady: true, clientRssMeasured: true, earlyStopClean: true };
  assert.equal(
    soakPasses({
      mode: 'soak',
      soak: { smoke: true, completed: false, stoppedEarly: false },
      checks,
      budgetsPass: true,
    }),
    true,
  );
  assert.equal(
    soakPasses({
      mode: 'soak',
      soak: { smoke: false, completed: true, stoppedEarly: false },
      checks,
      budgetsPass: true,
    }),
    true,
  );
  assert.equal(
    soakPasses({
      mode: 'soak',
      soak: { smoke: true, completed: false, stoppedEarly: true },
      checks: { ...checks, earlyStopClean: false },
      budgetsPass: false,
    }),
    false,
  );
  assert.equal(
    soakPasses({
      mode: 'soak',
      soak: { smoke: false, completed: false, stoppedEarly: false },
      checks,
      budgetsPass: true,
    }),
    false,
  );
  for (const badChecks of [
    { ...checks, observerReady: false },
    { ...checks, clientRssMeasured: false },
    { ...checks, earlyStopClean: false },
  ]) {
    assert.equal(
      soakPasses({
        mode: 'soak',
        soak: { smoke: false, completed: true, stoppedEarly: false },
        checks: badChecks,
        budgetsPass: true,
      }),
      false,
    );
  }
  assert.equal(
    soakPasses({
      mode: 'soak',
      soak: { smoke: false, completed: true, stoppedEarly: false },
      checks,
      budgetsPass: false,
    }),
    false,
  );
  assert.equal(
    soakPasses({
      mode: 'soak',
      soak: { smoke: false, completed: true, stoppedEarly: false },
      checks,
      budgetsPass: true,
      pageErrors: ['boom'],
    }),
    false,
  );
});

test('cumulative 6h window: tail noise does not trigger but a sustained leak triggers at 6h20', () => {
  const startAtMs = Date.UTC(2026, 0, 1);
  const hour = 3_600_000;
  const minute = 60_000;
  const config = {
    startAtMs,
    warmupHours: 2,
    minWindowHours: 4,
    bucketMinutes: 5,
    zeroDrift: { baselineBuckets: 5, confirmBuckets: 3, epsilon: 0 },
  };
  function seriesPoints(hours: number, valueAt: (atMs: number) => number) {
    const points: Array<{ atMs: number; value: number }> = [];
    for (let atMs = startAtMs; atMs <= startAtMs + hours * hour; atMs += minute) {
      points.push({ atMs, value: valueAt(atMs) });
    }
    return points;
  }
  function evaluateAt(hours: number, valueAt: (atMs: number) => number) {
    const endAtMs = startAtMs + hours * hour;
    const points = seriesPoints(hours, valueAt);
    return computeSteadyTrend(points, { ...config, startAtMs, endAtMs });
  }

  // A 1h tail jump is visible to a short tail window but the cumulative
  // post-warmup estimator stays below the 16.777 MB/h ceiling.
  const tailNoise = (atMs: number) => {
    const elapsedHours = (atMs - startAtMs) / hour;
    const base = 200 + elapsedHours * 1.5;
    return elapsedHours > 5.33 ? base + (elapsedHours - 5.33) * 30 : base;
  };
  const tailSlope1h = (tailNoise(startAtMs + 6.33 * hour) - tailNoise(startAtMs + 5.33 * hour)) / 1;
  assert.ok(tailSlope1h > 16.777);
  let state = createGuardState();
  for (const hours of [6, 6 + 10 / 60, 6 + 20 / 60]) {
    const atMs = startAtMs + hours * hour;
    const steady = evaluateAt(hours, tailNoise)!;
    assert.ok(steady);
    assert.ok(steady.slopePerHour < 16.777, `at ${hours}h slope=${steady.slopePerHour}`);
    const result = updateGuard(state, {
      sampleKey: `noise-${hours}`,
      nowMs: atMs,
      driftTrends: { metric: steady },
      driftAllowed: { metric: 16.777 },
    });
    assert.equal(result.stop, null);
    state = result.state;
  }

  // A sustained +30 MB/h leak trips the guard on the third evaluation.
  const leak = (atMs: number) => 200 + ((atMs - startAtMs) / hour) * 30;
  state = createGuardState();
  let stop: GuardStop | null = null;
  for (const hours of [6, 6 + 10 / 60, 6 + 20 / 60]) {
    const atMs = startAtMs + hours * hour;
    const steady = evaluateAt(hours, leak)!;
    assert.ok(steady);
    assert.ok(steady.slopePerHour > 16.777);
    const result = updateGuard(state, {
      sampleKey: `leak-${hours}`,
      nowMs: atMs,
      driftTrends: { metric: steady },
      driftAllowed: { metric: 16.777 },
    });
    state = result.state;
    if (result.stop) {
      stop = result.stop;
      break;
    }
  }
  assert.equal(stop?.kind, 'drift-sustained');
});
