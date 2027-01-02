import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import test from 'node:test';
import { FrameDecoder, IPC_MAX_FRAME_BYTES, encodeFrame, type IpcRequest, type IpcResponse } from './protocol.js';

test('encodeFrame prefixes UTF-8 JSON with a 4-byte big-endian length', () => {
  const request: IpcRequest = { type: 'request', id: 'r1', method: 'ping', params: { 中文: '值' } };
  const response: IpcResponse = { type: 'response', id: 'r1', ok: true };
  assert.equal(response.ok, true);
  const frame = encodeFrame(request);
  const length = frame.readUInt32BE(0);
  assert.equal(length, frame.length - 4);
  assert.deepEqual(JSON.parse(frame.subarray(4).toString('utf8')), {
    type: 'request',
    id: 'r1',
    method: 'ping',
    params: { 中文: '值' },
  });
  assert.throws(
    () => encodeFrame(undefined),
    (error: NodeJS.ErrnoException) => error.code === 'ipc_frame_invalid',
  );
  assert.throws(
    () => encodeFrame('x'.repeat(IPC_MAX_FRAME_BYTES + 1)),
    (error: NodeJS.ErrnoException) => error.code === 'ipc_frame_too_large',
  );
});

test('FrameDecoder reassembles split chunks and multiple frames in one chunk', () => {
  const decoder = new FrameDecoder();
  const first = encodeFrame({ type: 'response', id: 'a', ok: true, result: 1 });
  const second = encodeFrame({ type: 'response', id: 'b', ok: false, error: { code: 'x' } });
  const all = Buffer.concat([first, second]);
  const outputs: unknown[] = [];
  for (let index = 0; index < all.length; index += 1) {
    outputs.push(...decoder.push(all.subarray(index, index + 1)));
  }
  assert.deepEqual(outputs, [
    { type: 'response', id: 'a', ok: true, result: 1 },
    { type: 'response', id: 'b', ok: false, error: { code: 'x' } },
  ]);
  assert.deepEqual(decoder.push(Buffer.concat([first, second])), [
    { type: 'response', id: 'a', ok: true, result: 1 },
    { type: 'response', id: 'b', ok: false, error: { code: 'x' } },
  ]);
});

test('FrameDecoder rejects zero, oversized and non-JSON frames', () => {
  const zero = Buffer.alloc(4);
  assert.throws(
    () => new FrameDecoder().push(zero),
    (error: NodeJS.ErrnoException) => error.code === 'ipc_frame_too_large',
  );
  const huge = Buffer.alloc(8);
  huge.writeUInt32BE(IPC_MAX_FRAME_BYTES + 1, 0);
  assert.throws(
    () => new FrameDecoder().push(huge),
    (error: NodeJS.ErrnoException) => error.code === 'ipc_frame_too_large',
  );
  const bad = encodeFrame({ ok: true });
  const invalid = Buffer.from(bad);
  invalid[4] = 0x7b;
  invalid[5] = 0x7b;
  assert.throws(
    () => new FrameDecoder().push(invalid),
    (error: NodeJS.ErrnoException) => error.code === 'ipc_frame_invalid',
  );
});

test('IpcConnection bounds queued outbound bytes and closes on overflow', async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen('/tmp/hipc-proto-' + process.pid + '.sock', resolve));
  const address = '/tmp/hipc-proto-' + process.pid + '.sock';
  const client = net.connect(address);
  await new Promise<void>((resolve, reject) => {
    client.once('connect', () => resolve());
    client.once('error', reject);
    server.once('connection', () => resolve());
  });
  client.pause();
  const { IpcConnection } = await import('./protocol.js');
  const connection = new IpcConnection(client, { maxOutboundBytes: 120 });
  try {
    let closed = false;
    connection.onClose(() => {
      closed = true;
    });
    const big = 'x'.repeat(1024);
    let accepted = true;
    for (let index = 0; index < 500; index += 1) {
      connection.send({ type: 'request', id: String(index), method: big });
      if (connection.isClosed) {
        accepted = false;
        break;
      }
    }
    assert.equal(accepted, false);
    assert.equal(connection.isClosed, true);
    assert.equal(closed, true);
    assert.equal(connection.send({ type: 'request', id: 'late', method: 'x' }), false);
  } finally {
    connection.destroy();
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(address, { force: true });
  }
});

