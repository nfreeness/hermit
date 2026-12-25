import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-request-log-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'request-log-owner-token';
delete process.env.HERMIT_LOG_LEVEL;

const express = (await import('express')).default;
const { attachIdentity, checkHttpAccess } = await import('./auth.js');
const { createRequestLogMiddleware } = await import('./request-log.js');
const { Logger } = await import('../logging/logger.js');

test.after(() => rmSync(stateDir, { recursive: true, force: true }));

type Entry = {
  level: string;
  msg: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
};

function readLines(file: string): Entry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Entry);
}

const createdLoggers: Array<{ flush(): Promise<void> }> = [];

function loggerFor(file: string, level: 'debug' | 'info') {
  return (bindings: Record<string, unknown>) => {
    const log = new Logger({ file, level, scope: 'http' }, bindings);
    createdLoggers.push(log);
    return log;
  };
}

async function flushLoggers(): Promise<void> {
  await Promise.all(createdLoggers.splice(0).map((log) => log.flush()));
}

function gatedApp(file: string, level: 'debug' | 'info' = 'debug') {
  const app = express();
  app.use('/api', createRequestLogMiddleware(loggerFor(file, level)));
  app.use('/api', async (req, res, next) => {
    const access = await checkHttpAccess(req);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error ?? 'unauthorized' });
      return;
    }
    attachIdentity(req, access.identity);
    next();
  });
  app.get('/api/ok', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/api/conflict', (_req, res) => {
    res.status(409).json({ error: '会话忙', code: 'session_busy' });
  });
  app.get('/api/boom', (_req, res) => {
    res.status(500).json({ error: 'boom' });
  });
  app.get('/api/plain-404', (_req, res) => {
    res.status(404).json({ error: 'missing' });
  });
  return app;
}

async function start(app: ReturnType<typeof express>): Promise<{ base: string; close: () => Promise<void> }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const ownerHeaders = {
  authorization: 'Bearer request-log-owner-token',
  'x-hermit-client': 'client_abc-123',
};

test('authenticated failures bind deviceId and validated clientId with a full path', async () => {
  const file = path.join(stateDir, 'authed.jsonl');
  const { base, close } = await start(gatedApp(file));
  try {
    const conflict = await fetch(`${base}/api/conflict?secret=should-not-appear`, { headers: ownerHeaders });
    assert.equal(conflict.status, 409);
    const boom = await fetch(`${base}/api/boom?secret=should-not-appear`, { headers: ownerHeaders });
    assert.equal(boom.status, 500);
    const ok = await fetch(`${base}/api/ok?secret=should-not-appear`, { headers: ownerHeaders });
    assert.equal(ok.status, 200);
    const missing = await fetch(`${base}/api/plain-404?secret=should-not-appear`, { headers: ownerHeaders });
    assert.equal(missing.status, 404);
  } finally {
    await close();
  }
  await flushLoggers();

  const entries = readLines(file);
  const rejected = entries.find((entry) => entry.msg === 'http_rejected');
  assert.ok(rejected);
  assert.equal(rejected.level, 'warn');
  assert.equal(rejected.bindings.module, 'http');
  assert.equal(rejected.bindings.deviceId, 'legacy');
  assert.equal(rejected.bindings.clientId, 'client_abc-123');
  assert.equal(typeof rejected.bindings.requestId, 'string');
  assert.deepEqual(rejected.data, {
    method: 'GET',
    path: '/api/conflict',
    status: 409,
    code: 'session_busy',
    durationMs: rejected.data?.durationMs,
  });
  assert.equal(typeof rejected.data?.durationMs, 'number');
  assert.equal(JSON.stringify(entries).includes('should-not-appear'), false);

  const failed = entries.find((entry) => entry.msg === 'http_error');
  assert.ok(failed);
  assert.equal(failed.level, 'error');
  assert.equal(failed.bindings.deviceId, 'legacy');
  assert.equal(failed.bindings.clientId, 'client_abc-123');
  assert.equal(failed.data?.path, '/api/boom');
  assert.equal(failed.data?.status, 500);

  // A plain 404 without a stable code is not an http_rejected line.
  assert.equal(
    entries.some((entry) => entry.msg === 'http_rejected' && entry.data?.status === 404),
    false,
  );

  const requests = entries.filter((entry) => entry.msg === 'http_request');
  // Response `finish` callbacks can land in either order when authorization is
  // async; the queue preserves write order (covered in line-file tests).
  assert.deepEqual(requests.map((entry) => entry.data?.path).sort(), [
    '/api/boom',
    '/api/conflict',
    '/api/ok',
    '/api/plain-404',
  ]);
  assert.ok(requests.every((entry) => entry.level === 'debug'));
  assert.ok(requests.every((entry) => entry.bindings.deviceId === 'legacy'));
  assert.ok(requests.every((entry) => entry.bindings.clientId === 'client_abc-123'));
});

