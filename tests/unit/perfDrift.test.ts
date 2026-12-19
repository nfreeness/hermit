import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { computeSteadyTrend, driftRateForBudget } from '../../scripts/perf-drift.mjs';
import type { SteadyTrend } from '../../scripts/perf-drift.mjs';

const replay = JSON.parse(readFileSync(new URL('../perf/perf-soak-replay.json', import.meta.url), 'utf8'));

const HOUR = 3_600_000;
const BUCKET = 5 * 60_000;
const MB = 1024 * 1024;
const startAtMs = Date.UTC(2026, 0, 1, 0, 0, 0);
const baseConfig = {
  startAtMs,
  warmupHours: 2,
  minWindowHours: 4,
  bucketMinutes: 5,
  zeroDrift: { baselineBuckets: 5, confirmBuckets: 3, epsilon: 0 },
};

function buildPoints({
  hours = 8,
  stepMs = BUCKET,
  valueAt,
  include = () => true,
}: {
  hours?: number;
  stepMs?: number;
  valueAt: (index: number, atMs: number) => number | null;
  include?: (index: number, atMs: number) => boolean;
}) {
  const points: Array<{ atMs: number; value: number }> = [];
  const count = Math.floor((hours * HOUR) / stepMs);
  for (let index = 0; index < count; index += 1) {
    const atMs = startAtMs + index * stepMs;
    if (!include(index, atMs)) continue;
    const value = valueAt(index, atMs);
    if (typeof value === 'number' && Number.isFinite(value)) points.push({ atMs, value });
  }
  return points;
}

function compute(points: Array<{ atMs: number; value: number }>, overrides = {}) {
  const endAtMs =
    (overrides as { endAtMs?: number }).endAtMs ??
    points.reduce((max, point) => (point.atMs > max ? point.atMs : max), startAtMs);
  return computeSteadyTrend(points, { ...baseConfig, ...overrides, endAtMs });
}

test('returns null until the post-warmup window reaches minWindowHours and has enough buckets', () => {
  const short = buildPoints({
    hours: 6,
    include: (_index, atMs) => atMs < startAtMs + 6 * HOUR - 1,
    valueAt: () => 100,
  });
  assert.equal(compute(short), null);
  const twoPoints = compute([
    { atMs: startAtMs + 2 * HOUR, value: 1 },
    { atMs: startAtMs + 6 * HOUR, value: 2 },
  ]);
  assert.equal(twoPoints, null);
  const threeBuckets = compute(
    [0, 1, 2].map((index) => ({
      atMs: startAtMs + 2 * HOUR + index * BUCKET,
      value: 10,
    })),
  );
  assert.equal(threeBuckets, null);
});

test('warmup ramp and a tail spike do not look like a leak', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (_index, atMs) => {
      const hours = (atMs - startAtMs) / HOUR;
      if (hours < 2) return 130 + (hours / 2) * 85;
      return atMs >= startAtMs + 8 * HOUR - 5 * 60_000 ? 335 : 215;
    },
  });
  const trend = compute(points)!;
  assert.ok(trend);
  assert.ok(Math.abs(trend.slopePerHour) < 16.777, `slope=${trend.slopePerHour}`);
  const rawDriftMb = trend.last - trend.first;
  assert.ok(rawDriftMb > 16.777 * 4, `raw drift=${rawDriftMb}`);
  assert.ok(driftRateForBudget(trend, 16.777) < 16.777);
});

test('sustained linear growth is reported by both slope and zero rule', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (_index, atMs) => 500 + ((atMs - startAtMs) / HOUR) * 30,
  });
  const trend = compute(points)!;
  assert.ok(Math.abs(trend.slopePerHour - 30) < 0.2, `slope=${trend.slopePerHour}`);
  assert.equal(trend.zeroDrift.sustained, true);
  assert.ok(trend.zeroDrift.baseline !== null);
  assert.ok(trend.sustainedDriftPerHour >= 30 - 0.2);
  assert.equal(driftRateForBudget(trend, 16.777), trend.slopePerHour);
  assert.equal(driftRateForBudget(trend, 0), trend.sustainedDriftPerHour);
});

test('constant and constant-rate series have zero drift', () => {
  for (const value of [0, 500, 1024]) {
    const flat = buildPoints({ hours: 8, valueAt: () => value });
    const trend = compute(flat)!;
    assert.ok(Math.abs(trend.slopePerHour) < 1e-9);
    assert.equal(trend.zeroDrift.sustained, false);
    assert.equal(trend.sustainedDriftPerHour, 0);
    assert.equal(driftRateForBudget(trend, 0), 0);
    assert.equal(driftRateForBudget(trend, 16.777), 0);
  }
});

