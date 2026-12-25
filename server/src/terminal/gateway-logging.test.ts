import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { TermClientMsg, TermServerMsg } from '@hermit/protocol';

/**
 * Terminal connection lifecycle logging over a real socket: the ticket's
 * client description reaches the connection record and its hello, and the
 * only protocol traffic that writes a line is connect/close.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-gateway-logging-'));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-gateway-logging-cwd-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');
process.env.HERMIT_TOKEN = 'gateway-logging-owner-token';
process.env.SHELL = '/bin/sh';

const { TerminalGateway } = await import('./gateway.js');
const { Logger } = await import('../logging/logger.js');
const { issueWsTicket } = await import('../state/ws-tickets.js');
const { attachIdentity, checkUpgrade } = await import('../http/auth.js');
const { LEGACY_DEVICE_ID } = await import('../state/devices.js');

test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(workDir, { recursive: true, force: true });
});

type Line = {
  msg: string;
  level: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readLines(file: string): Line[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
}

async function waitForLine(file: string, predicate: (line: Line) => boolean, timeoutMs = 4000): Promise<Line> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = readLines(file).find(predicate);
    if (found) return found;
    await delay(15);
  }
  throw new Error(`timed out waiting for log line; got ${JSON.stringify(readLines(file).slice(-8))}`);
}

interface TermClient {
  ws: WebSocket;
  messages: TermServerMsg[];
  send: (message: TermClientMsg) => void;
  waitFor: <T extends TermServerMsg>(
    predicate: (message: TermServerMsg) => message is T,
    timeoutMs?: number,
  ) => Promise<T>;
  close: () => Promise<void>;
}

let logCounter = 0;

async function withGateway(
  fn: (ctx: {
    gateway: InstanceType<typeof TerminalGateway>;
    port: number;
    logFile: string;
    connect: (query: string, client: { clientId: string; app?: string; appVersion?: string }) => Promise<TermClient>;
  }) => Promise<void>,
): Promise<void> {
  logCounter += 1;
  const logFile = path.join(stateDir, `gateway-${logCounter}.jsonl`);
  const log = new Logger({ file: logFile, level: 'debug', scope: 'terminal', console: false });
  const gateway = new TerminalGateway({ ownerGraceMs: 300, log });
  const server: Server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    void checkUpgrade(req).then((access) => {
      if (socket.destroyed) return;
      if (!access.ok) {
        socket.write(`HTTP/1.1 ${access.status} ${access.reason ?? 'Unauthorized'}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      attachIdentity(req, access.identity);
      gateway.handleUpgrade(req, socket, head);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const sockets = new Set<WebSocket>();
  const connect = async (
    query: string,
    client: { clientId: string; app?: string; appVersion?: string },
  ): Promise<TermClient> => {
    const ticket = issueWsTicket({
      deviceId: LEGACY_DEVICE_ID,
      legacy: true,
      client: client as never,
    });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/term?${query}&ticket=${encodeURIComponent(ticket)}`);
    sockets.add(ws);
    const messages: TermServerMsg[] = [];
    let cursor = 0;
    ws.on('message', (raw) => {
      try {
        messages.push(JSON.parse(raw.toString()) as TermServerMsg);
      } catch {
        /* ignore */
      }
    });
    ws.on('error', () => {});
    const termClient: TermClient = {
      ws,
      messages,
      send: (message) => ws.send(JSON.stringify(message)),
      waitFor: async <T extends TermServerMsg>(
        predicate: (message: TermServerMsg) => message is T,
        timeoutMs = 4000,
      ): Promise<T> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          for (let index = cursor; index < messages.length; index += 1) {
            const message = messages[index]!;
            if (predicate(message)) {
              cursor = index + 1;
              return message;
            }
          }
          await delay(10);
        }
        throw new Error(`timed out waiting for terminal message; got ${JSON.stringify(messages.slice(-5))}`);
      },
      close: () =>
        new Promise((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) {
            resolve();
            return;
          }
          ws.once('close', () => resolve());
          ws.close();
        }),
    };
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (error) => reject(error));
    });
    return termClient;
  };

  try {
    await fn({ gateway, port, logFile, connect });
  } finally {
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    await gateway.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const helloOf = (client: TermClient) =>
  client.waitFor((message): message is Extract<TermServerMsg, { type: 'hello' }> => message.type === 'hello');

test('terminal ws_connected and hello share the ticket client identity', { timeout: 15_000 }, async () => {
  await withGateway(async ({ connect, logFile }) => {
    const client = await connect('view=log-view-1', {
      clientId: 'terminal-tab-1',
      app: 'desktop',
      appVersion: '3.4.5',
    });
    const hello = await helloOf(client);
    assert.equal(typeof hello.connectionId, 'string');
    const connectionId = hello.connectionId as string;

    const connected = await waitForLine(logFile, (line) => line.msg === 'ws_connected');
    assert.equal(connected.level, 'info');
    assert.equal(connected.bindings.connectionId, connectionId);
    assert.equal(connected.bindings.deviceId, LEGACY_DEVICE_ID);
    assert.equal(connected.bindings.clientId, 'terminal-tab-1');
    assert.equal(connected.bindings.app, 'desktop');
    assert.equal(connected.bindings.appVersion, '3.4.5');
    assert.equal(connected.bindings.module, 'terminal');
    assert.equal(connected.data?.kind, 'terminal');
    assert.equal(connected.data?.local, true);
    assert.equal(connected.data?.address, '127.0.0.1');
    assert.equal(connected.data?.userAgent, null);

    await client.close();
    const closed = await waitForLine(logFile, (line) => line.msg === 'ws_closed');
    assert.equal(closed.data?.reason, 'client');
    assert.equal(closed.bindings.connectionId, connectionId);
    assert.equal(closed.bindings.clientId, 'terminal-tab-1');
  });
});

test('terminal input and output never reach the log file', { timeout: 15_000 }, async () => {
  await withGateway(async ({ connect, logFile }) => {
    const client = await connect('view=log-view-2', { clientId: 'terminal-tab-2', app: 'web' });
    await helloOf(client);

    const inputSecret = 'secret-terminal-input-4837';
    const outputSecret = 'secret-terminal-output-5931';
    client.send({ type: 'terminal_create', terminalId: 'log-term', cwd: workDir, cols: 80, rows: 24 });
    await client.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'log-term',
    );
    client.send({
      type: 'terminal_input',
      terminalId: 'log-term',
      data: `echo ${inputSecret}; echo ${outputSecret}\n`,
    });
    const deadline = Date.now() + 6000;
    let output = '';
    while (Date.now() < deadline && !output.includes(outputSecret)) {
      output = client.messages
        .filter(
          (message): message is Extract<TermServerMsg, { type: 'terminal_data' }> =>
            message.type === 'terminal_data' && message.terminalId === 'log-term',
        )
        .map((message) => message.data)
        .join('');
      if (!output.includes(outputSecret)) await delay(30);
    }
    assert.ok(output.includes(outputSecret), 'the shell echoed the command output');

    await client.close();
    await waitForLine(logFile, (line) => line.msg === 'ws_closed');
    const raw = fs.readFileSync(logFile, 'utf8');
    assert.equal(raw.includes(inputSecret), false, 'typed input is not logged');
    assert.equal(raw.includes(outputSecret), false, 'terminal output is not logged');
    const messages = readLines(logFile).map((line) => line.msg);
    assert.deepEqual(messages, ['ws_connected', 'ws_closed']);
  });
});

