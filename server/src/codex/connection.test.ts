import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test, { mock } from 'node:test';

/**
 * The connection owner is the part that must be right without a real CLI: one
 * process per session, thread-scoped routing, one turn per thread, crash
 * settlement and idle release. A fake app-server speaks the same NDJSON so the
 * tests exercise the real `CodexClient` and the real routing.
 */

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-connection-'));
process.env.HERMIT_STATE_DIR = stateDir;
const binaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-bin-'));
const fakeBinary = path.join(binaryDir, 'codex');
fs.writeFileSync(fakeBinary, '#!/bin/sh\n');
// Deterministic fingerprinting: the real PATH lookup resolves to an installed
// CLI whose mtime would make the fingerprint test meaningless.
process.env.CODEX_BIN = fakeBinary;

interface CapturedLog {
  event: string;
  level: string;
  bindings: Record<string, unknown>;
  data: Record<string, unknown>;
}

const capturedLogs: CapturedLog[] = [];

function makeLogger(bindings: Record<string, unknown> = {}, level = 'info') {
  return {
    child: (extra: Record<string, unknown>) => makeLogger({ ...bindings, ...extra }, level),
    info: (event: string, data: Record<string, unknown> = {}) =>
      capturedLogs.push({ event, level, bindings: { ...bindings }, data: { ...data } }),
    warn: (event: string, data: Record<string, unknown> = {}) =>
      capturedLogs.push({ event, level: 'warn', bindings: { ...bindings }, data: { ...data } }),
    debug: (event: string, data: Record<string, unknown> = {}) =>
      capturedLogs.push({ event, level: 'debug', bindings: { ...bindings }, data: { ...data } }),
    error: (event: string, data: Record<string, unknown> = {}) =>
      capturedLogs.push({ event, level: 'error', bindings: { ...bindings }, data: { ...data } }),
  };
}

mock.module('../logging/index.js', {
  namedExports: {
    createLogger: (bindings: Record<string, unknown> = {}, scope = 'server') => makeLogger(bindings, scope),
  },
});

const {
  CodexConnection,
  acquireExecutionConnection,
  aliasExecutionConnection,
  codexOpsConnection,
  unclaimedServerRequestAnswer,
} = await import('./connection.js');

test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(binaryDir, { recursive: true, force: true });
});

interface Frame {
  id?: unknown;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeAppServer {
  spawnCount = 0;
  readonly requests: { method: string; params: unknown }[] = [];
  readonly notifications: { method: string; params: unknown }[] = [];
  lastStderr = '';
  readonly kills: (string | undefined)[] = [];
  handler: (method: string, params: unknown) => unknown = () => ({});
  /** Hold the next request with this method until `releaseHold()`. One-shot. */
  holdMethod: string | null = null;
  private held: { id: unknown; method: string; params: unknown }[] = [];
  private stream: PassThrough | null = null;
  private readonly exitListeners: ((info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
  }) => void)[] = [];

  spawn = (
    _cwd: string,
    onExit: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void,
  ) => {
    this.spawnCount += 1;
    this.exitListeners.push(onExit);
    const stdout = new PassThrough();
    this.stream = stdout;
    const stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        this.receive(String(chunk));
        callback();
      },
    });
    return {
      stdin,
      stdout,
      pid: 4000 + this.spawnCount,
      stderrTail: () => this.lastStderr,
      kill: (signal?: NodeJS.Signals) => this.kills.push(signal),
    };
  };

  /** Send a server notification to the connection. */
  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  /** Send a server-initiated request; the client answers on stdin. */
  request(id: number, method: string, params: unknown): void {
    this.write({ id, method, params });
  }

  /** Exit the newest process (or the one at `index`). */
  exit(code: number | null, signal: NodeJS.Signals | null = null, index = this.exitListeners.length - 1): void {
    this.exitListeners[index]?.({ code, signal, stderrTail: this.lastStderr });
  }

  /** The answer the client wrote back for one server request id. */
  answersFor(id: number): unknown {
    return this.responses.get(id);
  }

  /** Answer the request held by `holdMethod`, if any. */
  releaseHold(): void {
    for (const held of this.held.splice(0)) this.answer(held);
  }

  private responses = new Map<number, unknown>();

  private answer(frame: { id: unknown; method: string; params: unknown }): void {
    try {
      this.write({ id: frame.id, result: this.handler(frame.method, frame.params) });
    } catch (error) {
      this.write({ id: frame.id, error: { code: -32603, message: String(error) } });
    }
  }

  private receive(chunk: string): void {
    for (const line of chunk.split('\n')) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line) as Frame;
      if (frame.id !== undefined && frame.method) {
        this.requests.push({ method: frame.method, params: frame.params });
        if (this.holdMethod === frame.method) {
          this.holdMethod = null;
          this.held.push({ id: frame.id, method: frame.method, params: frame.params });
        } else {
          this.answer({ id: frame.id, method: frame.method, params: frame.params });
        }
      } else if (frame.id !== undefined) {
        this.responses.set(Number(frame.id), frame.result);
      } else {
        this.notifications.push({ method: frame.method ?? '', params: frame.params });
        // The handshake notification needs no answer.
      }
    }
  }

  private write(frame: Frame): void {
    this.stream?.write(`${JSON.stringify(frame)}\n`);
  }
}