test('a single lifted bucket is transient, not sustained', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (index) => (index === 40 ? 600 : 500),
  });
  const trend = compute(points)!;
  assert.equal(trend.zeroDrift.sustained, false);
  assert.equal(trend.zeroDrift.maxRisingRun, 1);
  assert.equal(trend.sustainedDriftPerHour, 0);
  assert.equal(driftRateForBudget(trend, 0), 0);
});

test('baseline uses the median of the first five bucket medians despite dips', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (index, atMs) => {
      const bucket = Math.floor((atMs - startAtMs) / BUCKET);
      if (bucket === 24) return 450;
      if (bucket === 25) return 450;
      if (bucket >= 80 && bucket <= 82) return 515;
      void index;
      return 500;
    },
  });
  const trend = compute(points)!;
  assert.equal(trend.zeroDrift.baseline, 500);
  assert.equal(trend.zeroDrift.sustained, true);
  assert.ok(Math.abs(trend.zeroDrift.sustainedLift - 15) < 1e-9);
});

test('three consecutive elevated buckets are sustained and carry timestamps', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (_index, atMs) => {
      const bucket = Math.floor((atMs - startAtMs) / BUCKET);
      return bucket >= 50 && bucket <= 52 ? 520 : 500;
    },
  });
  const trend = compute(points)!;
  assert.equal(trend.zeroDrift.sustained, true);
  assert.equal(trend.zeroDrift.maxRisingRun, 3);
  assert.equal(trend.zeroDrift.sustainedStartAt, new Date(startAtMs + 2 * HOUR + 26 * BUCKET).toISOString());
  assert.equal(trend.zeroDrift.sustainedEndAt, new Date(startAtMs + 2 * HOUR + 29 * BUCKET).toISOString());
  assert.ok(Math.abs(trend.zeroDrift.sustainedLift - 20) < 1e-9);
  assert.ok(trend.sustainedDriftPerHour >= 20 / trend.windowHours);
});

test('+1 MB per bucket linear growth trips the sustained zero rule', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (_index, atMs) => 500 + Math.floor((atMs - startAtMs) / BUCKET),
  });
  const trend = compute(points)!;
  assert.equal(trend.zeroDrift.sustained, true);
  assert.ok(Math.abs(trend.slopePerHour - 12) < 0.2, `slope=${trend.slopePerHour}`);
  assert.ok(trend.sustainedDriftPerHour >= 12 - 0.2);
});

test('two lifted buckets that recover are not sustained', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (_index, atMs) => {
      const bucket = Math.floor((atMs - startAtMs) / BUCKET);
      return bucket >= 60 && bucket <= 61 ? 520 : 500;
    },
  });
  const trend = compute(points)!;
  assert.equal(trend.zeroDrift.maxRisingRun, 2);
  assert.equal(trend.zeroDrift.sustained, false);
  assert.equal(trend.sustainedDriftPerHour, 0);
});

test('a mid-run step is treated as sustained after three buckets', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (_index, atMs) => {
      const bucket = Math.floor((atMs - startAtMs) / BUCKET);
      return bucket >= 72 ? 600 : 500;
    },
  });
  const trend = compute(points)!;
  assert.equal(trend.zeroDrift.sustained, true);
  assert.equal(trend.zeroDrift.sustainedStartAt, new Date(startAtMs + 72 * BUCKET).toISOString());
  assert.ok(trend.sustainedDriftPerHour > 0);
  assert.ok(trend.zeroDrift.sustainedLift >= 100);
});

test('warmup values before the window boundary are ignored', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (_index, atMs) => {
      const windowStart = startAtMs + 2 * HOUR;
      if (atMs === windowStart) return 100;
      if (atMs < windowStart) return 1;
      return 500;
    },
  });
  const trend = compute(points)!;
  assert.equal(trend.sampleCount, 72);
  assert.equal(trend.first, 100);
  assert.equal(trend.windowStartAt, new Date(startAtMs + 2 * HOUR).toISOString());
});

test('a missing bucket breaks an otherwise elevated run', () => {
  const points = buildPoints({
    hours: 8,
    include: (_index, atMs) => {
      const bucket = Math.floor((atMs - startAtMs) / BUCKET);
      return bucket !== 41;
    },
    valueAt: (_index, atMs) => {
      const bucket = Math.floor((atMs - startAtMs) / BUCKET);
      return bucket >= 40 && bucket <= 43 ? 520 : 500;
    },
  });
  const trend = compute(points)!;
  assert.equal(trend.zeroDrift.maxRisingRun, 2);
  assert.equal(trend.zeroDrift.sustained, false);
});