test('IpcConnection does not enqueue a frame whose write already buffered on backpressure', async () => {
  class FakeSocket extends EventEmitter {
    destroyed = false;
    writes: Buffer[] = [];
    private results: boolean[] = [false, true];
    write(chunk: Buffer): boolean {
      this.writes.push(Buffer.from(chunk));
      return this.results.shift() ?? true;
    }
    end(): void {
      this.destroyed = true;
    }
    destroy(): void {
      this.destroyed = true;
    }
  }
  const socket = new FakeSocket();
  const { IpcConnection } = await import('./protocol.js');
  const connection = new IpcConnection(socket as unknown as net.Socket);
  assert.equal(connection.send({ type: 'request', id: 'one', method: 'a' }), false);
  assert.equal(connection.send({ type: 'request', id: 'two', method: 'b' }), false);
  assert.equal(socket.writes.length, 1);
  socket.emit('drain');
  assert.equal(socket.writes.length, 2);
  const decoder = new FrameDecoder();
  const messages = socket.writes.flatMap((frame) => decoder.push(frame));
  assert.deepEqual(messages, [
    { type: 'request', id: 'one', method: 'a' },
    { type: 'request', id: 'two', method: 'b' },
  ]);
  socket.emit('drain');
  assert.equal(socket.writes.length, 2);
});

test('binary stream frames coexist with legacy JSON frames and round-trip through pull/push', async () => {
  const { IPC_BINARY_FRAME_FLAG, encodeBinaryFrame, isIpcBinaryFrame } = await import('./protocol.js');
  const jsonFrame = encodeFrame({ type: 'request', id: 'r1', method: 'terminal.input' });
  const binaryFrame = encodeBinaryFrame({
    streamId: 'term-1',
    seq: 7,
    meta: { kind: 'terminal_output' },
    payload: Buffer.from([0, 1, 2, 255, 10]),
  });
  assert.equal((binaryFrame.readUInt32BE(0) & IPC_BINARY_FRAME_FLAG) >>> 0, IPC_BINARY_FRAME_FLAG >>> 0);
  assert.equal(binaryFrame.readUInt32BE(0) & 0x7fffffff, binaryFrame.length - 4);
  // JSON wire bytes are unchanged (plain 4-byte length + JSON).
  assert.equal(jsonFrame[0], 0);
  assert.equal(jsonFrame[1], 0);

  const all = Buffer.concat([jsonFrame, binaryFrame, jsonFrame]);
  const decoder = new FrameDecoder();
  const frames = [];
  for (let index = 0; index < all.length; index += 1) {
    frames.push(...decoder.pull(all.subarray(index, index + 1)));
  }
  assert.equal(frames.length, 3);
  assert.deepEqual(frames[0], {
    frameKind: 'json',
    message: { type: 'request', id: 'r1', method: 'terminal.input' },
  });
  assert.equal(frames[1]?.frameKind, 'binary');
  if (frames[1]?.frameKind === 'binary') {
    assert.equal(frames[1].streamId, 'term-1');
    assert.equal(frames[1].seq, 7);
    assert.deepEqual(frames[1].meta, { kind: 'terminal_output' });
    assert.deepEqual([...frames[1].payload], [0, 1, 2, 255, 10]);
    assert.equal(isIpcBinaryFrame(frames[1]), true);
  }
  assert.deepEqual(frames[2], {
    frameKind: 'json',
    message: { type: 'request', id: 'r1', method: 'terminal.input' },
  });

  // push() stays backward compatible: raw JSON messages and tagged binary frames.
  const pushed = new FrameDecoder().push(Buffer.concat([jsonFrame, binaryFrame]));
  assert.deepEqual(pushed[0], { type: 'request', id: 'r1', method: 'terminal.input' });
  assert.equal(isIpcBinaryFrame(pushed[1]), true);
});

