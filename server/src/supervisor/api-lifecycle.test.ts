import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import nodeHttp from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { Logger } from '../logging/logger.js';
import { isIpcRequest, sendIpcResult, type IpcRequest } from '../ipc/protocol.js';
import { resolveRecordedIpcSocketPath } from '../ipc/paths.js';
import { IpcServer, type IpcClientSession } from '../ipc/server.js';
import { spawnApiWorker, type SpawnedApi } from './api-spawn.js';
import { IpcClient } from '../ipc/client.js';
import { WriteLeaseManager } from './api-lifecycle.js';
import { writeSupervisorState } from './state.js';
import type { SupervisorState, WriteLease, WriteLeaseHolder } from './schema.js';
import { writeLeasePush } from './write-lease.js';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const repoRoot = path.resolve(serverRoot, '..');
const TOKEN = 'unit-b3-lifecycle-token';
const tempBase = process.platform === 'win32' ? os.tmpdir() : '/tmp';
const tempRoot = fs.mkdtempSync(path.join(tempBase, 'hermit-b3-'));

test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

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

async function stopChild(spawned: SpawnedApi): Promise<void> {
  if (spawned.child.exitCode !== null || spawned.child.signalCode !== null) return;
  spawned.child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => spawned.child.once('exit', () => resolve(true))),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 4_000)),
  ]);
  if (!exited) {
    spawned.child.kill('SIGKILL');
    await new Promise<void>((resolve) => spawned.child.once('exit', () => resolve()));
  }
}

function fakeLog(): Pick<Logger, 'info' | 'warn'> {
  return { info: () => undefined, warn: () => undefined };
}

function securitySnapshot() {
  return {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    publicAccess: {
      funnelOrigins: [],
      publicOrigins: [],
      publicHosts: [],
      secretRequired: false,
      probeOk: true,
    },
    auth: {
      dynamicOrigins: [],
      configuredOrigins: [],
      allowedHostnames: [],
      allowedPorts: [],
      ownAddresses: [],
    },
  };
}

interface FakeMessage {
  raw: Record<string, unknown>;
  from: IpcClientSession;
}

interface FakeHarness {
  stateDir: string;
  supervisorBootId: string;
  port: number;
  ipc: IpcServer;
  messages: FakeMessage[];
  requests: Array<{ session: IpcClientSession; request: IpcRequest }>;
  auditEvents: Array<{ event: string; detail: Record<string, unknown> }>;
  sessions: IpcClientSession[];
  leases: WriteLease[];
  onRequest: (session: IpcClientSession, request: IpcRequest) => boolean;
  sendLease(lease: WriteLease, command?: 'grant' | 'drain'): void;
  pushRaw(message: Record<string, unknown>): void;
  close(): Promise<void>;
}

let harnessCounter = 0;

async function startHarness(stateDir: string, port: number): Promise<FakeHarness> {
  harnessCounter += 1;
  const supervisorBootId = `sup-b5e2-${process.pid}-${harnessCounter}`;
  const ipc = await IpcServer.start({
    stateDir,
    bootId: supervisorBootId,
    log: fakeLog(),
    allowedRoles: ['api'],
    validateHello: (hello) => (hello.role === 'api' ? { ok: true } : { ok: false, reason: 'bad_role' }),
  });
  const state: SupervisorState = {
    version: 1,
    owner: { pid: process.pid, bootId: supervisorBootId, startedAt: '2026-01-01T00:00:00.000Z' },
    supervisorBuildKey: 'test-build-key',
    activeRelease: {
      releaseAnchor: repoRoot,
      releaseBuildKey: 'test-build-key',
      buildId: 'test-build',
      version: '0.2.4',
      apiDir: repoRoot,
      webDir: path.join(repoRoot, 'web', 'dist'),
    },
    api: null,
    runners: [],
    nextGeneration: 1,
    writeLease: { epoch: 0, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: ipc.recordedPath,
    apiSocketPath: null,
    outboxPendingReplay: [],
    activeExports: [],
    activeExportsVersion: 0,
    activeExportsUnknown: false,
  };
  await writeSupervisorState(stateDir, state);

  const harness: FakeHarness = {
    stateDir,
    supervisorBootId,
    port,
    ipc,
    messages: [],
    requests: [],
    auditEvents: [],
    sessions: [],
    leases: [],
    onRequest: () => false,
    sendLease(lease, command) {
      harness.leases.push(lease);
      harness.pushRaw({ ...writeLeasePush(lease) });
      if (command === 'grant') {
        harness.pushRaw({ type: 'api.grantWrite', epoch: lease.epoch });
      } else if (command === 'drain') {
        harness.pushRaw({ type: 'api.drainWrite', epoch: lease.epoch });
      }
    },
    pushRaw(message) {
      for (const session of harness.sessions) session.connection.send(message);
    },
    async close() {
      await ipc.close();
    },
  };

  ipc.onClient((session) => {
    harness.sessions.push(session);
    session.connection.send({ type: 'security.state', snapshot: securitySnapshot() });
    session.connection.onMessage((raw) => {
      if (typeof raw !== 'object' || raw === null) return;
      const record = raw as Record<string, unknown>;
      if (isIpcRequest(raw)) {
        harness.requests.push({ session, request: raw });
        if (record.method === 'audit.record') {
          const params = (raw.params ?? {}) as Record<string, unknown>;
          if (typeof params.event === 'string') {
            harness.auditEvents.push({
              event: params.event,
              detail: (params.detail ?? {}) as Record<string, unknown>,
            });
          }
          sendIpcResult(session.connection, raw.id, { ok: true });
          return;
        }
        if (!harness.onRequest(session, raw)) {
          sendIpcResult(session.connection, raw.id, { ok: true });
        }
        return;
      }
      harness.messages.push({ raw: record, from: session });
    });
  });
  return harness;
}

function spawnApi(
  stateDir: string,
  port: number,
  harness: FakeHarness,
  mode: 'active' | 'trial',
  extraEnv: NodeJS.ProcessEnv = {},
): SpawnedApi {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: stateDir,
    HERMIT_DATA_DIR: stateDir,
    HERMIT_TOKEN: TOKEN,
    PORT: String(port),
    HOST: '127.0.0.1',
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    HERMIT_RUNNER_STORAGE: '1',
    CLAUDE_CONFIG_DIR: path.join(stateDir, 'claude'),
    CODEX_HOME: path.join(stateDir, 'codex'),
    ...extraEnv,
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_LOG_LEVEL;
  delete env.HERMIT_PROTOCOL_V2;
  return spawnApiWorker({
    anchorDir: repoRoot,
    stateDir,
    dataDir: stateDir,
    port,
    host: '127.0.0.1',
    ipcSocketPath: harness.ipc.actualPath,
    supervisorBootId: harness.supervisorBootId,
    mode,
    env,
  });
}

function armEarlyLossGrant(
  harness: FakeHarness,
  options: { keepConnection?: boolean; closeDelayMs?: number } = {},
): { getLease: () => WriteLease | null } {
  let granted: WriteLease | null = null;
  harness.ipc.onClient((session) => {
    if (session.hello.role !== 'api' || session.hello.apiMode === 'trial') return;
    if (granted) return;
    granted = {
      epoch: 1,
      state: 'granted',
      holder: { apiBootId: session.hello.bootId, pid: session.hello.pid, buildKey: 'test-build-key' },
    };
    harness.leases.push(granted);
    session.connection.send({ ...writeLeasePush(granted) });
    session.connection.send({ type: 'api.grantWrite', epoch: granted.epoch });
    if (options.keepConnection) return;
    const delay = options.closeDelayMs ?? 0;
    if (delay <= 0) {
      session.connection.close();
      return;
    }
    const timer = setTimeout(() => session.connection.close(), delay);
    timer.unref?.();
  });
  return { getLease: () => granted };
}

function writeLegacy(stateDir: string): void {
  const writeJson = (file: string, value: unknown): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };
  writeJson(path.join(stateDir, 'queue.json'), { queues: [] });
  writeJson(path.join(stateDir, 'runs.json'), { runs: [] });
  writeJson(path.join(stateDir, 'processes.json'), { processes: [] });
  writeJson(path.join(stateDir, 'task-inventory', 's1.json'), {
    tasks: [],
    updatedAt: '2026-01-01T00:00:00Z',
  });
}