test('terminal close reasons are client, timeout, revoked and shutdown', { timeout: 15_000 }, async () => {
  await withGateway(async ({ connect, logFile, gateway }) => {
    const client = await connect('view=log-view-3', { clientId: 'terminal-tab-client', app: 'web' });
    const hello = await helloOf(client);
    await client.close();
    const closed = await waitForLine(
      logFile,
      (line) => line.msg === 'ws_closed' && line.bindings.connectionId === hello.connectionId,
    );
    assert.equal(closed.data?.reason, 'client');
    assert.equal(closed.data?.closeCode, undefined);

    const timed = await connect('view=log-view-4', { clientId: 'terminal-tab-timeout', app: 'web' });
    const timedHello = await helloOf(timed);
    const state = [
      ...(
        gateway as unknown as { clients: Map<unknown, { record: { id: string }; lastSeen: number }> }
      ).clients.values(),
    ].find((entry) => entry.record.id === timedHello.connectionId);
    assert.ok(state);
    state.lastSeen = Date.now() - 120_000;
    (gateway as unknown as { tick: () => void }).tick();
    const timedOut = await waitForLine(
      logFile,
      (line) => line.msg === 'ws_closed' && line.bindings.connectionId === timedHello.connectionId,
    );
    assert.equal(timedOut.data?.reason, 'timeout');

    const revoked = await connect('view=log-view-5', { clientId: 'terminal-tab-revoked', app: 'web' });
    const revokedHello = await helloOf(revoked);
    gateway.disconnectDevice(LEGACY_DEVICE_ID, 4002, 'device revoked');
    const revokedLine = await waitForLine(
      logFile,
      (line) => line.msg === 'ws_closed' && line.bindings.connectionId === revokedHello.connectionId,
    );
    assert.equal(revokedLine.data?.reason, 'revoked');
    assert.equal(revokedLine.data?.closeCode, 4002);
    assert.equal(revokedLine.data?.closeReason, 'device revoked');

    const shutdown = await connect('view=log-view-6', { clientId: 'terminal-tab-shutdown', app: 'web' });
    const shutdownHello = await helloOf(shutdown);
    await gateway.close();
    const shutdownLine = await waitForLine(
      logFile,
      (line) => line.msg === 'ws_closed' && line.bindings.connectionId === shutdownHello.connectionId,
    );
    assert.equal(shutdownLine.data?.reason, 'shutdown');
    assert.equal(shutdownLine.data?.closeCode, 1001);
    assert.equal(shutdownLine.data?.closeReason, 'server shutdown');
  });
});
