import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RUNNER_RETIRED_RECORD_LIMIT,
  activateRunner,
  adoptRunner,
  allocateGeneration,
  markDead,
  markDraining,
  markRetired,
  markUnresponsive,
  pruneRetired,
  recoverRunner,
  registerRunner,
} from './runners.js';
import type { SupervisorRunnerRecord, SupervisorState } from './schema.js';

function baseState(overrides: Partial<SupervisorState> = {}): SupervisorState {
  return {
    version: 1,
    owner: { pid: 100, bootId: 'sup-boot-1', startedAt: '2027-01-01T00:00:00.000Z' },
    supervisorBuildKey: 'supKey00000001',
    activeRelease: {
      releaseAnchor: 'runtime/anchor-1',
      releaseBuildKey: 'relKey00000001',
      buildId: 'desktop@1.0.0',
      version: '1.0.0',
      apiDir: 'runtime/api/api-1',
      webDir: 'runtime/web/web-1',
    },
    api: null,
    runners: [],
    nextGeneration: 0,
    writeLease: { epoch: 0, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-test.sock',
    apiSocketPath: null,
    outboxPendingReplay: [],
    activeExports: [],
    activeExportsVersion: 0,
    activeExportsUnknown: false,
    ...overrides,
  };
}

function record(generation: number, state: SupervisorRunnerRecord['state'] = 'trial'): SupervisorRunnerRecord {
  return {
    generation,
    buildKey: `runnerKey000000${generation}`,
    pid: 5000 + generation,
    socketPath: `run/runner-${generation}-abcdef12.sock`,
    startedAt: '2027-01-01T00:00:00.000Z',
    state,
  };
}

function must(result: ReturnType<typeof registerRunner>): SupervisorState {
  assert.equal(result.ok, true, result.ok ? '' : result.reason);
  return result.ok ? result.state : baseState();
}

function expectFail(result: unknown, reason: string): void {
  const failed = result as { ok: boolean; reason?: string };
  assert.equal(failed.ok, false, `expected failure ${reason}`);
  assert.equal(failed.reason, reason);
}

test('allocateGeneration goes nextGeneration+1, never reuses and rejects overflow', () => {
  const first = allocateGeneration(baseState());
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.generation, 1);
  assert.equal(first.state.nextGeneration, 1);
  const second = allocateGeneration(first.state);
  assert.equal(second.ok && second.generation, 2);
  // Retiring generation 1 does not free the counter.
  const retired = must(
    markRetired(must(registerRunner(first.state, record(1))), 1, { at: '2027-01-01T00:00:02.000Z' }),
  );
  const third = allocateGeneration(retired);
  assert.equal(third.ok && third.generation, 2);
  // Overflow at the safe integer bound is rejected, not wrapped.
  expectFail(allocateGeneration(baseState({ nextGeneration: Number.MAX_SAFE_INTEGER })), 'generation_exhausted');
  const penultimate = allocateGeneration(baseState({ nextGeneration: Number.MAX_SAFE_INTEGER - 2 }));
  assert.equal(penultimate.ok, true);
  if (penultimate.ok) {
    assert.equal(penultimate.generation, Number.MAX_SAFE_INTEGER - 1);
    const max = allocateGeneration(penultimate.state);
    assert.equal(max.ok, true);
    if (max.ok) {
      assert.equal(max.generation, Number.MAX_SAFE_INTEGER);
      expectFail(allocateGeneration(max.state), 'generation_exhausted');
    }
  }
  expectFail(allocateGeneration(baseState({ nextGeneration: -1 })), 'generation_exhausted');
  expectFail(allocateGeneration(baseState({ nextGeneration: 1.5 })), 'generation_exhausted');
});

