import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { TermClientMsg, TermServerMsg } from '@hermit/protocol';

/**
 * Owner isolation over a real socket.
 *
 * The manager tests cover who may touch a PTY; these cover what a window can
 * *see*: a window's list, its events, and its reconnect grace. Every case runs
 * against a real HTTP server so the `view` query parameter travels the same
 * path as in production.
 */

process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-gateway-'));
process.env.HERMIT_TOKEN = 'terminal-test-token';
process.env.SHELL = '/bin/sh';

const { TerminalGateway } = await import('./gateway.js');
const { attachIdentity } = await import('../http/auth.js');

const workDir = mkdtempSync(path.join(tmpdir(), 'hermit-gateway-cwd-'));
const canPty = process.platform === 'darwin' || process.platform === 'linux';
/** Long enough for a reconnect on a loaded machine, short enough for a test. */
const GRACE_MS = 1_500;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Client {
  ws: WebSocket;
  messages: TermServerMsg[];
  /** How far sequential waits have consumed; repeated error waits must see
   *  the next error, not the one before it. */
  cursor: number;
  send: (message: TermClientMsg) => void;
  waitFor: <T extends TermServerMsg>(
    predicate: (message: TermServerMsg) => message is T,
    timeoutMs?: number,
  ) => Promise<T>;
  waitForAny: (predicate: (message: TermServerMsg) => boolean, timeoutMs?: number) => Promise<TermServerMsg>;
  close: () => Promise<void>;
}

async function waitForMessage(
  client: Client,
  predicate: (message: TermServerMsg) => boolean,
  timeoutMs: number,
): Promise<TermServerMsg> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let index = client.cursor; index < client.messages.length; index += 1) {
      const message = client.messages[index];
      if (!predicate(message)) continue;
      client.cursor = index + 1;
      return message;
    }
    await delay(20);
  }
  throw new Error(`timed out waiting for a message; got ${JSON.stringify(client.messages.slice(-8))}`);
}

let gateway: InstanceType<typeof TerminalGateway>;
let server: Server;
let port = 0;
const clients = new Set<Client>();

