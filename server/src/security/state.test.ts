import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Request } from 'express';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-security-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
const TEST_TOKEN = 'unit-test-owner-token';
process.env.HERMIT_TOKEN = TEST_TOKEN;
process.env.HERMIT_WEB_PORT = '5298';

test.after(async () => {
  const { flushAudit } = await import('../state/audit.js');
  await flushAudit();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const {
  applyAuthSecurityOverlay,
  checkHttpAccess,
  checkPairAccess,
  clearAuthSecurityOverlay,
  requestSource,
  setDynamicOrigins,
} = await import('../http/auth.js');
const { applyPublicState, resetPublicStateForTests, snapshotPublicAccess } = await import('../state/public-access.js');
const { applySecurityStateSnapshot, buildSecurityStateSnapshot, isSecurityStateSnapshot } = await import('./state.js');
const { SupervisorSecurity, waitForInitialSecurityRefresh } = await import('../supervisor/security.js');

test.beforeEach(() => {
  clearAuthSecurityOverlay();
  resetPublicStateForTests();
  setDynamicOrigins([]);
});

function unixRequest(headers: Record<string, string>): Request {
  return {
    socket: {},
    headers,
    query: {},
    url: '/api/pair-code',
    method: 'POST',
  } as unknown as Request;
}

test('Unix-socket requests without Supervisor metadata fail closed', async () => {
  const req = unixRequest({ host: '127.0.0.1:8787', authorization: `Bearer ${TEST_TOKEN}` });
  assert.deepEqual(requestSource(req), { internal: true });
  const pair = checkPairAccess(req);
  assert.equal(pair.ok, false);
  assert.equal(pair.status, 403);
  const api = await checkHttpAccess(req);
  assert.equal(api.ok, false);
  assert.equal(api.status, 403);
});

test('Supervisor metadata is the only trusted source for internal requests', async () => {
  const remote = unixRequest({
    'x-hermit-supervisor-internal': '1',
    'x-hermit-supervisor-peer': '203.0.113.20',
    'x-hermit-supervisor-host': '127.0.0.1:8787',
    'x-hermit-supervisor-origin': 'http://127.0.0.1:8787',
    'x-hermit-supervisor-xff': '127.0.0.1',
    'x-hermit-supervisor-connection-id': 'conn1',
    'x-hermit-supervisor-public-entry': '1',
    authorization: `Bearer ${TEST_TOKEN}`,
  });
  const source = requestSource(remote);
  assert.equal(source.internal, true);
  assert.equal(source.peer, '203.0.113.20');
  assert.equal(source.connectionId, 'conn1');
  assert.equal(source.publicEntry, true);
  // Source allow-list rejects the LAN peer even though Host/Origin look local.
  const pair = checkPairAccess(remote);
  assert.equal(pair.ok, false);
  assert.equal(pair.status, 403);
});

test('before the first snapshot tailnet/LAN owner requests fail closed and recover after it lands', async () => {
  applyAuthSecurityOverlay({
    dynamicOrigins: [],
    configuredOrigins: [],
    allowedHostnames: ['localhost', '127.0.0.1', '::1'],
    allowedPorts: ['8787'],
    ownAddresses: ['127.0.0.1', '::1'],
  });
  const tailnetOwner = unixRequest({
    'x-hermit-supervisor-internal': '1',
    'x-hermit-supervisor-peer': '100.64.0.9',
    'x-hermit-supervisor-host': '100.64.0.9:8787',
    'x-hermit-supervisor-origin': 'http://100.64.0.9:8787',
    authorization: `Bearer ${TEST_TOKEN}`,
  });
  const before = await checkHttpAccess(tailnetOwner);
  assert.equal(before.ok, false);
  assert.equal(before.status, 403);

  const snapshot = buildSecurityStateSnapshot(1);
  snapshot.publicAccess = {
    funnelOrigins: [],
    publicOrigins: [],
    publicHosts: [],
    secretRequired: false,
    probeOk: true,
  };
  snapshot.auth = {
    dynamicOrigins: ['http://100.64.0.9:8787', 'https://node.example'],
    configuredOrigins: [],
    allowedHostnames: ['localhost', '127.0.0.1', '::1', '100.64.0.9', 'node.example'],
    allowedPorts: ['8787', '443', '5298'],
    ownAddresses: ['127.0.0.1', '::1', '100.64.0.9'],
  };
  applySecurityStateSnapshot(snapshot);
  const afterTailnet = await checkHttpAccess(tailnetOwner);
  assert.equal(afterTailnet.ok, true);
  assert.equal(afterTailnet.status, 200);

  const magicDnsOwner = unixRequest({
    'x-hermit-supervisor-internal': '1',
    'x-hermit-supervisor-peer': '100.64.0.9',
    'x-hermit-supervisor-host': 'node.example',
    'x-hermit-supervisor-origin': 'https://node.example',
    authorization: `Bearer ${TEST_TOKEN}`,
  });
  const afterMagicDns = await checkHttpAccess(magicDnsOwner);
  assert.equal(afterMagicDns.ok, true);
  assert.equal(afterMagicDns.status, 200);
});

test('applied security snapshots drive public mode, origins and local-address checks', async () => {
  applyAuthSecurityOverlay({
    dynamicOrigins: [],
    configuredOrigins: [],
    allowedHostnames: ['localhost', '127.0.0.1', '::1'],
    allowedPorts: ['8787'],
    ownAddresses: ['127.0.0.1', '::1'],
  });
  const metadata = (extra: Record<string, string>): Request =>
    unixRequest({
      'x-hermit-supervisor-internal': '1',
      'x-hermit-supervisor-peer': '127.0.0.1',
      'x-hermit-supervisor-host': 'localhost:8787',
      authorization: `Bearer ${TEST_TOKEN}`,
      ...extra,
    });
  assert.equal(checkPairAccess(metadata({})).ok, true);
  assert.equal(checkPairAccess(metadata({ 'x-hermit-supervisor-host': 'phone.example' })).ok, false);

  const snapshot = buildSecurityStateSnapshot(1);
  snapshot.publicAccess = {
    funnelOrigins: [],
    publicOrigins: [],
    publicHosts: [],
    secretRequired: false,
    probeOk: true,
  };
  snapshot.auth = {
    dynamicOrigins: ['https://phone.example'],
    configuredOrigins: [],
    allowedHostnames: ['localhost', '127.0.0.1', '::1', 'phone.example'],
    allowedPorts: ['8787', '443'],
    ownAddresses: ['127.0.0.1', '::1'],
  };
  assert.equal(isSecurityStateSnapshot(snapshot), true);
  applySecurityStateSnapshot(snapshot);
  assert.equal(snapshotPublicAccess().secretRequired, false);
  const phone = metadata({
    'x-hermit-supervisor-peer': '100.64.0.9',
    'x-hermit-supervisor-host': 'phone.example',
    'x-hermit-supervisor-origin': 'https://phone.example',
  });
  assert.equal(checkPairAccess(phone).ok, true);
});

test('security snapshot validation rejects malformed payloads', () => {
  const snapshot = buildSecurityStateSnapshot(1) as unknown as Record<string, unknown>;
  assert.equal(isSecurityStateSnapshot(snapshot), true);
  assert.equal(isSecurityStateSnapshot({ ...snapshot, version: 0 }), false);
  assert.equal(
    isSecurityStateSnapshot({ ...snapshot, publicAccess: { ...(snapshot.publicAccess as object), probeOk: 'no' } }),
    false,
  );
  assert.equal(
    isSecurityStateSnapshot({ ...snapshot, auth: { ...(snapshot.auth as object), allowedPorts: [8787] } }),
    false,
  );
});

test('SupervisorSecurity publishes versioned snapshots and validates IPC params', async () => {
  const published: number[] = [];
  const events: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const status = {
    installed: true,
    online: true,
    origins: ['http://100.64.0.9:8787'],
    dnsName: 'node.example',
  } as unknown as Awaited<ReturnType<typeof import('../http/remote.js').refreshAllowedOrigins>>;
  const controller = new SupervisorSecurity({
    port: 8787,
    log: {
      logAlways: (_level, message, data) => {
        events.push({ message, ...(data ? { data } : {}) });
      },
    },
    publish: (snapshot) => published.push(snapshot.version),
    refreshAllowedOrigins: async () => status,
    remoteStatus: async () => ({ ok: true }),
  });
  try {
    assert.equal(controller.currentSnapshot().publicAccess.secretRequired, true);
    const first = await controller.refresh(false, 'test');
    assert.equal(first.version, 2);
    const second = await controller.handleRequest('security.refresh', { force: true });
    assert.equal((second as { version: number }).version, 3);
    const remote = await controller.handleRequest('security.remoteStatus', { owner: 'cli', port: 8787, force: true });
    assert.deepEqual(remote, { ok: true });
    assert.deepEqual(published, [2, 3, 4]);
    await assert.rejects(
      () => controller.handleRequest('security.refresh', { force: 'yes' }),
      (error: NodeJS.ErrnoException) => error.code === 'ipc_bad_params',
    );
    await assert.rejects(
      () => controller.handleRequest('security.remoteStatus', { owner: '' }),
      (error: NodeJS.ErrnoException) => error.code === 'ipc_bad_params',
    );
    await assert.rejects(
      () => controller.handleRequest('security.unknown', {}),
      (error: NodeJS.ErrnoException) => error.code === 'ipc_unknown_method',
    );
    assert.ok(events.filter((entry) => entry.message === 'security_state_refreshed').length >= 3);
  } finally {
    controller.stop();
  }
});

test('SupervisorSecurity waits for the first refresh at most the bounded window and stays fail-closed', async () => {
  const calls: Array<{ force: boolean | undefined }> = [];
  let resolveProbe!: (status: Awaited<ReturnType<typeof import('../http/remote.js').refreshAllowedOrigins>>) => void;
  const probe = new Promise<Awaited<ReturnType<typeof import('../http/remote.js').refreshAllowedOrigins>>>(
    (resolve) => {
      resolveProbe = resolve;
    },
  );
  const published: number[] = [];
  const controller = new SupervisorSecurity({
    port: 8787,
    log: { logAlways: () => undefined },
    publish: (snapshot) => published.push(snapshot.version),
    refreshAllowedOrigins: async (_port, force) => {
      calls.push({ force });
      return probe;
    },
  });
  try {
    const initial = controller.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.force, false);
    const failClosed = controller.currentSnapshot();
    assert.equal(failClosed.publicAccess.secretRequired, true);
    assert.deepEqual(failClosed.auth.dynamicOrigins, []);

    const started = Date.now();
    const completed = await waitForInitialSecurityRefresh(initial);
    const elapsed = Date.now() - started;
    assert.equal(completed, false);
    assert.ok(elapsed >= 600 && elapsed < 1500, `bounded wait took ${elapsed}ms`);
    assert.equal(controller.currentSnapshot().publicAccess.secretRequired, true);
    assert.deepEqual(published, []);

    // The slow probe lands later: origins/public mode update only then.
    setDynamicOrigins(['http://100.64.0.9:8787', 'https://node.example']);
    applyPublicState({ funnelOrigins: [], envOrigins: [], probeOk: true, tailnetHttpsHosts: [] });
    resolveProbe({
      installed: true,
      online: true,
      ip4: '100.64.0.9',
      dnsName: 'node.example',
      origins: ['http://100.64.0.9:8787', 'https://node.example'],
      peers: [],
    });
    const snapshot = await initial;
    assert.equal(snapshot.publicAccess.secretRequired, false);
    assert.deepEqual(snapshot.auth.dynamicOrigins, ['http://100.64.0.9:8787', 'https://node.example']);
    assert.deepEqual(published, [snapshot.version]);
    assert.equal(controller.currentSnapshot().publicAccess.secretRequired, false);
  } finally {
    controller.stop();
    setDynamicOrigins([]);
  }
});

test('SupervisorSecurity start resolves within the bounded window when the probe is fast', async () => {
  const controller = new SupervisorSecurity({
    port: 8787,
    log: { logAlways: () => undefined },
    publish: () => undefined,
    refreshAllowedOrigins: async () => ({
      installed: true,
      online: true,
      ip4: '100.64.0.9',
      origins: ['http://100.64.0.9:8787'],
      peers: [],
    }),
  });
  try {
    const initial = controller.start();
    const started = Date.now();
    assert.equal(await waitForInitialSecurityRefresh(initial), true);
    assert.ok(Date.now() - started < 600);
    const snapshot = await initial;
    assert.equal(snapshot.version, 1);
  } finally {
    controller.stop();
  }
});

test('origin rejections share a 5s debounce and force a refresh', async () => {
  const calls: boolean[] = [];
  const events: Array<Record<string, unknown>> = [];
  const controller = new SupervisorSecurity({
    port: 8787,
    log: {
      logAlways: (_level, message, data) => {
        if (message === 'security_state_refreshed' && data) events.push(data);
      },
    },
    publish: () => undefined,
    refreshAllowedOrigins: async (_port, force) => {
      calls.push(force === true);
      return { installed: true, online: true, origins: [], peers: [] };
    },
  });
  const originalNow = Date.now;
  let now = 2_000_000;
  Date.now = () => now;
  try {
    const initial = controller.start();
    await initial;
    assert.deepEqual(calls, [false]);

    const reject = (): void => {
      const pair = checkPairAccess(
        unixRequest({
          'x-hermit-supervisor-internal': '1',
          'x-hermit-supervisor-peer': '100.64.0.9',
          'x-hermit-supervisor-host': 'evil.example',
        }),
      );
      assert.equal(pair.status, 403);
    };
    reject();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(calls, [false, true]);
    for (let index = 0; index < 4; index += 1) reject();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(calls, [false, true]);

    now += 5_001;
    reject();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(calls, [false, true, true]);
    assert.equal(events.filter((entry) => entry.reason === 'origin_rejected').length, 2);
    assert.ok(events.some((entry) => entry.reason === 'startup' && entry.result === 'ok'));
  } finally {
    Date.now = originalNow;
    controller.stop();
  }
});