function http(
  socketPath: string,
  pathname: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const bodyText = typeof init.body === 'string' ? init.body : undefined;
    const headers: nodeHttp.OutgoingHttpHeaders = {
      Authorization: `Bearer ${TOKEN}`,
      Host: 'localhost:8787',
      'x-hermit-supervisor-internal': '1',
      'x-hermit-supervisor-peer': '127.0.0.1',
      'x-hermit-supervisor-host': 'localhost:8787',
      ...(bodyText
        ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(bodyText)) }
        : {}),
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    };
    const req = nodeHttp.request(
      {
        socketPath,
        path: pathname,
        method: init.method ?? 'GET',
        headers,
        timeout: 5_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            body = { text };
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('http request timeout')));
    req.on('error', reject);
    if (bodyText) req.write(bodyText);
    req.end();
  });
}

function apiSocketPath(stateDir: string, message: Record<string, unknown> | undefined): string {
  const recorded = typeof message?.socketPath === 'string' ? message.socketPath : '';
  return resolveRecordedIpcSocketPath(stateDir, recorded);
}

type ManagerCase = {
  manager: WriteLeaseManager;
  persisted: WriteLease[];
  pushed: unknown[];
  commands: Array<Record<string, unknown>>;
  logs: Array<{ event: string; detail: Record<string, unknown> }>;
  timeouts: Array<{ kind: string; epoch: number }>;
  holder: WriteLeaseHolder;
};

function makeManager(
  initialLease: WriteLease = { epoch: 0, state: 'free', holder: null },
  timeoutMs = 30,
): ManagerCase {
  const holder: WriteLeaseHolder = { apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' };
  const persisted: WriteLease[] = [];
  const pushed: unknown[] = [];
  const commands: Array<Record<string, unknown>> = [];
  const logs: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const timeouts: Array<{ kind: string; epoch: number }> = [];
  const manager = new WriteLeaseManager({
    initialLease,
    persist: async (lease) => {
      persisted.push(lease);
    },
    push: (message) => pushed.push(message),
    sendCommand: (target, message) => {
      commands.push({ to: target.apiBootId, ...message });
      return true;
    },
    log: (event, detail) => logs.push({ event, detail }),
    onTimeout: (kind, _holder, epoch) => {
      timeouts.push({ kind, epoch });
    },
    activateTimeoutMs: timeoutMs,
    releaseTimeoutMs: timeoutMs,
  });
  return { manager, persisted, pushed, commands, logs, timeouts, holder };
}

test('WriteLeaseManager orders persist before push, advances epochs only on holder changes, and is idempotent', async () => {
  const c = makeManager();
  const g1 = await c.manager.grant(c.holder);
  assert.equal(g1.ok, true);
  assert.deepEqual(c.manager.current, {
    epoch: 1,
    state: 'granted',
    holder: c.holder,
  });
  assert.equal(c.persisted.length, 1);
  assert.equal(c.pushed.length, 1);
  assert.deepEqual(c.commands[0], { to: 'api-a', type: 'api.grantWrite', epoch: 1 });

  // Duplicate grant for the same holder is idempotent, no new persist/epoch.
  const dupGrant = await c.manager.grant(c.holder);
  assert.equal(dupGrant.ok, true);
  if (dupGrant.ok) assert.equal(dupGrant.duplicated, true);
  assert.equal(c.manager.current.epoch, 1);
  assert.equal(c.persisted.length, 1);

  // A different holder cannot steal granted/free-free slot.
  const other = await c.manager.grant({ apiBootId: 'api-b', pid: 1002, buildKey: 'build-b' });
  assert.equal(other.ok, false);
  if (!other.ok) assert.equal(other.reason, 'not_free');
  assert.equal(c.manager.current.epoch, 1);

  // Out-of-order / stale activate is denied without mutation.
  const staleActivate = await c.manager.activateWriter({ apiBootId: 'api-a', writeEpoch: 0 });
  assert.equal(staleActivate.ok, false);
  if (!staleActivate.ok) assert.equal(staleActivate.reason, 'stale_epoch');
  const wrongHolder = await c.manager.activateWriter({ apiBootId: 'api-b', writeEpoch: 1 });
  assert.equal(wrongHolder.ok, false);
  if (!wrongHolder.ok) assert.equal(wrongHolder.reason, 'not_holder');

  const activated = await c.manager.activateWriter({ apiBootId: 'api-a', writeEpoch: 1 });
  assert.equal(activated.ok, true);
  assert.deepEqual(c.manager.current, { epoch: 1, state: 'held', holder: c.holder });
  assert.equal((await c.manager.activateWriter({ apiBootId: 'api-a', writeEpoch: 1 })).ok, true);
  assert.equal(c.persisted.length, 2);

  const drained = await c.manager.drain();
  assert.equal(drained.ok, true);
  assert.deepEqual(c.manager.current, { epoch: 1, state: 'releasing', holder: c.holder });
  // Duplicate drain keeps epoch and resends drainWrite.
  const beforeDupCommands = c.commands.length;
  const dupDrain = await c.manager.drain(1);
  assert.equal(dupDrain.ok, true);
  if (dupDrain.ok) assert.equal(dupDrain.duplicated, true);
  assert.equal(c.manager.current.epoch, 1);
  assert.equal(c.commands.length, beforeDupCommands + 1);

  // Stale release epoch is rejected.
  const staleRelease = await c.manager.releaseWriter({ apiBootId: 'api-a', writeEpoch: 0 });
  assert.equal(staleRelease.ok, false);
  if (!staleRelease.ok) assert.equal(staleRelease.reason, 'stale_epoch');

  const released = await c.manager.releaseWriter({ apiBootId: 'api-a', writeEpoch: 1 });
  assert.equal(released.ok, true);
  assert.deepEqual(c.manager.current, { epoch: 2, state: 'free', holder: null });

  // Duplicate release after free is idempotent.
  const dupRelease = await c.manager.releaseWriter({ apiBootId: 'api-a', writeEpoch: 1 });
  assert.equal(dupRelease.ok, true);
  if (dupRelease.ok) assert.equal(dupRelease.duplicated, true);
  assert.equal(c.persisted.length, 4);

  // Failed grant -> free +1; subsequent grant uses a fresh epoch, never reuses 1/3.
  const g2 = await c.manager.grant(c.holder);
  assert.equal(g2.ok, true);
  assert.equal((c.manager.current as unknown as WriteLease).epoch, 3);
  const abandoned = await c.manager.abandonGrant({ apiBootId: 'api-a', writeEpoch: 3 }, 'activate_failed');
  assert.equal(abandoned.ok, true);
  assert.deepEqual(c.manager.current, { epoch: 4, state: 'free', holder: null });
  const g3 = await c.manager.grant({ apiBootId: 'api-b', pid: 1002, buildKey: 'build-b' });
  assert.equal(g3.ok, true);
  assert.deepEqual(c.manager.current, {
    epoch: 5,
    state: 'granted',
    holder: { apiBootId: 'api-b', pid: 1002, buildKey: 'build-b' },
  });
  assert.ok(c.logs.every((entry) => entry.event === 'api_write_lease'));
  assert.ok(c.logs.some((entry) => entry.detail.holderChanged === true));
});

test('WriteLeaseManager times out waiting for activate and release, and revoke recovers held/releasing/granted', async () => {
  const activateCase = makeManager({ epoch: 0, state: 'free', holder: null }, 40);
  await activateCase.manager.grant(activateCase.holder);
  await waitFor(() => activateCase.timeouts.some((t) => t.kind === 'activate'), 1000, 'activate timeout');
  assert.deepEqual(activateCase.timeouts[0], { kind: 'activate', epoch: 1 });
  activateCase.manager.stopTimers();

  const releaseCase = makeManager({ epoch: 0, state: 'free', holder: null }, 40);
  await releaseCase.manager.grant(releaseCase.holder);
  await releaseCase.manager.activateWriter({ apiBootId: 'api-a', writeEpoch: 1 });
  await releaseCase.manager.drain();
  await waitFor(() => releaseCase.timeouts.some((t) => t.kind === 'release'), 1000, 'release timeout');
  assert.deepEqual(releaseCase.timeouts[0], { kind: 'release', epoch: 1 });
  const revokedReleasing = await releaseCase.manager.revokeHolder('api-a', 'timeout');
  assert.equal(revokedReleasing.ok, true);
  assert.deepEqual(releaseCase.manager.current, { epoch: 2, state: 'free', holder: null });
  releaseCase.manager.stopTimers();

  // revoke holder in granted bumps epoch too.
  const grantedCase = makeManager();
  await grantedCase.manager.grant(grantedCase.holder);
  const revokedGranted = await grantedCase.manager.revokeHolder('api-a', 'exited');
  assert.equal(revokedGranted.ok, true);
  assert.deepEqual(grantedCase.manager.current, { epoch: 2, state: 'free', holder: null });
  grantedCase.manager.stopTimers();

  // A1 resend re-pushes and re-sends grantWrite without changing epoch.
  const resend = makeManager({
    epoch: 4,
    state: 'granted',
    holder: { apiBootId: 'api-a', pid: 1001, buildKey: 'build-a' },
  });
  const resent = await resend.manager.resendGrant();
  assert.equal(resent.ok, true);
  assert.deepEqual(resend.manager.current, { epoch: 4, state: 'granted', holder: resend.holder });
  assert.equal(resend.pushed.length, 1);
  assert.equal(resend.pushed[0] && (resend.pushed[0] as { state: string }).state, 'granted');
  assert.deepEqual(resend.commands[0], { to: 'api-a', type: 'api.grantWrite', epoch: 4 });
  resend.manager.stopTimers();
});

test('WriteLeaseManager activateWriter epoch mismatch and activation failure return to free(G+1)', async () => {
  const c = makeManager();
  const g = await c.manager.grant(c.holder);
  assert.equal(g.ok, true);
  assert.equal(c.manager.current.epoch, 1);
  const mismatch = await c.manager.activateWriter({ apiBootId: 'api-a', writeEpoch: 0 });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.reason, 'stale_epoch');
  assert.deepEqual(c.manager.current, { epoch: 1, state: 'granted', holder: c.holder });
  const failed = await c.manager.abandonGrant({ apiBootId: 'api-a', writeEpoch: 1 }, 'activate_failed');
  assert.equal(failed.ok, true);
  assert.deepEqual(c.manager.current, { epoch: 2, state: 'free', holder: null });
  // Old holder's late activate/release with epoch 1 is now stale and denied.
  const late = await c.manager.activateWriter({ apiBootId: 'api-a', writeEpoch: 1 });
  assert.equal(late.ok, false);
  if (!late.ok) assert.equal(late.reason, 'stale_epoch');
  const lateRelease = await c.manager.releaseWriter({ apiBootId: 'api-a', writeEpoch: 1 });
  assert.equal(lateRelease.ok, false);
  if (!lateRelease.ok) assert.equal(lateRelease.reason, 'stale_epoch');
  assert.ok(c.logs.some((entry) => entry.detail.action === 'denied' && entry.detail.reason === 'stale_epoch'));
});

