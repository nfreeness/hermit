import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  arbitrateStartup,
  cleanupResidualApis,
  handoffCandidateOf,
  terminateVerifiedProcess,
  validateApiHello,
  verifyRoleProcess,
  type ProcessIdentityLike,
  type ProcessOps,
  type RecoveredApiIdentity,
} from './startup.js';
import type { IpcHello } from '../ipc/auth.js';
import type { SupervisorState } from './schema.js';

const API_COMMAND = 'node --import tsx /release/server/src/roles/api-main.ts --role=api';
const SUPERVISOR_COMMAND = 'node --import tsx /release/server/src/index.ts --role=supervisor';
const CANDIDATE_COMMAND = 'node --import tsx /new/server/src/index.ts --role=supervisor --handoff-candidate';
const OTHER_COMMAND = '/usr/bin/sleep 30';

function fakeOps(
  entries: Record<number, { identity: ProcessIdentityLike | null; alive: boolean }>,
  killToggles = true,
): ProcessOps & { kills: Array<{ pid: number; signal: string }> } {
  const kills: Array<{ pid: number; signal: string }> = [];
  return {
    kills,
    async identityOf(pid) {
      const entry = entries[pid];
      if (!entry) return null;
      // A dead process no longer resolves an identity.
      if (!entry.alive) return null;
      return entry.identity;
    },
    isAlive(pid) {
      return entries[pid]?.alive ?? false;
    },
    kill(pid, signal) {
      kills.push({ pid, signal });
      const entry = entries[pid];
      if (entry && killToggles) entry.alive = false;
    },
  };
}