function connectionFor(
  fake: FakeAppServer,
  options: { idleMs?: number; key?: string; processExitWaitMs?: number; handshakeTimeoutMs?: number } = {},
): InstanceType<typeof CodexConnection> {
  return new CodexConnection({
    key: options.key ?? 'test',
    cwd: stateDir,
    idleMs: options.idleMs ?? 0,
    spawn: fake.spawn,
    ...(options.processExitWaitMs === undefined ? {} : { processExitWaitMs: options.processExitWaitMs }),
    ...(options.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: options.handshakeTimeoutMs }),
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function assertNoBodyFields(record: CapturedLog): void {
  const keys = [...Object.keys(record.bindings), ...Object.keys(record.data)];
  for (const forbidden of ['text', 'params', 'message']) {
    assert.equal(keys.includes(forbidden), false, `${record.event} must not log ${forbidden}`);
  }
}

test('concurrent ensure calls share one process and later requests reuse it', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake);
  await Promise.all([connection.ensure(), connection.ensure(), connection.ensure()]);
  assert.equal(fake.spawnCount, 1);
  assert.equal(connection.currentGeneration, 1);
  assert.deepEqual(
    fake.requests.map((request) => request.method),
    ['initialize'],
  );
  assert.deepEqual(fake.notifications, [{ method: 'initialized', params: undefined }]);

  await connection.request('model/list', {});
  assert.equal(fake.spawnCount, 1);
  await connection.close();
});

test('notifications and server requests are routed by thread id', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake);
  await connection.ensure();
  const received: string[] = [];
  let answer: unknown = { decision: 'accept' };
  connection.subscribe('thread-1', {
    onNotification: (method) => received.push(method),
    onRequest: () => answer,
    onClosed: () => {},
  });

  fake.notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  fake.notify('turn/started', { threadId: 'thread-2', turnId: 'turn-2' });
  assert.deepEqual(received, ['turn/started']);

  // A claimed request reaches the run's handler; the answer goes back over the
  // wire unchanged.
  fake.request(77, 'item/commandExecution/requestApproval', { threadId: 'thread-1' });
  await sleep(10);
  assert.deepEqual(fake.answersFor(77), { decision: 'accept' });
  answer = { decision: 'decline' };

  // An unclaimed request must be answered with a safe "no", never hung.
  fake.request(78, 'item/commandExecution/requestApproval', { threadId: 'thread-ghost' });
  await sleep(10);
  assert.deepEqual(fake.answersFor(78), { decision: 'decline' });
  await connection.close();
});

test('global notifications reach listeners with no thread subscription', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake);
  await connection.ensure();
  const received: string[] = [];
  const off = connection.onGlobalNotification((method) => received.push(method));

  fake.notify('skills/changed', {});
  fake.notify('mcpServer/startupStatus/updated', { name: 'docs' });
  await sleep(10);
  assert.deepEqual(received, ['skills/changed', 'mcpServer/startupStatus/updated']);

  off();
  fake.notify('skills/changed', {});
  await sleep(10);
  assert.equal(received.length, 2);
  await connection.close();
});

test('one turn per thread: the second start is refused, not merged', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake);
  await connection.ensure();
  assert.equal(connection.startTurn('thread-1'), true);
  assert.equal(connection.startTurn('thread-1'), false);
  assert.equal(connection.startTurn('thread-2'), true);
  connection.endTurn('thread-1');
  assert.equal(connection.startTurn('thread-1'), true);
  await connection.close();
});

