import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type {
  RunResyncChunkMsg,
  RunResyncCommitMsg,
  RunResyncErrorMsg,
  RunResyncStartMsg,
  ServerMsg,
} from '@hermit/protocol';
import type { RunResyncSink } from '../agent/run-spool.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-resync-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { Hub } = await import('./hub.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { openConnection } = await import('../state/connections.js');
const { parseClientMessage } = await import('./parse-client-message.js');
const promptStore = new PromptStore();

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

interface ActiveResync {
  runId: string;
  sink: RunResyncSink;
  flowControl: boolean;
}

function fakeRunManager(runSessions: Record<string, string> = { r1: 's1', r2: 's2' }) {
  const resyncs = new Map<string, ActiveResync>();
  const acks: Array<[string, number]> = [];
  const cancels: string[] = [];
  const startErrors = new Map<string, 'run_not_active' | 'resync_unavailable'>();
  const manager = {
    sessionForRun: (runId: string) => runSessions[runId] ?? null,
    sessionCwd: () => stateDir,
    sessionBackend: () => 'claude-code',
    isRunning: () => false,
    isRelocating: () => false,
    liveSnapshots: () => [],
    startRunResync: (runId: string, resyncId: string, sink: RunResyncSink, options: { flowControl?: boolean } = {}) => {
      const error = startErrors.get(runId);
      if (error) return error;
      resyncs.set(resyncId, { runId, sink, flowControl: options.flowControl === true });
      return null;
    },
    cancelRunResync: (resyncId: string) => {
      cancels.push(resyncId);
      const active = resyncs.get(resyncId);
      if (!active) return;
      resyncs.delete(resyncId);
      active.sink.onError({
        type: 'run_resync_error',
        resyncId,
        runId: active.runId,
        code: 'resync_canceled',
      });
    },
    ackRunResync: (resyncId: string, index: number) => {
      acks.push([resyncId, index]);
    },
  };
  return { manager, resyncs, acks, cancels, startErrors };
}

function controlledSocket() {
  const sent: Record<string, unknown>[] = [];
  const pending: Array<(error?: Error) => void> = [];
  const closeCalls: Array<{ code?: number; reason?: string }> = [];
  const ws: {
    readyState: number;
    send: (payload: string, callback?: (error?: Error) => void) => void;
    close: (code?: number, reason?: string) => void;
  } = {
    readyState: WebSocket.OPEN,
    send: (payload: string, callback?: (error?: Error) => void) => {
      sent.push(JSON.parse(payload) as Record<string, unknown>);
      if (callback) pending.push(callback);
    },
    close: (code?: number, reason?: string) => {
      closeCalls.push({ code, reason });
      ws.readyState = WebSocket.CLOSED;
    },
  };
  const releaseOne = () => {
    const callback = pending.shift();
    assert.ok(callback, 'expected an in-flight send');
    callback();
  };
  const drain = () => {
    let guard = 0;
    while (pending.length > 0) {
      releaseOne();
      guard += 1;
      if (guard > 1000) throw new Error('drain loop');
    }
  };
  return { ws, sent, pending, closeCalls, releaseOne, drain };
}

function setup(options: { outbound?: Record<string, number>; runSessions?: Record<string, string> } = {}) {
  const fake = fakeRunManager(options.runSessions);
  const transcript = {
    listedSummary: () => null,
    listSessions: () => [],
    knownProjectPaths: () => new Set([stateDir]),
  };
  const hub = new Hub(
    fake.manager as never,
    transcript as never,
    promptStore,
    undefined,
    undefined,
    options.outbound ? { outbound: options.outbound } : undefined,
  );
  const connect = () => {
    const socket = controlledSocket();
    const record = openConnection({
      kind: 'chat',
      deviceId: 'dev-test',
      address: '127.0.0.1',
      local: true,
      userAgent: null,
    });
    (hub as unknown as { clients: Map<unknown, unknown> }).clients.set(socket.ws, {
      lastSeen: Date.now(),
      record,
      viewingOnly: false,
      ownedRuns: new Set(),
    });
    const deliver = (message: unknown) =>
      (hub as unknown as { onMessage: (ws: unknown, message: unknown) => Promise<void> }).onMessage(socket.ws, message);
    // Same path as a real socket: parse the raw JSON first, then dispatch.
    const deliverRaw = async (raw: string) => {
      const parsed = parseClientMessage(raw);
      if (!parsed) return false;
      await deliver(parsed);
      return true;
    };
    return { ...socket, deliver, deliverRaw };
  };
  return { hub, fake, connect };
}

