import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { SteadyStatus } from '../../scripts/perf-steady.mjs';
import {
  STEADY_IGNORED_FIELDS,
  hasInitialRender,
  nextSteadyState,
  quietSignature,
  signatureKey,
} from '../../scripts/perf-steady.mjs';

const budgets = JSON.parse(readFileSync(new URL('../perf/perf-budgets.json', import.meta.url), 'utf8'));

function status(overrides: Record<string, unknown> = {}): SteadyStatus {
  return {
    generation: 4,
    published: { context: 10, sessions: 2, detail: 1 },
    lastPublishAt: 1000,
    listenersActive: 20,
    timers: { timeouts: 1, intervals: 2, animationFrames: 0 },
    domNodes: 400,
    heap: { usedBytes: 1000 },
    ...overrides,
  } as SteadyStatus;
}

test('soak protocol declares steady-state and drift settings for soak only', () => {
  assert.deepEqual(budgets.protocol.soakSteadyState.modes, ['soak']);
  assert.equal(budgets.protocol.soakSteadyState.modes.includes('ci'), false);
  assert.equal(budgets.protocol.soakSteadyState.modes.includes('nightly'), false);
  assert.ok(budgets.protocol.soakSteadyState.quietMs > 0);
  assert.equal(budgets.protocol.soakDrift.warmupHours, 2);
  assert.equal(budgets.protocol.soakDrift.minWindowHours, 4);
  assert.equal(budgets.protocol.soakDrift.bucketMinutes, 5);
  assert.equal(budgets.protocol.soakDrift.zeroDrift.baselineBuckets, 5);
  assert.equal(budgets.protocol.soakDrift.zeroDrift.confirmBuckets, 3);
  assert.equal(budgets.protocol.earlyStop.ledger.absoluteConsecutiveSamples, 3);
  assert.equal(budgets.protocol.earlyStop.desktop.driftMinWindowHours, 4);
});

test('quiet signature ignores generation, context publish, added timers and heap', () => {
  assert.deepEqual(STEADY_IGNORED_FIELDS, ['generation', 'published.context', 'timers.added', 'heap']);
  const base = status();
  const noisy = status({
    generation: 99,
    published: { context: 55, sessions: 2, detail: 1 },
    timers: { timeouts: 1, intervals: 2, animationFrames: 0, added: 7 },
    heap: { usedBytes: 999999 },
    sessionsData: [{ id: 'new' }],
    context: { active: true },
  });
  const baseSig = quietSignature(base, null);
  const noisySig = quietSignature(noisy, null);
  assert.equal(signatureKey(baseSig), signatureKey(noisySig));
  const now = 1_000_000;
  const first = nextSteadyState(null, baseSig, now, { quietMs: 10_000 });
  assert.equal(first.ready, false);
  const stillQuiet = nextSteadyState(first, noisySig, now + 10_000, { quietMs: 10_000 });
  assert.equal(stillQuiet.quietSince, now);
  assert.equal(stillQuiet.ready, true);
});

test('every observable quiet counter change restarts the quiet window', () => {
  const base = quietSignature(status(), null);
  const variants = [
    status({ published: { context: 10, sessions: 3, detail: 1 } }),
    status({ published: { context: 10, sessions: 2, detail: 2 } }),
    status({ lastPublishAt: 2000 }),
    status({ listenersActive: 21 }),
    status({ timers: { timeouts: 2, intervals: 2, animationFrames: 0 } }),
    status({ timers: { timeouts: 1, intervals: 3, animationFrames: 0 } }),
    status({ timers: { timeouts: 1, intervals: 2, animationFrames: 1 } }),
    status({ domNodes: 401 }),
  ];
  for (const variant of variants) {
    assert.notEqual(signatureKey(quietSignature(variant, null)), signatureKey(base));
    const first = nextSteadyState(null, base, 0, { quietMs: 10_000 });
    const reset = nextSteadyState({ ...first, quietSince: 0 }, quietSignature(variant, null), 5_000, {
      quietMs: 10_000,
    });
    assert.equal(reset.quietSince, 5_000);
    assert.equal(reset.ready, false);
  }
});

test('steady state requires a full continuous quiet window', () => {
  const signature = quietSignature(status(), null);
  const first = nextSteadyState(null, signature, 1000, { quietMs: 10_000 });
  assert.deepEqual(first.ready, false);
  assert.equal(first.quietSince, 1000);
  assert.equal(nextSteadyState(first, signature, 10_999, { quietMs: 10_000 }).ready, false);
  assert.equal(nextSteadyState(first, signature, 11_000, { quietMs: 10_000 }).ready, true);
  assert.equal(nextSteadyState(null, signature, 5000, { quietMs: 0 }).ready, true);
});

test('quiet signature falls back to sample fields when status counters are absent', () => {
  const sig = quietSignature(
    { published: { sessions: 1, detail: 2 }, lastPublishAt: 1000 },
    {
      listeners: { active: 7 },
      timers: { timeouts: 1, intervals: 2, animationFrames: 3 },
      domNodes: 123,
    },
  );
  assert.equal(sig.listenersActive, 7);
  assert.deepEqual(sig.timers, { timeouts: 1, intervals: 2, animationFrames: 3 });
  assert.equal(sig.domNodes, 123);
});

test('hasInitialRender needs a sessions publish and a detail publish after the click', () => {
  assert.equal(hasInitialRender({ published: { sessions: 1, detail: 1 } }, 0), true);
  assert.equal(hasInitialRender({ published: { sessions: 0, detail: 1 } }, 0), false);
  assert.equal(hasInitialRender({ published: { sessions: 1, detail: 1 } }, 1), false);
  assert.equal(hasInitialRender({ published: { sessions: 1, detail: 2 } }, 1), true);
  assert.equal(
    hasInitialRender({ published: { sessions: 1, detail: 3 }, generation: 99, lastPublishAt: null }, 2),
    true,
  );
});