test('a second sink cannot take over a thread whose turn is running', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake);
  await connection.ensure();
  const closed: string[] = [];
  const first = { onNotification: () => {}, onRequest: () => ({}), onClosed: () => closed.push('first') };
  const second = { onNotification: () => {}, onRequest: () => ({}), onClosed: () => closed.push('second') };
  assert.equal(connection.subscribe('thread-1', first), true);
  connection.startTurn('thread-1');

  // The live run keeps its sink: no replacement, no superseded notice, and the
  // caller is told to refuse the turn instead of merging into the running one.
  assert.equal(connection.subscribe('thread-1', second), false);
  await sleep(10);
  assert.deepEqual(closed, []);

  // Once the turn ends, a new run may take the thread over.
  connection.endTurn('thread-1');
  assert.equal(connection.subscribe('thread-1', second), true);
  await sleep(10);
  assert.deepEqual(closed, ['first']);
  await connection.close();
});

test('an unexpected exit settles each subscriber once, and the next ensure restarts', async () => {
  const fake = new FakeAppServer();
  fake.lastStderr = 'fatal: writer lock lost';
  const connection = connectionFor(fake);
  await connection.ensure();
  const closed: { reason: string; detail: string; stderr: string }[] = [];
  connection.subscribe('thread-1', {
    onNotification: () => {},
    onClosed: (event) => closed.push({ reason: event.reason, detail: event.detail, stderr: event.stderrTail }),
  });
  connection.startTurn('thread-1');

  fake.exit(9);
  fake.exit(9);
  assert.equal(closed.length, 1);
  assert.equal(closed[0]?.reason, 'crashed');
  assert.match(closed[0]?.detail ?? '', /code 9/);
  assert.match(closed[0]?.detail ?? '', /writer lock lost/);
  assert.equal(connection.hasActiveTurn(), false);
  assert.equal(connection.closed, true);

  await connection.ensure();
  assert.equal(fake.spawnCount, 2);
  assert.equal(connection.currentGeneration, 2);
  await connection.close();
});

test('an idle connection closes, releases its process and starts again on demand', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake, { idleMs: 20 });
  await connection.ensure();
  await connection.request('model/list', {});
  assert.equal(connection.closed, false);
  await sleep(60);
  assert.equal(connection.closed, true);
  assert.ok(fake.kills.length >= 1 || connection.closed);

  // The idle close settles the transport at once; the process follows. A new
  // turn may want the connection back before that, but must not spawn beside
  // the child that is still exiting.
  const restart = connection.ensure();
  await sleep(20);
  assert.equal(fake.spawnCount, 1);
  fake.exit(9, null, 0);
  await restart;
  assert.equal(fake.spawnCount, 2);
  await connection.close();
});

test('a live background terminal keeps the connection open; settle then idle releases it', async () => {
  const fake = new FakeAppServer();
  fake.handler = (method) => {
    if (method === 'thread/backgroundTerminals/list') {
      return { data: [{ processId: 'term-1', command: 'sleep 120' }], nextCursor: null };
    }
    return {};
  };
  const connection = connectionFor(fake, { idleMs: 20 });
  await connection.ensure();
  const snapshots: string[][] = [];
  connection.subscribe('thread-1', {
    onTasks: (tasks) => snapshots.push(tasks.map((task) => task.taskId)),
    onClosed: () => {},
  });
  connection.startTurn('thread-1');
  connection.startTaskPolling('thread-1');
  await sleep(20);
  assert.deepEqual(snapshots.at(-1), ['term-1']);
  assert.equal(connection.hasRunningTasks(), true);

  connection.endTurn('thread-1');
  await sleep(60);
  // The turn is gone but the terminal is live: the process stays.
  assert.equal(connection.closed, false);

  // The terminal ends; a poll settles it and the idle window closes.
  fake.handler = () => ({ data: [], nextCursor: null });
  await connection.refreshTasks('thread-1');
  assert.equal(connection.hasRunningTasks(), false);
  connection.unsubscribe('thread-1');
  await sleep(60);
  assert.equal(connection.closed, true);
});

