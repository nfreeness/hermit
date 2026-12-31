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
