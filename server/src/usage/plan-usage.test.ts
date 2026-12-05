import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// `plan-usage` imports the probe, which imports config at module load.
process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-plan-usage-'));

const { createPlanUsageService } = await import('./plan-usage.js');
const { PlanUsageProbeError } = await import('./probe.js');
import type { PlanUsageData } from './normalize.js';

function data(over: Partial<PlanUsageData> = {}): PlanUsageData {
  return {
    mode: 'subscription',
    subscriptionType: 'max',
    available: true,
    rows: [
      {
        id: 'five_hour',
        group: 'session',
        percent: 42,
        resetsAt: '2026-11-12T12:00:00.000Z',
        severity: 'normal',
        isActive: true,
      },
    ],
    extraUsage: null,
    ...over,
  };
}

test('the first request probes; the next one inside the TTL is a cache hit', async () => {
  let now = 1_000_000;
  let calls = 0;
  const service = createPlanUsageService({
    now: () => now,
    probe: async () => {
      calls += 1;
      return data();
    },
    entryTtlMs: 30_000,
  });

  const first = await service.get();
  assert.equal(calls, 1);
  assert.equal(first.fromCache, false);
  assert.equal(first.mode, 'subscription');

  now += 10_000;
  const second = await service.get();
  assert.equal(calls, 1);
  assert.equal(second.fromCache, true);
  assert.equal(second.dataAt, first.dataAt);
  assert.ok(Date.parse(second.fetchedAt) > Date.parse(second.dataAt));
});

test('concurrent entry and force requests share one probe', async () => {
  const now = 1_000_000;
  let calls = 0;
  let resolveProbe: ((value: PlanUsageData) => void) | null = null;
  const service = createPlanUsageService({
    now: () => now,
    probe: () => {
      calls += 1;
      return new Promise<PlanUsageData>((resolve) => {
        resolveProbe = resolve;
      });
    },
  });

  const first = service.get();
  const forced = service.get({ force: true });
  assert.equal(calls, 1);
  resolveProbe!(data());
  const [left, right] = await Promise.all([first, forced]);
  assert.equal(left, right);
});

test('force is coalesced for a short interval, then probes again', async () => {
  let now = 1_000_000;
  let calls = 0;
  const service = createPlanUsageService({
    now: () => now,
    probe: async () => {
      calls += 1;
      return data();
    },
    forceMinIntervalMs: 1_500,
  });

  await service.get();
  now += 500;
  const cached = await service.get({ force: true });
  assert.equal(calls, 1);
  assert.equal(cached.fromCache, true);

  now += 2_000;
  await service.get({ force: true });
  assert.equal(calls, 2);
});

test('sustained force traffic is rate-limited, but a retry still probes', async () => {
  let now = 1_000_000;
  let calls = 0;
  const service = createPlanUsageService({
    now: () => now,
    probe: async () => {
      calls += 1;
      return data();
    },
    forceMinIntervalMs: 0,
    forceWindowMs: 60_000,
    forceMaxPerWindow: 2,
  });

  await service.get();
  now += 2_000;
  await service.get({ force: true });
  now += 2_000;
  await service.get({ force: true });
  assert.equal(calls, 3);

  now += 2_000;
  const limited = await service.get({ force: true });
  assert.equal(calls, 3);
  assert.equal(limited.fromCache, true);

  now += 60_000;
  await service.get({ force: true });
  assert.equal(calls, 4);
});

test('failure backs off and never returns a fake success', async () => {
  let now = 1_000_000;
  let calls = 0;
  const service = createPlanUsageService({
    now: () => now,
    probe: async () => {
      calls += 1;
      throw new PlanUsageProbeError('timeout');
    },
    failureBackoffMs: 60_000,
  });

  const first = await service.get();
  assert.equal(calls, 1);
  assert.equal(first.mode, 'unknown');
  assert.equal(first.errorCode, 'timeout');
  assert.equal(first.available, false);

  now += 10_000;
  const backedOff = await service.get();
  assert.equal(calls, 1);
  assert.equal(backedOff.errorCode, 'timeout');

  now += 60_000;
  await service.get();
  assert.equal(calls, 2);
});

test('a failed refresh keeps the last known snapshot and marks it stale', async () => {
  let now = 1_000_000;
  let calls = 0;
  const service = createPlanUsageService({
    now: () => now,
    probe: async () => {
      calls += 1;
      if (calls === 1) return data();
      throw new PlanUsageProbeError('auth');
    },
    entryTtlMs: 30_000,
    failureBackoffMs: 60_000,
  });

  const first = await service.get();
  now += 31_000;
  const stale = await service.get();
  assert.equal(calls, 2);
  assert.equal(stale.errorCode, 'auth');
  assert.equal(stale.fromCache, true);
  assert.equal(stale.rows.length, first.rows.length);
  assert.equal(stale.dataAt, first.dataAt);
});

test('a successful unknown probe is not an error snapshot', async () => {
  const service = createPlanUsageService({
    now: () => 1_000_000,
    probe: async () => data({ mode: 'unknown', subscriptionType: null, available: false, rows: [] }),
  });

  const snapshot = await service.get();
  assert.equal(snapshot.mode, 'unknown');
  assert.equal(snapshot.errorCode, undefined);
});

test('an API-mode snapshot stays cached longer than a subscription snapshot', async () => {
  let now = 1_000_000;
  let calls = 0;
  const service = createPlanUsageService({
    now: () => now,
    probe: async () => {
      calls += 1;
      return data({ mode: 'api', subscriptionType: null, available: false, rows: [] });
    },
    entryTtlMs: 30_000,
    apiModeTtlMs: 180_000,
  });

  await service.get();
  now += 60_000;
  const cached = await service.get();
  assert.equal(calls, 1);
  assert.equal(cached.fromCache, true);

  now += 130_000;
  await service.get();
  assert.equal(calls, 2);
});

test('force is coalesced even when a failed probe left no snapshot', async () => {
  let now = 1_000_000;
  let calls = 0;
  const service = createPlanUsageService({
    now: () => now,
    probe: async () => {
      calls += 1;
      throw new PlanUsageProbeError('timeout');
    },
    forceMinIntervalMs: 1_500,
  });

  const first = await service.get({ force: true });
  assert.equal(calls, 1);
  assert.equal(first.errorCode, 'timeout');
  assert.equal(first.fromCache, false);

  now += 500;
  const replayed = await service.get({ force: true });
  assert.equal(calls, 1);
  assert.equal(replayed.errorCode, 'timeout');
  assert.equal(replayed.fromCache, true);

  now += 2_000;
  await service.get({ force: true });
  assert.equal(calls, 2);
});

test('the first probe gets the longer cold-start timeout', async () => {
  const timeouts: number[] = [];
  const service = createPlanUsageService({
    now: () => 1_000_000,
    probe: async ({ timeoutMs }) => {
      timeouts.push(timeoutMs);
      return data();
    },
    entryTtlMs: 0,
  });

  await service.get();
  await service.get();
  assert.deepEqual(timeouts, [15_000, 8_000]);
});