test('unclaimed notifications do not keep an idle connection alive', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake, { idleMs: 30 });
  await connection.ensure();
  await connection.request('model/list', {});
  // The runtime emits global frames on its own schedule (rate limits, status).
  // None of them is work this connection owns, so none may reset the window.
  const drip = setInterval(() => fake.notify('account/rateLimits/updated', {}), 6);
  await sleep(80);
  clearInterval(drip);
  assert.equal(connection.closed, true);
});

function bumpBinary(version: string): void {
  fs.writeFileSync(fakeBinary, `#!/bin/sh\necho ${version}\n`);
  const later = new Date(Date.now() + 2_000);
  fs.utimesSync(fakeBinary, later, later);
}

test('a changed binary fingerprint rebuilds an idle connection after the old exit', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake, { idleMs: 0 });
  await connection.ensure();
  assert.equal(fake.spawnCount, 1);
  // A new install: the fingerprint no longer matches, and nothing is running.
  bumpBinary('v2');
  const rebuild = connection.ensure();
  await sleep(20);
  // The old app-server is still alive; a second one must not start beside it.
  assert.equal(fake.spawnCount, 1);
  fake.exit(9, null, 0);
  await rebuild;
  assert.equal(fake.spawnCount, 2);
  assert.equal(connection.currentGeneration, 2);
  fs.writeFileSync(fakeBinary, '#!/bin/sh\n');
  await connection.close();
});

test('close escalates SIGTERM then SIGKILL when the process outlives its transport', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake, { idleMs: 0 });
  await connection.ensure();
  const closed: string[] = [];
  connection.subscribe('thread-1', {
    onClosed: (event) => closed.push(`${event.reason}:${event.intentional}`),
  });
  await connection.close('closed');
  // The transport settled the run at once; the child is still alive.
  assert.equal(connection.closed, true);
  assert.deepEqual(closed, ['closed:true']);
  assert.equal(fake.kills.length, 0);

  await sleep(700);
  assert.deepEqual(fake.kills, ['SIGTERM']);
  await sleep(1_600);
  assert.deepEqual(fake.kills, ['SIGTERM', 'SIGKILL']);
});

test('a binary rebuild waits for the old process and ignores its late exit', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake, { idleMs: 0 });
  await connection.ensure();
  const closes: string[] = [];
  const sink = { onClosed: (event: { reason: string }) => closes.push(event.reason) };
  connection.subscribe('thread-1', sink);

  bumpBinary('v3');
  const rebuild = connection.ensure();
  await sleep(20);
  assert.equal(fake.spawnCount, 1);
  // The rebuild itself supersedes the old subscription, intentionally.
  assert.deepEqual(closes, ['closed']);
  closes.length = 0;

  fake.exit(9, null, 0);
  await rebuild;
  assert.equal(fake.spawnCount, 2);
  assert.equal(connection.currentGeneration, 2);
  connection.subscribe('thread-1', sink);

  // The old process's exit callback uses the old spawn token, so replaying it
  // now cannot settle the replacement.
  fake.exit(9, null, 0);
  assert.deepEqual(closes, []);
  assert.equal(connection.ready, true);

  fake.exit(9);
  assert.deepEqual(closes, ['crashed']);
  fs.writeFileSync(fakeBinary, '#!/bin/sh\n');
  await connection.close();
});

test('a rebuilt connection stays in the registry', async () => {
  const fake = new FakeAppServer();
  const key = `restart-${Date.now()}`;
  const connection = acquireExecutionConnection(key, stateDir, fake.spawn);
  await connection.ensure();
  bumpBinary('v4');
  const rebuild = connection.ensure();
  await sleep(20);
  assert.equal(fake.spawnCount, 1);
  fake.exit(9, null, 0);
  await rebuild;
  assert.equal(fake.spawnCount, 2);
  assert.equal(connection.currentGeneration, 2);
  // The close that preceded the rebuild disposed this owner; the registry must
  // still hand the same live connection back.
  assert.equal(acquireExecutionConnection(key, stateDir), connection);
  assert.equal(connection.ready, true);
  fake.exit(9);
  fs.writeFileSync(fakeBinary, '#!/bin/sh\n');
  await connection.close();
});

