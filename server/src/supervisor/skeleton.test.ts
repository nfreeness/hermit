import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const serverEntry = path.join(serverRoot, 'src', 'index.ts');
const OWNER_TOKEN = '{{SECRET_5b1d8f32}}';
const tempRoot = fs.mkdtempSync('/tmp/hermit-skeleton-');

test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

let counter = 0;
function tempStateDir(name: string): string {
  counter += 1;
  return path.join(tempRoot, `${name}-${counter}`);
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeLegacy(stateDir: string): void {
  writeJson(path.join(stateDir, 'queue.json'), { queues: [] });
  writeJson(path.join(stateDir, 'runs.json'), { runs: [] });
  writeJson(path.join(stateDir, 'processes.json'), { processes: [] });
  writeJson(path.join(stateDir, 'task-inventory', 's1.json'), {
    tasks: [],
    updatedAt: '2026-01-01T00:00:00Z',
  });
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
    HERMIT_TOKEN: OWNER_TOKEN,
    PORT: String(port),
    HOST: '127.0.0.1',
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    HERMIT_SUPERVISOR: '1',
    HERMIT_RUNNER_STORAGE: '1',
    HERMIT_RUNTIME_BUILD_KEY: 'test-runtime-key',
    CLAUDE_CONFIG_DIR: path.join(stateDir, 'claude'),
    CODEX_HOME: path.join(stateDir, 'codex'),
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_LOG_LEVEL;
  delete env.HERMIT_PROTOCOL_V2;
  return env;
}

interface Spawned {
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
}

function spawnSupervisor(stateDir: string, port: number): Spawned {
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
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal, stdout: out, stderr: err }));
    },
  );
  exited.catch(() => undefined);
  return { child, exited };
}

async function waitHealthy(port: number, timeoutMs = 25_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) return (await response.json()) as Record<string, unknown>;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('supervisor did not become healthy');
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

