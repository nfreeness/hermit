import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-instance-'));
process.env.HERMIT_TOKEN = 'instance-test-token';

const { SHUTDOWN_HEADER, probeInstance } = await import('./instance.js');

async function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('a healthy Hermit answers as hermit', async () => {
  const instance = await serve((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ app: 'hermit' }));
  });
  try {
    assert.equal(await probeInstance(instance.port, 500), 'hermit');
  } finally {
    await instance.close();
  }
});

test('a draining Hermit is not mistaken for a stranger on the port', async () => {
  const instance = await serve((_req, res) => {
    res.setHeader(SHUTDOWN_HEADER, '1');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ app: 'hermit' }));
  });
  try {
    assert.equal(
      await probeInstance(instance.port, 500),
      'shuttingDown',
      'knowing it is Hermit is what stops the caller from sweeping its children',
    );
  } finally {
    await instance.close();
  }
});

test('a non-Hermit response without the header is foreign', async () => {
  const instance = await serve((_req, res) => {
    res.statusCode = 503;
    res.end('busy');
  });
  try {
    assert.equal(await probeInstance(instance.port, 500), 'foreign');
  } finally {
    await instance.close();
  }
});

test('a token rejection still counts as a live Hermit', async () => {
  const instance = await serve((_req, res) => {
    res.statusCode = 401;
    res.end('unauthorized');
  });
  try {
    assert.equal(await probeInstance(instance.port, 500), 'unauthorized');
  } finally {
    await instance.close();
  }
});

test.after(() => {
  rmSync(process.env.HERMIT_STATE_DIR!, { recursive: true, force: true });
});
