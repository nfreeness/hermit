import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { ContentOrder, Order, ServerMsg, SessionTailAckEntry } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-tail-control-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { Hub } = await import('./hub.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { openConnection } = await import('../state/connections.js');
const { TAIL_CONTROL_QUEUE_MAX_BYTES } = await import('../transcript/tail-projection.js');

const promptStore = new PromptStore();

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function order(ms: number, seq = 1, epoch = 'E1'): ContentOrder & Order {
  return { epoch, ms, seq };
}

function controlledSocket() {
  const sent: Array<{ bytes: number; message: Record<string, unknown> }> = [];
  const callbacks: Array<(error?: Error) => void> = [];
  const ws: {
    readyState: number;
    send: (payload: string, callback?: (error?: Error) => void) => void;
    close: () => void;
  } = {
    readyState: WebSocket.OPEN,
    send: (payload: string, callback?: (error?: Error) => void) => {
      sent.push({ bytes: Buffer.byteLength(payload), message: JSON.parse(payload) as Record<string, unknown> });
      if (callback) callbacks.push(callback);
    },
    close: () => {
      ws.readyState = WebSocket.CLOSED;
    },
  };
  const releaseOne = (): void => {
    const callback = callbacks.shift();
    assert.ok(callback, 'expected an in-flight send');
    callback();
  };
  const drain = (): void => {
    let guard = 0;
    while (callbacks.length > 0) {
      releaseOne();
      guard += 1;
      if (guard > 10_000) throw new Error('drain loop');
    }
  };
  return { ws, sent, callbacks, releaseOne, drain };
}

function setup() {
  const runManager = {
    isRunning: () => false,
    isRelocating: () => false,
    isWorking: () => false,
    runStartedAt: () => null,
    sessionActivity: () => null,
    taskSnapshot: () => null,
    openRunCount: () => 0,
    drainableRunCount: () => 0,
    activeTaskCount: () => 0,
  };
  const transcript = {
    listedSummary: () => null,
    listSessions: () => [],
    knownProjectPaths: () => new Set([stateDir]),
  };
  const hub = new Hub(runManager as never, transcript as never, promptStore);
  const socket = controlledSocket();
  const record = openConnection({
    kind: 'chat',
    deviceId: 'dev-tail-control',
    address: '127.0.0.1',
    local: true,
    userAgent: null,
  });
  const state: {
    lastSeen: number;
    record: typeof record;
    viewingOnly: boolean;
    ownedRuns: Set<string>;
    watch?: {
      ids: string[];
      acceptMetadataPartial: boolean;
      generation: number;
      sent: Map<string, string>;
      pending: Map<string, unknown>;
      pendingBytes: number;
      flushTimer: null;
      sentStates: Map<string, unknown>;
      pendingStates: Map<string, unknown>;
    };
    capabilities?: Set<string>;
  } = {
    lastSeen: Date.now(),
    record,
    viewingOnly: false,
    ownedRuns: new Set<string>(),
  };
  (hub as unknown as { clients: Map<unknown, unknown> }).clients.set(socket.ws, state);
  const enqueueSkip = (sessionId: string, ms: number, detail?: string) => {
    (hub as unknown as { enqueueTailControl: (s: unknown, w: unknown, m: ServerMsg) => void }).enqueueTailControl(
      state,
      socket.ws,
      skip(sessionId, ms, detail),
    );
  };
  const enqueueAck = (entries: SessionTailAckEntry[]) => {
    (
      hub as unknown as {
        enqueueTailAck: (w: unknown, s: unknown, e: string, a: SessionTailAckEntry[]) => void;
      }
    ).enqueueTailAck(socket.ws, state, 'E1', entries);
  };
  return { hub, socket, state, enqueueSkip, enqueueAck };
}

function skip(id: string, ms: number, detail = 'detail'): Extract<ServerMsg, { type: 'session_tail_skip' }> {
  const o = order(ms);
  return {
    type: 'session_tail_skip',
    sessionId: id,
    epoch: 'E1',
    reason: 'budget',
    detail,
    stateOrder: o,
    releaseOrder: o,
  };
}

function ackEntry(id: string, ms: number): SessionTailAckEntry {
  const o = order(ms);
  return {
    id,
    status: 'current',
    metaVersion: 'm1',
    contentOrder: o,
    stateOrder: o,
    releaseOrder: o,
  };
}

test('acks are split into frames of at most 12 entries and 4 KiB', () => {
  const { hub, socket, enqueueAck } = setup();
  const entries = Array.from({ length: 25 }, (_, i) => ackEntry(`s${i}`, 10 + i));
  enqueueAck(entries);
  socket.drain();
  const acks = socket.sent.filter((frame) => frame.message.type === 'session_tail_ack');
  assert.equal(acks.length, 3);
  assert.ok(acks.every((frame) => frame.bytes <= 4 * 1024));
  const seen: string[] = [];
  for (const [index, frame] of acks.entries()) {
    const batch = frame.message.batch as { index: number; total: number };
    assert.equal(batch.index, index);
    assert.equal(batch.total, 3);
    const batchEntries = frame.message.entries as SessionTailAckEntry[];
    assert.ok(batchEntries.length <= 12);
    seen.push(...batchEntries.map((entry) => entry.id));
  }
  assert.deepEqual(
    seen,
    entries.map((entry) => entry.id),
  );
  const stats = hub.tailStats();
  assert.equal(stats.controlPendingBytes, 0);
  assert.equal(stats.controlOutstandingBytes, 0);
  assert.ok(stats.controlFrames >= 3);
});

test('control queue stays within 64 KiB, coalesces by session and drops old acks before skips', () => {
  const { hub, socket, enqueueSkip, enqueueAck } = setup();
  const detail = 'x'.repeat(3600);
  // Hold socket callbacks so outstanding control bytes fill the queue.
  for (let i = 0; i < 19; i += 1) enqueueSkip(`s${i}`, 10 + i, detail);
  assert.ok(hub.tailStats().controlOutstandingBytes <= TAIL_CONTROL_QUEUE_MAX_BYTES);
  assert.ok(hub.tailStats().controlPendingBytes > 0, 'expected pending control entries once outstanding is full');

  // Same session coalesces to the newest skip instead of accumulating.
  const mergedBefore = hub.tailStats().controlMerged;
  enqueueSkip('s18', 100, 'newest');
  assert.ok(hub.tailStats().controlMerged > mergedBefore);
  const pendingAfterReplace = hub.tailStats().controlPendingBytes;

  // An older ack must not overwrite the skipped release for the same id.
  enqueueAck([ackEntry('s18', 5)]);
  assert.equal(hub.tailStats().controlPendingBytes, pendingAfterReplace);

  // Pending acks beyond the 64 KiB pending budget are dropped, never growing unbounded.
  const manyAcks = Array.from({ length: 400 }, (_, i) => ackEntry(`a${i}`, 1 + i));
  enqueueAck(manyAcks);
  assert.ok(hub.tailStats().controlPendingBytes <= TAIL_CONTROL_QUEUE_MAX_BYTES);
  assert.ok(hub.tailStats().controlDropped > 0);

  socket.drain();
  assert.equal(hub.tailStats().controlPendingBytes, 0);
  assert.equal(hub.tailStats().controlOutstandingBytes, 0);
  const s18 = socket.sent
    .map((frame) => frame.message)
    .filter((message) => message.type === 'session_tail_skip' && message.sessionId === 's18');
  assert.ok(s18.length >= 1);
  assert.equal(s18.at(-1)?.detail, 'newest');
  assert.ok(hub.tailStats().maxControlOutstandingBytes <= TAIL_CONTROL_QUEUE_MAX_BYTES);
});

test('watcher counting only includes connections that negotiated session_tail', () => {
  const { hub, state, socket } = setup();
  state.watch = {
    ids: ['s1'],
    acceptMetadataPartial: false,
    generation: 1,
    sent: new Map(),
    pending: new Map(),
    pendingBytes: 0,
    flushTimer: null,
    sentStates: new Map(),
    pendingStates: new Map(),
  };
  assert.equal(hub.tailWatcherCount('s1'), 0);
  state.capabilities = new Set(['session_tail']);
  assert.equal(hub.tailWatcherCount('s1'), 1);
  socket.ws.readyState = WebSocket.CLOSED;
  socket.ws.close();
  assert.equal(hub.tailWatcherCount('s1'), 1);
});
