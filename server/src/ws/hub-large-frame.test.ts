import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type {
  FrameChunkMsg,
  RunResyncCommitMsg,
  RunResyncErrorMsg,
  RunResyncStartMsg,
  ServerMsg,
} from '@hermit/protocol';
import { applyFrameChunkFrame, emptyFrameChunkAssembly, isFrameChunkMessage } from '@hermit/protocol';
import type { RunResyncSink } from '../agent/run-spool.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-large-frame-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { Hub } = await import('./hub.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { openConnection } = await import('../state/connections.js');
const { parseClientMessage } = await import('./parse-client-message.js');
const { FragmentBufferBudget } = await import('./outbound.js');
const promptStore = new PromptStore();

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

interface ActiveResync {
  runId: string;
  sink: RunResyncSink;
}

function fakeRunManager(runSessions: Record<string, string> = { r1: 's1' }) {
  const resyncs = new Map<string, ActiveResync>();
  const cancels: string[] = [];
  const manager = {
    sessionForRun: (runId: string) => runSessions[runId] ?? null,
    sessionCwd: () => stateDir,
    sessionBackend: () => 'claude-code',
    isRunning: () => false,
    isRelocating: () => false,
    liveSnapshots: () => [],
    startRunResync: (_runId: string, resyncId: string, sink: RunResyncSink) => {
      resyncs.set(resyncId, { runId: _runId, sink });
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
    ackRunResync: () => {},
  };
  return { manager, resyncs, cancels };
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
      if (guard > 10_000) throw new Error('drain loop');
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

const LIMITS = { highWaterBytes: 1024, lowWaterBytes: 512, hardLimitBytes: 64 * 1024, maxFrames: 500 };

function startFrame(resyncId: string, runId: string): RunResyncStartMsg {
  return {
    type: 'run_resync_start',
    resyncId,
    runId,
    sessionId: 's1',
    seq: 1,
    totalBytes: 10,
    totalChunks: 1,
    sha256: 'a'.repeat(64),
    chunkBytes: 10,
  };
}

function commitFrame(resyncId: string, runId: string): RunResyncCommitMsg {
  return {
    type: 'run_resync_commit',
    resyncId,
    runId,
    seq: 1,
    totalBytes: 10,
    totalChunks: 1,
    sha256: 'a'.repeat(64),
  };
}

function errorFrame(resyncId: string, runId: string): RunResyncErrorMsg {
  return { type: 'run_resync_error', resyncId, runId, code: 'resync_unavailable' };
}

function notice(runId: string, id: string, text = 'note'): ServerMsg {
  return {
    type: 'notice',
    runId,
    item: { kind: 'notice', id, timestamp: '2026-01-01T00:00:00.000Z', text, level: 'info' },
  };
}

function reassembleSent(frames: Record<string, unknown>[]): unknown[] {
  const out: unknown[] = [];
  let state = emptyFrameChunkAssembly();
  for (const frame of frames) {
    if (isFrameChunkMessage(frame)) {
      const result = applyFrameChunkFrame(state, frame);
      assert.equal(result.ok, true, result.ok ? '' : result.code);
      state = result.state;
      if (result.payload !== undefined) out.push(JSON.parse(result.payload));
    } else {
      out.push(frame);
    }
  }
  assert.equal(state.id, null, 'all fragmented frames must complete');
  return out;
}

function clientState(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'client_state',
    visible: true,
    viewingOnly: false,
    capabilities: ['resync', 'frame_chunks'],
    ...extra,
  });
}

