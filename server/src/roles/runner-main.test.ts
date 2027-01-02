import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Logger } from '../logging/logger.js';
import { ensureIpcKey } from '../ipc/auth.js';
import { ipcKeyFilePath, selectIpcSocketCandidate, socketBaseName } from '../ipc/paths.js';
import { IpcServer } from '../ipc/server.js';
import { RUNNER_EXIT_SOCKET_FAILED } from '../supervisor/runner-spawn.js';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const runnerMainEntry = path.join(serverRoot, 'src', 'roles', 'runner-main.ts');
const tempDirs: string[] = [];

function makeShortTempDir(): string {
  const dir = fs.mkdtempSync(path.join('/tmp', 'hp2c-runner-'));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

interface RunnerEnv {
  args?: string[];
  stateDir: string;
  extra?: Record<string, string | undefined>;
}

function spawnRunner(env: RunnerEnv): { child: ChildProcess; stderr: () => string } {
  const child = spawn(process.execPath, ['--import', 'tsx', runnerMainEntry, ...(env.args ?? ['--role=runner'])], {
    cwd: serverRoot,
    env: {
      PATH: process.env.PATH,
      HERMIT_STATE_DIR: env.stateDir,
      HERMIT_DATA_DIR: env.stateDir,
      ...env.extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString();
  });
  return { child, stderr: () => err };
}

function waitExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

test('runner-main rejects wrong role, unsupervised, F2b off and missing/invalid generation without writing state', async () => {
  const base = makeShortTempDir();
  const cases: Array<{ name: string; args?: string[]; extra: Record<string, string | undefined>; error: RegExp }> = [
    { name: 'wrong-role', args: ['--role=api'], extra: { HERMIT_SUPERVISED: '1' }, error: /unknown_role/ },
    { name: 'missing-role', args: [], extra: { HERMIT_SUPERVISED: '1' }, error: /unknown_role/ },
    {
      name: 'unsupervised',
      extra: { HERMIT_RUNNER_PROCESS: '1', HERMIT_RUNNER_GENERATION: '1' },
      error: /role_requires_supervised/,
    },
    {
      name: 'f2b-off',
      extra: { HERMIT_SUPERVISED: '1', HERMIT_RUNNER_GENERATION: '1' },
      error: /runner_role_not_enabled/,
    },
    {
      name: 'f2b-zero',
      extra: { HERMIT_SUPERVISED: '1', HERMIT_RUNNER_PROCESS: '0', HERMIT_RUNNER_GENERATION: '1' },
      error: /runner_role_not_enabled/,
    },
    {
      name: 'f2b-invalid',
      extra: { HERMIT_SUPERVISED: '1', HERMIT_RUNNER_PROCESS: 'maybe', HERMIT_RUNNER_GENERATION: '1' },
      error: /runner_role_not_enabled/,
    },
  ];
  for (const gen of [undefined, '', '0', '-1', '1.5', 'abc', '9007199254740992']) {
    cases.push({
      name: `gen-${String(gen)}`,
      extra: {
        HERMIT_SUPERVISED: '1',
        HERMIT_RUNNER_PROCESS: '1',
        ...(gen !== undefined ? { HERMIT_RUNNER_GENERATION: gen } : {}),
      },
      error: /runner_generation_required/,
    });
  }
  for (const testCase of cases) {
    const stateDir = path.join(base, testCase.name.replace(/[^a-zA-Z0-9-]/g, '_'));
    const { child, stderr } = spawnRunner({
      stateDir,
      ...(testCase.args ? { args: testCase.args } : {}),
      extra: testCase.extra,
    });
    const result = await waitExit(child);
    assert.equal(result.code, 1, `${testCase.name}: ${stderr()}`);
    assert.match(stderr(), testCase.error, testCase.name);
    assert.equal(fs.existsSync(stateDir), false, `${testCase.name} must not write state`);
  }
});

test('runner-main writes owner.json, binds the runner socket and logs runner_socket_failed with exit code 71 on bind failure', async () => {
  const stateDir = makeShortTempDir();
  const generation = 7;
  const bootId = 'supboot1';
  const name = socketBaseName({ kind: 'runner', bootId, generation });
  const runDir = path.join(stateDir, 'run');
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  // A regular file at the socket path makes bind fail with EADDRINUSE; the
  // runner must not fall through to a handshake.
  fs.writeFileSync(path.join(runDir, name), 'collision');
  const { child, stderr } = spawnRunner({
    stateDir,
    extra: {
      HERMIT_SUPERVISED: '1',
      HERMIT_RUNNER_PROCESS: '1',
      HERMIT_RUNNER_GENERATION: String(generation),
      HERMIT_SUPERVISOR_BOOT_ID: bootId,
      HERMIT_IPC_SOCKET: 'run/ipc-unused.sock',
      HERMIT_RUNNER_BUILD_KEY: 'runnerBuildKey000000001',
    },
  });
  const result = await waitExit(child);
  assert.equal(result.code, RUNNER_EXIT_SOCKET_FAILED, stderr());
  assert.match(stderr(), /runner_socket_failed/);

  const ownerFile = path.join(stateDir, 'runner', String(generation), 'owner.json');
  const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as {
    version: number;
    generation: number;
    pid: number;
    startedAt: string;
    buildKey: string;
  };
  assert.equal(owner.version, 1);
  assert.equal(owner.generation, generation);
  assert.equal(owner.pid, child.pid);
  assert.equal(owner.buildKey, 'runnerBuildKey000000001');
  assert.equal(fs.statSync(ownerFile).mode & 0o777, 0o600);

  const logFile = path.join(stateDir, 'logs', `runner-${generation}.jsonl`);
  assert.equal(fs.existsSync(logFile), true);
  const lines = fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map(
      (line) => JSON.parse(line) as { msg: string; bindings: Record<string, unknown>; data?: Record<string, unknown> },
    );
  const failure = lines.find((line) => line.msg === 'runner_start_failed');
  assert.ok(failure, JSON.stringify(lines));
  assert.equal(failure.data?.reason, 'runner_socket_failed');
  assert.equal(failure.bindings.role, 'runner');
  assert.equal(failure.bindings.generation, generation);
  assert.equal(JSON.stringify(lines).includes(stateDir), false, 'logs must not contain state paths');
});

test('runner-main binds before hello, reports the bound socketPath and sends no second ready frame', async () => {
  const stateDir = makeShortTempDir();
  const generation = 3;
  const bootId = 'supboot1';
  await ensureIpcKey(stateDir, bootId);
  const events: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const log: Pick<Logger, 'warn' | 'info'> = {
    info(message, data) {
      events.push({ message, ...(data ? { data: data as Record<string, unknown> } : {}) });
    },
    warn(message, data) {
      events.push({ message, ...(data ? { data: data as Record<string, unknown> } : {}) });
    },
  };
  const server = await IpcServer.start({
    stateDir,
    bootId,
    log,
    allowedRoles: ['api', 'runner'],
  });
  try {
    const { child, stderr } = spawnRunner({
      stateDir,
      extra: {
        HERMIT_SUPERVISED: '1',
        HERMIT_RUNNER_PROCESS: '1',
        HERMIT_RUNNER_GENERATION: String(generation),
        HERMIT_SUPERVISOR_BOOT_ID: bootId,
        HERMIT_IPC_SOCKET: server.recordedPath,
        HERMIT_RUNNER_BUILD_KEY: 'runnerBuildKey000000001',
        HERMIT_RUNNER_STORAGE: '1',
        HERMIT_ROLE_LAYOUT: '1',
      },
    });
    const session = await server.waitForClient(10_000, (candidate) => candidate.hello.role === 'runner');
    assert.equal(session.hello.generation, generation);
    assert.deepEqual(session.hello.capabilities, []);
    const expectedSocket = selectIpcSocketCandidate({ kind: 'runner', bootId, generation }, { stateDir }).recorded;
    assert.equal(session.hello.socketPath, expectedSocket);
    assert.equal(
      session.hello.socketPath,
      `run/runner-${generation}-${socketBaseName({ kind: 'runner', bootId, generation }).slice(`runner-${generation}-`.length)}`,
    );
    assert.equal(session.hello.buildKey, 'runnerBuildKey000000001');
    assert.equal(fs.existsSync(ipcKeyFilePath(stateDir, bootId)), true);
    assert.equal(fs.existsSync(path.join(stateDir, 'runner', String(generation), 'owner.json')), true);

    const afterHello: unknown[] = [];
    session.connection.onMessage((message) => {
      afterHello.push(message);
    });
    const result = await waitExit(child);
    assert.equal(result.code, 1, stderr());
    assert.match(stderr(), /runner_not_implemented/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(afterHello, [], 'runner-main must not send a second ready frame after hello');
    // Cleanup of the bound runner socket happens on exit.
    const socketFile = path.join(stateDir, 'run', socketBaseName({ kind: 'runner', bootId, generation }));
    assert.equal(fs.existsSync(socketFile), false);
  } finally {
    await server.close();
  }
});
