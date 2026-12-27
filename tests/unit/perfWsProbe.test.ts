import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  attachWebSocketKeepalive,
  trackWebSocket,
  WS_KEEPALIVE_INTERVAL_MS,
  WS_SERVER_HEARTBEAT_MS,
  WS_SERVER_IDLE_TIMEOUT_MS,
} from '../../scripts/perf-ws-probe.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const requireFromServer = createRequire(path.join(repoRoot, 'server', 'package.json'));
const wsRuntime = requireFromServer('ws') as {
  WebSocketServer: new (options: { port: number; host?: string }) => WsServerLike;
  WebSocket: new (url: string) => WsClientLike;
};

interface WsClientLike {
  readonly readyState: number;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

interface WsServerLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  address(): { port: number } | string | null;
  close(callback?: () => void): void;
}

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitForClose(client: WsClientLike, timeoutMs = 2000) {
  return new Promise<void>((resolve, reject) => {
    if (client.readyState === 3) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error('websocket did not close in time')), timeoutMs);
    client.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function openClient(port: number) {
  return new Promise<WsClientLike>((resolve, reject) => {
    const client = new wsRuntime.WebSocket(`ws://127.0.0.1:${port}/ws`);
    const timer = setTimeout(() => reject(new Error('websocket open timeout')), 2000);
    client.once('open', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('error', (error: unknown) => {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
  }
}

/**
 * Minimal replica of Server Hub's heartbeat contract: a heartbeat tick sends
 * an application JSON `{type:'ping', t}` and terminates a visible socket whose
 * `lastSeen` exceeds the idle timeout; any inbound message and protocol pong
 * touch `lastSeen`; an inbound JSON `{type:'ping', t}` gets `{type:'pong', t}`.
 */
function startMiniHub(options: { heartbeatMs: number; idleTimeoutMs: number; serverHeartbeat: boolean }) {
  return new Promise<{
    port: number;
    received: string[];
    states: Map<WsClientLike, { lastSeen: number }>;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    const server = new wsRuntime.WebSocketServer({ port: 0, host: '127.0.0.1' });
    const states = new Map<WsClientLike, { lastSeen: number }>();
    const received: string[] = [];
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    server.on('error', (error: unknown) => {
      reject(error instanceof Error ? error : new Error(String(error)));
    });
    server.on('connection', (raw: unknown) => {
      const client = raw as WsClientLike;
      const state = { lastSeen: Date.now() };
      states.set(client, state);
      client.on('message', (data: unknown) => {
        state.lastSeen = Date.now();
        const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        received.push(text);
        try {
          const message = JSON.parse(text) as { type?: string; t?: number };
          if (message.type === 'ping') {
            client.send(JSON.stringify({ type: 'pong', t: message.t }));
          }
        } catch {
          /* ignore malformed test input */
        }
      });
      client.on('pong', () => {
        state.lastSeen = Date.now();
      });
      client.on('close', () => {
        states.delete(client);
      });
    });
    heartbeat = setInterval(() => {
      const now = Date.now();
      for (const [client, state] of states) {
        if (now - state.lastSeen > options.idleTimeoutMs) {
          states.delete(client);
          try {
            client.terminate();
          } catch {
            /* already closed */
          }
          continue;
        }
        if (options.serverHeartbeat && client.readyState === 1) {
          client.send(JSON.stringify({ type: 'ping', t: now }));
        }
      }
    }, options.heartbeatMs);
    server.on('listening', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port,
        received,
        states,
        close: () =>
          new Promise<void>((done) => {
            if (heartbeat) {
              clearInterval(heartbeat);
              heartbeat = null;
            }
            for (const client of states.keys()) {
              try {
                client.terminate();
              } catch {
                /* already closed */
              }
            }
            states.clear();
            server.close(() => done());
          }),
      });
    });
  });
}

test('websocket keepalive constants stay inside the server heartbeat and idle timeout', () => {
  assert.equal(WS_KEEPALIVE_INTERVAL_MS, 15_000);
  assert.equal(WS_SERVER_HEARTBEAT_MS, 25_000);
  assert.equal(WS_SERVER_IDLE_TIMEOUT_MS, 70_000);
  assert.ok(WS_KEEPALIVE_INTERVAL_MS < WS_SERVER_HEARTBEAT_MS);
  assert.ok(WS_KEEPALIVE_INTERVAL_MS * 2 < WS_SERVER_IDLE_TIMEOUT_MS);
});

test('trackWebSocket counts messages/bytes and only marks unexpected closes as early', () => {
  const ws = new FakeSocket();
  const state = trackWebSocket(ws);
  assert.equal(state.messages, 0);
  assert.equal(state.bytes, 0);
  assert.equal(state.closedEarly, false);
  assert.equal(state.closing, false);
  assert.equal(state.error, null);

  ws.emit('message', Buffer.from('hello'));
  ws.emit('message', Buffer.from('世界'));
  assert.equal(state.messages, 2);
  assert.equal(state.bytes, Buffer.byteLength('hello') + Buffer.byteLength('世界'));

  ws.emit('error', new Error('socket exploded'));
  assert.equal(state.error, 'socket exploded');
  ws.emit('close');
  assert.equal(state.closedEarly, true);

  const graceful = new FakeSocket();
  const gracefulState = trackWebSocket(graceful);
  gracefulState.closing = true;
  graceful.emit('error', new Error('ignored after close started'));
  graceful.emit('close');
  assert.equal(gracefulState.error, null);
  assert.equal(gracefulState.closedEarly, false);
});

test('attachWebSocketKeepalive answers server JSON pings, sends periodic pings, and stops cleanly', async () => {
  const ws = new FakeSocket();
  const keepalive = attachWebSocketKeepalive(ws, { intervalMs: 20 });

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'ping', t: 1234 })));
  assert.deepEqual(JSON.parse(ws.sent[0]), { type: 'pong', t: 1234 });
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'ping' })));
  assert.deepEqual(JSON.parse(ws.sent[1]), { type: 'pong' });
  ws.emit('message', Buffer.from('not-json'));
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'broadcast', t: 1 })));
  assert.equal(ws.sent.length, 2);

  await delay(55);
  const periodic = ws.sent.slice(2).map((raw) => JSON.parse(raw) as { type?: string; t?: number });
  assert.ok(periodic.length >= 2, `expected periodic pings, got ${periodic.length}`);
  for (const message of periodic) {
    assert.equal(message.type, 'ping');
    assert.equal(typeof message.t, 'number');
    assert.ok(Number.isFinite(message.t));
  }

  const sentBeforeStop = ws.sent.length;
  keepalive.stop();
  keepalive.stop();
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'ping', t: 5 })));
  await delay(35);
  assert.equal(ws.sent.length, sentBeforeStop);

  const closedSocket = new FakeSocket();
  attachWebSocketKeepalive(closedSocket, { intervalMs: 10 });
  closedSocket.readyState = 3;
  closedSocket.emit('close');
  await delay(30);
  assert.equal(closedSocket.sent.length, 0);

  const notOpenSocket = new FakeSocket();
  notOpenSocket.readyState = 0;
  attachWebSocketKeepalive(notOpenSocket, { intervalMs: 10 });
  notOpenSocket.emit('message', Buffer.from(JSON.stringify({ type: 'ping', t: 9 })));
  await delay(30);
  assert.equal(notOpenSocket.sent.length, 0);
});

