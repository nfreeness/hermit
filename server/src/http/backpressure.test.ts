import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import compression from 'compression';
import express from 'express';
import type { Response } from 'express';
import { DrainAbortedError, waitForDrain } from './backpressure.js';

/**
 * Mimics compression@1.8.2: drain listeners added via res.on/once are
 * forwarded to the internal transform stream, while res.off removes from the
 * response object only.
 */
class CompressionLikeResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  compressor = new EventEmitter();
  constructor() {
    super();
    this.compressor.setMaxListeners(0);
  }
  override on(event: string | symbol, listener: (...args: any[]) => void): this {
    if (event === 'drain') {
      this.compressor.on(event, listener);
      return this;
    }
    return super.on(event, listener);
  }
  override once(event: string | symbol, listener: (...args: any[]) => void): this {
    if (event === 'drain') {
      const wrapped = (...args: any[]) => {
        listener(...args);
        // EventEmitter.once removes via this.removeListener, which is not
        // forwarded — leave the listener on the compressor like compression.
        void this;
      };
      this.compressor.on(event, wrapped);
      return this;
    }
    return super.once(event, listener);
  }
  override off(event: string | symbol, listener: (...args: any[]) => void): this {
    if (event === 'drain') return this;
    return super.off(event, listener);
  }
}

test('waitForDrain shares one drain listener across repeated waits and abort/close', async () => {
  const res = new CompressionLikeResponse();
  const waitOne = (signal?: AbortSignal) => {
    const pending = waitForDrain(res as unknown as Response, signal);
    res.compressor.emit('drain');
    return pending;
  };
  for (let index = 0; index < 25; index += 1) await waitOne();
  assert.equal(res.compressor.listenerCount('drain'), 1);

  const abort = new AbortController();
  const aborted = waitForDrain(res as unknown as Response, abort.signal);
  abort.abort();
  await assert.rejects(aborted, (error: unknown) => error instanceof DrainAbortedError);

  const closed = new CompressionLikeResponse();
  const closedWait = waitForDrain(closed as unknown as Response);
  closed.emit('close');
  await assert.rejects(closedWait, (error: unknown) => error instanceof DrainAbortedError);
  await assert.rejects(waitForDrain(closed as unknown as Response), DrainAbortedError);
});

test('a compressed streaming response does not leak drain listeners or warn', async () => {
  const warnings: Error[] = [];
  const onWarning = (warning: Error): void => {
    if (/MaxListenersExceededWarning/.test(String(warning))) warnings.push(warning);
  };
  process.on('warning', onWarning);
  const app = express();
  app.use(compression());
  let backpressureEvents = 0;
  const chunk = Buffer.alloc(64 * 1024, 'a');
  app.get('/stream', async (_req, res) => {
    res.status(200).type('text/plain');
    for (let index = 0; index < 160; index += 1) {
      if (!res.write(chunk)) {
        backpressureEvents += 1;
        await waitForDrain(res);
      }
    }
    res.end();
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const result = await new Promise<{ bytes: number; status: number }>((resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port, path: '/stream', headers: { 'Accept-Encoding': 'br' } },
        (res) => {
          let bytes = 0;
          res.on('data', (data: Buffer) => {
            bytes += data.length;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, bytes }));
        },
      );
      req.on('error', reject);
    });
    assert.equal(result.status, 200);
    assert.ok(result.bytes > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(warnings.length, 0, warnings.map((warning) => warning.message).join('\n'));
    assert.ok(backpressureEvents > 10, `expected >10 backpressure events, got ${backpressureEvents}`);
  } finally {
    process.off('warning', onWarning);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
