import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { QueueState, ServerMsg } from '@hermit/protocol';
import {
  CLOSE_OUTBOUND_OVERFLOW,
  applyFrameChunkFrame,
  emptyFrameChunkAssembly,
  isFrameChunkMessage,
} from '@hermit/protocol';
import { chunkBudgetFor, DEFAULT_WS_OUTBOUND_LIMITS } from './outbound.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-large-frame-ws-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { Hub } = await import('./hub.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const promptStore = new PromptStore();

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function openClient(port: number, pathname = '/ws') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`);
  const messages: ServerMsg[] = [];
  let assembly = emptyFrameChunkAssembly();
  let reassemblyError: string | null = null;
  let closeInfo: { code: number; reason: string } | null = null;
  let maxWireBytes = 0;
  let wireFrameCount = 0;
  const waiters: Array<{
    pred: (message: ServerMsg) => boolean;
    resolve: (message: ServerMsg) => void;
    timer: NodeJS.Timeout;
  }> = [];
  const notify = (message: ServerMsg) => {
    messages.push(message);
    for (const waiter of [...waiters]) {
      if (!waiter.pred(message)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  };
  ws.on('message', (raw) => {
    const text = raw.toString();
    wireFrameCount += 1;
    maxWireBytes = Math.max(maxWireBytes, Buffer.byteLength(text));
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      reassemblyError = 'invalid JSON wire frame';
      return;
    }
    if (isFrameChunkMessage(parsed)) {
      const result = applyFrameChunkFrame(assembly, parsed);
      if (!result.ok) {
        reassemblyError = result.code;
        return;
      }
      assembly = result.state;
      if (result.payload === undefined) return;
      try {
        notify(JSON.parse(result.payload) as ServerMsg);
      } catch {
        reassemblyError = 'invalid reassembled JSON';
      }
      return;
    }
    notify(parsed as ServerMsg);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code, reason) => {
      closeInfo = { code, reason: reason.toString() };
      resolve(closeInfo);
    });
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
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
  return {
    ws,
    messages,
    waitFor,
    opened,
    closed,
    closeInfo: () => closeInfo,
    maxWireBytes: () => maxWireBytes,
    wireFrameCount: () => wireFrameCount,
    reassemblyError: () => reassemblyError,
  };
}

async function listen(hub: InstanceType<typeof Hub>) {
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const close = async () => {
    hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { port, close };
}

async function pingPong(client: ReturnType<typeof openClient>, t: number): Promise<void> {
  client.ws.send(JSON.stringify({ type: 'ping', t }));
  await client.waitFor((message) => message.type === 'pong' && message.t === t);
}

function noticeMessage(runId: string, id: string, text: string): Extract<ServerMsg, { type: 'notice' }> {
  return {
    type: 'notice',
    runId,
    item: { kind: 'notice', id, timestamp: '2026-01-01T00:00:00.000Z', text, level: 'info' },
  };
}

test('default 4 MiB limit: capability query fragments oversized frames, stays open and keeps legacy close path', async () => {
  const manager = {
    pendingGoalSessionIds: () => [],
    snapshots: () => [],
    pendingApprovals: () => [],
    pendingQuestions: () => [],
    allQueues: () => [],
    liveSnapshots: () => [],
    sessionCwd: () => null,
    sessionForRun: (runId: string) => (runId === 'run-1' ? 's1' : undefined),
  };
  const transcript = {
    listedSummary: () => null,
    listSessions: () => [],
    knownProjectPaths: () => new Set([stateDir]),
  };
  const hub = new Hub(manager as never, transcript as never, promptStore);
  const server = await listen(hub);
  try {
    const capableA = openClient(server.port, '/ws?capabilities=frame_chunks');
    const capableB = openClient(server.port, '/ws?capabilities=frame_chunks,unknown');
    const legacy = openClient(server.port);
    await Promise.all([capableA.opened, capableB.opened, legacy.opened]);
    const helloA = (await capableA.waitFor((message) => message.type === 'hello')) as Extract<
      ServerMsg,
      { type: 'hello' }
    >;
    assert.ok(helloA.capabilities?.includes('resync'));
    assert.ok(helloA.capabilities?.includes('frame_chunks'));
    await capableB.waitFor((message) => message.type === 'hello');
    await legacy.waitFor((message) => message.type === 'hello');

    // The page's own client_state still declares only resync; the query
    // capability must survive the union, and viewingOnly state still applies.
    capableA.ws.send(
      JSON.stringify({
        type: 'client_state',
        visible: true,
        viewingOnly: false,
        sessionId: 's1',
        capabilities: ['resync'],
      }),
    );
    capableB.ws.send(
      JSON.stringify({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] }),
    );
    legacy.ws.send(
      JSON.stringify({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] }),
    );
    await Promise.all([pingPong(capableA, 1), pingPong(capableB, 1), pingPong(legacy, 1)]);

    const text = '😀\u0000中文'.repeat(300_000);
    const message = noticeMessage('run-1', 'oversize', text);
    assert.ok(Buffer.byteLength(JSON.stringify(message)) > 4 * 1024 * 1024);
    hub.broadcast(message);

    const [receivedA, receivedB, legacyClose] = await Promise.all([
      capableA.waitFor((item) => item.type === 'notice'),
      capableB.waitFor((item) => item.type === 'notice'),
      legacy.closed,
    ]);
    assert.equal(legacyClose.code, CLOSE_OUTBOUND_OVERFLOW);
    for (const received of [receivedA, receivedB]) {
      assert.equal(received.type, 'notice');
      if (received.type !== 'notice') continue;
      assert.equal(received.item.id, 'oversize');
      assert.equal(received.item.kind, 'notice');
      if (received.item.kind === 'notice') assert.equal(received.item.text, text);
    }
    const chunkBudget = chunkBudgetFor(DEFAULT_WS_OUTBOUND_LIMITS)!;
    for (const client of [capableA, capableB]) {
      assert.equal(client.reassemblyError(), null);
      assert.ok(client.maxWireBytes() <= chunkBudget, `wire frame was ${client.maxWireBytes()} bytes`);
      assert.ok(client.maxWireBytes() < DEFAULT_WS_OUTBOUND_LIMITS.hardLimitBytes);
      assert.ok(client.wireFrameCount() > 3);
    }
    await Promise.all([pingPong(capableA, 2), pingPong(capableB, 2)]);
    assert.equal(capableA.closeInfo(), null);
    assert.equal(capableB.closeInfo(), null);

    capableA.ws.close();
    capableB.ws.close();
    assert.notEqual((await capableA.closed).code, CLOSE_OUTBOUND_OVERFLOW);
    assert.notEqual((await capableB.closed).code, CLOSE_OUTBOUND_OVERFLOW);
  } finally {
    await server.close();
  }
});

test('over 64 MiB aggregate hello.queues and queue_state frames arrive fragmented without reconnect loops', async () => {
  const bigText = 'q'.repeat(10 * 1024 * 1024);
  const queue: QueueState = {
    sessionId: 's1',
    paused: false,
    items: Array.from({ length: 7 }, (_, index) => ({
      id: `queued-${index}`,
      sessionId: 's1',
      cwd: stateDir,
      text: bigText,
      imageIds: [],
      permissionMode: 'default',
      createdAt: '2026-01-01T00:00:00.000Z',
    })),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(queue)) > 64 * 1024 * 1024);
  const manager = {
    pendingGoalSessionIds: () => [],
    snapshots: () => [],
    pendingApprovals: () => [],
    pendingQuestions: () => [],
    allQueues: () => [queue],
    liveSnapshots: () => [],
    sessionCwd: () => null,
    sessionForRun: () => undefined,
  };
  const transcript = {
    listedSummary: () => null,
    listSessions: () => [],
    knownProjectPaths: () => new Set([stateDir]),
  };
  const hub = new Hub(manager as never, transcript as never, promptStore);
  const server = await listen(hub);
  try {
    const first = openClient(server.port, '/ws?capabilities=frame_chunks');
    await first.opened;
    const hello = (await first.waitFor((message) => message.type === 'hello', 60_000)) as Extract<
      ServerMsg,
      { type: 'hello' }
    >;
    assert.equal(hello.queues?.length, 1);
    assert.equal(hello.queues?.[0]?.items.length, 7);
    assert.deepEqual(
      hello.queues?.[0]?.items.map((item) => item.text.length),
      Array.from({ length: 7 }, () => 10 * 1024 * 1024),
    );
    assert.equal(first.reassemblyError(), null);
    assert.ok(first.maxWireBytes() <= chunkBudgetFor(DEFAULT_WS_OUTBOUND_LIMITS)!);
    assert.ok(first.maxWireBytes() < DEFAULT_WS_OUTBOUND_LIMITS.hardLimitBytes);
    await pingPong(first, 1);
    assert.equal(first.closeInfo(), null);

    hub.broadcast({ type: 'queue_state', state: queue });
    const stateMessage = (await first.waitFor((message) => message.type === 'queue_state', 60_000)) as Extract<
      ServerMsg,
      { type: 'queue_state' }
    >;
    assert.equal(stateMessage.state.items.length, 7);
    assert.equal(stateMessage.state.items[0]?.text.length, 10 * 1024 * 1024);
    await pingPong(first, 2);
    assert.equal(first.closeInfo(), null);

    first.ws.close();
    await first.closed;

    // Reconnecting receives the same large hello again, fragmented, without a
    // connect/close loop.
    const second = openClient(server.port, '/ws?capabilities=frame_chunks');
    await second.opened;
    const helloAgain = (await second.waitFor((message) => message.type === 'hello', 60_000)) as Extract<
      ServerMsg,
      { type: 'hello' }
    >;
    assert.equal(helloAgain.queues?.[0]?.items.length, 7);
    assert.equal(second.reassemblyError(), null);
    assert.ok(second.maxWireBytes() <= chunkBudgetFor(DEFAULT_WS_OUTBOUND_LIMITS)!);
    await pingPong(second, 3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(second.closeInfo(), null);
    second.ws.close();
    assert.notEqual((await second.closed).code, CLOSE_OUTBOUND_OVERFLOW);
  } finally {
    await server.close();
  }
});