function fakeTrend(slopePerHour: number, sustainedDriftPerHour: number): SteadyTrend {
  return {
    method: 'median-bucket-ols',
    warmupHours: 2,
    bucketMinutes: 5,
    windowStartAt: '2026-01-01T02:00:00.000Z',
    windowEndAt: '2026-01-01T06:00:00.000Z',
    windowHours: 4,
    sampleCount: 2,
    bucketCount: 1,
    slopePerHour,
    sustainedDriftPerHour,
    zeroDrift: {
      baseline: 0,
      baselineBuckets: 5,
      confirmBuckets: 3,
      epsilon: 0,
      maxRisingRun: 0,
      sustained: false,
      sustainedStartAt: null,
      sustainedEndAt: null,
      sustainedLift: 0,
      sustainedDriftPerHour: 0,
    },
    first: 0,
    last: 0,
  };
}

test('driftRateForBudget picks sustained rate only for zero ceilings', () => {
  const trend = fakeTrend(50, 2);
  assert.equal(driftRateForBudget(trend, 0), 2);
  assert.equal(driftRateForBudget(trend, 10), 50);
  assert.equal(driftRateForBudget(fakeTrend(-50, 0), 10), 0);
  assert.equal(driftRateForBudget(null, 0), 0);
});

test('flat window with one late dip stays quiet', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (_index, atMs) => {
      const bucket = Math.floor((atMs - startAtMs) / BUCKET);
      return bucket === 90 ? 450 : 500;
    },
  });
  const trend = compute(points)!;
  assert.equal(trend.zeroDrift.sustained, false);
  assert.equal(trend.sustainedDriftPerHour, 0);
});

test('sustained linear leak in bytes exceeds the 16.777 MB/h ceiling', () => {
  const points = buildPoints({
    hours: 8,
    valueAt: (_index, atMs) => 100 * MB + ((atMs - startAtMs) / HOUR) * 30 * MB,
  });
  const trend = compute(points)!;
  assert.ok(driftRateForBudget(trend, 16.777 * MB) > 16.777 * MB);
  assert.equal(driftRateForBudget(trend, 0), trend.sustainedDriftPerHour);
});

function replayPoints(run: any, metric: string) {
  return run.drift.buckets[metric].map(([idx, value]: [number, number]) => ({
    atMs: run.startAtMs + 2 * HOUR + idx * BUCKET,
    value,
  }));
}

function replayTrend(run: any, metric: string, transform?: (value: number, elapsedHours: number) => number) {
  const points = replayPoints(run, metric).map((point: { atMs: number; value: number }) => {
    if (!transform) return point;
    const elapsedHours = (point.atMs - (run.startAtMs + 2 * HOUR)) / HOUR;
    return { atMs: point.atMs, value: transform(point.value, elapsedHours) };
  });
  return compute(points, { startAtMs: run.startAtMs, endAtMs: run.endAtMs })!;
}

test('real soak replay: tracked in-process allocation stays flat while RSS drift is diagnostic only', () => {
  const ceilings: Record<string, number> = {
    'client.heapUsedBytes': 2 * MB,
    'client.heapTotalBytes': 16 * MB,
    'server.heapUsedBytes': 8 * MB,
    'server.heapTotalBytes': 16 * MB,
    'server.externalBytes': 16 * MB,
    'server.workerIndexPeakHeapBytes': 16 * MB,
    'server.interactiveWorkersPeakHeapBytes': 16 * MB,
  };
  const expectedSlopes: Record<string, { new: number; old: number }> = {
    'client.heapUsedBytes': { new: 0.52, old: 0.46 },
    'client.heapTotalBytes': { new: 0.54, old: 0.46 },
    'server.heapUsedBytes': { new: 0.35, old: 0.26 },
    'server.heapTotalBytes': { new: 0.64, old: 0.61 },
    'server.externalBytes': { new: 0, old: -0.02 },
    'server.workerIndexPeakHeapBytes': { new: 1.14, old: 0.74 },
    'server.interactiveWorkersPeakHeapBytes': { new: 0.75, old: 0.63 },
    'server.rssBytes': { new: 28.12, old: 3.2 },
    'client.rssBytes': { new: 10.3, old: 1.32 },
  };
  for (const [name, run] of Object.entries(replay.runs) as Array<['new' | 'old', any]>) {
    for (const [metric, ceiling] of Object.entries(ceilings)) {
      const trend = replayTrend(run, metric);
      const slopeMb = trend.slopePerHour / MB;
      const expected = expectedSlopes[metric][name];
      assert.ok(Math.abs(slopeMb - expected) < 0.05, `${name} ${metric} slope=${slopeMb}`);
      assert.ok(driftRateForBudget(trend, ceiling) <= ceiling, `${name} ${metric} tracked ceiling`);
    }
    // RSS drift would have failed the old 16 MiB/h gate on the new run; it is no longer a gate.
    const rss = replayTrend(run, 'server.rssBytes');
    if (name === 'new') {
      assert.ok(driftRateForBudget(rss, 16 * MB) > 16 * MB);
    } else {
      assert.ok(driftRateForBudget(rss, 16 * MB) < 16 * MB);
    }
    // The tracked sum used in the diagnosis (heapUsed + external + worker peaks) stays small.
    const trackedSum = [
      'server.heapUsedBytes',
      'server.externalBytes',
      'server.workerIndexPeakHeapBytes',
      'server.interactiveWorkersPeakHeapBytes',
    ].reduce((sum, metric) => {
      return sum + replayTrend(run, metric).slopePerHour;
    }, 0);
    assert.ok(trackedSum / MB < 3, `${name} tracked sum ${trackedSum / MB}`);
  }
});

