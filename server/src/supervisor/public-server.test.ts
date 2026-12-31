import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

const stateDir = fs.mkdtempSync('/tmp/hermit-pub-');
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_TOKEN = 'test-public-server-token';
delete process.env.NODE_TEST_CONTEXT;

const { createPublicRequestHandler } = await import('./public-server.js');
const { SHUTDOWN_HEADER } = await import('../state/instance.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const TOKEN = 'test-public-server-token';

test('public handler answers health with auth/draining header and refuses forwarding when API is unavailable', async () => {
  const counts = { activeRuns: 0, drainableRuns: 0, activeTasks: 0, activeTerminals: 0 };
  let draining = false;
  const logEvents: Array<{ level: string; message: string; data?: Record<string, unknown> }> = [];
  const handler = createPublicRequestHandler({
    runtime: {
      version: '0.2.4',
      buildId: 'build-1',
      runtimeBuildKey: 'release-key',
      pid: 1234,
      pgid: 1234,
      port: 4321,
      host: '127.0.0.1',
      bootId: 'boot-1',
      startedAt: '2026-01-01T00:00:00.000Z',
      owner: 'cli',
      logFile: '',
    },
    log: {
      logAlways(level, message, data) {
        logEvents.push({ level, message, ...(data ? { data } : {}) });
      },
    },
    getCounts: () => counts,
    isDraining: () => draining,
    isApiReady: () => false,
    getApiSocketPath: () => null,
    requestStop: () => assert.fail('requestStop must not be called'),
  });
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const unauthorized = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(unauthorized.status, 401);

    const health = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get(SHUTDOWN_HEADER), null);
    const body = (await health.json()) as Record<string, unknown>;
    assert.equal(body.app, 'hermit');
    assert.equal(body.pid, 1234);
    assert.equal(body.port, 4321);
    assert.equal(body.owner, 'cli');
    assert.equal(body.activeRuns, 0);
    assert.equal(body.drainableRuns, 0);
    assert.equal(body.activeTasks, 0);
    assert.equal(body.activeTerminals, 0);
    assert.equal(body.runtimeBuildKey, 'release-key');

    draining = true;
    const drainingHealth = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(drainingHealth.status, 200);
    assert.equal(drainingHealth.headers.get(SHUTDOWN_HEADER), '1');
    const refused = await fetch(`http://127.0.0.1:${port}/api/meta`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get(SHUTDOWN_HEADER), '1');
    assert.equal(((await refused.json()) as { code?: string }).code, 'server_draining');

    draining = false;
    counts.activeRuns = 1;
    const forwarded = await fetch(`http://127.0.0.1:${port}/api/meta`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(forwarded.status, 503);
    assert.equal(((await forwarded.json()) as { code?: string }).code, 'server_unreachable');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('public stop enforces owner header, busy confirmation, intent whitelist and response shape', async () => {
  const counts = { activeRuns: 0, drainableRuns: 0, activeTasks: 0, activeTerminals: 0 };
  const stops: Array<{ confirmed: boolean; intent?: 'switch' }> = [];
  const logEvents: Array<{ level: string; message: string; data?: Record<string, unknown> }> = [];
  const handler = createPublicRequestHandler({
    runtime: {
      version: '0.2.4',
      buildId: '',
      pid: 777,
      pgid: 777,
      port: 4321,
      host: '127.0.0.1',
      bootId: 'boot-stop',
      startedAt: '2026-01-01T00:00:00.000Z',
      owner: 'cli',
      logFile: '',
    },
    log: {
      logAlways(level, message, data) {
        logEvents.push({ level, message, ...(data ? { data } : {}) });
      },
    },
    getCounts: () => counts,
    isDraining: () => false,
    isApiReady: () => false,
    getApiSocketPath: () => null,
    requestStop: (info) => stops.push(info),
  });
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const stopUrl = `http://127.0.0.1:${port}/api/server/stop`;
  try {
    const noAuth = await fetch(stopUrl, { method: 'POST' });
    assert.equal(noAuth.status, 401);

    const queryToken = await fetch(`${stopUrl}?token=${TOKEN}`, { method: 'POST' });
    assert.equal(queryToken.status, 403);
    assert.equal(((await queryToken.json()) as { code?: string }).code, 'local_owner_required');

    counts.activeRuns = 2;
    counts.activeTasks = 1;
    counts.activeTerminals = 1;
    const busy = await fetch(stopUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(busy.status, 409);
    const busyBody = (await busy.json()) as { code?: string; activeRuns?: number; activeTasks?: number };
    assert.equal(busyBody.code, 'server_busy');
    assert.equal(busyBody.activeRuns, 2);
    assert.equal(busyBody.activeTasks, 1);
    assert.equal(stops.length, 0);

    const confirmed = await fetch(stopUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, intent: 'evil' }),
    });
    assert.equal(confirmed.status, 200);
    const confirmedBody = (await confirmed.json()) as Record<string, unknown>;
    assert.deepEqual(confirmedBody, { ok: true, stopping: true, pid: 777, bootId: 'boot-stop' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(stops, [{ confirmed: true }]);

    counts.activeRuns = 0;
    counts.activeTasks = 0;
    counts.activeTerminals = 0;
    const switchStop = await fetch(stopUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: false, intent: 'switch' }),
    });
    assert.equal(switchStop.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(stops, [{ confirmed: true }, { confirmed: false, intent: 'switch' }]);
    assert.ok(logEvents.some((event) => event.message === 'server_stop_rejected' && event.data?.reason === 'busy'));
    assert.ok(
      logEvents.some(
        (event) =>
          event.message === 'server_stop_requested' &&
          event.data?.reason === 'switch' &&
          event.data?.intent === 'switch',
      ),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('public routes tolerate one trailing slash and HEAD on health while keeping method and auth gates', async () => {
  const counts = { activeRuns: 0, drainableRuns: 0, activeTasks: 0, activeTerminals: 0 };
  const stops: Array<{ confirmed: boolean; intent?: 'switch' }> = [];
  const handler = createPublicRequestHandler({
    runtime: {
      version: '0.2.4',
      buildId: 'build-route',
      pid: 888,
      pgid: 888,
      port: 4321,
      host: '127.0.0.1',
      bootId: 'boot-route',
      startedAt: '2026-01-01T00:00:00.000Z',
      owner: 'cli',
      logFile: '',
    },
    log: { logAlways() {} },
    getCounts: () => counts,
    isDraining: () => false,
    isApiReady: () => false,
    getApiSocketPath: () => null,
    requestStop: (info) => stops.push(info),
  });
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    for (const pathname of ['/api/health/', '/api/health']) {
      const unauthorized = await fetch(`${base}${pathname}`);
      assert.equal(unauthorized.status, 401);

      const head = await fetch(`${base}${pathname}`, {
        method: 'HEAD',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');
      assert.ok(Number(head.headers.get('content-length')) > 0);

      const get = await fetch(`${base}${pathname}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(get.status, 200);
      assert.equal(((await get.json()) as { pid?: number }).pid, 888);
    }

    const doubleSlash = await fetch(`${base}/api/health//`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(doubleSlash.status, 503);
    assert.equal(((await doubleSlash.json()) as { code?: string }).code, 'server_unreachable');

    const getStop = await fetch(`${base}/api/server/stop/`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(getStop.status, 503);
    assert.equal(stops.length, 0);

    const stopNoAuth = await fetch(`${base}/api/server/stop/`, { method: 'POST' });
    assert.equal(stopNoAuth.status, 401);

    const stop = await fetch(`${base}/api/server/stop/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(stop.status, 200);
    assert.deepEqual(await stop.json(), { ok: true, stopping: true, pid: 888, bootId: 'boot-route' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(stops, [{ confirmed: true }]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