test('ensure waits for the child to exit before rebuilding a closed connection', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake, { idleMs: 0 });
  await connection.ensure();
  await connection.close('closed');
  assert.equal(connection.closed, true);

  let restarted = false;
  const rebuild = connection.ensure().then(() => {
    restarted = true;
  });
  await sleep(20);
  // The transport is closed but the child is still winding down: starting a
  // second app-server here would race the writer lock.
  assert.equal(fake.spawnCount, 1);
  assert.equal(restarted, false);

  fake.exit(9, null, 0);
  await rebuild;
  assert.equal(fake.spawnCount, 2);
  assert.equal(connection.ready, true);
  await connection.close();
});

test('a synchronous spawn failure does not leave the owner in starting', async () => {
  const fake = new FakeAppServer();
  const baseSpawn = fake.spawn;
  let fail = true;
  const connection = new CodexConnection({
    key: 'spawn-failure',
    cwd: stateDir,
    idleMs: 0,
    spawn: (cwd, onExit) => {
      if (fail) {
        fail = false;
        throw new Error('spawn failed');
      }
      return baseSpawn(cwd, onExit);
    },
  });
  await assert.rejects(connection.ensure(), /spawn failed/);
  assert.equal(connection.closed, true);

  // The next attempt is allowed to start a real child.
  await connection.ensure();
  assert.equal(fake.spawnCount, 1);
  await connection.close();
});

test('shutdown never rebuilds a connection parked on an exit', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake, { idleMs: 0 });
  await connection.ensure();
  await connection.close('closed');
  const rebuild = connection.ensure();
  await sleep(20);
  assert.equal(fake.spawnCount, 1);

  await connection.close('shutdown');
  fake.exit(9, null, 0);
  await assert.rejects(rebuild, /关闭/);
  assert.equal(fake.spawnCount, 1);
});

test('ensure while closing waits for the old child and shares one rebuild', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake);
  await connection.ensure();
  capturedLogs.length = 0;
  // An in-flight close while the old child still holds the thread writer lock.
  (connection as unknown as { state: string }).state = 'closing';
  const first = connection.ensure();
  const second = connection.ensure();
  assert.equal(first, second, 'concurrent callers share one attempt');
  await flushMicrotasks();
  assert.equal(fake.spawnCount, 1, 'no second process before the old child exits');
  const waiting = capturedLogs.filter((line) => line.event === 'connection_ensure_waiting');
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]?.data.connectionKey, 'test');
  assert.equal(waiting[0]?.data.state, 'closing');
  assert.ok(waiting[0]?.data.reason);
  assertNoBodyFields(waiting[0]!);

  fake.exit(9, null, 0);
  await Promise.all([first, second]);
  assert.equal(fake.spawnCount, 2);
  assert.equal(connection.currentGeneration, 2);
  assert.equal(connection.ready, true);
  await connection.close();
});

test('ensure arriving while a rebuild is starting joins the same attempt', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake);
  await connection.ensure();
  fake.holdMethod = 'initialize';
  await connection.close('closed');
  const first = connection.ensure();
  await flushMicrotasks();
  assert.equal(fake.spawnCount, 1);
  fake.exit(9, null, 0);
  await flushMicrotasks();
  assert.equal(fake.spawnCount, 2);
  assert.equal(
    fake.requests.filter((request) => request.method === 'initialize').length,
    2,
    'the rebuild reached initialize',
  );

  const late = connection.ensure();
  assert.equal(late, first);
  assert.equal(fake.spawnCount, 2);
  fake.releaseHold();
  await Promise.all([first, late]);
  assert.equal(connection.ready, true);
  assert.equal(fake.spawnCount, 2);
  await connection.close();
});

for (const stale of ['closing', 'starting'] as const) {
  test(`ensure re-converges when the old exit leaves the owner ${stale}`, async () => {
    const fake = new FakeAppServer();
    const connection = connectionFor(fake);
    await connection.ensure();
    await connection.close('closed');
    const internal = connection as unknown as {
      state: string;
      waitForExit: (ms: number) => Promise<boolean>;
    };
    const originalWait = internal.waitForExit.bind(connection);
    let waits = 0;
    internal.waitForExit = async (ms: number) => {
      const exited = await originalWait(ms);
      waits += 1;
      if (waits === 1) internal.state = stale;
      return exited;
    };
    const rebuild = connection.ensure();
    await flushMicrotasks();
    assert.equal(fake.spawnCount, 1);
    fake.exit(9, null, 0);
    await rebuild;
    assert.equal(fake.spawnCount, 2);
    assert.equal(connection.ready, true);
    await connection.close();
  });
}

