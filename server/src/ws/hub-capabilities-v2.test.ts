import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { RunResyncSink } from '../agent/run-spool.js';
import type { ServerMsg } from '@hermit/protocol';
import {
  PROTOCOL_EPOCH,
  SESSION_BOUNDED_DETAIL_CAPABILITY,
  SESSION_STATE_WATCH_CAPABILITY,
  clientCapabilitiesAtEpoch,
  clientCapabilitiesForServer,
  serverAdvertisedCapabilities,
} from '@hermit/protocol';

/**
 * Protocol v2 over a real WebSocket: hello/meta epoch, capability_table_v2
 * negotiation resend on the same connection, the 31/32/33/64/65 boundary with
 * structured logs, query-path baseline filtering, and run_resync reset echo.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-capabilities-v2-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');
delete process.env.HERMIT_PROTOCOL_V2;

const { Hub } = await import('./hub.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { Logger } = await import('../logging/logger.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

type Line = {
  msg: string;
  level: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLine(logFile: string, predicate: (line: Line) => boolean, timeoutMs = 4000): Promise<Line> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(logFile)) {
      const lines = fs
        .readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Line);
      const match = lines.find(predicate);
      if (match) return match;
    }
    await delay(10);
  }
  throw new Error('waitForLine timeout');
}

function readLines(logFile: string): Line[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
}

function fakeManager() {
  const resyncs = new Map<string, { runId: string; sink: RunResyncSink; flowControl: boolean }>();
  const acks: Array<[string, number]> = [];
  const manager = {
    pendingGoalSessionIds: () => [],
    snapshots: () => [],
    pendingApprovals: () => [],
    pendingQuestions: () => [],
    allQueues: () => [],
    sessionCwd: () => null,
    sessionBackend: () => null,
    runBackend: () => null,
    sessionForRun: () => 's1',
    isRunning: () => false,
    isRelocating: () => false,
    liveSnapshots: () => [],
    startRunResync: (runId: string, resyncId: string, sink: RunResyncSink, options: { flowControl?: boolean } = {}) => {
      resyncs.set(resyncId, { runId, sink, flowControl: options.flowControl === true });
      return null;
    },
    cancelRunResync: (resyncId: string) => {
      const active = resyncs.get(resyncId);
      if (!active) return;
      resyncs.delete(resyncId);
      active.sink.onError({ type: 'run_resync_error', resyncId, runId: active.runId, code: 'resync_canceled' });
    },
    ackRunResync: (resyncId: string, index: number) => {
      acks.push([resyncId, index]);
    },
  };
  return { manager, resyncs, acks };
}

interface Client {
  ws: WebSocket;
  messages: Record<string, unknown>[];
  waitFor: (
    predicate: (message: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  send: (message: unknown) => void;
  ping: (t: number) => Promise<void>;
  close: () => Promise<void>;
}

async function withHub(
  protocolV2: boolean | undefined,
  fn: (ctx: {
    port: number;
    logFile: string;
    fake: ReturnType<typeof fakeManager>;
    connect: (pathname?: string) => Promise<Client>;
  }) => Promise<void>,
): Promise<void> {
  const logFile = path.join(stateDir, `hub-capabilities-${Math.random().toString(36).slice(2)}.jsonl`);
  const log = new Logger({ file: logFile, level: 'debug', scope: 'ws', console: false });
  const fake = fakeManager();
  const transcript = {
    listedSummary: () => null,
    listSessions: () => [],
    knownProjectPaths: () => new Set([stateDir]),
  };
  const hub = new Hub(fake.manager as never, transcript as never, new PromptStore(), undefined, undefined, {
    log,
    ...(protocolV2 === undefined ? {} : { protocolV2 }),
  });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const sockets = new Set<WebSocket>();
  const connect = async (pathname = '/ws'): Promise<Client> => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`);
    sockets.add(ws);
    const messages: Record<string, unknown>[] = [];
    const waiters: Array<{
      predicate: (message: Record<string, unknown>) => boolean;
      resolve: (message: Record<string, unknown>) => void;
      timer: NodeJS.Timeout;
    }> = [];
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>;
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (!waiter.predicate(message)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const waitFor = (predicate: (message: Record<string, unknown>) => boolean, timeoutMs = 4000) => {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const waiter = {
          predicate,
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
    const client: Client = {
      ws,
      messages,
      waitFor,
      send: (message) => ws.send(JSON.stringify(message)),
      ping: async (t) => {
        client.send({ type: 'ping', t });
        await waitFor((message) => message.type === 'pong' && message.t === t);
      },
      close: async () => {
        ws.close();
        await new Promise<void>((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) resolve();
          else ws.once('close', () => resolve());
        });
        sockets.delete(ws);
      },
    };
    return client;
  };
  try {
    await fn({ port, logFile, fake, connect });
  } finally {
    for (const ws of sockets) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await log.flush();
  }
}

test('protocol v2 hello advertises epoch capabilities; default off advertises baseline plus additive', async () => {
  await withHub(true, async ({ connect }) => {
    const client = await connect();
    const hello = (await client.waitFor((message) => message.type === 'hello')) as Extract<
      ServerMsg,
      { type: 'hello' }
    >;
    assert.equal(hello.protocolEpoch, PROTOCOL_EPOCH);
    assert.deepEqual(hello.capabilities, [...serverAdvertisedCapabilities(PROTOCOL_EPOCH)]);
    assert.ok(hello.capabilities?.includes('capability_table_v2'));
    assert.ok(hello.capabilities?.includes('protocol_epoch'));
    assert.ok(hello.capabilities?.includes('run_cursor_v2'));
    assert.ok(hello.capabilities?.includes(SESSION_BOUNDED_DETAIL_CAPABILITY));
    assert.ok(hello.capabilities?.includes(SESSION_STATE_WATCH_CAPABILITY));
    assert.equal(
      hello.capabilities?.includes('api_rollout'),
      false,
      'future-epoch capability not advertised at epoch 2',
    );
    await client.close();
  });

  await withHub(false, async ({ connect, logFile }) => {
    const client = await connect();
    const hello = (await client.waitFor((message) => message.type === 'hello')) as Extract<
      ServerMsg,
      { type: 'hello' }
    >;
    assert.equal('protocolEpoch' in hello, false);
    assert.deepEqual(hello.capabilities, [...serverAdvertisedCapabilities(1)]);
    assert.ok(hello.capabilities?.includes(SESSION_BOUNDED_DETAIL_CAPABILITY));
    assert.ok(hello.capabilities?.includes(SESSION_STATE_WATCH_CAPABILITY));
    assert.equal(hello.capabilities?.includes('capability_table_v2'), false);
    // After hello advertises additive names, the client may declare them on the
    // legacy path; pre-hello frames remain limited to the baseline.
    const negotiated = clientCapabilitiesForServer(hello.capabilities);
    assert.deepEqual(negotiated, [
      ...clientCapabilitiesAtEpoch(1),
      SESSION_BOUNDED_DETAIL_CAPABILITY,
      SESSION_STATE_WATCH_CAPABILITY,
    ]);
    client.send({ type: 'client_state', visible: true, viewingOnly: false, capabilities: negotiated });
    const subscribed = await waitForLine(
      logFile,
      (line) =>
        line.msg === 'ws_subscription' &&
        JSON.stringify(line.data?.capabilities) === JSON.stringify([...negotiated].sort()),
    );
    assert.deepEqual(subscribed.data?.capabilities, [...negotiated].sort());
    // Legacy parser keeps rejecting unknown capabilities (no v2 truncation/rejection log path).
    client.send({ type: 'client_state', visible: true, capabilities: ['resync', 'run_cursor_v2'] });
    await client.ping(1);
    assert.equal(
      readLines(logFile).filter(
        (line) => line.msg === 'ws_capabilities_truncated' || line.msg === 'ws_capabilities_rejected',
      ).length,
      0,
    );
    await client.close();
  });
});

test('URL query stays baseline; capability_table_v2 resend extends the same connection', async () => {
  await withHub(true, async ({ connect, logFile }) => {
    const queryClient = await connect('/ws?capabilities=frame_chunks,unknown,run_cursor_v2');
    await queryClient.waitFor((message) => message.type === 'hello');
    queryClient.send({
      type: 'client_state',
      visible: true,
      viewingOnly: true,
      capabilities: ['resync'],
    });
    const querySubscription = await waitForLine(
      logFile,
      (line) => line.msg === 'ws_subscription' && Array.isArray(line.data?.capabilities),
    );
    assert.deepEqual(querySubscription.data?.capabilities, ['frame_chunks', 'resync']);
    await queryClient.close();

    const client = await connect();
    await client.waitFor((message) => message.type === 'hello');
    const baseline = [...clientCapabilitiesAtEpoch(1)];
    client.send({ type: 'client_state', visible: true, viewingOnly: false, capabilities: baseline });
    await waitForLine(
      logFile,
      (line) =>
        line.msg === 'ws_subscription' &&
        JSON.stringify(line.data?.capabilities) === JSON.stringify([...baseline].sort()),
    );

    const extended = [...clientCapabilitiesAtEpoch(PROTOCOL_EPOCH)];
    assert.deepEqual(extended, [...baseline, 'run_cursor_v2']);
    client.send({ type: 'client_state', visible: true, viewingOnly: false, capabilities: extended });
    const resubscribed = await waitForLine(
      logFile,
      (line) =>
        line.msg === 'ws_subscription' &&
        JSON.stringify(line.data?.capabilities) === JSON.stringify([...extended].sort()),
    );
    const resubscribedCaps = resubscribed.data?.capabilities;
    assert.ok(Array.isArray(resubscribedCaps) && resubscribedCaps.includes('run_cursor_v2'));
    await client.ping(2);
    await client.close();
  });
});

test('31/32 pass, 33/64 truncate with ws_capabilities_truncated, 65/non-string reject with ws_capabilities_rejected', async () => {
  await withHub(true, async ({ connect, logFile }) => {
    const client = await connect('/ws?capabilities=frame_chunks');
    await client.waitFor((message) => message.type === 'hello');
    const known = [...clientCapabilitiesAtEpoch(PROTOCOL_EPOCH)];
    const padTo = (length: number): unknown[] => {
      const out: unknown[] = [...known];
      while (out.length < length) out.push(`future_${out.length}`);
      return out;
    };

    for (const length of [31, 32]) {
      const previous = readLines(logFile).filter((line) => line.msg === 'ws_capabilities_truncated').length;
      client.send({ type: 'client_state', visible: true, viewingOnly: false, capabilities: padTo(length) });
      await client.ping(100 + length);
      if (length === 31) {
        const subscription = await waitForLine(
          logFile,
          (line) =>
            line.msg === 'ws_subscription' &&
            JSON.stringify(line.data?.capabilities) === JSON.stringify([...new Set([...known, 'frame_chunks'])].sort()),
        );
        assert.deepEqual(subscription.data?.capabilities, [...new Set([...known, 'frame_chunks'])].sort());
      }
      assert.equal(
        readLines(logFile).filter((line) => line.msg === 'ws_capabilities_truncated').length,
        previous,
        `length ${length} must not log truncation`,
      );
    }

    client.send({ type: 'client_state', visible: true, viewingOnly: false, capabilities: padTo(33) });
    const truncated33 = await waitForLine(
      logFile,
      (line) => line.msg === 'ws_capabilities_truncated' && line.data?.received === 33,
    );
    assert.equal(truncated33.level, 'warn');
    assert.deepEqual(truncated33.data, { received: 33, kept: known.length, max: 32 });

    const truncated64 = await (async () => {
      client.send({ type: 'client_state', visible: true, viewingOnly: false, capabilities: padTo(64) });
      return waitForLine(logFile, (line) => line.msg === 'ws_capabilities_truncated' && line.data?.received === 64);
    })();
    assert.deepEqual(truncated64.data, { received: 64, kept: known.length, max: 32 });

    const subscriptionCountBeforeReject = readLines(logFile).filter((line) => line.msg === 'ws_subscription').length;
    client.send({
      type: 'client_state',
      visible: false,
      viewingOnly: false,
      capabilities: padTo(65),
    });
    const rejected65 = await waitForLine(
      logFile,
      (line) => line.msg === 'ws_capabilities_rejected' && line.data?.received === 65,
    );
    assert.equal(rejected65.level, 'warn');
    assert.deepEqual(rejected65.data, { reason: 'too_long', received: 65, hardMax: 64 });

    client.send({
      type: 'client_state',
      visible: false,
      viewingOnly: false,
      capabilities: ['resync', 1],
    });
    const rejectedString = await waitForLine(
      logFile,
      (line) => line.msg === 'ws_capabilities_rejected' && line.data?.reason === 'non_string',
    );
    assert.equal(rejectedString.data?.hardMax, 64);
    await client.ping(3);
    assert.equal(
      readLines(logFile).filter((line) => line.msg === 'ws_subscription').length,
      subscriptionCountBeforeReject,
      'rejected frames do not change connection state',
    );

    // The connection kept its query baseline (frame_chunks) plus negotiated known capabilities.
    client.send({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] });
    const finalSubscription = await (async () => {
      await delay(20);
      return readLines(logFile)
        .filter((line) => line.msg === 'ws_subscription')
        .at(-1);
    })();
    const finalSubscriptionCaps = finalSubscription?.data?.capabilities;
    assert.ok(Array.isArray(finalSubscriptionCaps) && finalSubscriptionCaps.includes('frame_chunks'));
    assert.ok(Array.isArray(finalSubscriptionCaps) && finalSubscriptionCaps.includes('resync'));
    await client.ping(4);
    await client.close();
  });
});

test('run_resync reset/cursor: reset:true runs the full snapshot path and echoes reset; flag off emits 0.2.4 frames', async () => {
  for (const protocolV2 of [true, false]) {
    await withHub(protocolV2, async ({ connect, fake }) => {
      const client = await connect();
      await client.waitFor((message) => message.type === 'hello');
      client.send({ type: 'client_state', visible: true, viewingOnly: false, capabilities: ['resync'] });
      client.send({
        type: 'run_resync',
        runId: 'r1',
        resyncId: 'rs1',
        cursor: { runnerGeneration: 1, seq: 4 },
        reset: true,
      });
      await client.ping(10);
      const active = fake.resyncs.get('rs1');
      assert.ok(active, `run_resync with reset accepted (protocolV2=${protocolV2})`);
      assert.equal(active!.flowControl, true);
      active!.sink.onStart({
        type: 'run_resync_start',
        resyncId: 'rs1',
        runId: 'r1',
        sessionId: 's1',
        seq: 4,
        totalBytes: 4,
        totalChunks: 1,
        sha256: 'a'.repeat(64),
        chunkBytes: 4,
      });
      const start = (await client.waitFor((message) => message.type === 'run_resync_start')) as Record<string, unknown>;
      assert.equal(start.seq, 4);
      assert.equal('reset' in start, protocolV2);
      if (protocolV2) assert.equal(start.reset, true);
      assert.equal('runnerGeneration' in start, false, 'P3 owns runnerGeneration emission');
      await client.close();
    });
  }
});