test('registerRunner accepts allocated trial records only and keeps input immutable', () => {
  const allocated = allocateGeneration(baseState());
  assert.equal(allocated.ok, true);
  if (!allocated.ok) return;
  const original = allocated.state;
  const registered = registerRunner(original, record(1));
  assert.equal(registered.ok, true);
  if (!registered.ok) return;
  assert.equal(registered.state.runners.length, 1);
  assert.equal(registered.state.runners[0]?.state, 'trial');
  assert.equal(original.runners.length, 0);
  expectFail(registerRunner(original, record(1, 'active')), 'invalid_transition');
  expectFail(registerRunner(original, { ...record(1), generation: 0 }), 'runner_invalid_generation');
  expectFail(registerRunner(original, { ...record(1), generation: 1.5 }), 'runner_invalid_generation');
  expectFail(registerRunner(baseState({ nextGeneration: 0 }), record(1)), 'runner_generation_not_allocated');
  expectFail(registerRunner(registered.state, record(1)), 'runner_already_exists');
});

test('activateRunner promotes trial to active and rejects other states', () => {
  const s1 = must(registerRunner(baseState({ nextGeneration: 1 }), record(1)));
  const active = activateRunner(s1, 1, { heartbeatAt: '2027-01-01T00:00:01.000Z' });
  assert.equal(active.ok, true);
  if (!active.ok) return;
  assert.equal(active.state.runners[0]?.state, 'active');
  assert.equal(active.state.runners[0]?.lastHeartbeatAt, '2027-01-01T00:00:01.000Z');
  // Idempotent.
  const again = activateRunner(active.state, 1);
  assert.equal(again.ok, true);
  const unresponsive = must(markUnresponsive(active.state, 1));
  expectFail(activateRunner(unresponsive, 1), 'invalid_transition');
  const retired = must(markRetired(active.state, 1, { at: '2027-01-01T00:00:02.000Z' }));
  expectFail(activateRunner(retired, 1), 'invalid_transition');
  expectFail(activateRunner(s1, 99), 'runner_not_found');
});

test('adoptRunner is idempotent, advances nextGeneration and rejects conflicting records', () => {
  const base = baseState({ nextGeneration: 3 });
  const adopted = adoptRunner(base, record(5, 'active'));
  assert.equal(adopted.ok, true);
  if (!adopted.ok) return;
  assert.equal(adopted.state.nextGeneration, 5);
  assert.equal(adopted.state.runners[0]?.generation, 5);
  // Same generation/build/socket/pid is idempotent.
  const again = adoptRunner(adopted.state, record(5, 'active'));
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.state.runners.length, 1);
  // Same generation with another socket/pid/build conflicts.
  expectFail(
    adoptRunner(adopted.state, { ...record(5, 'active'), socketPath: 'run/other.sock' }),
    'runner_already_exists',
  );
  expectFail(adoptRunner(adopted.state, { ...record(5, 'active'), pid: 1 }), 'runner_already_exists');
  expectFail(
    adoptRunner(adopted.state, { ...record(5, 'active'), buildKey: 'otherKey000001' }),
    'runner_already_exists',
  );
  // Adopting a terminal record is not an adoption.
  expectFail(adoptRunner(base, record(6, 'retired')), 'invalid_transition');
  expectFail(adoptRunner(base, record(6, 'dead')), 'invalid_transition');
  expectFail(adoptRunner(base, { ...record(6), generation: 0 }), 'runner_invalid_generation');
});

