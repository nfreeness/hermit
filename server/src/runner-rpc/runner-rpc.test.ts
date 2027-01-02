import assert from 'node:assert/strict';
import test from 'node:test';
import { fenceRunnerRequest } from './fence.js';
import {
  RUNNER_RPC_IDEMPOTENCY_CAPACITY,
  RUNNER_RPC_IDEMPOTENCY_TTL_MS,
  RunnerRpcIdempotencyTable,
} from './idempotency.js';
import {
  RUNNER_RPC_IDEMPOTENT_METHODS,
  RUNNER_RPC_METHOD,
  RUNNER_RPC_REVERSE_METHODS,
  type RunnerRpcMethod,
} from './methods.js';
import {
  RUNNER_RPC_ERROR_CODES,
  type RunnerRpcError,
  type RunnerRpcLease,
  type RunnerRpcMethodMap,
  type RunnerRpcParams,
  type RunnerRpcResult,
} from './types.js';

const BOOT = 'api-boot-1';

function lease(state: RunnerRpcLease['state'], overrides: Partial<RunnerRpcLease> = {}): RunnerRpcLease {
  return {
    epoch: 3,
    state,
    holder: { apiBootId: BOOT },
    ...overrides,
  };
}

test('fenceRunnerRequest accepts held/releasing requests and only held reverse frames', () => {
  for (const state of ['held', 'releasing'] as const) {
    const result = fenceRunnerRequest({
      cachedLease: lease(state),
      writeEpoch: 3,
      apiBootId: BOOT,
      direction: 'request',
    });
    assert.deepEqual(result, { ok: true }, state);
  }
  for (const state of ['held'] as const) {
    const result = fenceRunnerRequest({
      cachedLease: lease(state),
      writeEpoch: 3,
      apiBootId: BOOT,
      direction: 'reverse',
    });
    assert.deepEqual(result, { ok: true }, state);
  }
  // Reverse frames are strictly `held`: releasing is not enough.
  assert.deepEqual(
    fenceRunnerRequest({
      cachedLease: lease('releasing'),
      writeEpoch: 3,
      apiBootId: BOOT,
      direction: 'reverse',
    }),
    { ok: false, errorCode: 'write_lease_stale', reason: 'not_activated' },
  );
});

test('fenceRunnerRequest rejects granted as not_activated for both directions', () => {
  for (const direction of ['request', 'reverse'] as const) {
    assert.deepEqual(
      fenceRunnerRequest({
        cachedLease: lease('granted'),
        writeEpoch: 3,
        apiBootId: BOOT,
        direction,
      }),
      { ok: false, errorCode: 'write_lease_stale', reason: 'not_activated' },
      direction,
    );
  }
});

test('fenceRunnerRequest rejects free, stale epochs and non-holder identities', () => {
  for (const direction of ['request', 'reverse'] as const) {
    const free = fenceRunnerRequest({
      cachedLease: lease('free', { holder: null }),
      writeEpoch: 3,
      apiBootId: BOOT,
      direction,
    });
    assert.deepEqual(free, { ok: false, errorCode: 'write_lease_stale', reason: 'not_holder' }, direction);
    // A free lease that somehow still carries a stale holder is also not usable.
    const freeWithHolder = fenceRunnerRequest({
      cachedLease: lease('free'),
      writeEpoch: 3,
      apiBootId: BOOT,
      direction,
    });
    assert.deepEqual(freeWithHolder, { ok: false, errorCode: 'write_lease_stale', reason: 'not_holder' }, direction);
    const wrongEpoch = fenceRunnerRequest({
      cachedLease: lease('held'),
      writeEpoch: 2,
      apiBootId: BOOT,
      direction,
    });
    assert.deepEqual(wrongEpoch, { ok: false, errorCode: 'write_lease_stale', reason: 'stale_epoch' }, direction);
    const wrongHolder = fenceRunnerRequest({
      cachedLease: lease('held'),
      writeEpoch: 3,
      apiBootId: 'api-boot-other',
      direction,
    });
    assert.deepEqual(wrongHolder, { ok: false, errorCode: 'write_lease_stale', reason: 'not_holder' }, direction);
  }
  // Precedence: stale epoch is reported before holder/state mismatches.
  assert.deepEqual(
    fenceRunnerRequest({
      cachedLease: lease('granted', { epoch: 4, holder: { apiBootId: 'other' } }),
      writeEpoch: 3,
      apiBootId: BOOT,
      direction: 'request',
    }),
    { ok: false, errorCode: 'write_lease_stale', reason: 'stale_epoch' },
  );
});