test('an unauthenticated 401 never binds deviceId or clientId even with the header', async () => {
  const file = path.join(stateDir, 'unauth.jsonl');
  const { base, close } = await start(gatedApp(file));
  try {
    const response = await fetch(`${base}/api/ok`, { headers: { 'x-hermit-client': 'client_abc-123' } });
    assert.equal(response.status, 401);
  } finally {
    await close();
  }
  await flushLoggers();
  const requests = readLines(file).filter((entry) => entry.msg === 'http_request');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.data?.status, 401);
  assert.equal(requests[0]?.data?.path, '/api/ok');
  assert.equal('deviceId' in (requests[0]?.bindings ?? {}), false);
  assert.equal('clientId' in (requests[0]?.bindings ?? {}), false);
});

test('an unauthenticated coded 4xx keeps both identity fields off the rejection line', async () => {
  const file = path.join(stateDir, 'unauth-code.jsonl');
  const app = express();
  app.use('/api', createRequestLogMiddleware(loggerFor(file, 'debug')));
  app.get('/api/unauth', (_req, res) => {
    res.status(401).json({ error: 'unauthorized', code: 'unauthorized' });
  });
  const { base, close } = await start(app);
  try {
    const response = await fetch(`${base}/api/unauth?token=secret-value`, { headers: ownerHeaders });
    assert.equal(response.status, 401);
  } finally {
    await close();
  }
  await flushLoggers();
  const entries = readLines(file);
  const rejected = entries.find((entry) => entry.msg === 'http_rejected');
  assert.ok(rejected);
  assert.equal('deviceId' in rejected.bindings, false);
  assert.equal('clientId' in rejected.bindings, false);
  assert.equal(rejected.data?.path, '/api/unauth');
  assert.equal(JSON.stringify(entries).includes('secret-value'), false);
});

test('a malformed client header is dropped while the authenticated device remains', async () => {
  const file = path.join(stateDir, 'bad-client.jsonl');
  const { base, close } = await start(gatedApp(file));
  try {
    const response = await fetch(`${base}/api/conflict`, {
      headers: { ...ownerHeaders, 'x-hermit-client': 'bad client!' },
    });
    assert.equal(response.status, 409);
  } finally {
    await close();
  }
  await flushLoggers();
  const rejected = readLines(file).find((entry) => entry.msg === 'http_rejected');
  assert.ok(rejected);
  assert.equal(rejected.bindings.deviceId, 'legacy');
  assert.equal('clientId' in rejected.bindings, false);
});

test('http_request is only emitted at debug', async () => {
  const file = path.join(stateDir, 'info.jsonl');
  const { base, close } = await start(gatedApp(file, 'info'));
  try {
    const ok = await fetch(`${base}/api/ok`, { headers: ownerHeaders });
    assert.equal(ok.status, 200);
    const conflict = await fetch(`${base}/api/conflict?secret=no-query`, { headers: ownerHeaders });
    assert.equal(conflict.status, 409);
  } finally {
    await close();
  }
  await flushLoggers();
  const entries = readLines(file);
  assert.equal(
    entries.some((entry) => entry.msg === 'http_request'),
    false,
  );
  const rejected = entries.find((entry) => entry.msg === 'http_rejected');
  assert.ok(rejected);
  assert.equal(rejected.data?.path, '/api/conflict');
  assert.equal(JSON.stringify(entries).includes('no-query'), false);
});