function connect(view: string | null, device: string | null = null): Promise<Client> {
  const query = new URLSearchParams();
  if (view) query.set('view', view);
  if (device) query.set('device', device);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/term?${query.toString()}`);
  const client: Client = {
    ws,
    messages: [],
    cursor: 0,
    send: (message) => ws.send(JSON.stringify(message)),
    waitFor: <T extends TermServerMsg>(predicate: (message: TermServerMsg) => message is T, timeoutMs = 6000) =>
      waitForMessage(client, predicate, timeoutMs) as Promise<T>,
    waitForAny: (predicate, timeoutMs = 6000) => waitForMessage(client, predicate, timeoutMs),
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
      client.messages.push(JSON.parse(raw.toString()) as TermServerMsg);
    } catch {
      /* ignore */
    }
  });
  clients.add(client);
  return new Promise((resolve, reject) => {
    ws.once('open', () => {
      // A later socket error is expected when a test revokes its device; an
      // unhandled 'error' event would take the whole test process down.
      ws.on('error', () => {});
      resolve(client);
    });
    ws.once('error', reject);
  });
}

function helloOf(client: Client): Promise<Extract<TermServerMsg, { type: 'hello' }>> {
  return client.waitFor((message): message is Extract<TermServerMsg, { type: 'hello' }> => message.type === 'hello');
}

function listOf(client: Client): Promise<Extract<TermServerMsg, { type: 'terminal_list' }>> {
  return client.waitFor(
    (message): message is Extract<TermServerMsg, { type: 'terminal_list' }> => message.type === 'terminal_list',
  );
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

async function waitForText(client: Client, terminalId: string, pattern: RegExp, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pattern.test(dataText(client, terminalId))) return;
    await delay(30);
  }
  throw new Error(`terminal ${terminalId} never printed ${pattern}: ${dataText(client, terminalId)}`);
}

function errorOf(client: Client, requestId: string): Promise<Extract<TermServerMsg, { type: 'error' }>> {
  return client.waitFor(
    (message): message is Extract<TermServerMsg, { type: 'error' }> =>
      message.type === 'error' && message.requestId === requestId,
  );
}

test.before(async () => {
  gateway = new TerminalGateway({ ownerGraceMs: GRACE_MS });
  server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const device = url.searchParams.get('device');
    if (device) attachIdentity(req, { deviceId: device, legacy: false });
    gateway.handleUpgrade(req, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

test.after(async () => {
  for (const client of clients) await client.close().catch(() => {});
  await gateway.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(process.env.HERMIT_STATE_DIR!, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

test('a window only sees and reaches its own terminals', { skip: !canPty, timeout: 25_000 }, async () => {
  const a = await connect('view-a');
  const b = await connect('view-b');
  try {
    assert.deepEqual((await helloOf(a)).terminals, []);
    assert.deepEqual((await helloOf(b)).terminals, []);

    a.send({ type: 'terminal_create', terminalId: 'a1', cwd: workDir, cols: 80, rows: 24 });
    await a.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'a1',
    );

    a.send({ type: 'terminal_list' });
    assert.deepEqual(
      (await listOf(a)).terminals.map((info) => info.terminalId),
      ['a1'],
    );
    b.send({ type: 'terminal_list' });
    assert.deepEqual((await listOf(b)).terminals, []);

    // Every control verb on another window's id is refused, and none of them
    // creates or attaches anything on the caller's side.
    const attempts: TermClientMsg[] = [
      { type: 'terminal_create', terminalId: 'a1', cwd: workDir, cols: 80, rows: 24 },
      { type: 'terminal_attach', terminalId: 'a1' },
      { type: 'terminal_input', terminalId: 'a1', data: 'echo NOPE\n' },
      { type: 'terminal_terminate', terminalId: 'a1' },
      { type: 'terminal_restart', terminalId: 'a1', cols: 80, rows: 24 },
    ];
    for (const attempt of attempts) {
      b.send(attempt);
      const error = await errorOf(b, 'a1');
      assert.match(error.message, /不存在或无权访问|请先连接终端/);
      assert.ok(
        error.code === 'terminal_forbidden' ||
          error.code === 'terminal_missing' ||
          error.code === 'terminal_not_attached',
        `unexpected code for ${attempt.type}: ${String(error.code)}`,
      );
    }

    // A resize from a socket that never attached is a stale view report, not
    // a command: it must neither run nor answer. Answering it turned every
    // stale view report into a user-facing error on conversation switches.
    const resizedAt = b.cursor;
    b.send({ type: 'terminal_resize', terminalId: 'a1', cols: 120, rows: 40 });
    await delay(200);
    assert.equal(
      b.messages.slice(resizedAt).some((message) => message.type === 'error'),
      false,
      'a stale resize must stay silent',
    );
    await delay(200);
    assert.equal(
      b.messages.some(
        (message) =>
          message.type === 'terminal_created' ||
          message.type === 'terminal_attached' ||
          message.type === 'terminal_data' ||
          message.type === 'terminal_exit' ||
          message.type === 'terminal_removed',
      ),
      false,
      'another window must not receive terminal events',
    );

    // A's shell is untouched by the attempts.
    a.send({ type: 'terminal_input', terminalId: 'a1', data: 'echo OWN$((4+4))\n' });
    await waitForText(a, 'a1', /OWN8/);
    a.send({ type: 'terminal_list' });
    const remaining = await listOf(a);
    assert.deepEqual(
      remaining.terminals.map((info) => info.terminalId),
      ['a1'],
    );
    // The refused resize did not reach the PTY either.
    assert.equal(remaining.terminals[0]?.cols, 80);
    assert.equal(remaining.terminals[0]?.rows, 24);
  } finally {
    await a.close();
    await b.close();
  }
});

test('exit and removal events reach only the owner', { skip: !canPty, timeout: 25_000 }, async () => {
  const a = await connect('view-exit-a');
  const b = await connect('view-exit-b');
  try {
    await helloOf(a);
    await helloOf(b);
    a.send({ type: 'terminal_create', terminalId: 'x1', cwd: workDir, cols: 80, rows: 24 });
    await a.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'x1',
    );

    a.send({ type: 'terminal_input', terminalId: 'x1', data: 'exit\n' });
    await a.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_exit' }> =>
        message.type === 'terminal_exit' && message.terminalId === 'x1',
    );

    a.send({ type: 'terminal_terminate', terminalId: 'x1' });
    await a.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_removed' }> =>
        message.type === 'terminal_removed' && message.terminalId === 'x1',
    );

    await delay(200);
    assert.equal(
      b.messages.some((message) => message.type === 'terminal_exit' || message.type === 'terminal_removed'),
      false,
    );
  } finally {
    await a.close();
    await b.close();
  }
});

test('terminating an unknown terminal is idempotent', { skip: !canPty, timeout: 15_000 }, async () => {
  const a = await connect('view-idem');
  try {
    await helloOf(a);
    a.send({ type: 'terminal_terminate', terminalId: 'never-existed' });
    a.send({ type: 'terminal_detach', terminalId: 'never-existed' });
    await delay(250);
    assert.equal(
      a.messages.some((message) => message.type === 'error'),
      false,
    );
  } finally {
    await a.close();
  }
});

test('a refresh reconnects inside the grace period and keeps its shell', {
  skip: !canPty,
  timeout: 25_000,
}, async () => {
  const first = await connect('view-refresh');
  await helloOf(first);
  first.send({ type: 'terminal_create', terminalId: 'r1', cwd: workDir, cols: 80, rows: 24 });
  await first.waitFor(
    (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
      message.type === 'terminal_attached' && message.terminal.terminalId === 'r1',
  );
  first.send({ type: 'terminal_input', terminalId: 'r1', data: 'echo KEEP$((2+2))\n' });
  await waitForText(first, 'r1', /KEEP4/);
  await first.close();

  await delay(150);
  const again = await connect('view-refresh');
  try {
    assert.deepEqual(
      (await helloOf(again)).terminals.map((info) => info.terminalId),
      ['r1'],
    );
    again.send({ type: 'terminal_attach', terminalId: 'r1' });
    const attached = await again.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'r1',
    );
    assert.match(attached.data, /KEEP4/, 'the scrollback must survive the reconnect');
    again.send({ type: 'terminal_input', terminalId: 'r1', data: 'echo BACK$((5+5))\n' });
    await waitForText(again, 'r1', /BACK10/);
  } finally {
    await again.close();
  }
});

test('the grace expiry terminates the window’s shells', { skip: !canPty, timeout: 25_000 }, async () => {
  const first = await connect('view-expire');
  await helloOf(first);
  first.send({ type: 'terminal_create', terminalId: 'e1', cwd: workDir, cols: 80, rows: 24 });
  await first.waitFor(
    (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
      message.type === 'terminal_attached' && message.terminal.terminalId === 'e1',
  );
  await first.close();
  await delay(GRACE_MS + 500);

  const again = await connect('view-expire');
  try {
    assert.deepEqual((await helloOf(again)).terminals, []);
  } finally {
    await again.close();
  }
});

test('two sockets of one window share it, and one leaving keeps it alive', {
  skip: !canPty,
  timeout: 25_000,
}, async () => {
  const one = await connect('view-copy');
  const two = await connect('view-copy');
  try {
    await helloOf(one);
    await helloOf(two);
    one.send({ type: 'terminal_create', terminalId: 'c1', cwd: workDir, cols: 80, rows: 24 });
    await one.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'c1',
    );
    // The other socket of the same window sees the new terminal too.
    await two.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_created' }> =>
        message.type === 'terminal_created' && message.terminal.terminalId === 'c1',
    );
    two.send({ type: 'terminal_attach', terminalId: 'c1' });
    await two.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'c1',
    );

    await two.close();
    await delay(GRACE_MS + 300);
    one.send({ type: 'terminal_list' });
    assert.deepEqual(
      (await listOf(one)).terminals.map((info) => info.terminalId),
      ['c1'],
    );
  } finally {
    await one.close();
  }
});

test('a client without a view still works but cannot reclaim after reconnecting', {
  skip: !canPty,
  timeout: 25_000,
}, async () => {
  const first = await connect(null);
  await helloOf(first);
  first.send({ type: 'terminal_create', terminalId: 'l1', cwd: workDir, cols: 80, rows: 24 });
  await first.waitFor(
    (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
      message.type === 'terminal_attached' && message.terminal.terminalId === 'l1',
  );
  await first.close();

  const again = await connect(null);
  try {
    assert.deepEqual((await helloOf(again)).terminals, []);
  } finally {
    await again.close();
  }
});

test('revoking a device kills its shells and leaves another device alone', {
  skip: !canPty,
  timeout: 25_000,
}, async () => {
  const a = await connect('view-revoke-a', 'dev-a');
  const b = await connect('view-revoke-b', 'dev-b');
  try {
    await helloOf(a);
    await helloOf(b);
    a.send({ type: 'terminal_create', terminalId: 'ra', cwd: workDir, cols: 80, rows: 24 });
    await a.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'ra',
    );
    b.send({ type: 'terminal_create', terminalId: 'rb', cwd: workDir, cols: 80, rows: 24 });
    await b.waitFor(
      (message): message is Extract<TermServerMsg, { type: 'terminal_attached' }> =>
        message.type === 'terminal_attached' && message.terminal.terminalId === 'rb',
    );

    const result = gateway.disconnectDevice('dev-a');
    assert.deepEqual(result, { closed: 1, terminals: 1 });

    await new Promise<void>((resolve) => {
      if (a.ws.readyState === WebSocket.CLOSED) resolve();
      else a.ws.once('close', () => resolve());
    });

    b.send({ type: 'terminal_list' });
    assert.deepEqual(
      (await listOf(b)).terminals.map((info) => info.terminalId),
      ['rb'],
    );
    b.send({ type: 'terminal_input', terminalId: 'rb', data: 'echo ALIVE$((6+6))\n' });
    await waitForText(b, 'rb', /ALIVE12/);
  } finally {
    await a.close();
    await b.close();
  }
});