test('markUnresponsive/recoverRunner preserve the live state and clear unresponsiveFrom', () => {
  const s1 = must(registerRunner(baseState({ nextGeneration: 1 }), record(1)));
  // trial -> unresponsive -> trial, then activation still works.
  const trialUnresponsive = markUnresponsive(s1, 1);
  assert.equal(trialUnresponsive.ok, true);
  if (!trialUnresponsive.ok) return;
  assert.equal(trialUnresponsive.state.runners[0]?.state, 'unresponsive');
  assert.equal(trialUnresponsive.state.runners[0]?.unresponsiveFrom, 'trial');
  // Idempotent, keeping the original live state.
  const trialAgain = markUnresponsive(trialUnresponsive.state, 1);
  assert.equal(trialAgain.ok, true);
  if (!trialAgain.ok) return;
  assert.equal(trialAgain.state.runners[0]?.unresponsiveFrom, 'trial');
  const recoveredTrial = recoverRunner(trialAgain.state, 1);
  assert.equal(recoveredTrial.ok, true);
  if (!recoveredTrial.ok) return;
  assert.equal(recoveredTrial.state.runners[0]?.state, 'trial');
  assert.equal(Object.hasOwn(recoveredTrial.state.runners[0] ?? {}, 'unresponsiveFrom'), false);
  const active = activateRunner(recoveredTrial.state, 1, { heartbeatAt: '2027-01-01T00:00:01.000Z' });
  assert.equal(active.ok, true);
  if (!active.ok) return;
  assert.equal(active.state.runners[0]?.state, 'active');
  assert.equal(active.state.runners[0]?.lastHeartbeatAt, '2027-01-01T00:00:01.000Z');
  // Idempotent activation; an unresponsive record cannot be activated directly.
  assert.equal(activateRunner(active.state, 1).ok, true);
  const activeUnresponsive = must(markUnresponsive(active.state, 1));
  assert.equal(activeUnresponsive.runners[0]?.state, 'unresponsive');
  assert.equal(activeUnresponsive.runners[0]?.unresponsiveFrom, 'active');
  expectFail(activateRunner(activeUnresponsive, 1), 'invalid_transition');
  const recoveredActive = recoverRunner(activeUnresponsive, 1);
  assert.equal(recoveredActive.ok, true);
  if (recoveredActive.ok) {
    assert.equal(recoveredActive.state.runners[0]?.state, 'active');
    assert.equal(Object.hasOwn(recoveredActive.state.runners[0] ?? {}, 'unresponsiveFrom'), false);
  }
  // Legacy unresponsive records without unresponsiveFrom fall back to active.
  const legacyUnresponsive = baseState({ nextGeneration: 1, runners: [record(1, 'unresponsive')] });
  const legacyRecovered = recoverRunner(legacyUnresponsive, 1);
  assert.equal(legacyRecovered.ok, true);
  if (legacyRecovered.ok) {
    assert.equal(legacyRecovered.state.runners[0]?.state, 'active');
    assert.equal(Object.hasOwn(legacyRecovered.state.runners[0] ?? {}, 'unresponsiveFrom'), false);
  }
  // Already healthy states are a no-op for recovery.
  for (const state of ['trial', 'active', 'draining'] as const) {
    const healthy = baseState({ nextGeneration: 1, runners: [record(1, state)] });
    const result = recoverRunner(healthy, 1);
    assert.equal(result.ok, true, state);
    if (result.ok) assert.equal(result.state.runners[0]?.state, state);
  }
  // draining -> unresponsive -> draining, and draining can still retire afterwards.
  const draining = markDraining(s1, 1);
  assert.equal(draining.ok, true);
  if (!draining.ok) return;
  assert.equal(draining.state.runners[0]?.state, 'draining');
  assert.equal(markDraining(draining.state, 1).ok, true);
  const drainingUnresponsive = must(markUnresponsive(draining.state, 1));
  assert.equal(drainingUnresponsive.runners[0]?.state, 'unresponsive');
  assert.equal(drainingUnresponsive.runners[0]?.unresponsiveFrom, 'draining');
  // Repeated unresponsive marking keeps the original state.
  assert.equal(must(markUnresponsive(drainingUnresponsive, 1)).runners[0]?.unresponsiveFrom, 'draining');
  const recoveredFromDraining = recoverRunner(drainingUnresponsive, 1);
  assert.equal(recoveredFromDraining.ok, true);
  if (!recoveredFromDraining.ok) return;
  assert.equal(recoveredFromDraining.state.runners[0]?.state, 'draining');
  assert.equal(Object.hasOwn(recoveredFromDraining.state.runners[0] ?? {}, 'unresponsiveFrom'), false);
  const retiredFromDraining = markRetired(recoveredFromDraining.state, 1, { at: '2027-01-01T00:00:02.000Z' });
  assert.equal(retiredFromDraining.ok, true);
  if (retiredFromDraining.ok) assert.equal(retiredFromDraining.state.runners[0]?.state, 'retired');
  // Transitions out of unresponsive clear the remembered state.
  const drainingFromUnresponsive = markDraining(drainingUnresponsive, 1);
  assert.equal(drainingFromUnresponsive.ok, true);
  if (drainingFromUnresponsive.ok) {
    assert.equal(drainingFromUnresponsive.state.runners[0]?.state, 'draining');
    assert.equal(Object.hasOwn(drainingFromUnresponsive.state.runners[0] ?? {}, 'unresponsiveFrom'), false);
  }
  const retiringUnresponsive = markRetired(drainingUnresponsive, 1, { at: '2027-01-01T00:00:03.000Z' });
  assert.equal(retiringUnresponsive.ok, true);
  if (retiringUnresponsive.ok) {
    assert.equal(retiringUnresponsive.state.runners[0]?.state, 'retired');
    assert.equal(Object.hasOwn(retiringUnresponsive.state.runners[0] ?? {}, 'unresponsiveFrom'), false);
  }
  const deadFromUnresponsive = markDead(trialUnresponsive.state, 1, { at: '2027-01-01T00:00:04.000Z' });
  assert.equal(deadFromUnresponsive.ok, true);
  if (deadFromUnresponsive.ok) {
    assert.equal(deadFromUnresponsive.state.runners[0]?.state, 'dead');
    assert.equal(Object.hasOwn(deadFromUnresponsive.state.runners[0] ?? {}, 'unresponsiveFrom'), false);
  }
  const staleTrial = baseState({
    nextGeneration: 1,
    runners: [{ ...record(1, 'trial'), unresponsiveFrom: 'draining' }],
  });
  const activatedStale = activateRunner(staleTrial, 1);
  assert.equal(activatedStale.ok, true);
  if (activatedStale.ok) {
    assert.equal(activatedStale.state.runners[0]?.state, 'active');
    assert.equal(Object.hasOwn(activatedStale.state.runners[0] ?? {}, 'unresponsiveFrom'), false);
  }
  const retired = must(markRetired(s1, 1, { at: '2027-01-01T00:00:02.000Z' }));
  expectFail(markUnresponsive(retired, 1), 'invalid_transition');
  expectFail(markDraining(retired, 1), 'invalid_transition');
  expectFail(recoverRunner(retired, 1), 'invalid_transition');
  expectFail(markUnresponsive(s1, 99), 'runner_not_found');
  expectFail(recoverRunner(s1, 99), 'runner_not_found');
  expectFail(markDraining(s1, 99), 'runner_not_found');
});

