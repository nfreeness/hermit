import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { RunResyncPayload, ServerMsg } from '@hermit/protocol';
import { CLOSE_OUTBOUND_OVERFLOW, applyRunResyncFrame, emptyRunResyncAssembly } from '@hermit/protocol';

/**
 * End-to-end over a real WebSocket: the client's JSON goes through the hub's
 * wire parser, an oversized broadcast closes the slow/capable connection with
 * 4003, and the reconnected client restores the spilled run through
 * `run_resync` with a complete payload.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-resync-ws-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { Hub } = await import('./hub.js');
const { RunManager } = await import('../agent/run-manager.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { startTurnClock } = await import('../agent/turn-clock.js');
const { RunLiveAccumulator } = await import('../agent/run-transition.js');

const promptStore = new PromptStore();
const noHarness = (() => {
  throw new Error('this test does not start runs');
}) as never;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function runEvents(runId: string, count: number, text: string): ServerMsg[] {
  const out: ServerMsg[] = [];
  out.push({
    type: 'user_item',
    runId,
    item: { kind: 'user', id: 'u1', turnId: 't1', text: 'hello over ws', timestamp: '2026-01-01T00:00:00.000Z' },
  });
  out.push({ type: 'assistant_started', runId, itemId: 'a1', timestamp: '2026-01-01T00:00:01.000Z', turnId: 't1' });
  out.push({ type: 'block_started', runId, itemId: 'a1', blockId: 'a1:0', block: { kind: 'text', text: '' } });
  for (let i = 0; i < count; i += 1) {
    out.push({ type: 'block_delta', runId, itemId: 'a1', blockId: 'a1:0', channel: 'text', text });
  }
  return out;
}

function openClient(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages: ServerMsg[] = [];
  const waiters: Array<{
    pred: (message: ServerMsg) => boolean;
    resolve: (message: ServerMsg) => void;
    timer: NodeJS.Timeout;
  }> = [];
  ws.on('message', (raw) => {
    const message = JSON.parse(raw.toString()) as ServerMsg;
    messages.push(message);
    for (const waiter of [...waiters]) {
      if (!waiter.pred(message)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  const waitFor = (pred: (message: ServerMsg) => boolean, timeoutMs = 15_000): Promise<ServerMsg> => {
    const existing = messages.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise<ServerMsg>((resolve, reject) => {
      const waiter = {
        pred,
        resolve,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('waitFor timeout'));
        }, timeoutMs),
      };
      waiters.push(waiter);
    });
  };
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, messages, waitFor, closed, opened };
}

test('WebSocket enforces maxPayload and invalid capabilities stay on the legacy close path', async () => {
  const manager = {
    pendingGoalSessionIds: () => [],
    snapshots: () => [],
    pendingApprovals: () => [],
    pendingQuestions: () => [],
    allQueues: () => ({}),
    sessionCwd: () => null,
    sessionForRun: () => undefined,
  };
  const transcript = {
    listedSummary: () => null,
    listSessions: () => [],
    knownProjectPaths: () => new Set([stateDir]),
  };
  const hub = new Hub(manager as never, transcript as never, promptStore, undefined, undefined, {
    maxPayload: 512,
    outbound: { highWaterBytes: 512, lowWaterBytes: 256, hardLimitBytes: 2048, maxFrames: 50 },
  });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const oversized = openClient(port);
    await oversized.opened;
    await oversized.waitFor((message) => message.type === 'hello');
    oversized.ws.send(JSON.stringify({ type: 'ping', t: 'x'.repeat(1024) }));
    const oversizedClose = await oversized.closed;
    assert.equal(oversizedClose.code, 1009);

    const legacy = openClient(port);
    await legacy.opened;
    await legacy.waitFor((message) => message.type === 'hello');
    legacy.ws.send(
      JSON.stringify({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync', 'bogus'] }),
    );
    legacy.ws.send(JSON.stringify({ type: 'ping', t: 1 }));
    await legacy.waitFor((message) => message.type === 'pong');
    hub.broadcast({
      type: 'notice',
      runId: 'run-1',
      item: {
        kind: 'notice',
        id: 'oversize',
        timestamp: new Date().toISOString(),
        text: 'x'.repeat(4096),
        level: 'info',
      },
    });
    const legacyClose = await legacy.closed;
    assert.equal(legacyClose.code, 1013);
  } finally {
    hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('real WebSocket: 4003 overflow closes, reconnect restores the spilled run through run_resync', async () => {
  const runId = 'run-ws';
  const sessionId = 'session-ws';
  const handle = {
    runId,
    sessionId,
    abort: () => {},
    interrupt: () => {},
    steer: () => 'new-turn',
    tasks: {
      snapshot: () => [],
      refresh: async () => [],
      output: async () => null,
      runningCount: () => 0,
      liveCount: () => 0,
      stop: async () => 'gone' as const,
    },
  };
  let hub: InstanceType<typeof Hub>;
  const manager = new RunManager(
    {
      broadcast: (message: ServerMsg) => hub?.broadcast(message),
      notifySessionsChanged: () => {},
      onSessionChanged: () => {},
    } as never,
    noHarness,
    promptStore,
    undefined,
    {
      spool: {
        stateDir,
        limits: {
          memoryLimitBytes: 512,
          runLimitBytes: 1024 * 1024,
          globalLimitBytes: 4 * 1024 * 1024,
          softWatermarkBytes: 256 * 1024,
          writeChunkBytes: 4096,
        },
      },
    },
  );
  const entry = {
    handle,
    runId,
    sessionId,
    backend: 'claude-code',
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    turnUuid: 'turn-1',
    clock: startTurnClock(Date.now()),
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  (manager as unknown as { runs: Map<string, unknown> }).runs.set(runId, entry);
  (manager as unknown as { runBySession: Map<string, string> }).runBySession.set(sessionId, runId);
  const emit = (message: ServerMsg) =>
    (manager as unknown as { emit: (entry: unknown, message: ServerMsg) => void }).emit(entry, message);

  const all = runEvents(runId, 20, 'stream-'.repeat(30));
  const expected = new RunLiveAccumulator({
    runId,
    sessionId,
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  for (const message of all) {
    expected.apply(message);
    emit(message);
  }
  assert.equal(manager.runSpoolStats().runs, 1, 'the run must have spilled to the spool');

  const transcript = {
    listedSummary: () => null,
    listSessions: () => [],
    knownProjectPaths: () => new Set([stateDir]),
  };
  hub = new Hub(manager as never, transcript as never, promptStore, undefined, undefined, {
    outbound: { highWaterBytes: 1024, lowWaterBytes: 512, hardLimitBytes: 64 * 1024, maxFrames: 500 },
  });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const first = openClient(port);
    await first.opened;
    const hello = (await first.waitFor((message) => message.type === 'hello')) as Extract<ServerMsg, { type: 'hello' }>;
    assert.ok(hello.capabilities?.includes('resync'));
    first.ws.send(
      JSON.stringify({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] }),
    );
    // Round-trip a ping so the ordered socket handler has applied client_state.
    first.ws.send(JSON.stringify({ type: 'ping', t: 1 }));
    await first.waitFor((message) => message.type === 'pong');

    // A single frame above the outbound hard limit drops the connection with the retryable code.
    hub.broadcast({
      type: 'notice',
      runId,
      item: {
        kind: 'notice',
        id: 'oversize',
        timestamp: new Date().toISOString(),
        text: 'x'.repeat(80 * 1024),
        level: 'info',
      },
    });
    const close = await first.closed;
    assert.equal(close.code, CLOSE_OUTBOUND_OVERFLOW);

    const second = openClient(port);
    await second.opened;
    const hello2 = await second.waitFor((message) => message.type === 'hello');
    assert.equal(hello2.type, 'hello');
    second.ws.send(
      JSON.stringify({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] }),
    );
    second.ws.send(JSON.stringify({ type: 'run_resync', runId, resyncId: 'rs-ws' }));
    await second.waitFor((message) => message.type === 'run_resync_commit', 20_000);

    let assembly = emptyRunResyncAssembly();
    let payload: RunResyncPayload | undefined;
    for (const message of second.messages) {
      if (message.type === 'run_resync_error') assert.fail(`unexpected resync error: ${message.code}`);
      if (
        message.type !== 'run_resync_start' &&
        message.type !== 'run_resync_chunk' &&
        message.type !== 'run_resync_commit'
      ) {
        continue;
      }
      const next = applyRunResyncFrame(assembly, message);
      assert.equal(next.ok, true, next.ok ? '' : next.code);
      assembly = next.state;
      if (next.payload) payload = next.payload;
    }
    assert.ok(payload, 'commit must carry the parsed payload');
    assert.deepEqual(payload!.items, expected.snapshotItems());
    assert.equal(payload!.run.runId, runId);
    assert.equal(payload!.run.sessionId, sessionId);
    assert.equal(payload!.run.events.length, 0);
    second.ws.close();
  } finally {
    hub.close();
    manager.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