function startFrame(resyncId: string, runId: string, totalChunks = 1): RunResyncStartMsg {
  return {
    type: 'run_resync_start',
    resyncId,
    runId,
    sessionId: 's1',
    seq: 3,
    totalBytes: 10,
    totalChunks,
    sha256: 'a'.repeat(64),
    chunkBytes: 10,
  };
}

function chunkFrame(resyncId: string, runId: string, index = 0): RunResyncChunkMsg {
  return { type: 'run_resync_chunk', resyncId, runId, index, data: 'AAAA' };
}

function commitFrame(resyncId: string, runId: string): RunResyncCommitMsg {
  return {
    type: 'run_resync_commit',
    resyncId,
    runId,
    seq: 3,
    totalBytes: 10,
    totalChunks: 1,
    sha256: 'a'.repeat(64),
  };
}

function notice(runId: string, id: string, text = 'note'): ServerMsg {
  return {
    type: 'notice',
    runId,
    item: { kind: 'notice', id, timestamp: '2026-01-01T00:00:00.000Z', text, level: 'info' },
  };
}

test('a slow capable connection closes with retryable 4003; an undeclared client closes with 1013', async () => {
  const { hub, connect } = setup({
    outbound: { highWaterBytes: 50, lowWaterBytes: 20, hardLimitBytes: 300, maxFrames: 50 },
  });
  try {
    const capable = connect();
    await capable.deliver({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] });
    for (let i = 0; i < 4; i += 1) hub.broadcast(notice('r1', `n${i}`, 'x'.repeat(120)));
    assert.equal(capable.closeCalls.length, 1);
    assert.equal(capable.closeCalls[0]!.code, 4003);
    assert.equal(hub.stats().clients, 0);

    const legacy = connect();
    await legacy.deliver({ type: 'client_state', visible: true, viewingOnly: false });
    for (let i = 0; i < 4; i += 1) hub.broadcast(notice('r1', `m${i}`, 'y'.repeat(120)));
    assert.equal(legacy.closeCalls.length, 1);
    assert.equal(legacy.closeCalls[0]!.code, 1013);
  } finally {
    hub.close();
  }
});

test('broadcast only enqueues, bounds the queue, and preserves viewingOnly filtering', async () => {
  const { hub, connect } = setup();
  try {
    const client = connect();
    await client.deliver({
      type: 'client_state',
      visible: true,
      viewingOnly: true,
      sessionId: 's1',
      capabilities: ['resync'],
    });
    // A run in another session is filtered before the queue.
    hub.broadcast(notice('r2', 'other'));
    assert.equal(client.sent.length, 0);
    hub.broadcast(notice('r1', 'n1'));
    hub.broadcast(notice('r1', 'n2'));
    hub.broadcast(notice('r1', 'n3'));
    // One frame in flight, the rest queued; the call itself never blocked.
    assert.equal(client.sent.length, 1);
    const stats = hub.stats();
    assert.equal(stats.outboundQueuedFrames, 3);
    assert.ok(stats.outboundQueuedBytes > 0);
    assert.ok(stats.outboundMaxQueuedBytes >= stats.outboundQueuedBytes);
    client.drain();
    assert.deepEqual(
      client.sent.map((frame) => (frame.item as { id: string }).id),
      ['n1', 'n2', 'n3'],
    );
    assert.equal(hub.stats().outboundQueuedFrames, 0);
  } finally {
    hub.close();
  }
});

test('high-water merging preserves order, breaks on structural frames, and keeps stats', async () => {
  const { hub, connect } = setup({
    outbound: { highWaterBytes: 10, lowWaterBytes: 5, hardLimitBytes: 100_000, maxFrames: 500 },
  });
  try {
    const client = connect();
    await client.deliver({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] });
    const delta = (blockId: string, text: string): ServerMsg => ({
      type: 'block_delta',
      runId: 'r1',
      itemId: blockId.slice(0, blockId.lastIndexOf(':')),
      blockId,
      channel: 'text',
      text,
    });
    hub.broadcast(delta('a1:0', 'a'));
    hub.broadcast(delta('a1:0', 'b'));
    hub.broadcast(delta('a1:0', 'c'));
    hub.broadcast(delta('a2:0', 'X'));
    hub.broadcast(delta('a1:0', 'd'));
    hub.broadcast(notice('r1', 'n1'));
    hub.broadcast(delta('a1:0', 'e'));
    assert.ok(hub.stats().outboundCoalescedFrames >= 1);
    client.drain();
    const summary = client.sent.map((frame) => (frame.type === 'block_delta' ? frame.text : frame.type));
    assert.deepEqual(summary, ['a', 'bc', 'X', 'd', 'notice', 'e']);
  } finally {
    hub.close();
  }
});

