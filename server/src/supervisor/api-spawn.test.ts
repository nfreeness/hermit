import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildApiLaunchSpec, spawnApiWorker } from './api-spawn.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-api-spawn-'));
}

test('buildApiLaunchSpec runs the API entry from the active release directory', () => {
  const base = makeTempDir();
  try {
    const anchor = path.join(base, 'anchor');
    const release = path.join(base, 'release');
    const spec = buildApiLaunchSpec({
      anchorDir: anchor,
      releaseDir: release,
      stateDir: path.join(base, 'state'),
      dataDir: path.join(base, 'data'),
      port: 4321,
      host: '127.0.0.1',
      ipcSocketPath: path.join(base, 'run', 'ipc.sock'),
      supervisorBootId: 'sup123',
      env: { PATH: process.env.PATH },
    });
    assert.equal(spec.args[2], path.join(release, 'server', 'src', 'roles', 'api-main.ts'));
    assert.equal(spec.cwd, path.join(release, 'server'));
    assert.equal(spec.env.HERMIT_SUPERVISED, '1');
    assert.equal(spec.env.HERMIT_SUPERVISOR_BOOT_ID, 'sup123');
    assert.equal(spec.env.PORT, '4321');

    const fallback = buildApiLaunchSpec({
      anchorDir: anchor,
      stateDir: path.join(base, 'state'),
      dataDir: path.join(base, 'data'),
      port: 4321,
      host: '127.0.0.1',
      ipcSocketPath: path.join(base, 'run', 'ipc.sock'),
      env: { PATH: process.env.PATH, HERMIT_SUPERVISOR_BOOT_ID: 'stale' },
    });
    assert.equal(fallback.args[2], path.join(anchor, 'server', 'src', 'roles', 'api-main.ts'));
    assert.equal('HERMIT_SUPERVISOR_BOOT_ID' in fallback.env, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('buildApiLaunchSpec passes role keys for F4a role layout and clears them for legacy layout', () => {
  const base = makeTempDir();
  try {
    const anchor = path.join(base, 'runtime', 'anchor');
    const apiDir = path.join(base, 'runtime', 'api', 'api-dir');
    const roleKeys = {
      supervisorBuildKey: 'supervisorKey0000000001',
      apiBuildKey: 'apiBuildKey000000000001',
      webBuildKey: 'webBuildKey000000000001',
      runnerBuildKey: 'runnerBuildKey000000001',
      releaseBuildKey: 'releaseBuildKey0000001',
    };
    const roleSpec = buildApiLaunchSpec({
      anchorDir: anchor,
      releaseDir: apiDir,
      stateDir: path.join(base, 'state'),
      dataDir: path.join(base, 'data'),
      port: 4321,
      host: '127.0.0.1',
      ipcSocketPath: path.join(base, 'run', 'ipc.sock'),
      roleKeys,
      env: { PATH: process.env.PATH },
    });
    assert.equal(roleSpec.args[2], path.join(apiDir, 'server', 'src', 'roles', 'api-main.ts'));
    assert.equal(roleSpec.cwd, path.join(apiDir, 'server'));
    assert.equal(roleSpec.env.HERMIT_ROLE_LAYOUT, '1');
    assert.equal(roleSpec.env.HERMIT_SUPERVISOR_BUILD_KEY, roleKeys.supervisorBuildKey);
    assert.equal(roleSpec.env.HERMIT_API_BUILD_KEY, roleKeys.apiBuildKey);
    assert.equal(roleSpec.env.HERMIT_WEB_BUILD_KEY, roleKeys.webBuildKey);
    assert.equal(roleSpec.env.HERMIT_RUNNER_BUILD_KEY, roleKeys.runnerBuildKey);
    assert.equal(roleSpec.env.HERMIT_RELEASE_BUILD_KEY, roleKeys.releaseBuildKey);
    assert.equal(roleSpec.env.HERMIT_SUPERVISED, '1');

    const inherited = {
      PATH: process.env.PATH,
      HERMIT_ROLE_LAYOUT: '1',
      HERMIT_SUPERVISOR_BUILD_KEY: 'stale-supervisor',
      HERMIT_API_BUILD_KEY: 'stale-api',
      HERMIT_WEB_BUILD_KEY: 'stale-web',
      HERMIT_RUNNER_BUILD_KEY: 'stale-runner',
      HERMIT_RELEASE_BUILD_KEY: 'stale-release',
    };
    const legacySpec = buildApiLaunchSpec({
      anchorDir: anchor,
      stateDir: path.join(base, 'state'),
      dataDir: path.join(base, 'data'),
      port: 4321,
      host: '127.0.0.1',
      ipcSocketPath: path.join(base, 'run', 'ipc.sock'),
      env: inherited,
    });
    assert.equal(legacySpec.args[2], path.join(anchor, 'server', 'src', 'roles', 'api-main.ts'));
    assert.equal(legacySpec.cwd, path.join(anchor, 'server'));
    for (const name of [
      'HERMIT_ROLE_LAYOUT',
      'HERMIT_SUPERVISOR_BUILD_KEY',
      'HERMIT_API_BUILD_KEY',
      'HERMIT_WEB_BUILD_KEY',
      'HERMIT_RUNNER_BUILD_KEY',
      'HERMIT_RELEASE_BUILD_KEY',
    ]) {
      assert.equal(name in legacySpec.env, false, `${name} must be cleared on legacy layout`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('spawnApiWorker reports a spawn failure without an unhandled error event', async () => {
  const base = makeTempDir();
  try {
    assert.throws(
      () =>
        spawnApiWorker({
          anchorDir: path.join(base, 'missing'),
          releaseDir: path.join(base, 'missing'),
          stateDir: path.join(base, 'state'),
          dataDir: path.join(base, 'data'),
          port: 4321,
          host: '127.0.0.1',
          ipcSocketPath: path.join(base, 'run', 'ipc.sock'),
        }),
      (error: NodeJS.ErrnoException) => error.code === 'api_spawn_failed',
    );
    // Let Node emit the asynchronous child `error` event; the listener attached
    // by spawnApiWorker must absorb it instead of crashing the process.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
