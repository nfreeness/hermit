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

test.beforeEach(() => {
  clearAuthSecurityOverlay();
  resetPublicStateForTests();
  setOriginRejectedHandler(null);
});

function fakeClient(sent: unknown[]): IpcClient {
  return {
    onMessage: () => () => undefined,
    onClose: () => () => undefined,
    send: (message: unknown) => {
      sent.push(message);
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

test('supervised API forwards a debounced origin rejection without blocking the 403', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const bridge = new ApiBridge(fakeClient(sent), 'run/api-test.sock', 4242);
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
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

    for (let index = 0; index < 4; index += 1) {
      const again = await checkHttpAccess(rejected);
      assert.equal(again.status, 403);
    }
    assert.equal(sent.length, 1, 'rejections inside the 5s window must not repeat');

    now += 5_001;
    const later = await checkHttpAccess(rejected);
    assert.equal(later.status, 403);
    assert.equal(sent.length, 2);

    now += 5_001;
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
    assert.equal(sent.length, 3, 'host rejections forward through the same debounce');

    bridge.close();
    now += 5_001;
    const afterClose = await checkHttpAccess(rejected);
    assert.equal(afterClose.status, 403);
    assert.equal(sent.length, 3, 'a closed bridge must not forward stale rejections');
  } finally {
    Date.now = originalNow;
    bridge.close();
    setOriginRejectedHandler(null);
  }
});