test('a fingerprint rebuild shares waiting for the old exit across ensure callers', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake);
  await connection.ensure();
  bumpBinary('v9');
  try {
    capturedLogs.length = 0;
    const first = connection.ensure();
    const second = connection.ensure();
    assert.equal(first, second);
    await flushMicrotasks();
    assert.equal(fake.spawnCount, 1);
    const waiting = capturedLogs.filter((line) => line.event === 'connection_ensure_waiting');
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0]?.data.reason, 'fingerprint');
    assertNoBodyFields(waiting[0]!);

    fake.exit(9, null, 0);
    await Promise.all([first, second]);
    assert.equal(fake.spawnCount, 2);
    assert.equal(connection.ready, true);
    await connection.close();
  } finally {
    fs.writeFileSync(fakeBinary, '#!/bin/sh\n');
  }
});

test('shutdown during closing wait rejects with runtime_start_failed and never spawns', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake);
  await connection.ensure();
  await connection.close('closed');
  capturedLogs.length = 0;
  const rebuild = connection.ensure();
  await flushMicrotasks();
  await connection.close('shutdown');
  fake.exit(9, null, 0);
  await assert.rejects(rebuild, (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'runtime_start_failed');
    assert.match((error as Error).message, /关闭/);
    return true;
  });
  assert.equal(fake.spawnCount, 1);
  const failed = capturedLogs.find((line) => line.event === 'connection_ensure_failed');
  assert.ok(failed);
  assert.equal(failed.data.connectionKey, 'test');
  assert.equal(failed.data.state, 'closed');
  assert.equal(typeof failed.data.waitedMs, 'number');
  assert.equal(failed.data.reason, 'shutdown');
  assertNoBodyFields(failed);

  await assert.rejects(connection.ensure(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'runtime_start_failed');
    assert.match((error as Error).message, /关闭/);
    return true;
  });
  assert.equal(fake.spawnCount, 1);
});

test('waitForExit timeout maps to runtime_start_timeout and clears rebuild state', async () => {
  const fake = new FakeAppServer();
  const connection = connectionFor(fake, { processExitWaitMs: 10 });
  await connection.ensure();
  await connection.close('closed');
  capturedLogs.length = 0;
  await assert.rejects(connection.ensure(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'runtime_start_timeout');
    assert.match((error as Error).message, /尚未退出/);
    return true;
  });
  assert.equal(fake.spawnCount, 1);
  const internal = connection as unknown as { starting: unknown; restartRequested: boolean };
  assert.equal(internal.starting, null);
  assert.equal(internal.restartRequested, false);
  const failed = capturedLogs.find((line) => line.event === 'connection_ensure_failed');
  assert.ok(failed);
  assert.equal(failed.data.reason, 'wait_timeout');
  assert.equal(failed.data.connectionKey, 'test');
  assert.equal(typeof failed.data.waitedMs, 'number');
  assertNoBodyFields(failed);

  fake.exit(9, null, 0);
  await connection.ensure();
  assert.equal(fake.spawnCount, 2);
  assert.equal(connection.ready, true);
  await connection.close();
});

test('a spawn failure reports runtime_start_failed and leaves a recoverable owner', async () => {
  const fake = new FakeAppServer();
  const baseSpawn = fake.spawn;
  let fail = true;
  const connection = new CodexConnection({
    key: 'spawn-failure-code',
    cwd: stateDir,
    idleMs: 0,
    spawn: (cwd, onExit) => {
      if (fail) {
        fail = false;
        throw new Error('spawn failed');
      }
      return baseSpawn(cwd, onExit);
    },
  });
  capturedLogs.length = 0;
  await assert.rejects(connection.ensure(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'runtime_start_failed');
    assert.match((error as Error).message, /spawn failed/);
    return true;
  });
  const internal = connection as unknown as { starting: unknown; restartRequested: boolean };
  assert.equal(internal.starting, null);
  assert.equal(internal.restartRequested, false);
  const failed = capturedLogs.find((line) => line.event === 'connection_ensure_failed');
  assert.ok(failed);
  assert.equal(failed.data.reason, 'start_failed');
  assertNoBodyFields(failed);

  await connection.ensure();
  assert.equal(fake.spawnCount, 1);
  assert.equal(connection.ready, true);
  await connection.close();
});