test('probe stays connected past the idle timeout by replying to server JSON pings', async () => {
  const hub = await startMiniHub({ heartbeatMs: 100, idleTimeoutMs: 700, serverHeartbeat: true });
  let client: WsClientLike | null = null;
  try {
    client = await openClient(hub.port);
    const state = trackWebSocket(client);
    state.open = true;
    // intervalMs: 0 disables client-initiated pings so only ping replies keep it alive.
    const keepalive = attachWebSocketKeepalive(client, { intervalMs: 0 });
    state.keepalive = keepalive;
    await delay(1600);
    assert.equal(state.closedEarly, false);
    assert.equal(state.error, null);
    assert.equal(client.readyState, 1);
    assert.equal(hub.states.size, 1);
    assert.ok(state.messages >= 3, `expected server pings, got ${state.messages}`);
    assert.ok(hub.received.length >= 3, `expected pongs on server, got ${hub.received.length}`);
    for (const raw of hub.received) {
      const message = JSON.parse(raw) as { type?: string; t?: number };
      assert.equal(message.type, 'pong');
      assert.equal(typeof message.t, 'number');
    }
    state.closing = true;
    keepalive.stop();
    client.close();
    await waitForClose(client);
    assert.equal(state.closedEarly, false);
  } finally {
    client?.terminate();
    await hub.close();
  }
});