test('markRetired/markDead set terminal fields, manage outboxPendingReplay and are idempotent', () => {
  const s1 = must(registerRunner(baseState({ nextGeneration: 1 }), record(1)));
  const active = must(activateRunner(s1, 1));
  const retired = markRetired(active, 1, {
    at: '2027-01-01T00:00:05.000Z',
    deathReason: 'idle',
    pendingReplay: true,
  });
  assert.equal(retired.ok, true);
  if (!retired.ok) return;
  assert.equal(retired.state.runners[0]?.state, 'retired');
  assert.equal(retired.state.runners[0]?.retiredAt, '2027-01-01T00:00:05.000Z');
  assert.equal(retired.state.runners[0]?.deathReason, 'idle');
  assert.deepEqual(retired.state.outboxPendingReplay, [1]);
  // Idempotent, and repeated pendingReplay does not duplicate the generation.
  const retiredAgain = markRetired(retired.state, 1, {
    at: '2027-01-01T00:00:06.000Z',
    pendingReplay: true,
  });
  assert.equal(retiredAgain.ok, true);
  if (retiredAgain.ok) {
    assert.equal(retiredAgain.state.runners[0]?.retiredAt, '2027-01-01T00:00:05.000Z');
    assert.deepEqual(retiredAgain.state.outboxPendingReplay, [1]);
  }
  // Terminal records cannot cross to each other.
  expectFail(markDead(retired.state, 1, { at: '2027-01-01T00:00:07.000Z' }), 'invalid_transition');
  expectFail(markRetired(active, 99, { at: '2027-01-01T00:00:05.000Z' }), 'runner_not_found');

  // pendingReplay on an already-terminal record still records the generation once.
  const retiredWithPending = markRetired(retired.state, 1, {
    at: '2027-01-01T00:00:06.000Z',
    pendingReplay: true,
  });
  assert.equal(retiredWithPending.ok, true);
  if (retiredWithPending.ok) assert.deepEqual(retiredWithPending.state.outboxPendingReplay, [1]);

  const s2 = must(registerRunner(baseState({ nextGeneration: 2 }), record(2)));
  const dead = markDead(must(markUnresponsive(s2, 2)), 2, {
    at: '2027-01-01T00:00:08.000Z',
    deathReason: 'heartbeat_timeout',
    pendingReplay: true,
  });
  assert.equal(dead.ok, true);
  if (dead.ok) {
    const rec = dead.state.runners.find((item) => item.generation === 2);
    assert.equal(rec?.state, 'dead');
    assert.equal(rec?.deadAt, '2027-01-01T00:00:08.000Z');
    assert.equal(rec?.deathReason, 'heartbeat_timeout');
    assert.deepEqual(dead.state.outboxPendingReplay, [2]);
    assert.equal(markDead(dead.state, 2, { at: 'later' }).ok, true);
    expectFail(markRetired(dead.state, 2, { at: 'later' }), 'invalid_transition');
    expectFail(markUnresponsive(dead.state, 2), 'invalid_transition');
  }
});

