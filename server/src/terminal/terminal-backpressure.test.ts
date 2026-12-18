import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { TermClientMsg, TermServerMsg } from '@hermit/protocol';
import type { OutboundLimits } from './outbound-queue.js';

process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-term-bp-'));
process.env.HERMIT_TOKEN = 'terminal-test-token';
process.env.SHELL = '/bin/sh';

const { TerminalGateway } = await import('./gateway.js');

const workDir = mkdtempSync(path.join(tmpdir(), 'hermit-term-bp-cwd-'));
const canPty = process.platform === 'darwin' || process.platform === 'linux';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Harness {
  gateway: InstanceType<typeof TerminalGateway>;
  server: Server;
  port: number;
  close: () => Promise<void>;
}

async function startGateway(outboundLimits?: Partial<OutboundLimits>): Promise<Harness> {
  const gateway = new TerminalGateway({
    ownerGraceMs: 5_000,
    ...(outboundLimits ? { outboundLimits } : {}),
  });
  const server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    gateway.handleUpgrade(req, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    gateway,
    server,
    port,
    close: async () => {
      await gateway.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface Client {
  ws: WebSocket;
  messages: TermServerMsg[];
  closed: Promise<{ code: number; reason: string }>;
  send: (message: TermClientMsg) => void;
  waitFor: <T extends TermServerMsg>(
    predicate: (message: TermServerMsg) => message is T,
    timeoutMs?: number,
  ) => Promise<T>;
  close: () => Promise<void>;
}

function connect(port: number, view: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/term?view=${view}`);
  const messages: TermServerMsg[] = [];
  let cursor = 0;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  const client: Client = {
    ws,
    messages,
    closed,
    send: (message) => ws.send(JSON.stringify(message)),
    waitFor: async (predicate, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        for (let index = cursor; index < messages.length; index += 1) {
          const message = messages[index]!;
          if (!predicate(message)) continue;
          cursor = index + 1;
          return message;
        }
        await delay(20);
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
  ws.on('message', (raw) => {
    try {
      messages.push(JSON.parse(raw.toString()) as TermServerMsg);
    } catch {
      /* ignore */
    }
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => {
      ws.on('error', () => {});
      resolve(client);
    });
    ws.once('error', reject);
  });
}

function dataText(client: Client, terminalId: string): string {
  return client.messages
    .filter(
      (message): message is Extract<TermServerMsg, { type: 'terminal_data' }> =>
        message.type === 'terminal_data' && message.terminalId === terminalId,
    )
    .map((message) => message.data)
    .join('');
}

async function waitForText(client: Client, terminalId: string, pattern: RegExp, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pattern.test(dataText(client, terminalId))) return;
    await delay(30);
  }
  throw new Error(`terminal ${terminalId} never printed ${String(pattern)}`);
}

test.after(() => {
  rmSync(process.env.HERMIT_STATE_DIR!, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

test('large output is bounded by the 256KB ring and reattach replays its tail', {
  skip: !canPty,
  timeout: 30_000,
}, async () => {
  const harness = await startGateway();
  let first: Client | null = null;
  let second: Client | null = null;
  try {
    first = await connect(harness.port, 'view-ring');
    first.send({ type: 'terminal_create', terminalId: 'ring1', cwd: workDir, cols: 80, rows: 24 });
    await first.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'ring1',
    );
    first.send({
      type: 'terminal_input',
      terminalId: 'ring1',
      // The marker is assembled at runtime so the PTY's echo of this command
      // line never contains it; only the output after the 400KB stream does.
      data: "head -c 400000 /dev/zero | tr '\\0' x; printf '\\nRING%s\\n' END\n",
    });
    await waitForText(first, 'ring1', /RINGEND/);
    const streamed = dataText(first, 'ring1');
    assert.ok(
      (streamed.match(/x/g)?.length ?? 0) >= 400_000,
      'the full 400KB stream must be written before closing the first connection',
    );

    const stats = harness.gateway.stats();
    assert.equal(stats.manager.terminals, 1);
    assert.equal(stats.manager.ringLimitPerTerminal, 256 * 1024);
    assert.ok(stats.manager.ringBytes <= 256 * 1024, `ring bytes ${stats.manager.ringBytes}`);
    assert.ok(stats.manager.rings[0]!.bytes <= 256 * 1024);

    await first.close();
    first = null;

    second = await connect(harness.port, 'view-ring');
    second.send({ type: 'terminal_attach', terminalId: 'ring1' });
    const attached = await second.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'ring1',
    );
    assert.ok(Buffer.byteLength(attached.data, 'utf8') <= 256 * 1024);
    assert.match(attached.data, /\nRINGEND\r?\n/);
    assert.ok(attached.data.length < 400_000, 'attach snapshot must be truncated to the ring budget');
  } finally {
    await first?.close().catch(() => {});
    await second?.close().catch(() => {});
    await harness.close();
  }
});

test('a connection crossing the outbound hard limit is disconnected and its terminal resumed', {
  skip: !canPty,
  timeout: 30_000,
}, async () => {
  const harness = await startGateway({ highWaterBytes: 512, lowWaterBytes: 256, hardLimitBytes: 1024 });
  let client: Client | null = null;
  try {
    client = await connect(harness.port, 'view-slow');
    client.send({ type: 'terminal_create', terminalId: 'slow1', cwd: workDir, cols: 80, rows: 24 });
    await client.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'slow1',
    );
    // Stop reading so frames accumulate in the outbound queue instead of
    // draining into the client's kernel buffer as fast as the PTY produces them.
    const socket = (client.ws as unknown as { _socket?: { pause(): void; resume(): void } })._socket;
    socket?.pause();
    client.send({
      type: 'terminal_input',
      terminalId: 'slow1',
      data: "head -c 2000000 /dev/zero | tr '\\0' y; printf '\\n'\n",
    });
    await delay(1000);
    socket?.resume();
    const closed = await Promise.race([
      client.closed,
      delay(8000).then(() => {
        throw new Error('slow connection was not closed by the outbound hard limit');
      }),
    ]);
    assert.equal(closed.code, 1013);
    assert.match(closed.reason, /slow consumer/);

    const stats = harness.gateway.stats();
    assert.ok(stats.hardDisconnects >= 1);
    assert.equal(stats.manager.paused, 0, 'disconnect must resume the PTY it paused');
    assert.equal(stats.outbound.hardLimitBytes, 1024);
  } finally {
    await client?.close().catch(() => {});
    await harness.close();
  }
});