test('shared budget counts pending and outbound large frames together and rejects at bufferBroadcast', async () => {
  const { hub, fake, connect } = setup({ outbound: LIMITS });
  try {
    const client = connect();
    assert.equal(await client.deliverRaw(clientState()), true);
    const state = (
      hub as unknown as {
        clients: Map<unknown, { fragmentBudget?: InstanceType<typeof FragmentBufferBudget>; pendingBytes?: number }>;
      }
    ).clients.get(client.ws)!;

    const first = notice('r1', 'first', 'a'.repeat(100 * 1024));
    hub.broadcast(first);
    assert.equal(client.sent.length, 1);
    assert.equal((client.sent[0] as unknown as FrameChunkMsg).type, 'frame_chunk');
    assert.deepEqual(state.fragmentBudget?.stats(), { entries: 1, waitingBytes: 0 });

    assert.equal(await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r1', resyncId: 'rs1' })), true);
    assert.ok(fake.resyncs.has('rs1'));

    const second = notice('r1', 'second', 'b'.repeat(100 * 1024));
    hub.broadcast(second);
    const normal = notice('r1', 'normal-held', 'n');
    hub.broadcast(normal);
    const secondBytes = Buffer.byteLength(JSON.stringify(second));
    assert.deepEqual(state.fragmentBudget?.stats(), { entries: 2, waitingBytes: secondBytes });
    assert.equal(
      state.pendingBytes,
      Buffer.byteLength(JSON.stringify(normal)),
      'held large frames do not consume the normal pending byte budget',
    );
    assert.equal(client.closeCalls.length, 0);

    hub.broadcast(notice('r1', 'third', 'c'.repeat(100 * 1024)));
    assert.equal(client.closeCalls.length, 1);
    assert.equal(client.closeCalls[0]!.code, 4003);
    assert.ok(fake.cancels.includes('rs1'));
    assert.equal(hub.stats().clients, 0);
    assert.deepEqual(state.fragmentBudget?.stats(), { entries: 0, waitingBytes: 0 });
  } finally {
    hub.close();
  }
});

test('a held large frame flushes after commit as chunks in order without a flush-time hard close', async () => {
  const { hub, fake, connect } = setup({ outbound: LIMITS });
  try {
    const client = connect();
    await client.deliverRaw(clientState());
    await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r1', resyncId: 'rs1' }));
    const active = fake.resyncs.get('rs1')!;
    active.sink.onStart(startFrame('rs1', 'r1'));
    client.drain();
    const baseline = client.sent.length;
    const state = (
      hub as unknown as {
        clients: Map<unknown, { fragmentBudget?: InstanceType<typeof FragmentBufferBudget>; pendingBytes?: number }>;
      }
    ).clients.get(client.ws)!;

    const large = notice('r1', 'held-large', 'h'.repeat(100 * 1024));
    const normal = notice('r1', 'held-normal', 'ordinary');
    hub.broadcast(large);
    hub.broadcast(normal);
    assert.equal(client.sent.length, baseline, 'frames stay held during resync');
    assert.equal(state.pendingBytes, Buffer.byteLength(JSON.stringify(normal)));
    assert.deepEqual(state.fragmentBudget?.stats(), {
      entries: 1,
      waitingBytes: Buffer.byteLength(JSON.stringify(large)),
    });

    active.sink.onCommit(commitFrame('rs1', 'r1'));
    assert.equal(client.closeCalls.length, 0);
    client.drain();
    const logical = reassembleSent(client.sent.slice(baseline)) as Array<Record<string, unknown>>;
    assert.deepEqual(
      logical.map((frame) => frame.type),
      ['run_resync_commit', 'notice', 'notice'],
    );
    const held = logical[1] as { item: { id: string; text: string } };
    assert.equal(held.item.id, 'held-large');
    assert.equal(held.item.text, 'h'.repeat(100 * 1024));
    assert.equal((logical[2] as { item: { id: string } }).item.id, 'held-normal');
    assert.deepEqual(state.fragmentBudget?.stats(), { entries: 0, waitingBytes: 0 });
    assert.equal(state.pendingBytes, 0);
    assert.equal(client.closeCalls.length, 0);

    // Budget released: another large frame can be sent on the same connection.
    const after = notice('r2', 'after', 'z'.repeat(100 * 1024));
    hub.broadcast(after);
    client.drain();
    const more = reassembleSent(client.sent.slice(baseline)) as Array<Record<string, unknown>>;
    const last = more[more.length - 1] as { item: { id: string; text: string } };
    assert.equal(last.item.id, 'after');
    assert.equal(last.item.text, 'z'.repeat(100 * 1024));
    assert.equal(client.closeCalls.length, 0);
  } finally {
    hub.close();
  }
});

test('resync supersede and error flush held large frames through the admitted path', async () => {
  const { hub, fake, connect } = setup({ outbound: LIMITS });
  try {
    const client = connect();
    await client.deliverRaw(clientState());
    await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r1', resyncId: 'rs1' }));
    fake.resyncs.get('rs1')!.sink.onStart(startFrame('rs1', 'r1'));
    client.drain();
    const baseline = client.sent.length;

    hub.broadcast(notice('r1', 'before-supersede', 's'.repeat(100 * 1024)));
    await client.deliverRaw(JSON.stringify({ type: 'run_resync', runId: 'r1', resyncId: 'rs2' }));
    assert.equal(client.closeCalls.length, 0);
    client.drain();
    const superseded = reassembleSent(client.sent.slice(baseline)) as Array<Record<string, unknown>>;
    assert.equal(superseded.length, 1);
    assert.equal((superseded[0] as { item: { id: string } }).item.id, 'before-supersede');
    assert.ok(fake.cancels.includes('rs1'));

    const secondBaseline = client.sent.length;
    hub.broadcast(notice('r1', 'before-error', 'e'.repeat(100 * 1024)));
    fake.resyncs.get('rs2')!.sink.onError(errorFrame('rs2', 'r1'));
    assert.equal(client.closeCalls.length, 0);
    client.drain();
    const errored = reassembleSent(client.sent.slice(secondBaseline)) as Array<Record<string, unknown>>;
    assert.equal(errored[0]!.type, 'run_resync_error');
    assert.equal((errored[1] as { item: { id: string } }).item.id, 'before-error');
    assert.equal(client.closeCalls.length, 0);
    const state = (
      hub as unknown as { clients: Map<unknown, { fragmentBudget?: InstanceType<typeof FragmentBufferBudget> }> }
    ).clients.get(client.ws)!;
    assert.deepEqual(state.fragmentBudget?.stats(), { entries: 0, waitingBytes: 0 });
  } finally {
    hub.close();
  }
});

test('normal backlog overflow still closes a frame_chunks-capable connection', async () => {
  const { hub, connect } = setup({ outbound: LIMITS });
  try {
    const client = connect();
    await client.deliverRaw(clientState());
    for (let i = 0; i < 5; i += 1) {
      hub.broadcast(notice('r1', `n${i}`, 'n'.repeat(30 * 1024)));
    }
    assert.equal(client.closeCalls.length, 1);
    assert.equal(client.closeCalls[0]!.code, 4003);
    assert.equal(hub.stats().clients, 0);
  } finally {
    hub.close();
  }
});