function stateWithHandoff(handoff: SupervisorState['handoff']): SupervisorState {
  return {
    version: 1,
    owner: { pid: 100, bootId: 'old-sup', startedAt: '2026-01-01T00:00:00.000Z', processStart: 'sup-start' },
    supervisorBuildKey: 'old-key',
    activeRelease: {
      releaseAnchor: '/old',
      releaseBuildKey: 'old-key',
      buildId: 'old-build',
      version: '0.2.4',
      apiDir: '/old',
      webDir: '/old/web/dist',
    },
    api: null,
    runners: [],
    nextGeneration: 1,
    writeLease: { epoch: 1, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff,
    lastRollback: null,
    ipcSocketPath: 'run/ipc-old.sock',
    apiSocketPath: null,
    outboxPendingReplay: [],
    activeExports: [],
    activeExportsVersion: 0,
    activeExportsUnknown: false,
  };
}

test('verifyRoleProcess requires pid start token and matching role command', async () => {
  const ops = fakeOps({
    11: { identity: { startToken: 'start-11', command: API_COMMAND }, alive: true },
    12: { identity: { startToken: 'other-start', command: API_COMMAND }, alive: true },
    13: { identity: { startToken: 'start-13', command: OTHER_COMMAND }, alive: true },
    14: { identity: { startToken: 'start-14', command: SUPERVISOR_COMMAND }, alive: true },
    15: { identity: null, alive: true },
    16: { identity: { startToken: 'start-16', command: CANDIDATE_COMMAND }, alive: true },
  });
  assert.equal((await verifyRoleProcess({ pid: 11 }, 'api', ops)).status, 'match');
  assert.equal((await verifyRoleProcess({ pid: 11, processStart: 'start-11' }, 'api', ops)).status, 'match');
  assert.deepEqual(await verifyRoleProcess({ pid: 11, processStart: 'stale' }, 'api', ops), {
    status: 'mismatch',
    reason: 'process_start',
    identity: { startToken: 'start-11', command: API_COMMAND },
  });
  assert.equal((await verifyRoleProcess({ pid: 12 }, 'api', ops)).status, 'match');
  const wrongCommand = await verifyRoleProcess({ pid: 13 }, 'api', ops);
  assert.equal(wrongCommand.status, 'mismatch');
  assert.equal(wrongCommand.status === 'mismatch' && wrongCommand.reason, 'command');
  assert.equal((await verifyRoleProcess({ pid: 13 }, 'supervisor', ops)).status, 'mismatch');
  assert.equal((await verifyRoleProcess({ pid: 14 }, 'supervisor', ops)).status, 'match');
  assert.equal((await verifyRoleProcess({ pid: 14 }, 'api', ops)).status, 'mismatch');
  assert.deepEqual(await verifyRoleProcess({ pid: 99 }, 'api', ops), { status: 'dead' });
  assert.deepEqual(await verifyRoleProcess({ pid: 15 }, 'api', ops), {
    status: 'unverifiable',
    reason: 'identity_unavailable',
  });
  assert.equal((await verifyRoleProcess({ pid: 16 }, 'handoff_candidate', ops)).status, 'match');
  assert.equal(
    (await verifyRoleProcess({ pid: 16 }, 'handoff_candidate', { ...ops, isAlive: () => false })).status,
    'match',
  );
});

test('handoffCandidateOf reads prepared.candidate and committed.to', () => {
  assert.deepEqual(
    handoffCandidateOf({ state: 'prepared', candidate: { pid: 200, processStart: 'cand-start', bootId: 'cand' } }),
    { pid: 200, processStart: 'cand-start', bootId: 'cand' },
  );
  assert.deepEqual(handoffCandidateOf({ state: 'committed', to: { pid: 201 } }), { pid: 201 });
  assert.equal(handoffCandidateOf({ state: 'stable' }), null);
  assert.equal(handoffCandidateOf({ state: 'prepared', candidate: { pid: 0 } }), null);
});

test('arbitrateStartup rejects live candidate and live old owner, recovers when both are dead', async () => {
  assert.deepEqual(await arbitrateStartup(null), { kind: 'proceed', handoffRecovery: false });
  assert.deepEqual(await arbitrateStartup(stateWithHandoff({ state: 'stable' })), {
    kind: 'proceed',
    handoffRecovery: false,
  });

  const aliveCandidate = fakeOps({
    100: { identity: { startToken: 'sup-start', command: SUPERVISOR_COMMAND }, alive: false },
    200: { identity: { startToken: 'cand-start', command: CANDIDATE_COMMAND }, alive: true },
  });
  const prepared = stateWithHandoff({
    state: 'prepared',
    candidate: { pid: 200, processStart: 'cand-start', bootId: 'cand' },
  });
  const inProgress = await arbitrateStartup(prepared, aliveCandidate);
  assert.equal(inProgress.kind, 'reject');
  assert.equal(inProgress.kind === 'reject' && inProgress.reason, 'handoff_in_progress');
  assert.equal(inProgress.kind === 'reject' && inProgress.otherPid, 200);

  const unverifiableCandidate = fakeOps({
    100: { identity: null, alive: false },
    200: { identity: null, alive: true },
  });
  const unverifiable = await arbitrateStartup(prepared, unverifiableCandidate);
  assert.equal(unverifiable.kind === 'reject' && unverifiable.reason, 'handoff_in_progress');

  const aliveOwner = fakeOps({
    100: { identity: { startToken: 'sup-start', command: SUPERVISOR_COMMAND }, alive: true },
    200: { identity: { startToken: 'cand-start', command: CANDIDATE_COMMAND }, alive: false },
  });
  const liveOwner = await arbitrateStartup(prepared, aliveOwner);
  assert.equal(liveOwner.kind === 'reject' && liveOwner.reason, 'live_instance');
  assert.equal(liveOwner.kind === 'reject' && liveOwner.otherPid, 100);

  const bothDead = fakeOps({
    100: { identity: { startToken: 'sup-start', command: SUPERVISOR_COMMAND }, alive: false },
    200: { identity: { startToken: 'cand-start', command: CANDIDATE_COMMAND }, alive: false },
  });
  assert.deepEqual(await arbitrateStartup(prepared, bothDead), { kind: 'proceed', handoffRecovery: true });

  // Committed uses `to`; a recycled pid with a non-Hermit command counts as dead.
  const committed = stateWithHandoff({ state: 'committed', to: { pid: 201, processStart: 'to-start' } });
  const reusedPid = fakeOps({
    100: { identity: { startToken: 'sup-start', command: SUPERVISOR_COMMAND }, alive: false },
    201: { identity: { startToken: 'to-start', command: OTHER_COMMAND }, alive: true },
  });
  assert.deepEqual(await arbitrateStartup(committed, reusedPid), { kind: 'proceed', handoffRecovery: true });
});

test('terminateVerifiedProcess waits, SIGTERMs then SIGKILLs with structured logs', async () => {
  const events: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const log = {
    logAlways: (_level: 'warn' | 'info', message: string, data?: Record<string, unknown>) => {
      events.push({ message, ...(data ? { data } : {}) });
    },
  };

  // Exits on its own during the initial wait: no signal is sent.
  const selfExit = fakeOps({ 10: { identity: null, alive: true } });
  setTimeout(() => {
    selfExit.isAlive = () => false;
  }, 10);
  const waited = await terminateVerifiedProcess(10, { reason: 'takeover', waitMs: 500, pollMs: 5, ops: selfExit });
  assert.deepEqual(waited, { exited: true, signaled: false, killed: false });
  assert.deepEqual(selfExit.kills, []);

  // Exits on SIGTERM.
  const termExit = fakeOps({ 11: { identity: null, alive: true } });
  const termed = await terminateVerifiedProcess(11, {
    apiBootId: 'api-1',
    reason: 'stop',
    termMs: 500,
    pollMs: 5,
    ops: termExit,
    log,
  });
  assert.deepEqual(termed, { exited: true, signaled: true, killed: false });
  assert.deepEqual(termExit.kills, [{ pid: 11, signal: 'SIGTERM' }]);
  assert.ok(events.some((entry) => entry.message === 'api_unresponsive' && entry.data?.apiBootId === 'api-1'));

  // Ignores SIGTERM: SIGKILL follows and both events are logged.
  const stubborn = fakeOps({ 12: { identity: null, alive: true } }, false);
  stubborn.kill = (pid, signal) => {
    (stubborn as unknown as { kills: Array<{ pid: number; signal: string }> }).kills.push({ pid, signal });
    if (signal === 'SIGKILL') {
      (stubborn as unknown as { isAlive: (value: number) => boolean }).isAlive = () => false;
    }
  };
  const killed = await terminateVerifiedProcess(12, {
    apiBootId: 'api-2',
    reason: 'stop',
    termMs: 20,
    killMs: 200,
    pollMs: 5,
    ops: stubborn,
    log,
  });
  assert.deepEqual(killed, { exited: true, signaled: true, killed: true });
  assert.deepEqual(stubborn.kills, [
    { pid: 12, signal: 'SIGTERM' },
    { pid: 12, signal: 'SIGKILL' },
  ]);
  assert.ok(events.some((entry) => entry.message === 'api_killed' && entry.data?.apiBootId === 'api-2'));
});

test('cleanupResidualApis only terminates verified API processes and respects skipPids', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-residual-'));
  const events: Array<{ message: string; data?: Record<string, unknown> }> = [];
  try {
    fs.mkdirSync(path.join(stateDir, 'run'), { recursive: true });
    const sockets = ['api-good.sock', 'api-skip.sock', 'api-other.sock', 'api-mismatch.sock'];
    for (const name of sockets) fs.writeFileSync(path.join(stateDir, 'run', name), '');
    const ops = fakeOps({
      301: { identity: { startToken: 's301', command: API_COMMAND }, alive: true },
      302: { identity: { startToken: 's302', command: API_COMMAND }, alive: true },
      303: { identity: { startToken: 's303', command: OTHER_COMMAND }, alive: true },
      304: { identity: { startToken: 's304', command: API_COMMAND }, alive: true },
    });
    const healthBySocket = new Map<string, { pid: number; bootId: string } | null>([
      [path.join(stateDir, 'run', 'api-good.sock'), { pid: 301, bootId: 'good' }],
      [path.join(stateDir, 'run', 'api-skip.sock'), { pid: 302, bootId: 'skip' }],
      [path.join(stateDir, 'run', 'api-other.sock'), { pid: 303, bootId: 'other' }],
      [path.join(stateDir, 'run', 'api-mismatch.sock'), { pid: 304, bootId: 'different-boot' }],
    ]);
    const result = await cleanupResidualApis({
      stateDir,
      token: 'token',
      skipPids: [302],
      ops,
      probe: async (socketPath) => healthBySocket.get(socketPath) ?? null,
      waitMs: 0,
      termMs: 100,
      killMs: 10,
      pollMs: 5,
      log: {
        logAlways: (_level, message, data) => {
          events.push({ message, ...(data ? { data } : {}) });
        },
      },
    });
    assert.deepEqual(result, { cleaned: 1, skipped: 3 });
    assert.deepEqual(ops.kills, [{ pid: 301, signal: 'SIGTERM' }]);
    assert.equal(ops.isAlive(302), true);
    assert.equal(ops.isAlive(303), true);
    assert.equal(ops.isAlive(304), true);
    assert.ok(
      events.some(
        (entry) =>
          entry.message === 'api_residual_cleanup' && entry.data?.result === 'skipped' && entry.data?.pid === 302,
      ),
    );
    assert.ok(
      events.some(
        (entry) =>
          entry.message === 'api_residual_cleanup' && entry.data?.result === 'cleaned' && entry.data?.pid === 301,
      ),
    );
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('P1-1 terminate confirmation: unkillable process reports exited:false and cleanup does not claim it stopped', async () => {
  const ops = fakeOps({ 401: { identity: { startToken: 's401', command: API_COMMAND }, alive: true } }, false);
  const result = await terminateVerifiedProcess(401, {
    apiBootId: 'api-stuck',
    reason: 'takeover',
    waitMs: 0,
    termMs: 20,
    killMs: 20,
    pollMs: 5,
    ops,
  });
  assert.deepEqual(result, { exited: false, signaled: true, killed: true });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-residual-stuck-'));
  try {
    fs.mkdirSync(path.join(stateDir, 'run'), { recursive: true });
    const socketPath = path.join(stateDir, 'run', 'api-stuck.sock');
    fs.writeFileSync(socketPath, '');
    const summary = await cleanupResidualApis({
      stateDir,
      token: 'token',
      ops,
      probe: async () => ({ pid: 401, bootId: 'stuck' }),
      waitMs: 0,
      termMs: 20,
      killMs: 20,
      pollMs: 5,
      log: { logAlways: () => undefined },
    });
    assert.equal(summary.cleaned, 0);
    assert.equal(summary.unconfirmed, 1);
    assert.equal(ops.isAlive(401), true);
    assert.equal(fs.existsSync(socketPath), true, 'unconfirmed process socket must not be unlinked as stale');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

function apiHello(overrides: Partial<IpcHello> = {}): IpcHello {
  return {
    type: 'hello',
    role: 'api',
    bootId: 'api-boot-1',
    supervisorBootId: 'sup-boot-1',
    pid: 500,
    proof: 'proof',
    apiSocketPath: 'run/api-api-boot-1.sock',
    apiMode: 'active',
    ...overrides,
  };
}

test('P1-1 validateApiHello rejects non-recovered active APIs when no spawned API pid is expected', () => {
  const recovered = new Map<string, RecoveredApiIdentity>();
  assert.deepEqual(
    validateApiHello(apiHello(), { trialExpectedPid: null, recoveredApis: recovered, expectedPid: null }),
    {
      ok: false,
      reason: 'bad_pid',
    },
  );
  assert.deepEqual(
    validateApiHello(apiHello({ apiMode: undefined }), {
      trialExpectedPid: null,
      recoveredApis: recovered,
      expectedPid: null,
    }),
    { ok: false, reason: 'bad_pid' },
    'omitted apiMode is treated as active',
  );
  assert.deepEqual(
    validateApiHello(apiHello(), { trialExpectedPid: null, recoveredApis: recovered, expectedPid: 500 }),
    {
      ok: true,
    },
  );
  assert.deepEqual(
    validateApiHello(apiHello({ pid: 501 }), {
      trialExpectedPid: null,
      recoveredApis: recovered,
      expectedPid: 500,
    }),
    { ok: false, reason: 'bad_pid' },
  );
  assert.deepEqual(
    validateApiHello(apiHello({ role: 'runner' as IpcHello['role'] }), {
      trialExpectedPid: null,
      recoveredApis: recovered,
      expectedPid: 500,
    }),
    { ok: false, reason: 'bad_role' },
  );
  assert.deepEqual(
    validateApiHello(apiHello({ apiSocketPath: undefined }), {
      trialExpectedPid: null,
      recoveredApis: recovered,
      expectedPid: 500,
    }),
    { ok: false, reason: 'bad_hello' },
  );
});

test('P1-1 validateApiHello matches recovered APIs by bootId, pid, processStart and buildKey', () => {
  const recovered = new Map<string, RecoveredApiIdentity>([
    ['api-boot-1', { pid: 500, processStart: 'start-500', buildKey: 'build-1' }],
  ]);
  const ctx = { trialExpectedPid: null, recoveredApis: recovered, expectedPid: null };
  assert.deepEqual(validateApiHello(apiHello({ processStart: 'start-500', buildKey: 'build-1' }), ctx), { ok: true });
  assert.deepEqual(validateApiHello(apiHello({ bootId: 'api-other', processStart: 'start-500' }), ctx), {
    ok: false,
    reason: 'bad_pid',
  });
  assert.deepEqual(validateApiHello(apiHello({ pid: 501, processStart: 'start-500' }), ctx), {
    ok: false,
    reason: 'bad_pid',
  });
  assert.deepEqual(validateApiHello(apiHello({ processStart: 'start-forged', buildKey: 'build-1' }), ctx), {
    ok: false,
    reason: 'bad_pid',
  });
  assert.deepEqual(validateApiHello(apiHello({ processStart: 'start-500', buildKey: 'build-forged' }), ctx), {
    ok: false,
    reason: 'bad_hello',
  });
});

test('P1-1 validateApiHello only accepts the spawned trial pid', () => {
  const ctx = { trialExpectedPid: 700, recoveredApis: new Map<string, RecoveredApiIdentity>(), expectedPid: null };
  assert.deepEqual(validateApiHello(apiHello({ apiMode: 'trial', pid: 700 }), ctx), { ok: true });
  assert.deepEqual(validateApiHello(apiHello({ apiMode: 'trial', pid: 701 }), ctx), {
    ok: false,
    reason: 'bad_pid',
  });
  assert.deepEqual(validateApiHello(apiHello({ apiMode: 'trial', pid: 700 }), { ...ctx, trialExpectedPid: null }), {
    ok: false,
    reason: 'bad_pid',
  });
});
