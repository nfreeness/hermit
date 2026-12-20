import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { ServerMsg } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-snapshot-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { Hub } = await import('./hub.js');
const { RunManager, WIRE_SNAPSHOT_BUDGET_BYTES } = await import('../agent/run-manager.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { startTurnClock } = await import('../agent/turn-clock.js');
const promptStore = new PromptStore();
const noHarness = (() => {
  throw new Error('this test does not start runs');
}) as never;
const transcript = {
  listedSummary: () => null,
  listSessions: () => [],
  knownProjectPaths: () => new Set([stateDir]),
};

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function openClient(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const received: Array<{ message: ServerMsg; bytes: number }> = [];
  let closeEvent: { code: number; reason: string } | null = null;
  ws.on('message', (raw) => {
    const text = raw.toString();
    received.push({ message: JSON.parse(text) as ServerMsg, bytes: Buffer.byteLength(text) });
  });
  ws.on('close', (code, reason) => {
    closeEvent = { code, reason: reason.toString() };
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const waitFor = (pred: (message: ServerMsg) => boolean, timeoutMs = 10_000): Promise<ServerMsg> => {
    const existing = received.find((entry) => pred(entry.message));
    if (existing) return Promise.resolve(existing.message);
    return new Promise<ServerMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.off('message', onMessage);
        reject(new Error('waitFor timeout'));
      }, timeoutMs);
      const onMessage = (raw: import('ws').RawData) => {
        const message = JSON.parse(raw.toString()) as ServerMsg;
        if (!pred(message)) return;
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(message);
      };
      ws.on('message', onMessage);
    });
  };
  const bytesOf = (pred: (message: ServerMsg) => boolean): number => {
    const entry = received.find((candidate) => pred(candidate.message));
    assert.ok(entry, 'expected a received frame');
    return entry.bytes;
  };
  const closedState = () => closeEvent;
  return { ws, received, opened, waitFor, bytesOf, closedState };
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

test('hello and run_snapshot pass the replay budget derived from the outbound limit', async () => {
  const snapshotCalls: Array<unknown> = [];
  const liveCalls: Array<{ sessionId: string; options: unknown }> = [];
  const manager = {
    pendingGoalSessionIds: () => [],
    snapshots: (options: unknown) => {
      snapshotCalls.push(options);
      return [];
    },
    pendingApprovals: () => [],
    pendingQuestions: () => [],
    allQueues: () => ({}),
    liveSnapshots: (sessionId: string, options: unknown) => {
      liveCalls.push({ sessionId, options });
      return [];
    },
  };

  const defaultHub = new Hub(manager as never, transcript as never, promptStore);
  const defaultServer = await listen(defaultHub);
  try {
    const client = openClient(defaultServer.port);
    await client.opened;
    await client.waitFor((message) => message.type === 'hello');
    assert.deepEqual(snapshotCalls, [{ replayBudgetBytes: WIRE_SNAPSHOT_BUDGET_BYTES }]);
    client.ws.send(
      JSON.stringify({
        type: 'client_state',
        visible: true,
        viewingOnly: true,
        sessionId: 'session-a',
        capabilities: ['resync'],
      }),
    );
    client.ws.send(JSON.stringify({ type: 'ping', t: 1 }));
    await client.waitFor((message) => message.type === 'pong');
    assert.deepEqual(liveCalls, [
      { sessionId: 'session-a', options: { replayBudgetBytes: WIRE_SNAPSHOT_BUDGET_BYTES } },
    ]);
    client.ws.close();
  } finally {
    await defaultServer.close();
  }

  snapshotCalls.length = 0;
  liveCalls.length = 0;
  const smallHub = new Hub(manager as never, transcript as never, promptStore, undefined, undefined, {
    outbound: { highWaterBytes: 16 * 1024, lowWaterBytes: 8 * 1024, hardLimitBytes: 64 * 1024, maxFrames: 100 },
  });
  const smallServer = await listen(smallHub);
  try {
    const client = openClient(smallServer.port);
    await client.opened;
    await client.waitFor((message) => message.type === 'hello');
    assert.deepEqual(snapshotCalls, [{ replayBudgetBytes: 16 * 1024 }]);
    client.ws.send(
      JSON.stringify({
        type: 'client_state',
        visible: true,
        viewingOnly: true,
        sessionId: 'session-a',
        capabilities: ['resync'],
      }),
    );
    client.ws.send(JSON.stringify({ type: 'ping', t: 1 }));
    await client.waitFor((message) => message.type === 'pong');
    assert.deepEqual(liveCalls, [{ sessionId: 'session-a', options: { replayBudgetBytes: 16 * 1024 } }]);
    client.ws.close();
  } finally {
    await smallServer.close();
  }
});

