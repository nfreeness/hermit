import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { processIdentityOf } from '../process/tree.js';
import type { SupervisorState } from './schema.js';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const serverEntry = path.join(serverRoot, 'src', 'index.ts');
const tempRoot = fs.mkdtempSync('/tmp/hermit-control-');
const TOKEN = 'unit-control-token';

test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

let counter = 0;
function tempStateDir(name: string): string {
  counter += 1;
  return path.join(tempRoot, `${name}-${counter}`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function childEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: stateDir,
    HERMIT_DATA_DIR: stateDir,
    HERMIT_TOKEN: TOKEN,
    PORT: String(port),
    HOST: '127.0.0.1',
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    HERMIT_SUPERVISOR: '1',
    HERMIT_RUNNER_STORAGE: '1',
    CLAUDE_CONFIG_DIR: path.join(stateDir, 'claude'),
    CODEX_HOME: path.join(stateDir, 'codex'),
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_LOG_LEVEL;
  delete env.HERMIT_PROTOCOL_V2;
  return env;
}

interface Exited {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function spawnSupervisor(stateDir: string, port: number): { child: ChildProcess; exited: Promise<Exited> } {
  const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    cwd: serverRoot,
    env: childEnv(stateDir, port),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString();
  });
  const exited = new Promise<Exited>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stdout: out, stderr: err }));
  });
  exited.catch(() => undefined);
  return { child, exited };
}

function previousState(overrides: Partial<SupervisorState> = {}): SupervisorState {
  return {
    version: 1,
    owner: { pid: 999_999, bootId: 'old-sup', startedAt: '2026-01-01T00:00:00.000Z' },
    supervisorBuildKey: 'old-key',
    activeRelease: {
      releaseAnchor: '/old-release',
      releaseBuildKey: 'old-key',
      buildId: 'old-build',
      version: '0.2.4',
      apiDir: '/old-release',
      webDir: '/old-release/web/dist',
    },
    api: null,
    runners: [],
    nextGeneration: 1,
    writeLease: { epoch: 1, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-old.sock',
    apiSocketPath: null,
    outboxPendingReplay: [],
    activeExports: [],
    activeExportsVersion: 0,
    activeExportsUnknown: false,
    ...overrides,
  };
}

function writePrevious(stateDir: string, state: SupervisorState): string {
  const file = path.join(stateDir, 'runtime', 'supervisor.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  return file;
}

test('startup failure preserves an existing valid supervisor.json', { timeout: 40_000 }, async () => {
  const stateDir = tempStateDir('preserve');
  fs.mkdirSync(stateDir, { recursive: true });
  const previous = previousState();
  const file = writePrevious(stateDir, previous);
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = (blocker.address() as AddressInfo).port;
  const spawned = spawnSupervisor(stateDir, port);
  try {
    const result = await spawned.exited;
    assert.equal(result.code, 1, result.stderr);
    assert.ok(fs.existsSync(file), 'previous supervisor.json must survive a failed startup');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), previous);
    assert.equal(fs.existsSync(path.join(stateDir, 'server.json')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'instance.lock')), false);
  } finally {
    if (spawned.child.exitCode === null) spawned.child.kill('SIGKILL');
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

test('normal start refuses while a handoff candidate is alive', { timeout: 40_000 }, async () => {
  const stateDir = tempStateDir('handoff');
  fs.mkdirSync(stateDir, { recursive: true });
  // A long-running process whose command line matches the handoff candidate form.
  const fakeDir = path.join(tempRoot, 'fake-release');
  fs.mkdirSync(path.join(fakeDir, 'server', 'src'), { recursive: true });
  const fakeEntry = path.join(fakeDir, 'server', 'src', 'index.ts');
  fs.writeFileSync(fakeEntry, 'setInterval(() => {}, 1000);\n');
  const candidate = spawn(
    process.execPath,
    ['--import', 'tsx', fakeEntry, '--role=supervisor', '--handoff-candidate'],
    { cwd: serverRoot, stdio: 'ignore' },
  );
  try {
    const deadline = Date.now() + 5_000;
    let processStart: string | undefined;
    while (Date.now() < deadline) {
      const identity = processIdentityOf(candidate.pid!);
      if (
        identity &&
        identity.command.includes('--handoff-candidate') &&
        identity.command.includes('server/src/index.ts')
      ) {
        processStart = identity.startToken;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(processStart, 'candidate identity should be visible');
    writePrevious(
      stateDir,
      previousState({
        handoff: {
          state: 'prepared',
          candidate: { pid: candidate.pid!, processStart, bootId: 'cand-boot' },
          fromBootId: 'old-sup',
        },
      }),
    );
    const port = await freePort();
    const spawned = spawnSupervisor(stateDir, port);
    try {
      const result = await spawned.exited;
      assert.equal(result.code, 75, result.stderr);
      const logs = fs.readdirSync(path.join(stateDir, 'logs'));
      const supervisorLog = logs.find((name) => name.startsWith('supervisor-'));
      assert.ok(supervisorLog, `logs: ${logs.join(', ')}`);
      const text = fs.readFileSync(path.join(stateDir, 'logs', supervisorLog), 'utf8');
      const events = text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { msg?: string; data?: Record<string, unknown> });
      const rejected = events.find((entry) => entry.msg === 'instance_guard_rejected');
      assert.equal(rejected?.data?.reason, 'handoff_in_progress');
      assert.equal(rejected?.data?.otherPid, candidate.pid);
      assert.equal(
        events.some((entry) => entry.msg === 'supervisor_started'),
        false,
      );
    } finally {
      if (spawned.child.exitCode === null) spawned.child.kill('SIGKILL');
    }
  } finally {
    if (candidate.exitCode === null) candidate.kill('SIGKILL');
  }
});
