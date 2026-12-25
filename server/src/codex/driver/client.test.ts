import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CodexClient, CodexRequestTimeoutError, CodexRpcError, METHOD_NOT_FOUND } from './client.js';

interface Peer {
  client: CodexClient;
  lines: Record<string, unknown>[];
  send(message: unknown): void;
  end(): void;
}

function peer(
  options: {
    onNotification?: (method: string, params: unknown) => void;
    onRequest?: (method: string, params: unknown) => unknown;
    onExit?: (error: Error) => void;
  } = {},
): Peer {
  // `inbound` is what the runtime writes; `outbound` is what the client writes.
  const inbound = new PassThrough();
  const outbound = new PassThrough();
  const lines: Record<string, unknown>[] = [];
  let buffer = '';
  outbound.on('data', (chunk: Buffer | string) => {
    buffer += String(chunk);
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      lines.push(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  });
  const client = new CodexClient({
    input: inbound,
    output: outbound,
    onNotification: options.onNotification,
    onRequest: options.onRequest,
    onExit: options.onExit,
  });
  return {
    client,
    lines,
    send: (message) => inbound.write(`${JSON.stringify(message)}\n`),
    end: () => inbound.end(),
  };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Request timeout timers are unref'd in production; keep the test loop alive. */
async function keepAlive<T>(promise: Promise<T>): Promise<T> {
  const timer = setInterval(() => {}, 1_000);
  try {
    return await promise;
  } finally {
    clearInterval(timer);
  }
}

test('a request carries an id and resolves with the matching response', async () => {
  const p = peer();
  const answer = p.client.request('thread/start', { cwd: '/tmp/project' });
  await waitFor(() => p.lines.length === 1, 'request');
  const request = p.lines[0]!;
  assert.equal(request.method, 'thread/start');
  assert.deepEqual(request.params, { cwd: '/tmp/project' });
  p.send({ id: request.id, result: { thread: { id: 'thread-1' } } });
  assert.deepEqual(await answer, { thread: { id: 'thread-1' } });
  p.client.dispose();
});

test('an error response rejects with the runtime code', async () => {
  const p = peer();
  const answer = p.client.request('thread/resume', { threadId: 'missing' });
  await waitFor(() => p.lines.length === 1, 'request');
  p.send({ id: p.lines[0]!.id, error: { code: -32001, message: 'thread not found' } });
  await assert.rejects(answer, (error: unknown) => {
    assert.ok(error instanceof CodexRpcError);
    assert.equal(error.code, -32001);
    assert.match(error.message, /thread not found/);
    return true;
  });
  p.client.dispose();
});

test('notifications reach the observer without an id', async () => {
  const seen: string[] = [];
  const p = peer({ onNotification: (method) => seen.push(method) });
  p.send({ method: 'turn/started', params: { threadId: 't', turn: { id: 'turn-1' } } });
  await waitFor(() => seen.length === 1, 'notification');
  assert.deepEqual(seen, ['turn/started']);
  p.client.dispose();
});

test('a server request stays pending until the handler answers', async () => {
  let release: ((value: unknown) => void) | null = null;
  const p = peer({
    onRequest: (method) =>
      method === 'item/commandExecution/requestApproval'
        ? new Promise((resolve) => {
            release = resolve;
          })
        : (() => {
            throw new CodexRpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
          })(),
  });
  p.send({ id: 9, method: 'item/commandExecution/requestApproval', params: { itemId: 'i1', command: 'ls' } });
  await waitFor(() => release !== null, 'handler');
  assert.equal(p.lines.length, 0);
  release!({ decision: 'accept' });
  await waitFor(() => p.lines.length === 1, 'response');
  assert.deepEqual(p.lines[0], { id: 9, result: { decision: 'accept' } });
  p.client.dispose();
});

test('an unknown server request is refused instead of left hanging', async () => {
  const p = peer({
    onRequest: () => {
      throw new CodexRpcError(METHOD_NOT_FOUND, 'Method not found: nope');
    },
  });
  p.send({ id: 'abc', method: 'nope', params: {} });
  await waitFor(() => p.lines.length === 1, 'error response');
  const response = p.lines[0] as { id: unknown; error?: { code?: number; message?: string } };
  assert.equal(response.id, 'abc');
  assert.equal(response.error?.code, METHOD_NOT_FOUND);
  p.client.dispose();
});

test('a request without a response times out with a distinguishable error type', async () => {
  const p = peer();
  await keepAlive(
    assert.rejects(p.client.request('never/answers', {}, 10), (error: unknown) => {
      assert.ok(error instanceof CodexRequestTimeoutError);
      assert.equal(error instanceof CodexRpcError, false, 'a timeout is not a runtime rejection');
      assert.equal(error.method, 'never/answers');
      assert.equal(error.timeoutMs, 10);
      assert.match(error.message, /^codex never\/answers timed out after 10ms$/);
      return true;
    }),
  );
  p.client.dispose();
});

test('closing the transport rejects pending work and reports the exit once', async () => {
  const exits: Error[] = [];
  const p = peer({ onExit: (error) => exits.push(error) });
  const pending = p.client.request('thread/start', {});
  await waitFor(() => p.lines.length === 1, 'request');
  p.end();
  await keepAlive(assert.rejects(pending, /closed/));
  await waitFor(() => exits.length === 1, 'exit');
  p.client.dispose();
  p.client.dispose();
  assert.equal(exits.length, 1);
  await assert.rejects(p.client.request('thread/start', {}), /closed/);
});
