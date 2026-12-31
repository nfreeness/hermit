import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildDevEnv,
  devServerLaunch,
  devSupervisorLockPath,
  productSupervisorStatePath,
  readDevLaunchState,
  readDevSupervisorLock,
  releaseDevSupervisorLock,
  removeDevSupervisorLockIfPid,
  requestDevServerStop,
} from '../../scripts/dev-server-lib.mjs';

const none = { migrationCommitted: false, supervisorStateValid: false };

function validSupervisorState(): Record<string, unknown> {
  return {
    version: 1,
    owner: { pid: 4242, bootId: 'boot-1', startedAt: '2026-01-01T00:00:00.000Z' },
    supervisorBuildKey: 'build-key',
    activeRelease: {
      releaseAnchor: '/anchor',
      releaseBuildKey: 'build-key',
      buildId: 'desktop@0.2.4',
      version: '0.2.4',
      apiDir: '/anchor/server',
      webDir: '/anchor/web/dist',
    },
    api: null,
    runners: [],
    nextGeneration: 0,
    writeLease: { epoch: 0, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'ipc-abc.sock',
    apiSocketPath: null,
  };
}

function devLock(pid: number): string {
  return `${JSON.stringify({ app: 'hermit-dev', supervisorPid: pid, groups: [] }, null, 2)}\n`;
}

test('dev server launch follows the shared F2a decision for explicit and auto modes', () => {
  const on = devServerLaunch({ HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1' }, none);
  assert.equal(on.decision.kind, 'supervisor');
  assert.equal(on.role, 'supervisor');
  assert.deepEqual(on.args, ['-C', 'server', 'dev', '--role=supervisor']);
  assert.deepEqual(devServerLaunch({ HERMIT_SUPERVISOR: 'true', HERMIT_RUNNER_STORAGE: 'true' }, none).args, [
    '-C',
    'server',
    'dev',
    '--role=supervisor',
  ]);

  for (const env of [{}, { HERMIT_SUPERVISOR: '' }, { HERMIT_SUPERVISOR: '0' }, { HERMIT_SUPERVISOR: 'false' }]) {
    const legacy = devServerLaunch(env, none);
    assert.equal(legacy.decision.kind, 'legacy');
    assert.equal(legacy.role, null);
    assert.deepEqual(legacy.args, ['-C', 'server', 'dev']);
  }
  const explicitOff = devServerLaunch(
    { HERMIT_SUPERVISOR: '0' },
    { migrationCommitted: true, supervisorStateValid: true },
  );
  assert.deepEqual(explicitOff.args, ['-C', 'server', 'dev']);

  const committed = devServerLaunch({}, { migrationCommitted: true, supervisorStateValid: false });
  assert.equal(committed.decision.kind, 'supervisor');
  assert.deepEqual(committed.args, ['-C', 'server', 'dev', '--role=supervisor']);
  const validSupervisor = devServerLaunch({}, { migrationCommitted: false, supervisorStateValid: true });
  assert.equal(validSupervisor.decision.kind, 'supervisor');
  assert.deepEqual(validSupervisor.args, ['-C', 'server', 'dev', '--role=supervisor']);

  const invalid = devServerLaunch(
    { HERMIT_SUPERVISOR: 'yes' },
    { migrationCommitted: true, supervisorStateValid: true },
  );
  assert.equal(invalid.decision.kind, 'legacy');
  assert.equal(invalid.invalidValue, 'yes');
  assert.deepEqual(invalid.args, ['-C', 'server', 'dev']);

  const rejectMissingF1 = devServerLaunch({ HERMIT_SUPERVISOR: '1' }, none);
  assert.equal(rejectMissingF1.decision.kind, 'reject');
  assert.equal(rejectMissingF1.role, 'supervisor');
});

test('readDevLaunchState only reads migration and product supervisor state from the given state dir', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-dev-state-'));
  try {
    assert.deepEqual(readDevLaunchState(dir), none);

    writeFileSync(path.join(dir, 'state-migration.json'), JSON.stringify({ state: 'prepared' }));
    assert.deepEqual(readDevLaunchState(dir), none);
    writeFileSync(path.join(dir, 'state-migration.json'), JSON.stringify({ state: 'committed' }));
    assert.deepEqual(readDevLaunchState(dir), { migrationCommitted: true, supervisorStateValid: false });

    const productPath = productSupervisorStatePath(dir);
    mkdirSync(path.dirname(productPath), { recursive: true });
    writeFileSync(productPath, JSON.stringify({ version: 1, owner: { pid: 1 } }));
    assert.deepEqual(readDevLaunchState(dir), { migrationCommitted: true, supervisorStateValid: false });
    writeFileSync(productPath, JSON.stringify(validSupervisorState()));
    assert.deepEqual(readDevLaunchState(dir), { migrationCommitted: true, supervisorStateValid: true });

    rmSync(path.join(dir, 'state-migration.json'));
    writeFileSync(productPath, 'not json');
    assert.deepEqual(readDevLaunchState(dir), none);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dev lock cleanup removes only the dev lock and leaves product and other-checkout locks untouched', () => {
  const primary = mkdtempSync(path.join(os.tmpdir(), 'hermit-dev-primary-'));
  const worktree = mkdtempSync(path.join(os.tmpdir(), 'hermit-dev-worktree-'));
  try {
    const primaryDev = devSupervisorLockPath(primary);
    const primaryProduct = productSupervisorStatePath(primary);
    assert.equal(primaryDev, path.join(primary, 'supervisor.json'));
    assert.equal(primaryProduct, path.join(primary, 'runtime', 'supervisor.json'));
    assert.notEqual(primaryDev, primaryProduct);

    writeFileSync(primaryDev, devLock(101));
    writeFileSync(path.join(worktree, 'supervisor.json'), devLock(202));
    for (const dir of [primary, worktree]) {
      const product = productSupervisorStatePath(dir);
      mkdirSync(path.dirname(product), { recursive: true });
      writeFileSync(product, JSON.stringify(validSupervisorState()));
    }
    const worktreeDev = devSupervisorLockPath(worktree);
    const worktreeProduct = productSupervisorStatePath(worktree);
    const productBytes = readFileSync(primaryProduct, 'utf8');

    // Wrong pid or unparsable lock never deletes anything.
    assert.equal(removeDevSupervisorLockIfPid(primary, 999), false);
    writeFileSync(primaryDev, 'not json');
    assert.equal(releaseDevSupervisorLock(primary, 101), false);
    assert.deepEqual(readDevSupervisorLock(primary), { kind: 'invalid' });
    writeFileSync(primaryDev, devLock(101));

    assert.equal(releaseDevSupervisorLock(primary, 999), false);
    assert.equal(readFileSync(primaryDev, 'utf8'), devLock(101));
    assert.equal(releaseDevSupervisorLock(primary, 101), true);
    assert.equal(readDevSupervisorLock(primary).kind, 'missing');
    assert.equal(readFileSync(primaryProduct, 'utf8'), productBytes);
    assert.equal(readFileSync(worktreeDev, 'utf8'), devLock(202));
    assert.equal(JSON.parse(readFileSync(worktreeProduct, 'utf8')).version, 1);

    writeFileSync(primaryDev, devLock(101));
    assert.equal(removeDevSupervisorLockIfPid(primary, 999), false);
    assert.equal(removeDevSupervisorLockIfPid(primary, 101), true);
    assert.equal(readDevSupervisorLock(primary).kind, 'missing');
    // Same state dir: product lock survives while the dev lock is gone.
    assert.equal(readFileSync(primaryProduct, 'utf8'), productBytes);
    assert.equal(readFileSync(worktreeDev, 'utf8'), devLock(202));
    assert.equal(JSON.parse(readFileSync(worktreeProduct, 'utf8')).version, 1);
  } finally {
    rmSync(primary, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
  }
});

test('supervisor stop request uses the local owner stop API and reports failures without throwing', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const ok = await requestDevServerStop(8788, 'dev-token', {
    fetchImpl: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"ok":true}', { status: 200 });
    },
  });
  assert.deepEqual(ok, { ok: true, status: 200 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'http://127.0.0.1:8788/api/server/stop');
  assert.equal(calls[0]?.init.method, 'POST');
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer dev-token');
  assert.equal(headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { confirm: true });

  const denied = await requestDevServerStop(8788, 'dev-token', {
    fetchImpl: async () => new Response('{}', { status: 403 }),
  });
  assert.deepEqual(denied, { ok: false, status: 403 });

  const noToken = await requestDevServerStop(8788, null, {
    fetchImpl: async () => {
      throw new Error('must not fetch without a token');
    },
  });
  assert.deepEqual(noToken, { ok: false, status: 0, reason: 'no_token' });

  const networkError = await requestDevServerStop(8788, 'dev-token', {
    fetchImpl: async () => {
      throw new Error('down');
    },
  });
  assert.deepEqual(networkError, { ok: false, status: 0, reason: 'network_error' });
});

test('dev child env passes HERMIT_SUPERVISOR through and strips inherited app paths', () => {
  const env = buildDevEnv(
    {
      HERMIT_SUPERVISOR: '1',
      HERMIT_CONFIG_FILE: '/app/config.json',
      HERMIT_LOG_FILE: '/app/server.jsonl',
      PATH: '/usr/bin',
    },
    { PORT: '8788', HERMIT_STATE_DIR: '/tmp/dev-state', HERMIT_OWNER: 'dev' },
  );
  assert.equal(env.HERMIT_SUPERVISOR, '1');
  assert.equal(env.HERMIT_STATE_DIR, '/tmp/dev-state');
  assert.equal(env.HERMIT_OWNER, 'dev');
  assert.equal(env.PORT, '8788');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal('HERMIT_CONFIG_FILE' in env, false);
  assert.equal('HERMIT_LOG_FILE' in env, false);
});
