import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { socketBaseName } from '../ipc/paths.js';
import {
  RUNNER_EXIT_SOCKET_FAILED,
  buildRunnerLaunchSpec,
  classifyRunnerStartFailure,
  runnerEntryPath,
  spawnRunnerWorker,
} from './runner-spawn.js';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const repoRoot = path.resolve(serverRoot, '..');

function makeTempDir(): string {
  return fs.mkdtempSync(path.join('/tmp', 'hermit-runner-spawn-'));
}

const roleKeys = {
  supervisorBuildKey: 'supervisorKey0000000001',
  apiBuildKey: 'apiBuildKey00000000001',
  webBuildKey: 'webBuildKey000000000001',
  runnerBuildKey: 'runnerBuildKey000000001',
  releaseBuildKey: 'releaseBuildKey0000001',
};

test('buildRunnerLaunchSpec runs runner-main from the runner role directory with isolated env', () => {
  const base = makeTempDir();
  try {
    const runnerDir = path.join(base, 'runtime', 'runner', 'runner-dir');
    const spec = buildRunnerLaunchSpec({
      anchorDir: path.join(base, 'runtime', 'anchor'),
      runnerDir,
      stateDir: path.join(base, 'state'),
      dataDir: path.join(base, 'data'),
      ipcSocketPath: 'run/ipc-0123456789ab.sock',
      supervisorBootId: 'sup123',
      generation: 7,
      roleKeys,
      env: {
        PATH: process.env.PATH,
        KEEP_ME: 'yes',
        PORT: '5999',
        HOST: '127.0.0.1',
        ELECTRON_RUN_AS_NODE: '1',
        HERMIT_RUNNER_PROCESS: '0',
        HERMIT_RUNNER_STORAGE: '0',
      },
    });
    assert.equal(spec.command, process.execPath);
    assert.deepEqual(spec.args, ['--import', 'tsx', runnerEntryPath(runnerDir), '--role=runner']);
    assert.equal(spec.args[2], path.join(runnerDir, 'server', 'src', 'roles', 'runner-main.ts'));
    assert.equal(spec.cwd, path.join(runnerDir, 'server'));
    assert.equal(spec.env.KEEP_ME, 'yes');
    assert.equal(spec.env.HERMIT_SUPERVISED, '1');
    assert.equal(spec.env.HERMIT_STATE_DIR, path.join(base, 'state'));
    assert.equal(spec.env.HERMIT_DATA_DIR, path.join(base, 'data'));
    assert.equal(spec.env.HERMIT_IPC_SOCKET, 'run/ipc-0123456789ab.sock');
    assert.equal(spec.env.HERMIT_SUPERVISOR_BOOT_ID, 'sup123');
    assert.equal(spec.env.HERMIT_RUNNER_GENERATION, '7');
    assert.equal(spec.env.HERMIT_ROLE_LAYOUT, '1');
    assert.equal(spec.env.HERMIT_RUNNER_PROCESS, '1');
    assert.equal(spec.env.HERMIT_RUNNER_STORAGE, '1');
    assert.equal(spec.env.HERMIT_SUPERVISOR_BUILD_KEY, roleKeys.supervisorBuildKey);
    assert.equal(spec.env.HERMIT_API_BUILD_KEY, roleKeys.apiBuildKey);
    assert.equal(spec.env.HERMIT_WEB_BUILD_KEY, roleKeys.webBuildKey);
    assert.equal(spec.env.HERMIT_RUNNER_BUILD_KEY, roleKeys.runnerBuildKey);
    assert.equal(spec.env.HERMIT_RELEASE_BUILD_KEY, roleKeys.releaseBuildKey);
    assert.equal('PORT' in spec.env, false);
    assert.equal('HOST' in spec.env, false);
    assert.equal('ELECTRON_RUN_AS_NODE' in spec.env, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('buildRunnerLaunchSpec clears role layout keys when no roleKeys are supplied', () => {
  const base = makeTempDir();
  try {
    const runnerDir = path.join(base, 'runner');
    const spec = buildRunnerLaunchSpec({
      anchorDir: base,
      runnerDir,
      stateDir: path.join(base, 'state'),
      dataDir: path.join(base, 'data'),
      ipcSocketPath: 'run/ipc.sock',
      supervisorBootId: 'sup123',
      generation: 1,
      env: {
        PATH: process.env.PATH,
        HERMIT_ROLE_LAYOUT: '1',
        HERMIT_SUPERVISOR_BUILD_KEY: 'stale-supervisor',
        HERMIT_API_BUILD_KEY: 'stale-api',
        HERMIT_WEB_BUILD_KEY: 'stale-web',
        HERMIT_RUNNER_BUILD_KEY: 'stale-runner',
        HERMIT_RELEASE_BUILD_KEY: 'stale-release',
      },
    });
    for (const name of [
      'HERMIT_ROLE_LAYOUT',
      'HERMIT_SUPERVISOR_BUILD_KEY',
      'HERMIT_API_BUILD_KEY',
      'HERMIT_WEB_BUILD_KEY',
      'HERMIT_RUNNER_BUILD_KEY',
      'HERMIT_RELEASE_BUILD_KEY',
    ]) {
      assert.equal(name in spec.env, false, `${name} must be cleared`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runner-main accepts the four-on switch env and reaches socket binding without PORT/HOST', async () => {
  const base = makeTempDir();
  try {
    const stateDir = path.join(base, 'state');
    const spec = buildRunnerLaunchSpec({
      anchorDir: repoRoot,
      runnerDir: repoRoot,
      stateDir,
      dataDir: path.join(base, 'data'),
      ipcSocketPath: 'run/ipc-000000000000.sock',
      supervisorBootId: 'supboot1',
      generation: 9,
      roleKeys,
      env: { PATH: process.env.PATH, PORT: '5999', HOST: '0.0.0.0' },
    });
    assert.equal('PORT' in spec.env, false);
    assert.equal('HOST' in spec.env, false);
    // Collide the runner socket with a regular file: reaching EADDRINUSE (71)
    // proves the role/flags/generation validation all passed.
    const name = socketBaseName({ kind: 'runner', bootId: 'supboot1', generation: 9 });
    fs.mkdirSync(path.join(stateDir, 'run'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stateDir, 'run', name), 'collision');
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...spec.env, NODE_TEST_CONTEXT: undefined },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (exitCode) => resolve(exitCode));
    });
    assert.equal(code, RUNNER_EXIT_SOCKET_FAILED, stderr);
    assert.match(stderr, /runner_start_failed: runner_socket_failed/);
    const owner = JSON.parse(fs.readFileSync(path.join(stateDir, 'runner', '9', 'owner.json'), 'utf8')) as {
      version: number;
      generation: number;
      pid: number;
      buildKey: string;
    };
    assert.equal(owner.version, 1);
    assert.equal(owner.generation, 9);
    assert.equal(owner.pid, child.pid);
    assert.equal(owner.buildKey, roleKeys.runnerBuildKey);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('spawnRunnerWorker reports spawn failure and classifies start failure reasons', async () => {
  const base = makeTempDir();
  try {
    assert.throws(
      () =>
        spawnRunnerWorker({
          anchorDir: path.join(base, 'missing'),
          runnerDir: path.join(base, 'missing'),
          stateDir: path.join(base, 'state'),
          dataDir: path.join(base, 'data'),
          ipcSocketPath: 'run/ipc.sock',
          supervisorBootId: 'sup123',
          generation: 1,
        }),
      (error: NodeJS.ErrnoException) => error.code === 'runner_spawn_failed',
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(RUNNER_EXIT_SOCKET_FAILED, 71);
    assert.equal(
      classifyRunnerStartFailure({ exitCode: RUNNER_EXIT_SOCKET_FAILED, verifiedOwnChild: false }),
      'runner_socket_failed',
    );
    assert.equal(classifyRunnerStartFailure({ exitCode: 1, verifiedOwnChild: true }), 'runner_socket_failed');
    assert.equal(classifyRunnerStartFailure({ exitCode: 1, verifiedOwnChild: false }), 'runner_handshake_failed');
    assert.equal(classifyRunnerStartFailure({ exitCode: null, verifiedOwnChild: false }), 'runner_handshake_failed');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
