import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import type { Request } from 'express';
import type { IpcClient } from '../ipc/client.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-supervised-api-test-'));
const TOKEN = 'unit-svapi-fydat-knovu';
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = TOKEN;
process.env.HERMIT_WEB_PORT = '5298';

test.after(async () => {
  const { flushAudit } = await import('../state/audit.js');
  await flushAudit();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const { ApiBridge } = await import('./supervised-api.js');
const { checkHttpAccess, checkPairAccess, clearAuthSecurityOverlay, setOriginRejectedHandler } = await import(
  '../http/auth.js'
);
const { resetPublicStateForTests } = await import('../state/public-access.js');
const { SupervisorSecurity } = await import('../supervisor/security.js');

test.beforeEach(() => {
  clearAuthSecurityOverlay();
  resetPublicStateForTests();
  setOriginRejectedHandler(null);
});

function fakeClient(sent: unknown[], onMessage?: (message: unknown) => void): IpcClient {
  return {
    onMessage: () => () => undefined,
    onClose: () => () => undefined,
    send: (message: unknown) => {
      sent.push(message);
      onMessage?.(message);
      return true;
    },
    request: () => Promise.resolve(null),
    close: () => undefined,
  } as unknown as IpcClient;
}

function forwardedRequest(extraHeaders: Record<string, string>): Request {
  return {
    socket: {},
    headers: {
      'x-hermit-supervisor-internal': '1',
      'x-hermit-supervisor-peer': '127.0.0.1',
      'x-hermit-supervisor-host': 'localhost:8787',
      authorization: `Bearer ${TOKEN}`,
      ...extraHeaders,
    },
    query: {},
    url: '/api/meta',
    path: '/api/meta',
    method: 'GET',
  } as unknown as Request;
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test('supervised API forwards every origin rejection without blocking the 403', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const bridge = new ApiBridge(fakeClient(sent), 'run/api-test.sock', 4242);
  try {
    const rejected = forwardedRequest({ 'x-hermit-supervisor-origin': 'https://evil.example' });
    const started = performance.now();
    const first = await checkHttpAccess(rejected);
    const elapsed = performance.now() - started;
    assert.equal(first.ok, false);
    assert.equal(first.status, 403);
    assert.ok(elapsed < 500, `origin rejection waited for the Supervisor (${elapsed}ms)`);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], {
      type: 'security.origin_rejected',
      apiBootId: bridge.apiBootId,
      pid: process.pid,
    });

    // Deduplication belongs to the Supervisor's single 5s window; the API must
    // forward each rejection so the Supervisor can judge it against its own clock.
    for (let index = 0; index < 4; index += 1) {
      const again = await checkHttpAccess(rejected);
      assert.equal(again.status, 403);
    }
    assert.equal(sent.length, 5, 'every forwarded rejection reaches the Supervisor');

    const hostRejected = checkPairAccess({
      socket: {},
      headers: {
        'x-hermit-supervisor-internal': '1',
        'x-hermit-supervisor-peer': '100.64.0.13',
        'x-hermit-supervisor-host': 'evil.example',
      },
      query: {},
      url: '/api/pair-code',
      method: 'POST',
    } as unknown as Request);
    assert.equal(hostRejected.status, 403);
    assert.equal(sent.length, 6, 'host rejections forward through the same path');

    bridge.close();
    const afterClose = await checkHttpAccess(rejected);
    assert.equal(afterClose.status, 403);
    assert.equal(sent.length, 6, 'a closed bridge must not forward stale rejections');
  } finally {
    bridge.close();
    setOriginRejectedHandler(null);
  }
});

test('direct and forwarded rejections share the Supervisor 5s window', async () => {
  const refreshes: Array<{ force: boolean; at: number }> = [];
  let now = 1_000_000;
  const originalNow = Date.now;
  Date.now = () => now;
  const sent: Array<Record<string, unknown>> = [];
  const security = new SupervisorSecurity({
    port: 8787,
    log: { logAlways: () => undefined },
    publish: () => undefined,
    refreshAllowedOrigins: async (_port, force) => {
      refreshes.push({ force: force === true, at: now });
      return { installed: true, online: true, origins: [], peers: [] };
    },
  });
  let bridge: InstanceType<typeof ApiBridge> | null = null;
  try {
    await security.start();
    assert.deepEqual(refreshes, [{ force: false, at: now }]);
    // As in production: the API process reports rejections over IPC and the
    // Supervisor handles them by re-probing through notifyOriginRejected().
    bridge = new ApiBridge(
      fakeClient(sent, (message) => {
        if ((message as { type?: string }).type === 'security.origin_rejected') security.notifyOriginRejected();
      }),
      'run/api-test.sock',
      4242,
    );
    const rejected = forwardedRequest({ 'x-hermit-supervisor-origin': 'https://evil.example' });

    // Direct-route rejection at T0 (Supervisor answers /api/health itself).
    now = 1_000_000;
    security.notifyOriginRejected();
    await flush();
    assert.deepEqual(refreshes, [
      { force: false, at: 1_000_000 },
      { force: true, at: 1_000_000 },
    ]);

    // Forwarded rejection at T0+4.9s: sent by the API, dropped by the Supervisor's 5s window.
    now = 1_004_900;
    assert.equal((await checkHttpAccess(rejected)).status, 403);
    await flush();
    assert.equal(sent.length, 1);
    assert.equal(refreshes.length, 2);

    // Forwarded rejection at T0+5.1s: outside the Supervisor window, so it must
    // trigger the forced refresh (the API's own timer must not swallow it).
    now = 1_005_100;
    assert.equal((await checkHttpAccess(rejected)).status, 403);
    await flush();
    assert.equal(sent.length, 2);
    assert.deepEqual(refreshes, [
      { force: false, at: 1_000_000 },
      { force: true, at: 1_000_000 },
      { force: true, at: 1_005_100 },
    ]);

    // Further rejections inside the next 5s window do not re-probe.
    for (let index = 0; index < 4; index += 1) {
      now += 500;
      assert.equal((await checkHttpAccess(rejected)).status, 403);
    }
    await flush();
    assert.equal(sent.length, 6);
    assert.equal(refreshes.length, 3);
  } finally {
    bridge?.close();
    security.stop();
    Date.now = originalNow;
    setOriginRejectedHandler(null);
  }
});