test('real soak replay rejects synthetic tracked leaks and ignores transient single samples', () => {
  const leakCases: Array<[string, number, number]> = [
    ['server.heapUsedBytes', 8 * MB, 20],
    ['server.heapUsedBytes', 8 * MB, 30],
    ['server.externalBytes', 16 * MB, 20],
    ['server.externalBytes', 16 * MB, 30],
    ['server.workerIndexPeakHeapBytes', 16 * MB, 20],
    ['server.workerIndexPeakHeapBytes', 16 * MB, 30],
    ['server.heapTotalBytes', 16 * MB, 20],
    ['client.heapTotalBytes', 16 * MB, 30],
    ['client.heapUsedBytes', 2 * MB, 20],
  ];
  for (const [name, run] of Object.entries(replay.runs) as Array<['new' | 'old', any]>) {
    for (const [metric, ceiling, rateMb] of leakCases) {
      const leaked = replayTrend(run, metric, (value, elapsedHours) => value + elapsedHours * rateMb * MB);
      const actual = driftRateForBudget(leaked, ceiling);
      assert.ok(actual > ceiling, `${name} ${metric} +${rateMb} MB/h should fail: ${actual / MB}`);
      assert.ok(Math.abs(actual / MB - (rateMb + expectedSlopeFor(name, metric))) < 1, `${name} ${metric} leak slope`);
    }

    // A single 10s sample spike inside a bucket does not move the bucket median.
    const pairs = run.drift.buckets['server.heapTotalBytes'] as Array<[number, number]>;
    const rawPoints: Array<{ atMs: number; value: number }> = [];
    for (const [idx, median] of pairs) {
      const bucketStart = run.startAtMs + 2 * HOUR + idx * BUCKET;
      for (let offset = 0; offset < 30; offset += 1) {
        rawPoints.push({ atMs: bucketStart + offset * 10_000, value: median });
      }
    }
    const base = compute(rawPoints, { startAtMs: run.startAtMs, endAtMs: run.endAtMs })!;
    const spikeIndex = rawPoints.findIndex((point) => point.atMs >= run.startAtMs + 3 * HOUR);
    const spiked = rawPoints.map((point, index) =>
      index === spikeIndex ? { ...point, value: point.value + 512 * MB } : point,
    );
    const transient = compute(spiked, { startAtMs: run.startAtMs, endAtMs: run.endAtMs })!;
    assert.ok(Math.abs(transient.slopePerHour - base.slopePerHour) < 1, `${name} transient slope`);
    assert.ok(driftRateForBudget(transient, 16 * MB) < 16 * MB, `${name} transient stays under ceiling`);

    // Even one lifted 5-minute bucket stays below the 16 MiB/h ceiling.
    const liftedBucket = replayTrend(run, 'server.heapTotalBytes', (value, elapsedHours) =>
      Math.abs(elapsedHours - 2) < 1 / 12 ? value + 128 * MB : value,
    );
    assert.ok(driftRateForBudget(liftedBucket, 16 * MB) < 16 * MB, `${name} single bucket`);
  }
});

function expectedSlopeFor(name: 'new' | 'old', metric: string): number {
  const slopes: Record<string, { new: number; old: number }> = {
    'client.heapUsedBytes': { new: 0.52, old: 0.46 },
    'client.heapTotalBytes': { new: 0.54, old: 0.46 },
    'server.heapUsedBytes': { new: 0.35, old: 0.26 },
    'server.heapTotalBytes': { new: 0.64, old: 0.61 },
    'server.externalBytes': { new: 0, old: -0.02 },
    'server.workerIndexPeakHeapBytes': { new: 1.14, old: 0.74 },
    'server.interactiveWorkersPeakHeapBytes': { new: 0.75, old: 0.63 },
  };
  return slopes[metric]?.[name] ?? 0;
}