test('binary frame encoding/decoding rejects malformed headers and oversized payloads', async () => {
  const { encodeBinaryFrame } = await import('./protocol.js');
  const invalid = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ipc_frame_invalid';
  const tooLarge = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ipc_frame_too_large';
  assert.throws(() => encodeBinaryFrame({ streamId: '', seq: 1, payload: Buffer.alloc(0) }), invalid);
  assert.throws(() => encodeBinaryFrame({ streamId: 's'.repeat(129), seq: 1, payload: Buffer.alloc(0) }), invalid);
  assert.throws(() => encodeBinaryFrame({ streamId: 's', seq: -1, payload: Buffer.alloc(0) }), invalid);
  assert.throws(() => encodeBinaryFrame({ streamId: 's', seq: 1.5, payload: Buffer.alloc(0) }), invalid);
  assert.throws(
    () => encodeBinaryFrame({ streamId: 's', seq: 1, payload: Buffer.alloc(IPC_MAX_FRAME_BYTES) }),
    tooLarge,
  );
  // Build malformed wire frames by hand.
  const badHeader = Buffer.alloc(4 + 8);
  badHeader.writeUInt32BE((0x80000000 | 8) >>> 0, 0);
  badHeader.writeUInt32BE(4, 4);
  badHeader.write('{oops', 8);
  assert.throws(() => new FrameDecoder().push(badHeader), invalid);
  const badHeaderLen = Buffer.alloc(4 + 4);
  badHeaderLen.writeUInt32BE((0x80000000 | 4) >>> 0, 0);
  badHeaderLen.writeUInt32BE(99, 4);
  assert.throws(() => new FrameDecoder().push(badHeaderLen), invalid);
  const missingHeaderFields = Buffer.alloc(4 + 4 + 2);
  missingHeaderFields.writeUInt32BE((0x80000000 | 6) >>> 0, 0);
  missingHeaderFields.writeUInt32BE(2, 4);
  missingHeaderFields.write('{}', 8);
  assert.throws(() => new FrameDecoder().push(missingHeaderFields), invalid);
  const emptyPayload = encodeBinaryFrame({ streamId: 's', seq: 0, payload: Buffer.alloc(0) });
  const decoded = new FrameDecoder().pull(emptyPayload);
  assert.equal(decoded[0]?.frameKind, 'binary');
  if (decoded[0]?.frameKind === 'binary') {
    assert.equal(decoded[0].payload.length, 0);
    assert.deepEqual(decoded[0].meta, {});
  }
});

test('IpcConnection delivers binary stream frames alongside JSON to the same handler', async () => {
  const address = `/tmp/hipc-bin-${process.pid}-${Date.now()}.sock`;
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(address, resolve));
  const accepted = new Promise<net.Socket>((resolve) => server.once('connection', resolve));
  const client = net.connect(address);
  await new Promise<void>((resolve, reject) => {
    client.once('connect', () => resolve());
    client.once('error', reject);
  });
  const serverSocket = await accepted;
  const { IpcConnection, isIpcBinaryFrame } = await import('./protocol.js');
  const sender = new IpcConnection(client);
  const receiver = new IpcConnection(serverSocket);
  const received: unknown[] = [];
  receiver.onMessage((message) => received.push(message));
  try {
    assert.equal(sender.send({ type: 'request', id: 'a', method: 'ping' }), true);
    assert.equal(
      sender.sendBinary({ streamId: 'term-1', seq: 1, meta: { kind: 'output' }, payload: Buffer.from('hello') }),
      true,
    );
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      const check = (): void => {
        if (received.length >= 2) {
          clearTimeout(timer);
          resolve();
        } else {
          setTimeout(check, 5);
        }
      };
      check();
    });
  } finally {
    sender.destroy();
    receiver.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(address, { force: true });
  }
  assert.deepEqual(received[0], { type: 'request', id: 'a', method: 'ping' });
  assert.equal(isIpcBinaryFrame(received[1]), true);
  if (isIpcBinaryFrame(received[1])) {
    assert.equal(received[1].streamId, 'term-1');
    assert.equal(received[1].payload.toString('utf8'), 'hello');
  }
});