test('resync frames flow one chunk at a time and broadcasts during resync are held until commit', async () => {
  const { hub, fake, connect } = setup();
  try {
    const client = connect();
    await client.deliver({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] });
    await client.deliver({ type: 'run_resync', runId: 'r1', resyncId: 'rs1' });
    const active = fake.resyncs.get('rs1');
    assert.ok(active);
    assert.equal(active!.flowControl, true);
    assert.equal(hub.stats().resyncActive, 1);

    active!.sink.onStart(startFrame('rs1', 'r1'));
    assert.equal(client.sent.length, 1);
    assert.equal(client.sent[0]!.type, 'run_resync_start');
    // Flow control: the worker is not acked until the frame has been sent.
    assert.deepEqual(fake.acks, []);
    client.releaseOne();
    assert.deepEqual(fake.acks, [['rs1', -1]]);

    active!.sink.onChunk(chunkFrame('rs1', 'r1', 0));
    assert.equal(client.sent.length, 2);
    assert.deepEqual(fake.acks, [['rs1', -1]]);
    client.releaseOne();
    assert.deepEqual(fake.acks, [
      ['rs1', -1],
      ['rs1', 0],
    ]);

    // Events for the run (and everything behind them) wait for commit.
    hub.broadcast({
      type: 'block_delta',
      runId: 'r1',
      itemId: 'a1',
      blockId: 'a1:0',
      channel: 'text',
      text: 'during',
    });
    hub.broadcast({ type: 'run_status', runId: 'r1', sessionId: 's1', state: 'idle' });
    hub.broadcast(notice('r2', 'other-run'));
    assert.equal(client.sent.length, 2);

    active!.sink.onCommit(commitFrame('rs1', 'r1'));
    assert.equal(client.sent.length, 3);
    assert.equal(client.sent[2]!.type, 'run_resync_commit');
    assert.equal(hub.stats().resyncActive, 0);
    client.drain();
    assert.deepEqual(
      client.sent.slice(2).map((frame) => frame.type),
      ['run_resync_commit', 'block_delta', 'run_status', 'notice'],
    );
    assert.equal((client.sent[3] as { text?: string }).text, 'during');
  } finally {
    hub.close();
  }
});

test('resync cancel/error flushes buffered events after the error frame, and request errors are reported', async () => {
  const { hub, fake, connect } = setup();
  try {
    const client = connect();
    await client.deliver({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] });
    await client.deliver({ type: 'run_resync', runId: 'r1', resyncId: 'rs1' });
    const active = fake.resyncs.get('rs1')!;
    active.sink.onStart(startFrame('rs1', 'r1'));
    client.drain();
    hub.broadcast(notice('r1', 'held'));
    assert.equal(client.sent.length, 1);
    await client.deliver({ type: 'run_resync_cancel', resyncId: 'rs1' });
    assert.deepEqual(fake.cancels, ['rs1']);
    assert.equal(hub.stats().resyncActive, 0);
    client.drain();
    assert.deepEqual(
      client.sent.map((frame) => frame.type),
      ['run_resync_start', 'run_resync_error', 'notice'],
    );
    const error = client.sent[1] as unknown as RunResyncErrorMsg;
    assert.equal(error.code, 'resync_canceled');

    fake.startErrors.set('r-missing', 'run_not_active');
    await client.deliver({ type: 'run_resync', runId: 'r-missing', resyncId: 'rs-missing' });
    client.drain();
    const last = client.sent[client.sent.length - 1] as unknown as RunResyncErrorMsg;
    assert.equal(last.type, 'run_resync_error');
    assert.equal(last.resyncId, 'rs-missing');
    assert.equal(last.code, 'run_not_active');
  } finally {
    hub.close();
  }
});

