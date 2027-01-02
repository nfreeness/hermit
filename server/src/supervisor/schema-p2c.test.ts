import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSupervisorState, type SupervisorRunnerRecord, type SupervisorState } from './schema.js';

function oldState(): Record<string, unknown> {
  return {
    version: 1,
    owner: { pid: 1234, bootId: 'sup-boot', startedAt: '2026-01-01T00:00:00.000Z' },
    supervisorBuildKey: 'supersupersuper',
    activeRelease: {
      releaseAnchor: '/state/anchor',
      releaseBuildKey: 'releasekey',
      buildId: 'desktop@0.2.4',
      version: '0.2.4',
      apiDir: '/state/api',
      webDir: '/state/web',
    },
    api: null,
    runners: [],
    nextGeneration: 2,
    writeLease: { epoch: 0, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-000000000000.sock',
    apiSocketPath: null,
  };
}

function runnerRecord(overrides: Partial<SupervisorRunnerRecord> = {}): SupervisorRunnerRecord {
  return {
    generation: 3,
    buildKey: 'runnerBuildKey000000001',
    pid: 4242,
    processStart: 'start-token',
    socketPath: 'run/runner-3-abcdef12.sock',
    startedAt: '2026-01-01T00:00:00.000Z',
    state: 'active',
    lastEventSeq: 17,
    lastHeartbeatAt: '2026-01-01T00:00:01.000Z',
    ...overrides,
  };
}

test('old P2a/P2b supervisor.json remains valid and gets empty defaults for new fields', () => {
  const parsed = parseSupervisorState(oldState());
  assert.ok(parsed);
  assert.deepEqual(parsed.runners, []);
  assert.deepEqual(parsed.outboxPendingReplay, []);
  assert.deepEqual(parsed.activeExports, []);
  assert.equal(parsed.activeExportsVersion, 0);
  assert.equal(parsed.activeExportsUnknown, false);

  // Old file with non-empty runners [] only; a legacy file with no runners key is invalid.
  const missingRunners = oldState();
  delete missingRunners.runners;
  assert.equal(parseSupervisorState(missingRunners), null);
});

test('SupervisorState round-trips new fields and full runner records', () => {
  const state: SupervisorState = {
    ...(oldState() as unknown as SupervisorState),
    runners: [
      runnerRecord(),
      runnerRecord({
        generation: 4,
        state: 'retired',
        retiredAt: '2026-01-01T01:00:00.000Z',
        deathReason: 'shutdown',
        outboxDrained: {
          observedThroughSeq: 21,
          appliedCriticalSeq: 9,
          drainedAt: '2026-01-01T01:01:00.000Z',
          apiBootId: 'api-boot-1',
        },
      }),
      runnerRecord({
        generation: 5,
        state: 'dead',
        deadAt: '2026-01-01T02:00:00.000Z',
        deathReason: 'runner_dead',
      }),
      runnerRecord({
        generation: 6,
        state: 'unresponsive',
        unresponsiveFrom: 'draining',
      }),
    ],
    outboxPendingReplay: [4, 5],
    activeExports: [3, '4'],
    activeExportsVersion: 7,
    activeExportsUnknown: true,
  };
  const parsed = parseSupervisorState(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(parsed, state);
});

test('runner records are validated strictly field by field', () => {
  const base = runnerRecord();
  const stateWith = (runner: unknown): unknown => ({ ...oldState(), runners: [runner] });
  assert.ok(parseSupervisorState(stateWith(base)));
  for (const field of ['generation', 'buildKey', 'pid', 'socketPath', 'startedAt', 'state'] as const) {
    const broken: Record<string, unknown> = { ...base };
    delete broken[field];
    assert.equal(parseSupervisorState(stateWith(broken)), null, `missing ${field}`);
  }
  for (const [field, value] of [
    ['generation', 0],
    ['generation', -1],
    ['generation', 1.5],
    ['buildKey', ''],
    ['pid', 0],
    ['socketPath', ''],
    ['startedAt', ''],
    ['state', 'stopped'],
    ['processStart', ''],
    ['lastEventSeq', -1],
    ['lastHeartbeatAt', ''],
    ['retiredAt', 7],
    ['deadAt', ''],
    ['deathReason', ''],
    ['unresponsiveFrom', 'unresponsive'],
    ['unresponsiveFrom', 'retired'],
    ['unresponsiveFrom', 'dead'],
    ['unresponsiveFrom', ''],
    ['unresponsiveFrom', 1],
  ] as const) {
    assert.equal(parseSupervisorState(stateWith({ ...base, [field]: value })), null, `${field}=${String(value)}`);
  }
  for (const origin of ['trial', 'active', 'draining'] as const) {
    const parsed = parseSupervisorState(stateWith({ ...base, state: 'unresponsive', unresponsiveFrom: origin }));
    assert.equal(parsed?.runners[0]?.state, 'unresponsive');
    assert.equal(parsed?.runners[0]?.unresponsiveFrom, origin);
  }
  // Legacy unresponsive records without unresponsiveFrom stay valid.
  const legacyUnresponsive = parseSupervisorState(stateWith({ ...base, state: 'unresponsive' }));
  assert.ok(legacyUnresponsive);
  assert.equal(Object.hasOwn(legacyUnresponsive.runners[0] ?? {}, 'unresponsiveFrom'), false);
  for (const badDrained of [
    null,
    'drained',
    {},
    { observedThroughSeq: 1, appliedCriticalSeq: 1, drainedAt: 'now' },
    { observedThroughSeq: -1, appliedCriticalSeq: 1, drainedAt: 'now', apiBootId: 'api' },
    { observedThroughSeq: 1, appliedCriticalSeq: 1.5, drainedAt: 'now', apiBootId: 'api' },
    { observedThroughSeq: 1, appliedCriticalSeq: 1, drainedAt: '', apiBootId: 'api' },
    { observedThroughSeq: 1, appliedCriticalSeq: 1, drainedAt: 'now', apiBootId: '' },
  ]) {
    assert.equal(parseSupervisorState(stateWith({ ...base, outboxDrained: badDrained })), null);
  }
  assert.equal(parseSupervisorState({ ...oldState(), runners: ['not-a-record'] }), null);
});

test('top-level new fields reject malformed values', () => {
  for (const [field, value] of [
    ['outboxPendingReplay', [0]],
    ['outboxPendingReplay', [-1]],
    ['outboxPendingReplay', [1.5]],
    ['outboxPendingReplay', ['1']],
    ['outboxPendingReplay', null],
    ['activeExports', [true]],
    ['activeExports', [{}]],
    ['activeExports', '3'],
    ['activeExportsVersion', -1],
    ['activeExportsVersion', 1.5],
    ['activeExportsVersion', '1'],
    ['activeExportsUnknown', 'true'],
    ['activeExportsUnknown', 1],
  ] as const) {
    assert.equal(parseSupervisorState({ ...oldState(), [field]: value }), null, `${field}=${JSON.stringify(value)}`);
  }
  const parsed = parseSupervisorState({ ...oldState(), activeExports: ['3', 4] });
  assert.deepEqual(parsed?.activeExports, ['3', 4]);
});