test('an initialize failure reports runtime_start_failed and the next ensure recovers', async () => {
  const fake = new FakeAppServer();
  fake.handler = (method) => {
    if (method === 'initialize') throw new Error('initialize refused');
    return {};
  };
  const connection = connectionFor(fake);
  await assert.rejects(connection.ensure(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'runtime_start_failed');
    assert.match((error as Error).message, /initialize refused/);
    return true;
  });
  assert.equal(connection.closed, true);
  const internal = connection as unknown as { starting: unknown; restartRequested: boolean };
  assert.equal(internal.starting, null);
  assert.equal(internal.restartRequested, false);

  fake.handler = () => ({});
  fake.exit(9, null, 0);
  await connection.ensure();
  assert.equal(fake.spawnCount, 2);
  assert.equal(connection.ready, true);
  await connection.close();
});

test('an initialize timeout reports runtime_start_failed and the next ensure recovers', async () => {
  const fake = new FakeAppServer();
  fake.holdMethod = 'initialize';
  const connection = connectionFor(fake, { handshakeTimeoutMs: 10 });
  await assert.rejects(connection.ensure(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'runtime_start_failed');
    assert.match((error as Error).message, /timed out/);
    return true;
  });
  const internal = connection as unknown as { starting: unknown; restartRequested: boolean };
  assert.equal(internal.starting, null);
  assert.equal(internal.restartRequested, false);

  fake.exit(9, null, 0);
  await connection.ensure();
  assert.equal(fake.spawnCount, 2);
  assert.equal(connection.ready, true);
  await connection.close();
});

test('a shutdown during initialize reports runtime_start_failed', async () => {
  const fake = new FakeAppServer();
  fake.holdMethod = 'initialize';
  const connection = connectionFor(fake);
  capturedLogs.length = 0;
  const attempt = connection.ensure();
  await flushMicrotasks();
  await connection.close('shutdown');
  await assert.rejects(attempt, (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'runtime_start_failed');
    return true;
  });
  assert.equal(fake.spawnCount, 1);
  const failed = capturedLogs.find((line) => line.event === 'connection_ensure_failed');
  assert.ok(failed);
  assert.equal(failed.data.reason, 'shutdown');
  assertNoBodyFields(failed);
  await connection.close('shutdown');
  fake.exit(9, null, 0);
});

test('the shared ops connection waits for closing and shares one rebuild', async () => {
  const fake = new FakeAppServer();
  const ops = codexOpsConnection(fake.spawn);
  await ops.ensure();
  await ops.close('closed');
  const first = ops.ensure();
  const second = ops.ensure();
  assert.equal(first, second);
  await flushMicrotasks();
  assert.equal(fake.spawnCount, 1);
  fake.exit(9, null, 0);
  await Promise.all([first, second]);
  assert.equal(fake.spawnCount, 2);
  assert.equal(ops.ready, true);
  await ops.close('closed');
  fake.exit(9, null, 0);
});

test('a forked thread is aliased to the connection that loaded it', async () => {
  const fake = new FakeAppServer();
  const source = new CodexConnection({ key: 'exec:source', cwd: stateDir, idleMs: 0, spawn: fake.spawn });
  await source.ensure();
  aliasExecutionConnection('fork-1', source);
  assert.equal(acquireExecutionConnection('fork-1', stateDir), source);

  // A dead owner drops the alias so the next lookup can start fresh.
  await source.close();
  fake.exit(9);
  const next = acquireExecutionConnection('fork-1', stateDir, fake.spawn);
  assert.notEqual(next, source);
  await next.close();
});

test('unclaimed server requests get the safe answer the runtime accepts', () => {
  assert.deepEqual(unclaimedServerRequestAnswer('item/commandExecution/requestApproval'), { decision: 'decline' });
  assert.deepEqual(unclaimedServerRequestAnswer('item/fileChange/requestApproval'), { decision: 'decline' });
  assert.deepEqual(unclaimedServerRequestAnswer('item/tool/requestUserInput'), { answers: {} });
  assert.deepEqual(unclaimedServerRequestAnswer('item/tool/call'), { content: [], success: false });
  assert.throws(() => unclaimedServerRequestAnswer('future/request'), /Method not found/);
});