test('a connection accepts at most two concurrent resyncs and reports resync_busy', async () => {
  const { hub, connect } = setup({ runSessions: { r1: 's1', r2: 's1', r3: 's1' } });
  try {
    const client = connect();
    await client.deliver({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] });
    await client.deliver({ type: 'run_resync', runId: 'r1', resyncId: 'rs1' });
    await client.deliver({ type: 'run_resync', runId: 'r2', resyncId: 'rs2' });
    await client.deliver({ type: 'run_resync', runId: 'r3', resyncId: 'rs3' });
    assert.equal(hub.stats().resyncActive, 2);
    const busy = client.sent.find((frame) => frame.type === 'run_resync_error');
    assert.ok(busy);
    assert.equal((busy as unknown as RunResyncErrorMsg).code, 'resync_busy');
    assert.equal((busy as unknown as RunResyncErrorMsg).resyncId, 'rs3');
  } finally {
    hub.close();
  }
});

test('a slow connection overflowing during resync gets 4003 and its resync is canceled', async () => {
  const { hub, fake, connect } = setup({
    outbound: { highWaterBytes: 50, lowWaterBytes: 20, hardLimitBytes: 400, maxFrames: 50 },
  });
  try {
    const client = connect();
    await client.deliver({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] });
    await client.deliver({ type: 'run_resync', runId: 'r1', resyncId: 'rs1' });
    const active = fake.resyncs.get('rs1')!;
    active.sink.onStart(startFrame('rs1', 'r1'));
    active.sink.onChunk({ ...chunkFrame('rs1', 'r1', 0), data: 'A'.repeat(300) });
    active.sink.onChunk({ ...chunkFrame('rs1', 'r1', 1), data: 'B'.repeat(300) });
    assert.equal(client.closeCalls.length, 1);
    assert.equal(client.closeCalls[0]!.code, 4003);
    assert.ok(fake.cancels.includes('rs1'));
    assert.equal(hub.stats().clients, 0);
  } finally {
    hub.close();
  }
});

test('run_resync messages parsed from raw JSON drive start, chunk, commit, cancel and errors', async () => {
  const { hub, fake, connect } = setup({ runSessions: { r1: 's1', r2: 's1', r3: 's1' } });
  try {
    const client = connect();
    assert.equal(
      await client.deliverRaw(
        JSON.stringify({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] }),
      ),
      true,
    );
    assert.equal(await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r1', resyncId: 'rs1' })), true);
    const active = fake.resyncs.get('rs1');
    assert.ok(active, 'run_resync must survive the wire parser');
    active!.sink.onStart(startFrame('rs1', 'r1'));
    active!.sink.onChunk(chunkFrame('rs1', 'r1', 0));
    active!.sink.onCommit(commitFrame('rs1', 'r1'));
    client.drain();
    assert.deepEqual(
      client.sent.map((frame) => frame.type),
      ['run_resync_start', 'run_resync_chunk', 'run_resync_commit'],
    );

    // Error path: missing run still reaches the handler and answers with a stable code.
    fake.startErrors.set('r-missing', 'run_not_active');
    assert.equal(
      await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r-missing', resyncId: 'rs-miss' })),
      true,
    );
    client.drain();
    const missing = client.sent[client.sent.length - 1] as unknown as RunResyncErrorMsg;
    assert.equal(missing.code, 'run_not_active');
    assert.equal(missing.resyncId, 'rs-miss');

    // Cancel path.
    await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r2', resyncId: 'rs2' }));
    assert.ok(fake.resyncs.has('rs2'));
    assert.equal(await client.deliverRaw(JSON.stringify({ type: 'run_resync_cancel', resyncId: 'rs2' })), true);
    assert.deepEqual(fake.cancels, ['rs2']);
    assert.equal(hub.stats().resyncActive, 0);

    // Busy path: a third concurrent resync is rejected with resync_busy.
    await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r1', resyncId: 'rs-a' }));
    await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r2', resyncId: 'rs-b' }));
    await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r3', resyncId: 'rs-c' }));
    client.drain();
    const busy = client.sent.find((frame) => frame.type === 'run_resync_error' && frame.resyncId === 'rs-c');
    assert.ok(busy);
    assert.equal((busy as unknown as RunResyncErrorMsg).code, 'resync_busy');

    // Malformed frames never reach the handler.
    const before = client.sent.length;
    assert.equal(await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: '' })), false);
    assert.equal(await client.deliverRaw(JSON.stringify({ type: 'run_resync_cancel', resyncId: 7 })), false);
    assert.equal(client.sent.length, before);
  } finally {
    hub.close();
  }
});