test('pruneRetired keeps live records and the 32 most recent retired/dead records', () => {
  assert.equal(RUNNER_RETIRED_RECORD_LIMIT, 32);
  const baseTime = Date.parse('2027-01-01T00:00:00.000Z');
  const runners: SupervisorRunnerRecord[] = [];
  // Live record registered first must survive regardless of age.
  runners.push(record(1, 'active'));
  for (let index = 0; index < 40; index += 1) {
    const generation = 10 + index;
    const at = new Date(baseTime + index * 1000).toISOString();
    runners.push({
      ...record(generation, index % 2 === 0 ? 'retired' : 'dead'),
      ...(index % 2 === 0 ? { retiredAt: at } : { deadAt: at }),
    });
  }
  const state = baseState({ nextGeneration: 100, runners });
  const pruned = pruneRetired(state);
  assert.equal(pruned.runners.length, 33);
  assert.equal(
    pruned.runners.some((item) => item.generation === 1),
    true,
  );
  const keptTerminal = pruned.runners.filter((item) => item.generation !== 1).map((item) => item.generation);
  assert.equal(keptTerminal.length, 32);
  // The 8 oldest terminal records (generations 10..17) are dropped; newest 32 remain.
  for (let generation = 10; generation < 18; generation += 1) {
    assert.equal(keptTerminal.includes(generation), false, `generation ${generation} should be pruned`);
  }
  for (let generation = 18; generation < 50; generation += 1) {
    assert.equal(keptTerminal.includes(generation), true, `generation ${generation} should be kept`);
  }
  assert.equal(state.runners.length, 41);
  // Equal/unknown terminal timestamps fall back to generation ascending (higher survives).
  const untimed = baseState({
    nextGeneration: 100,
    runners: Array.from({ length: 35 }, (_, index) => record(60 + index, 'retired')),
  });
  const prunedUntimed = pruneRetired(untimed);
  assert.equal(prunedUntimed.runners.length, 32);
  assert.deepEqual(
    prunedUntimed.runners.map((item) => item.generation),
    Array.from({ length: 32 }, (_, index) => 63 + index),
  );
  // No-op when under the limit returns the same array reference.
  assert.equal(pruneRetired(baseState()).runners.length, 0);
  // Transitions prune automatically.
  const withExcess = baseState({
    nextGeneration: 100,
    runners: Array.from({ length: 33 }, (_, index) => ({
      ...record(10 + index, 'retired'),
      retiredAt: new Date(baseTime + index * 1000).toISOString(),
    })),
  });
  const addedState = registerRunner(withExcess, record(100, 'trial'));
  assert.equal(addedState.ok, true);
  if (addedState.ok) {
    assert.equal(addedState.state.runners.length, 33);
    assert.equal(
      addedState.state.runners.some((item) => item.generation === 10),
      false,
    );
    assert.equal(
      addedState.state.runners.some((item) => item.generation === 100),
      true,
    );
  }
});