test('probe stays connected past the idle timeout by sending periodic JSON pings without server heartbeat', async () => {
  const hub = await startMiniHub({ heartbeatMs: 100, idleTimeoutMs: 700, serverHeartbeat: false });
  let client: WsClientLike | null = null;
  try {
    client = await openClient(hub.port);
    const state = trackWebSocket(client);
    state.open = true;
    const keepalive = attachWebSocketKeepalive(client, { intervalMs: 50 });
    state.keepalive = keepalive;
    await delay(1600);
    assert.equal(state.closedEarly, false);
    assert.equal(state.error, null);
    assert.equal(client.readyState, 1);
    assert.equal(hub.states.size, 1);
    assert.ok(hub.received.length >= 5, `expected client pings on server, got ${hub.received.length}`);
    for (const raw of hub.received) {
      const message = JSON.parse(raw) as { type?: string; t?: number };
      assert.equal(message.type, 'ping');
      assert.equal(typeof message.t, 'number');
      assert.ok(Number.isFinite(message.t));
    }
    // The server replies pong to each ping, exercising message/byte tracking.
    assert.ok(state.messages >= 5);
    state.closing = true;
    keepalive.stop();
    client.close();
    await waitForClose(client);
    assert.equal(state.closedEarly, false);
  } finally {
    client?.terminate();
    await hub.close();
  }
});

test('server idle timeout still counts as a real disconnect when keepalive is absent', async () => {
  const hub = await startMiniHub({ heartbeatMs: 100, idleTimeoutMs: 700, serverHeartbeat: true });
  let client: WsClientLike | null = null;
  try {
    client = await openClient(hub.port);
    const state = trackWebSocket(client);
    state.open = true;
    await waitForClose(client);
    assert.equal(state.closedEarly, true);
    assert.equal(state.closing, false);
    assert.equal(hub.states.size, 0);
    assert.equal(hub.received.length, 0);
  } finally {
    client?.terminate();
    await hub.close();
  }
});

test('a genuine server-side close counts as an early disconnect and stops keepalive sends', async () => {
  const hub = await startMiniHub({ heartbeatMs: 1000, idleTimeoutMs: 5000, serverHeartbeat: false });
  let client: WsClientLike | null = null;
  try {
    client = await openClient(hub.port);
    const state = trackWebSocket(client);
    state.open = true;
    const keepalive = attachWebSocketKeepalive(client, { intervalMs: 20 });
    state.keepalive = keepalive;
    await delay(50);
    assert.equal(state.closedEarly, false);
    assert.ok(hub.received.length >= 1);

    const serverSide = [...hub.states.keys()][0];
    assert.ok(serverSide);
    serverSide.close(4001, 'forced close');
    await waitForClose(client);
    assert.equal(state.closedEarly, true);
    const receivedAtClose = hub.received.length;
    await delay(60);
    assert.equal(hub.received.length, receivedAtClose);
    keepalive.stop();
  } finally {
    client?.terminate();
    await hub.close();
  }
});