test('idempotency table caches by (method, key), expires after TTL and refreshes LRU order', () => {
  assert.equal(RUNNER_RPC_IDEMPOTENCY_TTL_MS, 10 * 60 * 1000);
  assert.equal(RUNNER_RPC_IDEMPOTENCY_CAPACITY, 4096);
  let now = 1_000;
  const table = new RunnerRpcIdempotencyTable<string>({
    ttlMs: 100,
    capacity: 2,
    now: () => now,
  });
  table.set('run.start', 'k1', 'r1');
  table.set('run.start', 'k2', 'r2');
  // Same key under a different method is a separate entry.
  assert.deepEqual(table.get('run.command', 'k1'), { hit: false });
  // Touch k1 so k2 becomes the least-recently used entry.
  assert.deepEqual(table.get('run.start', 'k1'), { hit: true, result: 'r1', storedAt: 1_000 });
  table.set('run.start', 'k3', 'r3');
  assert.equal(table.size, 2);
  assert.deepEqual(table.get('run.start', 'k2'), { hit: false });
  assert.deepEqual(table.get('run.start', 'k3'), { hit: true, result: 'r3', storedAt: 1_000 });
  // Overwrite refreshes the stored value and timestamp.
  now = 1_050;
  table.set('run.start', 'k1', 'r1-new');
  assert.deepEqual(table.get('run.start', 'k1'), { hit: true, result: 'r1-new', storedAt: 1_050 });
  // TTL boundary: elapsed === ttlMs expires.
  now = 1_150;
  assert.deepEqual(table.get('run.start', 'k1'), { hit: false });
  assert.equal(table.size, 1); // expired entry removed
  now = 1_200;
  assert.equal(table.prune(), 1);
  assert.equal(table.size, 0);
});

test('method names and error codes are unique and cover the frozen RPC surface', () => {
  const methods = Object.values(RUNNER_RPC_METHOD);
  assert.equal(new Set(methods).size, methods.length);
  const required: RunnerRpcMethod[] = [
    'runner.hello',
    'runner.ping',
    'runner.stats',
    'run.subscribe',
    'run.start',
    'run.status',
    'run.command',
    'run.resync',
    'runner.overview',
    'runner.session.query',
    'runner.diagnostics',
    'session.waitIdle',
    'session.releaseLiveRun',
    'export.liveGap',
    'export.markFlushed',
    'session.setRuntimeState',
    'session.getRuntimeState',
    'session.title.auto',
    'tasks.inventory.get',
    'tasks.inventory.markStale',
    'tasks.inventory.clear',
    'terminal.create',
    'terminal.attach',
    'terminal.input',
    'terminal.resize',
    'terminal.detach',
    'terminal.terminate',
    'terminal.list',
    'terminal.relayAttach',
    'terminal.relayDetach',
    'terminal.relayHeartbeat',
    'outbox.pull',
    'outbox.ack',
    'outbox.nudge',
    'outbox.drained',
    'outboxPendingReplay',
    'runner.revokeDevice',
    'runner.drain',
    'runner.ensure',
    'runner.shutdown',
    'interrupted.list',
    'interrupted.subscribe',
    'interrupted.ack',
    'runner.handoff',
    'runner.handoff.ack',
    'api.goal.read',
    'api.session.context.read',
    'session.effort.read',
    'session.busy.query',
    'attachments.resolve',
  ];
  for (const method of required) {
    assert.ok(methods.includes(method), `missing method ${method}`);
  }
  for (const method of RUNNER_RPC_IDEMPOTENT_METHODS) {
    assert.ok(methods.includes(method), `idempotent method not declared: ${method}`);
  }
  for (const method of RUNNER_RPC_REVERSE_METHODS) {
    assert.ok(methods.includes(method), `reverse method not declared: ${method}`);
  }
  const requiredErrors = [
    'run_not_found',
    'run_ended',
    'session_busy',
    'terminal_not_owned',
    'session_owned_elsewhere',
    'write_lease_stale',
    'runner_unavailable',
    'runner_timeout',
    'rpc_capability_unsupported',
    'rpc_version_unsupported',
    'runner_start_failed',
    'runner_not_running',
    'terminal_unavailable',
  ];
  for (const code of requiredErrors) {
    assert.ok((RUNNER_RPC_ERROR_CODES as readonly string[]).includes(code), `missing error code ${code}`);
  }
  assert.equal(new Set(RUNNER_RPC_ERROR_CODES).size, RUNNER_RPC_ERROR_CODES.length);
});

test('method map and error types cover declared methods and error codes', () => {
  const statusMethod: keyof RunnerRpcMethodMap = RUNNER_RPC_METHOD.runStatus;
  const statusParams = {} as RunnerRpcParams<typeof RUNNER_RPC_METHOD.runStatus>;
  const statusResult = {} as RunnerRpcResult<typeof RUNNER_RPC_METHOD.runStatus>;
  const error: RunnerRpcError = { code: 'run_not_found' };
  assert.equal(statusMethod, 'run.status');
  assert.equal(typeof statusParams, 'object');
  assert.equal(typeof statusResult, 'object');
  assert.equal(error.code, 'run_not_found');
});
