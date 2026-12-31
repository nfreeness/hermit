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
