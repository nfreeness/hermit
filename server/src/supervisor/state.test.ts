import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  readSupervisorState,
  readSupervisorStateResult,
  reconcileServerJson,
  serverRuntimeFromState,
  settlePreviousTrial,
  writeSupervisorState,
} from './state.js';
import type { ActiveRelease, SupervisorState } from './schema.js';

const release: ActiveRelease = {
  releaseAnchor: '/release-anchor',
  releaseBuildKey: 'release-key',
  buildId: 'release-build',
  version: '0.2.5',
  apiDir: '/release/api',
  webDir: '/release/web/dist',
  runtimeBuildKey: 'release-key',
  runtimeBuiltAt: '2026-01-02T00:00:00.000Z',
  runtimePlatform: 'darwin',
  runtimeArch: 'arm64',
  runtimeLauncher: 'node',
};

function makeState(overrides: Partial<SupervisorState> = {}): SupervisorState {
  return {
    version: 1,
    owner: { pid: 4242, bootId: 'sup-boot', startedAt: '2026-01-01T00:00:00.000Z', processStart: 'tok-1' },
    supervisorBuildKey: 'supervisor-key',
    activeRelease: release,
    api: {
      apiBootId: 'api-boot',
      pid: 4243,
      buildKey: 'api-build-key',
      state: 'ready',
      socketPath: 'run/api-api-boot.sock',
      rollbackTarget: null,
    },
    runners: [],
    nextGeneration: 1,
    writeLease: { epoch: 1, state: 'held', holder: { apiBootId: 'api-boot', pid: 4243, buildKey: 'api-build-key' } },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-abc.sock',
    apiSocketPath: 'run/api-api-boot.sock',
    outboxPendingReplay: [],
    activeExports: [],
    activeExportsVersion: 0,
    activeExportsUnknown: false,
    ...overrides,
  };
}

test('supervisor state round-trips atomically with full P2a schema', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-sup-state-'));
  try {
    const state = makeState();
    await writeSupervisorState(stateDir, state);
    const file = path.join(stateDir, 'runtime', 'supervisor.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(await readSupervisorState(stateDir), state);
    assert.equal(await readSupervisorState(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-empty-'))), null);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('serverRuntimeFromState keeps Supervisor and activeRelease identities separate', () => {
  const base = {
    port: 8787,
    host: '127.0.0.1',
    startedAt: '2026-01-01T00:00:00.000Z',
    owner: 'cli',
    logFile: '',
    processStart: 'tok-1',
  };
  const runtime = serverRuntimeFromState(makeState(), base);
  assert.equal(runtime.pid, 4242);
  assert.equal(runtime.bootId, 'sup-boot');
  assert.equal(runtime.version, '0.2.5');
  assert.equal(runtime.buildId, 'release-build');
  assert.equal(runtime.runtimeBuildKey, 'release-key');
  assert.deepEqual(runtime.supervisor, { pid: 4242, bootId: 'sup-boot', buildKey: 'supervisor-key' });
  assert.deepEqual(runtime.api, { pid: 4243, bootId: 'api-boot', buildKey: 'api-build-key' });
});

test('reconcileServerJson rewrites a lagging server.json from supervisor.json', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-reconcile-'));
  try {
    const serverFile = path.join(stateDir, 'server.json');
    fs.writeFileSync(
      serverFile,
      JSON.stringify({ app: 'hermit', pid: 9999, bootId: 'old-sup', version: '0.2.4', buildId: 'old' }),
    );
    const state = makeState();
    await reconcileServerJson(stateDir, state, {
      port: 4321,
      host: '127.0.0.1',
      startedAt: '2026-01-03T00:00:00.000Z',
      owner: 'cli',
      logFile: '',
      processStart: 'tok-1',
    });
    const info = JSON.parse(fs.readFileSync(serverFile, 'utf8')) as Record<string, unknown>;
    assert.equal(fs.statSync(serverFile).mode & 0o777, 0o600);
    assert.equal(info.app, 'hermit');
    assert.equal(info.pid, 4242);
    assert.equal(info.bootId, 'sup-boot');
    assert.equal(info.version, '0.2.5');
    assert.equal(info.buildId, 'release-build');
    assert.equal(info.runtimeBuildKey, 'release-key');
    assert.equal(info.processStart, 'tok-1');
    assert.deepEqual(info.supervisor, { pid: 4242, bootId: 'sup-boot', buildKey: 'supervisor-key' });
    assert.deepEqual(info.api, { pid: 4243, bootId: 'api-boot', buildKey: 'api-build-key' });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('readSupervisorStateResult distinguishes missing, invalid and valid state files', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-sup-read-'));
  try {
    assert.deepEqual(await readSupervisorStateResult(stateDir), { status: 'missing', state: null });
    const file = path.join(stateDir, 'runtime', 'supervisor.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    assert.deepEqual(await readSupervisorStateResult(stateDir), { status: 'invalid', state: null });
    fs.writeFileSync(file, JSON.stringify({ ...makeState(), version: 2 }));
    assert.deepEqual(await readSupervisorStateResult(stateDir), { status: 'invalid', state: null });
    const state = makeState();
    await writeSupervisorState(stateDir, state);
    assert.deepEqual(await readSupervisorStateResult(stateDir), { status: 'valid', state });
    assert.deepEqual(await readSupervisorState(stateDir), state);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('settlePreviousTrial marks dead/mismatched trials stopped and is idempotent', () => {
  const now = () => new Date('2026-03-04T05:06:07.000Z');
  assert.deepEqual(settlePreviousTrial(null, { now }), { trial: null, changed: false });
  assert.deepEqual(settlePreviousTrial(undefined, { now }), { trial: null, changed: false });

  const readyTrial = {
    attemptId: 'attempt-1',
    targetApiBuildKey: 'api-key',
    state: 'ready',
    startedAt: '2026-03-04T05:00:00.000Z',
    pid: 999999,
    apiBootId: 'trial-boot',
    socketPath: 'run/api-trial.sock',
  };
  const settled = settlePreviousTrial(readyTrial, { now });
  assert.equal(settled.changed, true);
  assert.deepEqual(settled.trial, {
    ...readyTrial,
    state: 'stopped',
    endedAt: '2026-03-04T05:06:07.000Z',
    reason: 'trial_takeover',
  });
  assert.equal(readyTrial.state, 'ready', 'input record is not mutated');

  // Already stopped: no rewrite, no changed flag, endedAt preserved.
  const stoppedTrial = { ...readyTrial, state: 'stopped', endedAt: '2026-03-04T05:01:00.000Z', reason: 'trial_stop' };
  const again = settlePreviousTrial(stoppedTrial, { now });
  assert.equal(again.changed, false);
  assert.equal(again.trial, stoppedTrial);

  // A verified live trial this boot is still tracking is left untouched.
  const live = settlePreviousTrial(readyTrial, { now, stillLive: true });
  assert.equal(live.changed, false);
  assert.equal(live.trial, readyTrial);

  // A failed record is also settled to stopped with takeover reason.
  const failed = settlePreviousTrial({ ...readyTrial, state: 'failed', reason: 'exited' }, { now });
  assert.equal(failed.changed, true);
  assert.equal(failed.trial?.state, 'stopped');
  assert.equal(failed.trial?.reason, 'trial_takeover');
});
