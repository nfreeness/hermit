import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SupervisorApiRecord, WriteLease } from './schema.js';
import { IpcClient } from '../ipc/client.js';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const TOKEN = 'unit-b3-lifecycle-token';
const tempBase = process.platform === 'win32' ? os.tmpdir() : '/tmp';
const tempRoot = fs.mkdtempSync(path.join(tempBase, 'hermit-b3-recovery-'));

test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

let counter = 0;
function tempStateDir(name: string): string {
  counter += 1;
  const dir = path.join(tempRoot, `${name}-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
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

async function waitFor(predicate: () => boolean, timeoutMs = 20_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!predicate()) throw new Error(`timed out waiting for ${label}`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function writeLegacy(stateDir: string): void {
  const writeJson = (file: string, value: unknown): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };
  writeJson(path.join(stateDir, 'runner', '1', 'queue.json'), { queues: [] });
  writeJson(path.join(stateDir, 'runner', '1', 'runs.json'), { runs: [] });
  writeJson(path.join(stateDir, 'runner', '1', 'processes.json'), { processes: [] });
  writeJson(path.join(stateDir, 'runner', '1', 'task-inventory', 's1.json'), {
    tasks: [],
    updatedAt: '2026-01-01T00:00:00Z',
  });
}

interface SupervisorStateFile {
  owner: { bootId: string; pid: number; startedAt: string; processStart?: string };
  api: SupervisorApiRecord | null;
  writeLease: WriteLease;
  trial: Record<string, unknown> | null;
  supervisorBuildKey: string;
  ipcSocketPath: string;
  apiSocketPath: string | null;
  [key: string]: unknown;
}

function readStateFile(stateDir: string): SupervisorStateFile {
  return JSON.parse(fs.readFileSync(path.join(stateDir, 'runtime', 'supervisor.json'), 'utf8')) as SupervisorStateFile;
}

function editStateFile(stateDir: string, mutate: (state: SupervisorStateFile) => void): void {
  const file = path.join(stateDir, 'runtime', 'supervisor.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as SupervisorStateFile;
  mutate(state);
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

function spawnRealSupervisor(stateDir: string, port: number, extraEnv: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(serverRoot, 'src', 'index.ts')], {
    cwd: serverRoot,
    env: {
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
      HERMIT_SE_RETRY_MS: '80',
      HERMIT_SE_RETRY_ATTEMPTS: '2',
      HERMIT_SE_WAIT_MS: '15000',
      HERMIT_API_RECOVERY_TIMEOUT_MS: '15000',
      HERMIT_API_HEARTBEAT_TIMEOUT_MS: '20000',
      HERMIT_API_HEARTBEAT_CHECK_MS: '200',
      CLAUDE_CONFIG_DIR: path.join(stateDir, 'claude'),
      CODEX_HOME: path.join(stateDir, 'codex'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, exited, readOutput: () => ({ stdout, stderr }) };
}

type RealSupervisor = ReturnType<typeof spawnRealSupervisor>;

async function waitPublicHealth(port: number, timeoutMs = 30_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(800),
      });
      if (response.ok) return (await response.json()) as Record<string, unknown>;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('public supervisor health timed out');
}

async function waitSupervisorReady(stateDir: string, port: number): Promise<SupervisorStateFile> {
  await waitPublicHealth(port);
  let ready: SupervisorStateFile | null = null;
  await waitFor(
    () => {
      try {
        const st = readStateFile(stateDir);
        if (
          st.api?.state === 'ready' &&
          st.writeLease.state === 'held' &&
          st.writeLease.holder?.apiBootId === st.api.apiBootId
        ) {
          ready = st;
          return true;
        }
      } catch {
        /* file not written yet */
      }
      return false;
    },
    30_000,
    'supervisor ready',
  );
  assert.ok(ready);
  await waitApiWritable(port);
  return ready;
}

async function waitApiWritable(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/preferences`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return;
      last = `${response.status} ${await response.text()}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`API did not become writable in time (last: ${last})`);
}

async function patchPreference(port: number, value: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/api/preferences`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ defaultModel: value }),
    signal: AbortSignal.timeout(8_000),
  });
  return response.status;
}