test('trial API is read-only: zero persistent writes, ignores lease pushes, answers api_not_writer', {
  timeout: 60_000,
}, async () => {
  const stateDir = tempStateDir('trial');
  writeLegacy(stateDir);
  writeDevices(stateDir, 'dev_000003');
  const sentinels: Record<string, string> = {
    'sentinel.txt': 'keep-me\n',
    'config.json': JSON.stringify({ preferencesRevision: 1, defaultModel: 'sentinel-model' }),
    'state.json': JSON.stringify({ version: 1, sessions: { s1: { effort: 'low' } } }),
    'telemetry.json': JSON.stringify({ totalCostUsd: 1, turns: 1, durationMs: 10, bySession: {} }),
    'turn-durations.json': JSON.stringify({ version: 1, sessions: {} }),
    'system-prompts.json': JSON.stringify({ version: 1, prompts: {} }),
    'prompt-bindings/s1.json': JSON.stringify({ promptId: 'p1' }),
    'runner-outbox-ack.json': JSON.stringify({ version: 1, generations: {} }),
    'runner/1/outbox.jsonl': `${JSON.stringify({ seq: 1, generation: 1, type: 'a', critical: true, payload: {} })}\n`,
    'runner/1/run-spool/orphan-from-previous-boot.spool': 'must-survive-trial\n',
    'audit.log': `${JSON.stringify({ event: 'sentinel.audit' })}\n`,
  };
  for (const [rel, content] of Object.entries(sentinels)) {
    const file = path.join(stateDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const port = await freePort();
  const harness = await startHarness(stateDir, port);
  const before = snapshotTree(stateDir);
  const spawned = spawnApi(stateDir, port, harness, 'trial');
  try {
    await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.trialReady'), 20_000, 'trial ready');
    const ready = harness.messages.find((m) => m.raw.type === 'api.trialReady')?.raw;
    const socket = apiSocketPath(stateDir, ready);
    assert.equal(ready?.pid, spawned.pid);
    assert.equal(typeof ready?.apiBootId, 'string');
    assert.match(String(ready?.socketPath), /(?:^|\/)run\/api-[^/]+\.sock$/);

    // Lease pushes/commands must not authorize a trial process.
    harness.sendLease(
      {
        epoch: 1,
        state: 'held',
        holder: { apiBootId: String(ready?.apiBootId), pid: spawned.pid, buildKey: 'test-build-key' },
      },
      'grant',
    );
    harness.pushRaw({ type: 'api.grantWrite', epoch: 2 });
    await new Promise((resolve) => setTimeout(resolve, 300));

    const denied = await http(socket, '/api/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ defaultModel: 'trial-must-not-write' }),
    });
    assert.equal(denied.status, 503);
    assert.equal(denied.body.code, 'api_not_writer');

    // No audit lines forwarded by trial.
    assert.equal(harness.auditEvents.length, 0);
    // Trial log exists but is the only new log; socket is the only run file.
    const logs = fs.existsSync(path.join(stateDir, 'logs'))
      ? fs.readdirSync(path.join(stateDir, 'logs')).filter((name) => name.startsWith('api-'))
      : [];
    assert.ok(logs.length <= 1);
    assert.equal(fs.existsSync(path.join(stateDir, 'logs', 'last-run.json')), false);
    assert.match(fs.readFileSync(path.join(stateDir, 'audit.log'), 'utf8'), /sentinel\.audit/);
    assert.match(fs.readFileSync(path.join(stateDir, 'devices.json'), 'utf8'), /dev_000003/);

    const after = snapshotTree(stateDir, (rel) => {
      if (/^logs\/api-[^/]+\.jsonl$/.test(rel)) return true;
      if (/^run\/api-[^/]+\.sock$/.test(rel)) return true;
      return false;
    });
    assert.deepEqual(after, before, 'trial startup and denied write must not touch persistent state');
  } finally {
    await stopChild(spawned);
    await harness.close();
  }
});

function snapshotTree(root: string, ignore: (rel: string) => boolean = () => false): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (ignore(rel)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full, rel);
      } else if (entry.isFile()) {
        result[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  visit(root, '');
  return result;
}

test('active API grant reloads state, fences old API as api_draining, and second API activates with a new epoch', {
  timeout: 90_000,
}, async () => {
  const stateDir = tempStateDir('active');
  writeLegacy(stateDir);
  const port = await freePort();
  const harness = await startHarness(stateDir, port);
  let holder: WriteLeaseHolder | null = null;
  let currentLease: WriteLease = { epoch: 0, state: 'free', holder: null };
  const protocolEvents: string[] = [];
  harness.onRequest = (session, request) => {
    const params = (request.params ?? {}) as Record<string, unknown>;
    if (request.method === 'api.activateWriter') {
      if (params.ok === false) {
        protocolEvents.push('activate_failed');
        sendIpcResult(session.connection, request.id, { ok: true });
        return true;
      }
      if (params.writeEpoch !== currentLease.epoch || params.apiBootId !== holder?.apiBootId) {
        protocolEvents.push('activate_rejected');
        sendIpcResult(session.connection, request.id, { ok: false, error: { code: 'stale_epoch' } });
        return true;
      }
      currentLease = { epoch: currentLease.epoch, state: 'held', holder };
      protocolEvents.push('activate_ok');
      harness.pushRaw({ ...writeLeasePush(currentLease) });
      sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
      return true;
    }
    if (request.method === 'api.releaseWrite') {
      if (params.writeEpoch !== currentLease.epoch || params.apiBootId !== holder?.apiBootId) {
        protocolEvents.push('release_rejected');
        sendIpcResult(session.connection, request.id, { ok: false, error: { code: 'stale_epoch' } });
        return true;
      }
      currentLease = { epoch: currentLease.epoch + 1, state: 'free', holder: null };
      protocolEvents.push('release_ok');
      harness.pushRaw({ ...writeLeasePush(currentLease) });
      sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
      return true;
    }
    return false;
  };

  const first = spawnApi(stateDir, port, harness, 'active');
  try {
    await harness.ipc.waitForClient(20_000);
    const session = harness.sessions[0];
    assert.ok(session);
    await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.endpoint'), 20_000, 'endpoint');
    const firstEndpoint = harness.messages.find((m) => m.raw.type === 'api.endpoint')?.raw;
    holder = {
      apiBootId: String(firstEndpoint?.apiBootId),
      pid: first.pid,
      buildKey: 'test-build-key',
    };
    const socket = apiSocketPath(stateDir, firstEndpoint);

    // Free (not yet granted): HTTP write is refused as api_not_writer.
    const beforeGrant = await http(socket, '/api/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ defaultModel: 'before-grant' }),
    });
    assert.equal(beforeGrant.status, 503);
    assert.equal(beforeGrant.body.code, 'api_not_writer');
    assert.equal(currentLease.state, 'free');

    // Grant epoch 1: push + grantWrite. API reloads, calls activateWriter(1), then held.
    currentLease = { epoch: 1, state: 'granted', holder };
    harness.sendLease(currentLease, 'grant');
    await waitFor(() => protocolEvents.includes('activate_ok'), 20_000, 'activate ok');
    await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.ready'), 20_000, 'ready');
    await waitFor(
      () =>
        harness.messages.some(
          (m) => m.raw.type === 'api.stats' && (m.raw.writeLease as { state?: string })?.state === 'held',
        ),
      10_000,
      'stats held',
    );
    const stats = harness.messages.filter((m) => m.raw.type === 'api.stats').at(-1)?.raw;
    assert.ok(Array.isArray(stats?.activeExports));
    assert.deepEqual(stats?.writeLease, { epoch: 1, state: 'held', holderApiBootId: holder.apiBootId });

    const allowed = await http(socket, '/api/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ defaultModel: 'held-write-1' }),
    });
    assert.equal(allowed.status, 200);
    const got = await http(socket, '/api/preferences');
    assert.equal(got.status, 200);
    assert.equal(got.body.defaultModel, 'held-write-1');
    assert.ok(harness.auditEvents.length >= 0);

    // Duplicate/reordered grant commands are harmless (epoch stays 1).
    harness.pushRaw({ ...writeLeasePush({ epoch: 0, state: 'free', holder: null }) });
    harness.pushRaw({ type: 'api.grantWrite', epoch: 1 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(currentLease.epoch, 1);
    assert.equal((await http(socket, '/api/preferences')).body.defaultModel, 'held-write-1');

    // Drain: held(1) -> releasing(1); API flushes and replies releaseWrite(1) -> free(2).
    currentLease = { epoch: 1, state: 'releasing', holder };
    harness.sendLease(currentLease, 'drain');
    await waitFor(() => protocolEvents.includes('release_ok'), 20_000, 'release ok');
    assert.deepEqual(currentLease, { epoch: 2, state: 'free', holder: null });
    // Duplicate drain command after release is ignored (no new release request).
    const releaseCount = harness.requests.filter((r) => r.request.method === 'api.releaseWrite').length;
    harness.pushRaw({ type: 'api.drainWrite', epoch: 1 });
    harness.pushRaw({ type: 'api.drainWrite', epoch: 2 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(harness.requests.filter((r) => r.request.method === 'api.releaseWrite').length, releaseCount);

    // Old API HTTP now answers api_draining, never api_not_writer, and cannot write.
    const draining = await http(socket, '/api/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ defaultModel: 'old-api-must-not-write' }),
    });
    assert.equal(draining.status, 503);
    assert.equal(draining.body.code, 'api_draining');
    const afterDrain = await http(socket, '/api/preferences');
    assert.equal(afterDrain.body.defaultModel, 'held-write-1');

    // Stop old API before spawning the replacement on the same port.
    harness.pushRaw({ type: 'api.shutdown', reason: 'switch' });
    await stopChild(first);
    assert.equal(isAlive(first.pid), false);
    // Wait for the old holder session to disappear from the fake server.
    await waitFor(() => harness.sessions.length === 1, 5_000, 'old session closed');

    // While the replacement API is read-only/free, the old holder's final
    // config value remains on disk; devices.json is updated externally and must
    // be re-read when the write lease is granted.
    writeDevices(stateDir, 'dev_000001');
    const second = spawnApi(stateDir, port, harness, 'active');
    try {
      await waitFor(() => harness.sessions.length === 2, 20_000, 'second session');
      const secondSession = harness.sessions[1];
      assert.ok(secondSession);
      await waitFor(
        () => harness.messages.filter((m) => m.raw.type === 'api.endpoint').length >= 2,
        20_000,
        'second endpoint',
      );
      const secondEndpoint = harness.messages.filter((m) => m.raw.type === 'api.endpoint').at(-1)?.raw;
      const secondHolder: WriteLeaseHolder = {
        apiBootId: String(secondEndpoint?.apiBootId),
        pid: second.pid,
        buildKey: 'test-build-key',
      };
      const secondSocket = apiSocketPath(stateDir, secondEndpoint);
      assert.notEqual(secondHolder.apiBootId, holder.apiBootId);

      // The read-only API may cache devices; grant activation must reload them.
      const devicesBefore = await http(secondSocket, '/api/devices');
      if (devicesBefore.status === 200) {
        const idsBefore = (devicesBefore.body.devices as Array<{ id?: string }> | undefined)?.map((d) => d.id) ?? [];
        assert.deepEqual(idsBefore, ['dev_000001']);
      }
      writeDevices(stateDir, 'dev_000002');

      // Before grant the replacement is still read-only.
      const secondDenied = await http(secondSocket, '/api/preferences', {
        method: 'PATCH',
        body: JSON.stringify({ defaultModel: 'second-before-grant' }),
      });
      assert.equal(secondDenied.status, 503);
      assert.equal(secondDenied.body.code, 'api_not_writer');

      // Grant epoch 3 (free(2) -> granted(3)): reload must read the final config.
      holder = secondHolder;
      currentLease = { epoch: 3, state: 'granted', holder: secondHolder };
      harness.sendLease(currentLease, 'grant');
      await waitFor(
        () => protocolEvents.filter((event) => event === 'activate_ok').length >= 2,
        20_000,
        'second activate ok',
      );
      await waitFor(
        () => harness.messages.some((m) => m.raw.type === 'api.ready' && m.raw.apiBootId === secondHolder.apiBootId),
        20_000,
        'second ready',
      );
      const reloaded = await http(secondSocket, '/api/preferences');
      assert.equal(reloaded.status, 200);
      assert.equal(reloaded.body.defaultModel, 'held-write-1');
      const reloadedDevices = await http(secondSocket, '/api/devices');
      assert.equal(reloadedDevices.status, 200);
      const idsAfter = (reloadedDevices.body.devices as Array<{ id?: string }> | undefined)?.map((d) => d.id) ?? [];
      assert.deepEqual(idsAfter, ['dev_000002']);
      const secondWrite = await http(secondSocket, '/api/preferences', {
        method: 'PATCH',
        body: JSON.stringify({ defaultModel: 'held-write-3' }),
      });
      assert.equal(secondWrite.status, 200);
    } finally {
      await stopChild(second);
    }
  } finally {
    await stopChild(first);
    await harness.close();
  }
});

function writeDevices(stateDir: string, id: string): void {
  fs.writeFileSync(
    path.join(stateDir, 'devices.json'),
    `${JSON.stringify(
      {
        version: 1,
        devices: [
          {
            id,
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
      },
      null,
      2,
    )}\n`,
  );
}

test('S-e: trial/draining non-holders exit after bounded retries; holders wait bounded without self-downgrade', {
  timeout: 90_000,
}, async () => {
  // Trial: retries a few times then exits.
  {
    const stateDir = tempStateDir('se-trial');
    writeLegacy(stateDir);
    const port = await freePort();
    const harness = await startHarness(stateDir, port);
    const spawned = spawnApi(stateDir, port, harness, 'trial', {
      HERMIT_SE_RETRY_MS: '80',
      HERMIT_SE_RETRY_ATTEMPTS: '2',
      HERMIT_SE_WAIT_MS: '5000',
    });
    try {
      await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.trialReady'), 20_000, 'trial ready');
      await harness.close();
      await waitFor(() => !isAlive(spawned.pid), 5_000, 'trial exit after supervisor loss');
      assert.equal(spawned.child.exitCode, 1);
    } finally {
      await stopChild(spawned);
      await harness.close().catch(() => undefined);
    }
  }

  // Held active holder: stays alive for the bounded wait (does not self-downgrade).
  {
    const stateDir = tempStateDir('se-held');
    writeLegacy(stateDir);
    const port = await freePort();
    const harness = await startHarness(stateDir, port);
    let holder: WriteLeaseHolder | null = null;
    let currentLease: WriteLease = { epoch: 0, state: 'free', holder: null };
    harness.onRequest = (session, request) => {
      const params = (request.params ?? {}) as Record<string, unknown>;
      if (request.method === 'api.activateWriter' && params.ok !== false) {
        currentLease = { epoch: currentLease.epoch, state: 'held', holder };
        harness.pushRaw({ ...writeLeasePush(currentLease) });
        sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
        return true;
      }
      if (request.method === 'api.releaseWrite') {
        currentLease = { epoch: currentLease.epoch + 1, state: 'free', holder: null };
        harness.pushRaw({ ...writeLeasePush(currentLease) });
        sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
        return true;
      }
      return false;
    };
    const spawned = spawnApi(stateDir, port, harness, 'active', {
      HERMIT_SE_RETRY_MS: '80',
      HERMIT_SE_RETRY_ATTEMPTS: '2',
      HERMIT_SE_WAIT_MS: '1800',
    });
    try {
      await harness.ipc.waitForClient(20_000);
      await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.endpoint'), 20_000, 'held endpoint');
      const endpoint = harness.messages.find((m) => m.raw.type === 'api.endpoint')?.raw;
      holder = {
        apiBootId: String(endpoint?.apiBootId),
        pid: spawned.pid,
        buildKey: 'test-build-key',
      };
      currentLease = { epoch: 1, state: 'granted', holder };
      harness.sendLease(currentLease, 'grant');
      await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.ready'), 20_000, 'held ready');
      await harness.close();
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(isAlive(spawned.pid), true, 'holder must not exit on the short retry schedule');
      await waitFor(() => !isAlive(spawned.pid), 5_000, 'holder exit after bounded wait');
      assert.equal(spawned.child.exitCode, 1);
    } finally {
      await stopChild(spawned);
      await harness.close().catch(() => undefined);
    }
  }

  // Draining old holder: bounded retry exit schedule, not the long wait.
  {
    const stateDir = tempStateDir('se-draining');
    writeLegacy(stateDir);
    const port = await freePort();
    const harness = await startHarness(stateDir, port);
    let holder: WriteLeaseHolder | null = null;
    let currentLease: WriteLease = { epoch: 0, state: 'free', holder: null };
    let released = false;
    harness.onRequest = (session, request) => {
      const params = (request.params ?? {}) as Record<string, unknown>;
      if (request.method === 'api.activateWriter' && params.ok !== false) {
        currentLease = { epoch: currentLease.epoch, state: 'held', holder };
        harness.pushRaw({ ...writeLeasePush(currentLease) });
        sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
        return true;
      }
      if (request.method === 'api.releaseWrite') {
        currentLease = { epoch: currentLease.epoch + 1, state: 'free', holder: null };
        released = true;
        harness.pushRaw({ ...writeLeasePush(currentLease) });
        sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
        return true;
      }
      return false;
    };
    const spawned = spawnApi(stateDir, port, harness, 'active', {
      HERMIT_SE_RETRY_MS: '80',
      HERMIT_SE_RETRY_ATTEMPTS: '2',
      HERMIT_SE_WAIT_MS: '5000',
    });
    try {
      await harness.ipc.waitForClient(20_000);
      await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.endpoint'), 20_000, 'draining endpoint');
      const endpoint = harness.messages.find((m) => m.raw.type === 'api.endpoint')?.raw;
      holder = {
        apiBootId: String(endpoint?.apiBootId),
        pid: spawned.pid,
        buildKey: 'test-build-key',
      };
      currentLease = { epoch: 1, state: 'granted', holder };
      harness.sendLease(currentLease, 'grant');
      await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.ready'), 20_000, 'draining ready');
      currentLease = { epoch: 1, state: 'releasing', holder };
      harness.sendLease(currentLease, 'drain');
      await waitFor(() => released, 10_000, 'release reply');
      await harness.close();
      await waitFor(() => !isAlive(spawned.pid), 5_000, 'draining API exit');
      assert.equal(spawned.child.exitCode, 1);
    } finally {
      await stopChild(spawned);
      await harness.close().catch(() => undefined);
    }
  }
});

function readSupervisorJson(stateDir: string): {
  owner: { bootId: string };
  api: { apiBootId: string; pid: number; state: string; buildKey: string; processStart?: string } | null;
  writeLease: WriteLease;
  trial: Record<string, unknown> | null;
  supervisorBuildKey: string;
  ipcSocketPath: string;
} {
  return JSON.parse(fs.readFileSync(path.join(stateDir, 'runtime', 'supervisor.json'), 'utf8')) as ReturnType<
    typeof readSupervisorJson
  >;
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

test('real Supervisor: control-plane fencing, trial start/stop, crash and wedge restart keep one active API writer', {
  timeout: 150_000,
}, async () => {
  const stateDir = tempStateDir('real-supervisor');
  writeLegacy(stateDir);
  const port = await freePort();
  const sup = spawnRealSupervisor(stateDir, port, {
    HERMIT_API_HEARTBEAT_TIMEOUT_MS: '2500',
    HERMIT_API_HEARTBEAT_CHECK_MS: '100',
    HERMIT_API_TERM_TIMEOUT_MS: '500',
    HERMIT_API_READY_TIMEOUT_MS: '30000',
    HERMIT_WRITE_LEASE_ACTIVATE_TIMEOUT_MS: '10000',
  });
  let ctrl: IpcClient | null = null;
  let intruder: IpcClient | null = null;
  let trialPid: number | null = null;
  try {
    await waitPublicHealth(port);
    const initial = readSupervisorJson(stateDir);
    assert.equal(initial.writeLease.state, 'held');
    assert.equal(initial.writeLease.epoch, 1);
    assert.equal(initial.writeLease.holder?.apiBootId, initial.api?.apiBootId);
    assert.equal(initial.api?.state, 'ready');
    const api1Pid = initial.api?.pid as number;
    const api1BootId = initial.api?.apiBootId as string;

    const ipcSocket = resolveRecordedIpcSocketPath(stateDir, initial.ipcSocketPath);
    const connectControl = (bootId: string, pid: number, socketPath = 'run/api-control.sock') =>
      IpcClient.connect({
        stateDir,
        supervisorBootId: initial.owner.bootId,
        role: 'api',
        bootId,
        pid,
        socketPath: ipcSocket,
        apiSocketPath: socketPath,
        ...(initial.api?.processStart ? { processStart: initial.api.processStart } : {}),
        buildKey: initial.api?.buildKey,
      });
    ctrl = await connectControl(api1BootId, api1Pid);
    const identity = { apiBootId: api1BootId, writeEpoch: initial.writeLease.epoch };

    const expectCode = async (request: Promise<unknown>, code: string): Promise<void> => {
      try {
        await request;
        assert.fail(`expected ${code}`);
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, code);
      }
    };

    // P2a Runner boundary is wired and fenced, but not enabled yet.
    for (const method of ['runner.ensure', 'runner.drain', 'runner.shutdown']) {
      await expectCode(ctrl.request(method, identity, 5000), 'runner_role_not_enabled');
    }
    for (const method of ['interrupted.ack', 'outbox.drained']) {
      await expectCode(ctrl.request(method, identity, 5000), 'rpc_capability_unsupported');
    }
    const handoffAck = await ctrl.request('runner.handoff.ack', identity, 5000);
    assert.deepEqual(handoffAck, { ok: true, accepted: true });

    const auditAck = await ctrl.request(
      'audit.record',
      { ...identity, event: 'b3.control_probe', detail: { n: 1 } },
      5000,
    );
    assert.deepEqual(auditAck, { ok: true });
    await expectCode(
      ctrl.request(
        'audit.record',
        { apiBootId: api1BootId, writeEpoch: initial.writeLease.epoch + 1, event: 'b3.bad' },
        5000,
      ),
      'write_lease_stale',
    );

    // Non-holder connection (same pid identity stolen in hello, different bootId)
    // is rejected by fencing.
    intruder = await connectControl('api-intruder', api1Pid, 'run/api-intruder.sock');
    await expectCode(
      intruder.request('runner.handoff.ack', { apiBootId: 'api-intruder', writeEpoch: initial.writeLease.epoch }, 5000),
      'write_lease_stale',
    );
    intruder.close();
    intruder = null;

    // Trial start/stop via holder control; trial API runs read-only alongside
    // the active API and is cleaned up by stopTrial. A trial has no write
    // ownership, so it must never delete run-spool files owned by the active
    // writer (neither on startup nor on trial exit).
    const spoolDir = path.join(stateDir, 'runner', '1', 'run-spool');
    fs.mkdirSync(spoolDir, { recursive: true });
    const activeSpool = path.join(spoolDir, 'active-api-sentinel.spool');
    fs.writeFileSync(activeSpool, 'active-writer-spool\n');
    const startedTrial = (await ctrl.request(
      'api.startTrial',
      { ...identity, attemptId: 'attempt-b3', targetApiBuildKey: initial.supervisorBuildKey },
      20_000,
    )) as Record<string, unknown>;
    assert.equal(startedTrial.ok, true);
    assert.equal(startedTrial.attemptId, 'attempt-b3');
    trialPid = Number(startedTrial.pid);
    assert.ok(trialPid > 0 && trialPid !== api1Pid && trialPid !== sup.child.pid);
    await waitFor(
      () => {
        const st = readSupervisorJson(stateDir);
        return st.trial?.state === 'ready' && st.trial?.attemptId === 'attempt-b3';
      },
      10_000,
      'trial state ready',
    );
    assert.equal(isAlive(trialPid), true);
    assert.equal(fs.existsSync(activeSpool), true, 'trial startup must not delete the active writer run spool');
    await expectCode(
      ctrl.request(
        'api.startTrial',
        { ...identity, attemptId: 'attempt-b3-again', targetApiBuildKey: initial.supervisorBuildKey },
        5000,
      ),
      'api_trial_in_progress',
    );
    const stoppedTrial = (await ctrl.request('api.stopTrial', identity, 20_000)) as Record<string, unknown>;
    assert.equal(stoppedTrial.ok, true);
    await waitFor(() => !isAlive(trialPid as number), 5000, 'trial process gone');
    await waitFor(() => readSupervisorJson(stateDir).trial?.state === 'stopped', 5000, 'trial state stopped');
    assert.equal(fs.existsSync(activeSpool), true, 'trial exit must not delete the active writer run spool');
    trialPid = null;

    // Audit written through Supervisor has the event.
    const auditLines = fs
      .readFileSync(path.join(stateDir, 'audit.log'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string });
    assert.ok(auditLines.some((line) => line.event === 'b3.control_probe'));
    assert.ok(!auditLines.some((line) => line.event === 'b3.bad'));

    ctrl.close();
    ctrl = null;

    // Crash the active API: Supervisor revokes held -> free(E+1), starts a new
    // API grant(E+2) -> activate -> held(E+2), never two active APIs.
    process.kill(api1Pid, 'SIGKILL');
    await waitFor(
      () => {
        try {
          const st = readSupervisorJson(stateDir);
          return (
            st.api?.state === 'ready' &&
            st.api.pid !== api1Pid &&
            st.writeLease.state === 'held' &&
            st.writeLease.holder?.apiBootId === st.api.apiBootId
          );
        } catch {
          return false;
        }
      },
      30_000,
      'api restart after crash',
    );
    const afterCrash = readSupervisorJson(stateDir);
    const api2Pid = afterCrash.api?.pid as number;
    const api2BootId = afterCrash.api?.apiBootId as string;
    assert.notEqual(api2Pid, api1Pid);
    assert.notEqual(api2BootId, api1BootId);
    assert.equal(afterCrash.writeLease.epoch, 3);
    assert.equal(isAlive(api1Pid), false);
    await waitFor(
      () => {
        try {
          return readSupervisorJson(stateDir).writeLease.epoch === 3 && afterCrash.api?.state === 'ready';
        } catch {
          return false;
        }
      },
      5000,
      'after crash lease',
    );
    const health2 = await waitPublicHealth(port);
    assert.equal((health2.api as { available?: boolean }).available, true);
    const prefs2 = await fetch(`http://127.0.0.1:${port}/api/preferences`, {
      headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      method: 'PATCH',
      body: JSON.stringify({ defaultModel: 'after-crash-write' }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(prefs2.status, 200);

    // Wedge (SIGSTOP) the active API: heartbeat timeout terminates it (SIGKILL
    // after TERM timeout), then a fresh API takes the lease on a new epoch.
    const epochBeforeWedge = afterCrash.writeLease.epoch;
    process.kill(api2Pid, 'SIGSTOP');
    await waitFor(
      () => {
        try {
          const st = readSupervisorJson(stateDir);
          return (
            st.api?.state === 'ready' &&
            st.api.pid !== api2Pid &&
            st.writeLease.state === 'held' &&
            st.writeLease.holder?.apiBootId === st.api.apiBootId &&
            st.writeLease.epoch > epochBeforeWedge
          );
        } catch {
          return false;
        }
      },
      30_000,
      'api restart after wedge',
    );
    const afterWedge = readSupervisorJson(stateDir);
    const api3Pid = afterWedge.api?.pid as number;
    assert.notEqual(api3Pid, api2Pid);
    assert.equal(afterWedge.writeLease.epoch, epochBeforeWedge + 2);
    assert.equal(isAlive(api2Pid), false);
    const health3 = await waitPublicHealth(port);
    assert.equal((health3.api as { available?: boolean }).available, true);
    const prefs3 = await fetch(`http://127.0.0.1:${port}/api/preferences`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(prefs3.status, 200);
    assert.equal(((await prefs3.json()) as Record<string, unknown>).defaultModel, 'after-crash-write');

    // Supervisor log records lease transitions, unresponsive detection and restarts.
    const logsDir = path.join(stateDir, 'logs');
    const supervisorLogName = fs.readdirSync(logsDir).find((name) => name.startsWith('supervisor-'));
    assert.ok(supervisorLogName);
    const supLog = fs.readFileSync(path.join(logsDir, supervisorLogName as string), 'utf8');
    assert.match(supLog, /"msg":"api_unresponsive"/);
    assert.match(supLog, /"reason":"heartbeat_timeout"/);
    assert.match(supLog, /"msg":"api_restarted"/);
    assert.match(supLog, /"msg":"api_write_lease"/);
    assert.match(supLog, /"msg":"api_trial_ready"/);
    assert.match(supLog, /"msg":"api_handoff_ack"/);

    const stop = await fetch(`http://127.0.0.1:${port}/api/server/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ intent: 'switch' }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(stop.status, 200);
    const exited = await Promise.race([
      sup.exited,
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        setTimeout(() => resolve({ code: -1, signal: null }), 15_000),
      ),
    ]);
    assert.equal(exited.code, 0, sup.readOutput().stderr);
    await waitFor(() => !isAlive(api3Pid), 5000, 'final API gone');
    assert.equal(fs.existsSync(path.join(stateDir, 'server.json')), false);
  } finally {
    ctrl?.close();
    intruder?.close();
    if (trialPid && isAlive(trialPid)) {
      try {
        process.kill(trialPid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
    if (sup.child.exitCode === null && sup.child.signalCode === null) {
      sup.child.kill('SIGTERM');
      const stopped = await Promise.race([
        sup.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
      ]);
      if (!stopped) sup.child.kill('SIGKILL');
    }
    try {
      const st = readSupervisorJson(stateDir);
      if (st.api && isAlive(st.api.pid)) {
        try {
          process.kill(st.api.pid, 'SIGCONT');
        } catch {
          /* ignore */
        }
        process.kill(st.api.pid, 'SIGKILL');
      }
    } catch {
      /* ignore */
    }
  }
});

function wsHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${TOKEN}`,
    Host: 'localhost:8787',
    'x-hermit-supervisor-internal': '1',
    'x-hermit-supervisor-peer': '127.0.0.1',
    'x-hermit-supervisor-host': 'localhost:8787',
  };
}

function wsProbe(
  socketPath: string,
  pathname: string,
): Promise<{ status: number; body: Record<string, unknown>; opened: boolean }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${socketPath}:${pathname}`, { headers: wsHeaders() });
    let done = false;
    const finish = (value: { status: number; body: Record<string, unknown>; opened: boolean }): void => {
      if (done) return;
      done = true;
      resolve(value);
    };
    ws.on('open', () => {
      ws.close();
      finish({ status: 101, body: {}, opened: true });
    });
    ws.on('unexpected-response', (_req, res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          body = {};
        }
        finish({ status: res.statusCode ?? 0, body, opened: false });
      });
    });
    ws.on('error', (error) => {
      if (!done) reject(error);
    });
  });
}

async function openWs(
  socketPath: string,
  pathname: string,
): Promise<{ ws: WebSocket; messages: Array<Record<string, unknown>> }> {
  const ws = new WebSocket(`ws+unix://${socketPath}:${pathname}`, { headers: wsHeaders() });
  const messages: Array<Record<string, unknown>> = [];
  ws.on('message', (raw) => {
    try {
      messages.push(JSON.parse(raw.toString()) as Record<string, unknown>);
    } catch {
      /* ignore */
    }
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws open timeout')), 10_000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return { ws, messages };
}

test('P1-3 WS writer gate: trial/releasing upgrades get 503 and connected sockets reject mutations', {
  timeout: 90_000,
}, async () => {
  // Trial: both WS endpoints refuse upgrade with 503 api_not_writer.
  {
    const stateDir = tempStateDir('ws-trial');
    writeLegacy(stateDir);
    const port = await freePort();
    const harness = await startHarness(stateDir, port);
    const spawned = spawnApi(stateDir, port, harness, 'trial', { HERMIT_TERMINAL_DISABLED: '0' });
    try {
      await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.trialReady'), 20_000, 'trial ready');
      const ready = harness.messages.find((m) => m.raw.type === 'api.trialReady')?.raw;
      const socket = apiSocketPath(stateDir, ready);
      for (const pathname of ['/ws', '/ws/term']) {
        const probe = await wsProbe(socket, pathname);
        assert.equal(probe.opened, false, `${pathname} must not upgrade in trial`);
        assert.equal(probe.status, 503);
        assert.equal(probe.body.code, 'api_not_writer');
      }
    } finally {
      await stopChild(spawned);
      await harness.close();
    }
  }

  // Active holder: WS allowed while held; once releasing/released, established
  // sockets reject business messages and new upgrades answer 503 api_draining.
  {
    const stateDir = tempStateDir('ws-active');
    writeLegacy(stateDir);
    const port = await freePort();
    const harness = await startHarness(stateDir, port);
    let holder: WriteLeaseHolder | null = null;
    let currentLease: WriteLease = { epoch: 0, state: 'free', holder: null };
    harness.onRequest = (session, request) => {
      const params = (request.params ?? {}) as Record<string, unknown>;
      if (request.method === 'api.activateWriter') {
        if (params.ok === false) {
          sendIpcResult(session.connection, request.id, { ok: true });
          return true;
        }
        currentLease = { epoch: currentLease.epoch, state: 'held', holder };
        harness.pushRaw({ ...writeLeasePush(currentLease) });
        sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
        return true;
      }
      if (request.method === 'api.releaseWrite') {
        currentLease = { epoch: currentLease.epoch + 1, state: 'free', holder: null };
        harness.pushRaw({ ...writeLeasePush(currentLease) });
        sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
        return true;
      }
      return false;
    };
    const spawned = spawnApi(stateDir, port, harness, 'active', { HERMIT_TERMINAL_DISABLED: '0' });
    let chatWs: WebSocket | null = null;
    let termWs: WebSocket | null = null;
    try {
      await harness.ipc.waitForClient(20_000);
      await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.endpoint'), 20_000, 'endpoint');
      const endpoint = harness.messages.find((m) => m.raw.type === 'api.endpoint')?.raw;
      holder = { apiBootId: String(endpoint?.apiBootId), pid: spawned.pid, buildKey: 'test-build-key' };
      const socket = apiSocketPath(stateDir, endpoint);
      currentLease = { epoch: 1, state: 'granted', holder };
      harness.sendLease(currentLease, 'grant');
      await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.ready'), 20_000, 'ready');
      await waitFor(
        () =>
          harness.messages.some(
            (m) => m.raw.type === 'api.stats' && (m.raw.writeLease as { state?: string })?.state === 'held',
          ),
        10_000,
        'stats held',
      );

      const chat = await openWs(socket, '/ws');
      chatWs = chat.ws;
      await waitFor(() => chat.messages.some((m) => m.type === 'hello'), 10_000, 'chat hello');
      chat.ws.send(JSON.stringify({ type: 'ping', t: 101 }));
      await waitFor(() => chat.messages.some((m) => m.type === 'pong' && m.t === 101), 5_000, 'chat pong held');
      chat.ws.send(JSON.stringify({ type: 'queue_clear', sessionId: 's1' }));
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(
        chat.messages.some((m) => m.type === 'error' && m.code === 'api_draining'),
        false,
        'held holder business message is not gated',
      );

      const term = await openWs(socket, '/ws/term');
      termWs = term.ws;
      await waitFor(() => term.messages.some((m) => m.type === 'hello'), 10_000, 'term hello');
      term.ws.send(JSON.stringify({ type: 'ping', t: 102 }));
      await waitFor(() => term.messages.some((m) => m.type === 'pong' && m.t === 102), 5_000, 'term pong held');
      term.ws.send(JSON.stringify({ type: 'terminal_list' }));
      await waitFor(() => term.messages.some((m) => m.type === 'terminal_list'), 5_000, 'term list held');

      currentLease = { epoch: 1, state: 'releasing', holder };
      harness.sendLease(currentLease, 'drain');
      await waitFor(
        () => harness.requests.some((r) => r.request.method === 'api.releaseWrite'),
        20_000,
        'releaseWrite reply',
      );
      await waitFor(() => currentLease.state === 'free', 5_000, 'lease free');

      // Established chat WS: business mutation rejected, read-only ping works.
      chat.ws.send(JSON.stringify({ type: 'queue_clear', sessionId: 's1' }));
      await waitFor(
        () => chat.messages.some((m) => m.type === 'error' && m.code === 'api_draining'),
        5_000,
        'chat mutation rejected',
      );
      chat.ws.send(JSON.stringify({ type: 'ping', t: 103 }));
      await waitFor(() => chat.messages.some((m) => m.type === 'pong' && m.t === 103), 5_000, 'chat pong draining');

      // Established terminal WS: mutation rejected, read-only list/ping work.
      term.ws.send(JSON.stringify({ type: 'terminal_terminate', terminalId: 'missing' }));
      await waitFor(
        () => term.messages.some((m) => m.type === 'error' && m.code === 'api_draining'),
        5_000,
        'term mutation rejected',
      );
      term.ws.send(JSON.stringify({ type: 'terminal_list' }));
      await waitFor(
        () => term.messages.filter((m) => m.type === 'terminal_list').length >= 2,
        5_000,
        'term list draining',
      );
      term.ws.send(JSON.stringify({ type: 'ping', t: 104 }));
      await waitFor(() => term.messages.some((m) => m.type === 'pong' && m.t === 104), 5_000, 'term pong draining');

      for (const pathname of ['/ws', '/ws/term']) {
        const probe = await wsProbe(socket, pathname);
        assert.equal(probe.opened, false, `${pathname} must not upgrade while draining`);
        assert.equal(probe.status, 503);
        assert.equal(probe.body.code, 'api_draining');
      }
    } finally {
      chatWs?.close();
      termWs?.close();
      await stopChild(spawned);
      await harness.close();
    }
  }
});

test('P1-2 run-spool cleanup requires write ownership: read-only startup keeps orphans, activation cleans them', {
  timeout: 60_000,
}, async () => {
  const stateDir = tempStateDir('spool-gate');
  writeLegacy(stateDir);
  const spoolDir = path.join(stateDir, 'runner', '1', 'run-spool');
  fs.mkdirSync(spoolDir, { recursive: true });
  const orphan = path.join(spoolDir, 'orphan-from-previous-boot.spool');
  fs.writeFileSync(orphan, 'keep-me-until-writer\n');
  const port = await freePort();
  const harness = await startHarness(stateDir, port);
  let holder: WriteLeaseHolder | null = null;
  let currentLease: WriteLease = { epoch: 0, state: 'free', holder: null };
  harness.onRequest = (session, request) => {
    const params = (request.params ?? {}) as Record<string, unknown>;
    if (request.method === 'api.activateWriter') {
      if (params.ok === false) {
        sendIpcResult(session.connection, request.id, { ok: true });
        return true;
      }
      currentLease = { epoch: currentLease.epoch, state: 'held', holder };
      harness.pushRaw({ ...writeLeasePush(currentLease) });
      sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
      return true;
    }
    if (request.method === 'api.releaseWrite') {
      currentLease = { epoch: currentLease.epoch + 1, state: 'free', holder: null };
      harness.pushRaw({ ...writeLeasePush(currentLease) });
      sendIpcResult(session.connection, request.id, { ok: true, lease: currentLease });
      return true;
    }
    return false;
  };
  const spawned = spawnApi(stateDir, port, harness, 'active');
  try {
    await harness.ipc.waitForClient(20_000);
    await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.endpoint'), 20_000, 'endpoint');
    const endpoint = harness.messages.find((m) => m.raw.type === 'api.endpoint')?.raw;
    holder = { apiBootId: String(endpoint?.apiBootId), pid: spawned.pid, buildKey: 'test-build-key' };
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(fs.existsSync(orphan), true, 'read-only API startup must not delete run-spool orphans');

    currentLease = { epoch: 1, state: 'granted', holder };
    harness.sendLease(currentLease, 'grant');
    await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.ready'), 20_000, 'ready');
    await waitFor(() => !fs.existsSync(orphan), 10_000, 'orphan spool cleanup after writer activation');
  } finally {
    await stopChild(spawned);
    await harness.close();
  }
});

test('P1-B early supervisor loss with a pending grant never write-activates and exits after the bounded wait', {
  timeout: 60_000,
}, async () => {
  const stateDir = tempStateDir('early-loss-exit');
  writeLegacy(stateDir);
  const port = await freePort();
  const harness = await startHarness(stateDir, port);
  const armed = armEarlyLossGrant(harness, { closeDelayMs: 80 });
  const spawned = spawnApi(stateDir, port, harness, 'active', {
    HERMIT_SE_RETRY_MS: '80',
    HERMIT_SE_RETRY_ATTEMPTS: '2',
    HERMIT_SE_WAIT_MS: '1200',
  });
  const marker = path.join(stateDir, 'logs', 'last-run.json');
  try {
    await waitFor(() => armed.getLease() !== null, 20_000, 'early grant sent');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(fs.existsSync(marker), false, 'disconnected API must not activate writers for a pending grant');
    await waitFor(() => !isAlive(spawned.pid), 6_000, 'API exits after the bounded wait');
    assert.equal(spawned.child.exitCode, 1);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    await stopChild(spawned);
    await harness.close();
  }
});

test('P1-B early supervisor loss reconnects to a new Supervisor and activates only after the replay', {
  timeout: 60_000,
}, async () => {
  const stateDir = tempStateDir('early-loss-reconnect');
  writeLegacy(stateDir);
  const port = await freePort();
  const harness1 = await startHarness(stateDir, port);
  const armed = armEarlyLossGrant(harness1, { closeDelayMs: 80 });
  const spawned = spawnApi(stateDir, port, harness1, 'active', {
    HERMIT_SE_RETRY_MS: '60',
    HERMIT_SE_RETRY_ATTEMPTS: '2',
    HERMIT_SE_WAIT_MS: '8000',
  });
  const marker = path.join(stateDir, 'logs', 'last-run.json');
  let harness2: FakeHarness | null = null;
  try {
    await waitFor(() => armed.getLease() !== null, 20_000, 'early grant sent');
    const initialLease = armed.getLease();
    assert.ok(initialLease);
    assert.ok(initialLease.holder);
    const firstHello = harness1.sessions[0]?.hello;
    assert.ok(firstHello);
    const apiBootId = initialLease.holder.apiBootId;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(isAlive(spawned.pid), true, 'API waits for a new Supervisor');
    assert.equal(fs.existsSync(marker), false, 'lost API must not activate writers before reconnect');
    await harness1.close();

    harness2 = await startHarness(stateDir, port);
    const harness = harness2;
    harness.onRequest = (session, request) => {
      const params = (request.params ?? {}) as Record<string, unknown>;
      if (request.method === 'api.activateWriter' && params.ok !== false) {
        const lease: WriteLease = {
          epoch: Number(params.writeEpoch ?? 1),
          state: 'held',
          holder: { apiBootId, pid: spawned.pid, buildKey: 'test-build-key' },
        };
        harness.pushRaw({ ...writeLeasePush(lease) });
        sendIpcResult(session.connection, request.id, { ok: true, lease });
        return true;
      }
      return false;
    };
    await waitFor(
      () => harness.messages.some((m) => m.raw.type === 'api.reconnected'),
      15_000,
      'api.reconnected on the new Supervisor',
    );
    const reconnected = harness.messages.find((m) => m.raw.type === 'api.reconnected');
    assert.equal(reconnected?.raw.apiBootId, apiBootId);
    assert.equal(reconnected?.raw.pid, spawned.pid);
    const session = harness.sessions[0];
    assert.ok(session);
    assert.equal(session.hello.bootId, apiBootId, 'reconnect keeps the same apiBootId');
    assert.equal(session.hello.pid, spawned.pid, 'reconnect keeps the same pid');
    assert.equal(session.hello.role, 'api');
    assert.equal(session.hello.apiMode, 'active');
    assert.equal(
      session.hello.apiSocketPath,
      firstHello.apiSocketPath,
      'reconnect preserves the recorded API socket path',
    );
    assert.equal(session.hello.buildKey, firstHello.buildKey, 'reconnect preserves the build key');
    assert.equal(session.hello.processStart, firstHello.processStart, 'reconnect preserves the process start token');

    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(fs.existsSync(marker), false, 'write activation waits for the replayed grant');
    harness.sendLease({ ...initialLease, state: 'granted' }, 'grant');
    await waitFor(() => harness.messages.some((m) => m.raw.type === 'api.ready'), 20_000, 'api.ready after replay');
    assert.equal(isAlive(spawned.pid), true);
    assert.equal(fs.existsSync(marker), true, 'writer activates after the new Supervisor replays the grant');
  } finally {
    await stopChild(spawned);
    await harness2?.close().catch(() => undefined);
    await harness1.close().catch(() => undefined);
  }
});