function readJson<T = Record<string, unknown>>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function killHard(spawned: Spawned, stateDir: string): Promise<void> {
  if (spawned.child.exitCode === null && spawned.child.signalCode === null) {
    spawned.child.kill('SIGTERM');
    const exited = await Promise.race([
      spawned.exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    if (!exited) spawned.child.kill('SIGKILL');
  }
  const supervisorFile = path.join(stateDir, 'runtime', 'supervisor.json');
  if (fs.existsSync(supervisorFile)) {
    try {
      const state = readJson<{ api?: { pid?: number } | null }>(supervisorFile);
      if (typeof state.api?.pid === 'number') {
        try {
          process.kill(state.api.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    } catch {
      /* ignore */
    }
  }
}

test('Supervisor skeleton serves health, forwards HTTP, relays WebSockets and stops with marker', {
  timeout: 90_000,
}, async () => {
  const stateDir = tempStateDir('skeleton');
  writeLegacy(stateDir);
  writeJson(path.join(stateDir, 'devices.json'), {
    version: 1,
    devices: [
      {
        id: 'dev_abc123',
        label: '测试设备',
        hash: '0'.repeat(64),
        createdAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: null,
        address: null,
        platform: null,
        browser: null,
        userAgent: null,
        autoLabel: null,
        renamed: false,
        local: false,
      },
    ],
  });
  const port = await freePort();
  const spawned = spawnSupervisor(stateDir, port);
  try {
    const health = await waitHealthy(port);
    assert.equal(health.app, 'hermit');
    assert.equal(health.pid, spawned.child.pid);
    assert.equal(health.port, port);
    assert.equal(health.host, '127.0.0.1');
    assert.equal(health.owner, 'cli');
    assert.equal(health.version, '0.2.4');
    assert.equal(typeof health.activeRuns, 'number');
    assert.equal(typeof health.activeTasks, 'number');
    assert.equal(typeof health.drainableRuns, 'number');
    assert.equal(typeof health.activeTerminals, 'number');
    assert.equal(health.activeRuns, 0);
    assert.equal(health.activeTasks, 0);
    assert.equal(health.drainableRuns, 0);
    assert.equal(health.activeTerminals, 0);
    assert.equal(health.tokenRequired, true);
    assert.equal(typeof health.runtimeBuildKey, 'string');
    assert.equal(health.countsKnown, true);
    assert.equal(health.switchState, 'idle');
    assert.deepEqual(health.runners, []);
    assert.equal((health.supervisor as Record<string, unknown>).pid, spawned.child.pid);
    assert.equal((health.supervisor as Record<string, unknown>).bootId, health.bootId);
    assert.equal((health.supervisor as Record<string, unknown>).buildKey, health.runtimeBuildKey);
    const apiInfo = health.api as Record<string, unknown>;
    assert.equal(apiInfo.available, true);
    assert.equal(typeof apiInfo.pid, 'number');
    assert.notEqual(apiInfo.pid, spawned.child.pid);
    assert.equal(apiInfo.bootId, (apiInfo as { bootId?: unknown }).bootId);
    assert.equal(typeof apiInfo.buildKey, 'string');
    assert.equal('appVersion' in health, false);
    assert.equal('builtAt' in health, false);

    const serverJson = readJson<{
      pid: number;
      bootId: string;
      version: string;
      buildId: string;
      runtimeBuildKey?: string;
      port: number;
      owner: string;
    }>(path.join(stateDir, 'server.json'));
    assert.equal(serverJson.pid, spawned.child.pid);
    assert.equal(serverJson.bootId, health.bootId);
    assert.equal(serverJson.version, health.version);
    assert.equal(serverJson.buildId, health.buildId);
    assert.equal(serverJson.runtimeBuildKey, health.runtimeBuildKey);
    assert.equal(serverJson.port, port);
    assert.equal(serverJson.owner, 'cli');

    const supervisorFile = path.join(stateDir, 'runtime', 'supervisor.json');
    const stateReady = await waitFor(() => {
      try {
        const state = readJson<{ api?: { state?: string } | null }>(supervisorFile);
        return state.api?.state === 'ready';
      } catch {
        return false;
      }
    });
    assert.equal(stateReady, true);
    const state = readJson<{
      supervisorBuildKey: string;
      activeRelease: { releaseAnchor: string; releaseBuildKey: string; version: string };
      api: { pid: number; apiBootId: string } | null;
      writeLease: { state: string; holder: { apiBootId: string } | null };
    }>(supervisorFile);
    assert.equal(state.supervisorBuildKey, health.runtimeBuildKey);
    assert.equal(state.activeRelease.releaseAnchor, path.resolve(serverRoot, '..'));
    assert.equal(state.activeRelease.releaseBuildKey, health.runtimeBuildKey);
    assert.equal(state.activeRelease.version, '0.2.4');
    assert.equal(state.writeLease.state, 'held');
    assert.equal(state.writeLease.holder?.apiBootId, state.api?.apiBootId);
    const apiPid = state.api?.pid;
    assert.ok(typeof apiPid === 'number' && apiPid !== spawned.child.pid);

    const noAuthMeta = await fetch(`http://127.0.0.1:${port}/api/meta`);
    assert.equal(noAuthMeta.status, 401);
    const metaResponse = await fetch(`http://127.0.0.1:${port}/api/meta`, {
      headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(metaResponse.status, 200);
    assert.match(metaResponse.headers.get('content-type') ?? '', /application\/json/);
    const meta = (await metaResponse.json()) as Record<string, unknown>;
    assert.equal(meta.tokenRequired, true);
    assert.equal(typeof meta.home, 'string');

    const queryMeta = await fetch(`http://127.0.0.1:${port}/api/meta?token=${OWNER_TOKEN}`);
    assert.equal(queryMeta.status, 200);

    const spoofedPeerHeader = await fetch(`http://127.0.0.1:${port}/api/meta`, {
      headers: {
        Authorization: `Bearer ${OWNER_TOKEN}`,
        'x-hermit-supervisor-peer': '203.0.113.9',
      },
    });
    assert.equal(spoofedPeerHeader.status, 200);

    const wsMessages = await new Promise<string[]>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
      });
      const messages: string[] = [];
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`ws relay timed out, messages=${messages.join('|')}`));
      }, 15_000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'ping', t: 4242 }));
      });
      ws.on('message', (raw) => {
        messages.push(raw.toString());
        const parsed = JSON.parse(messages[messages.length - 1] ?? '{}') as { type?: string; t?: number };
        if (parsed.type === 'pong' && parsed.t === 4242) {
          clearTimeout(timer);
          ws.close();
          resolve(messages);
        }
      });
      ws.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const hello = JSON.parse(wsMessages[0] ?? '{}') as { type?: string; tokenRequired?: boolean };
    assert.equal(hello.type, 'hello');
    assert.equal(hello.tokenRequired, true);

    // Revoking a paired device in the API writes an audit line through the
    // Supervisor's `audit.record` handler (the API never writes audit.log).
    const revokeResponse = await fetch(`http://127.0.0.1:${port}/api/devices/dev_abc123`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(revokeResponse.status, 200);

    const stopResponse = await fetch(`http://127.0.0.1:${port}/api/server/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ intent: 'switch' }),
    });
    assert.equal(stopResponse.status, 200);
    const stopBody = (await stopResponse.json()) as Record<string, unknown>;
    assert.deepEqual(stopBody, {
      ok: true,
      stopping: true,
      pid: spawned.child.pid,
      bootId: serverJson.bootId,
    });
    const result = await spawned.exited;
    assert.equal(result.code, 0, result.stderr);

    const marker = readJson<{
      version: number;
      pid: number;
      bootId: string;
      processStart?: string;
      startedAt: string;
      requestedAt: string;
      reason: string;
    }>(path.join(stateDir, 'server.stop.json'));
    assert.equal(marker.version, 1);
    assert.equal(marker.pid, spawned.child.pid);
    assert.equal(marker.bootId, serverJson.bootId);
    assert.equal(marker.reason, 'switch');
    assert.equal(typeof marker.processStart, 'string');
    assert.equal(typeof marker.startedAt, 'string');
    assert.equal(typeof marker.requestedAt, 'string');

    assert.equal(fs.existsSync(path.join(stateDir, 'server.json')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'instance.lock')), false);
    assert.equal(fs.existsSync(supervisorFile), true);
    assert.equal(fs.existsSync(path.join(stateDir, 'logs', 'last-run.json')), false);
    const stateAfter = readJson<{ ipcSocketPath: string; apiSocketPath: string }>(supervisorFile);
    assert.equal(fs.existsSync(path.join(stateDir, stateAfter.ipcSocketPath)), false);
    assert.equal(fs.existsSync(path.join(stateDir, stateAfter.apiSocketPath)), false);
    const keyDir = path.join(stateDir, 'runtime', 'ipc');
    assert.deepEqual(fs.existsSync(keyDir) ? fs.readdirSync(keyDir) : [], []);
    assert.equal(fs.existsSync(path.join(stateDir, 'run', 'api-' + (state.api?.apiBootId ?? '') + '.sock')), false);
    assert.equal(isPidAlive(apiPid as number), false);

    const supervisorLog = `supervisor-${serverJson.bootId}.jsonl`;
    const supervisorText = fs.readFileSync(path.join(stateDir, 'logs', supervisorLog), 'utf8');
    assert.match(supervisorText, /"msg":"supervisor_started"/);
    assert.match(supervisorText, /"msg":"api_started"/);
    assert.match(supervisorText, /"msg":"server_stop_requested"/);
    assert.match(supervisorText, /"msg":"api_exited"/);
    assert.match(supervisorText, /"msg":"supervisor_stopped"/);
    assert.match(supervisorText, /"reason":"switch"/);
    const apiLog = `api-${state.api?.apiBootId}.jsonl`;
    const apiText = fs.readFileSync(path.join(stateDir, 'logs', apiLog), 'utf8');
    assert.match(apiText, /"role":"api"/);
    assert.match(apiText, /"msg":"server_stopped"/);
    assert.match(apiText, new RegExp(`"supervisorBootId":"${serverJson.bootId}"`));
    assert.match(apiText, /"seq":\d+/);
    assert.match(supervisorText, /"seq":\d+/);

    const auditText = fs.readFileSync(path.join(stateDir, 'audit.log'), 'utf8');
    const auditEvents = auditText
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string });
    assert.equal(auditEvents.filter((line) => line.event === 'device.revoked').length, 1);
    assert.equal(auditEvents.filter((line) => line.event === 'server.stop_requested').length, 1);
  } finally {
    await killHard(spawned, stateDir);
  }
});

test('port bind failure cleans supervisor state, sockets, keys and API process', { timeout: 60_000 }, async () => {
  const stateDir = tempStateDir('port-busy');
  writeLegacy(stateDir);
  const blocker: Server = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not hermit"}');
  });
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (blocker.address() as AddressInfo).port;
  const spawned = spawnSupervisor(stateDir, port);
  try {
    const result = await spawned.exited;
    assert.equal(result.code, 1, result.stderr);

    assert.equal(fs.existsSync(path.join(stateDir, 'server.json')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'instance.lock')), false);
    assert.equal(fs.existsSync(path.join(stateDir, 'runtime', 'supervisor.json')), false);
    const keyDir = path.join(stateDir, 'runtime', 'ipc');
    assert.deepEqual(fs.existsSync(keyDir) ? fs.readdirSync(keyDir) : [], []);
    const runDir = path.join(stateDir, 'run');
    assert.deepEqual(fs.existsSync(runDir) ? fs.readdirSync(runDir) : [], []);

    const logs = fs.readdirSync(path.join(stateDir, 'logs'));
    const supervisorLog = logs.find((name) => name.startsWith('supervisor-'));
    assert.ok(supervisorLog, `logs: ${logs.join(', ')}`);
    const supervisorText = fs.readFileSync(path.join(stateDir, 'logs', supervisorLog), 'utf8');
    assert.match(supervisorText, /"msg":"supervisor_started"/);
    assert.match(supervisorText, /"msg":"api_started"/);
    assert.match(supervisorText, /"msg":"api_exited"/);
    assert.match(supervisorText, /"msg":"supervisor_start_failed"/);
    assert.match(supervisorText, /"msg":"supervisor_stopped"/);
    assert.match(supervisorText, /"result":"failed"/);
    const apiStarted = supervisorText
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { msg?: string; data?: { apiPid?: number } })
      .find((entry) => entry.msg === 'api_started');
    assert.ok(typeof apiStarted?.data?.apiPid === 'number');
    const apiDeadline = Date.now() + 3000;
    while (isPidAlive(apiStarted.data.apiPid as number) && Date.now() < apiDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(isPidAlive(apiStarted.data.apiPid as number), false);
  } finally {
    await killHard(spawned, stateDir);
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});