test('a small outbound limit still delivers bounded hello and run_snapshot without closing the socket', async () => {
  const caseDir = fs.mkdtempSync(path.join(stateDir, 'case-'));
  const sessionId = 'session-small-limit';
  const runId = 'run-small-limit';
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
  const manager = new RunManager(
    { broadcast: () => {}, notifySessionsChanged: () => {}, onSessionChanged: () => {} } as never,
    noHarness,
    promptStore,
    undefined,
    { spool: { stateDir: caseDir } },
  );
  const events: ServerMsg[] = [];
  for (let index = 0; index < 8; index += 1) {
    events.push({
      type: 'block_delta',
      runId,
      itemId: 'a1',
      blockId: 'a1:0',
      channel: 'text',
      text: `${index}:${'x'.repeat(12 * 1024)}`,
    });
  }
  const entry = {
    handle,
    runId,
    sessionId,
    backend: 'claude-code',
    cwd: caseDir,
    startedAt: new Date().toISOString(),
    turnUuid: 'turn-1',
    clock: startTurnClock(Date.now()),
    status: 'running',
    paused: false,
    events,
    seq: events.length,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  (manager as unknown as { runs: Map<string, unknown> }).runs.set(runId, entry);
  (manager as unknown as { runBySession: Map<string, string> }).runBySession.set(sessionId, runId);

  const hardLimitBytes = 64 * 1024;
  const hub = new Hub(manager as never, transcript as never, promptStore, undefined, undefined, {
    outbound: { highWaterBytes: 16 * 1024, lowWaterBytes: 8 * 1024, hardLimitBytes, maxFrames: 100 },
  });
  const server = await listen(hub);
  try {
    const client = openClient(server.port);
    await client.opened;
    const hello = (await client.waitFor((message) => message.type === 'hello')) as Extract<
      ServerMsg,
      { type: 'hello' }
    >;
    assert.equal(hello.runs.length, 1);
    assert.equal(hello.runs[0]!.truncated, true);
    assert.ok(hello.runs[0]!.events.length > 0);
    assert.ok(hello.runs[0]!.events.length < events.length);
    assert.ok(client.bytesOf((message) => message.type === 'hello') < hardLimitBytes);

    client.ws.send(
      JSON.stringify({
        type: 'client_state',
        visible: true,
        viewingOnly: true,
        sessionId,
        capabilities: ['resync'],
      }),
    );
    const snapshot = (await client.waitFor((message) => message.type === 'run_snapshot')) as Extract<
      ServerMsg,
      { type: 'run_snapshot' }
    >;
    assert.equal(snapshot.runs.length, 1);
    assert.equal(snapshot.runs[0]!.truncated, true);
    assert.ok(snapshot.runs[0]!.events.length > 0);
    assert.ok(snapshot.runs[0]!.events.length < events.length);
    assert.ok(client.bytesOf((message) => message.type === 'run_snapshot') < hardLimitBytes);

    client.ws.send(JSON.stringify({ type: 'ping', t: 1 }));
    await client.waitFor((message) => message.type === 'pong');
    assert.equal(client.closedState(), null);
    client.ws.close();
  } finally {
    await server.close();
    manager.shutdown();
  }
});