async function getPreference(port: number): Promise<string | null> {
  const response = await fetch(`http://127.0.0.1:${port}/api/preferences`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(8_000),
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { defaultModel?: string };
  return body.defaultModel ?? null;
}

async function killSupervisorHard(sup: RealSupervisor): Promise<void> {
  if (sup.child.exitCode !== null || sup.child.signalCode !== null) return;
  sup.child.kill('SIGKILL');
  await Promise.race([sup.exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

async function cleanupSupervisor(sup: RealSupervisor | null, stateDir: string): Promise<void> {
  if (sup && sup.child.exitCode === null && sup.child.signalCode === null) {
    sup.child.kill('SIGTERM');
    await Promise.race([sup.exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    if (sup.child.exitCode === null && sup.child.signalCode === null) sup.child.kill('SIGKILL');
  }
  try {
    const st = readStateFile(stateDir);
    if (st.api && isAlive(st.api.pid)) {
      try {
        process.kill(st.api.pid, 'SIGTERM');
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (isAlive(st.api.pid)) {
        try {
          process.kill(st.api.pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* no state file */
  }
}

const recoveryCases: Array<{
  name: string;
  edit: (state: SupervisorStateFile) => void;
  expectedEpoch: number;
  expectedAction: string;
}> = [
  {
    name: 'held keep_held',
    edit: () => undefined,
    expectedEpoch: 1,
    expectedAction: 'keep_held',
  },
  {
    name: 'releasing resume_releasing',
    edit: (state) => {
      state.writeLease = { epoch: 1, state: 'releasing', holder: state.writeLease.holder };
    },
    expectedEpoch: 3,
    expectedAction: 'resume_releasing',
  },
  {
    name: 'granted resume_granted',
    edit: (state) => {
      state.writeLease = { epoch: 2, state: 'granted', holder: state.writeLease.holder };
    },
    expectedEpoch: 2,
    expectedAction: 'resume_granted',
  },
  {
    name: 'free regrant_active',
    edit: (state) => {
      state.writeLease = { epoch: 2, state: 'free', holder: null };
    },
    expectedEpoch: 3,
    expectedAction: 'regrant_active',
  },
];

for (const scenario of recoveryCases) {
  test(`P1-1 recovery table: ${scenario.name} keeps the verified API and reconnects it to a new Supervisor`, {
    timeout: 120_000,
  }, async () => {
    const stateDir = tempStateDir(`recovery-${scenario.name.replace(/\s+/g, '-')}`);
    writeLegacy(stateDir);
    const port = await freePort();
    const sup1 = spawnRealSupervisor(stateDir, port);
    let sup2: RealSupervisor | null = null;
    try {
      const before = await waitSupervisorReady(stateDir, port);
      const apiPid = before.api?.pid as number;
      const apiBootId = before.api?.apiBootId as string;
      assert.ok(apiPid > 0);
      assert.equal(await patchPreference(port, `before-${scenario.expectedAction}`), 200);

      // Crash only the Supervisor; the API stays alive as an orphan.
      await killSupervisorHard(sup1);
      assert.equal(isAlive(apiPid), true, 'API must survive Supervisor SIGKILL until recovery decides');

      editStateFile(stateDir, (state) => {
        scenario.edit(state);
      });
      // Let the API observe the loss and enter its bounded wait window before
      // the new Supervisor appears; it must continue in place once it does.
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(isAlive(apiPid), true, 'API waits (does not exit or self-downgrade) for a new Supervisor');

      sup2 = spawnRealSupervisor(stateDir, port);
      const after = await waitSupervisorReady(stateDir, port);
      assert.equal(after.writeLease.state, 'held', 'recovered lease ends held');
      assert.equal(after.writeLease.epoch, scenario.expectedEpoch, 'epoch follows recovery plan');
      assert.equal(after.writeLease.holder?.apiBootId, apiBootId, 'same API process keeps the lease');
      assert.equal(after.writeLease.holder?.pid, apiPid);
      assert.equal(after.api?.apiBootId, apiBootId);
      assert.equal(after.api?.pid, apiPid, 'no second active API was spawned');
      assert.notEqual(after.owner.bootId, before.owner.bootId, 'new Supervisor boot owns state');

      // The recovered API is writable again through the new Supervisor and
      // sees the preference written before the crash.
      assert.equal(await getPreference(port), `before-${scenario.expectedAction}`);
      assert.equal(await patchPreference(port, `after-${scenario.expectedAction}`), 200);
      assert.equal(await getPreference(port), `after-${scenario.expectedAction}`);

      const logsDir = path.join(stateDir, 'logs');
      const supLogs = fs.readdirSync(logsDir).filter((name) => name.startsWith('supervisor-'));
      const allLogs = supLogs.map((name) => fs.readFileSync(path.join(logsDir, name), 'utf8')).join('\n');
      assert.match(allLogs, new RegExp(`"action":"${scenario.expectedAction}"`));
      assert.match(allLogs, /"msg":"api_recovered"/);
      assert.match(allLogs, /"msg":"api_recovery_session"/);
    } finally {
      await cleanupSupervisor(sup2, stateDir);
      await cleanupSupervisor(sup1, stateDir);
    }
  });
}

test('P1-1 identity mismatch: a recorded API pid whose command/identity does not match is never signalled', {
  timeout: 90_000,
}, async () => {
  const stateDir = tempStateDir('recovery-identity-mismatch');
  writeLegacy(stateDir);
  const port = await freePort();
  let sup1: RealSupervisor | null = spawnRealSupervisor(stateDir, port);
  let sup2: RealSupervisor | null = null;
  const unrelated = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  try {
    const before = await waitSupervisorReady(stateDir, port);
    const recordedPid = before.api?.pid as number;
    await killSupervisorHard(sup1);
    sup1 = null;
    // Point the recorded API at an unrelated live process with a fake socket.
    editStateFile(stateDir, (state) => {
      state.api = state.api
        ? { ...state.api, pid: unrelated.pid as number, apiBootId: 'api-unrelated', buildKey: 'unrelated-build' }
        : null;
      state.writeLease = {
        epoch: 1,
        state: 'held',
        holder: { apiBootId: 'api-unrelated', pid: unrelated.pid as number, buildKey: 'unrelated-build' },
      };
      state.apiSocketPath = null;
      if (state.api) delete (state.api as unknown as Record<string, unknown>).socketPath;
    });

    sup2 = spawnRealSupervisor(stateDir, port);
    const after = await waitSupervisorReady(stateDir, port);
    assert.equal(isAlive(unrelated.pid as number), true, 'mismatched recorded pid must not be signalled');
    assert.notEqual(after.api?.pid, unrelated.pid, 'mismatch is not adopted as the active API');
    assert.notEqual(after.api?.apiBootId, 'api-unrelated');
    assert.equal(after.writeLease.holder?.apiBootId, after.api?.apiBootId);
    // The original orphan API was verified and cleaned up before the new one
    // was granted; the new API writes normally.
    await waitFor(() => !isAlive(recordedPid), 10_000, 'old verified API cleaned');
    assert.equal(await patchPreference(port, 'after-mismatch'), 200);
  } finally {
    try {
      unrelated.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await cleanupSupervisor(sup2, stateDir);
    await cleanupSupervisor(sup1, stateDir);
  }
});

test('P1-1 recovery handshake rejects an active API that is not the recovered target when no spawned API pid is expected', {
  timeout: 90_000,
}, async () => {
  const stateDir = tempStateDir('recovery-reject-intruder');
  writeLegacy(stateDir);
  const port = await freePort();
  let sup1: RealSupervisor | null = spawnRealSupervisor(stateDir, port);
  let sup2: RealSupervisor | null = null;
  try {
    await waitSupervisorReady(stateDir, port);
    await killSupervisorHard(sup1);
    sup1 = null;
    sup2 = spawnRealSupervisor(stateDir, port);
    const after = await waitSupervisorReady(stateDir, port);
    const state = readStateFile(stateDir);

    let connected: IpcClient | null = null;
    let rejected: unknown = null;
    try {
      connected = await IpcClient.connect({
        stateDir,
        supervisorBootId: after.owner.bootId,
        role: 'api',
        bootId: 'api-intruder',
        pid: process.pid,
        socketPath: state.ipcSocketPath,
        buildKey: 'intruder-build',
        apiSocketPath: 'run/api-intruder.sock',
        apiMode: 'active',
        connectTimeoutMs: 3_000,
        handshakeTimeoutMs: 3_000,
      });
    } catch (error) {
      rejected = error;
    }
    connected?.close();
    assert.ok(rejected, 'a non-recovered active API must be rejected while the Supervisor expects no spawned API');
    assert.equal((rejected as NodeJS.ErrnoException).code, 'ipc_handshake_rejected');
  } finally {
    await cleanupSupervisor(sup2, stateDir);
    await cleanupSupervisor(sup1, stateDir);
  }
});
