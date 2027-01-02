import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PROTOCOL_EPOCH,
  SESSION_BOUNDED_DETAIL_CAPABILITY,
  SESSION_STATE_WATCH_CAPABILITY,
  serverAdvertisedCapabilities,
} from '@hermit/protocol';
import { setToken } from '../../web/src/api.ts';
import {
  applyServerMetaCapabilities,
  installServerCapabilities,
  loadServerCapabilities,
  readMetaCapabilities,
  refreshServerCapabilitiesAfterHello,
  resetServerCapabilitiesForTests,
  serverCapabilityNotice,
  serverSupports,
} from '../../web/src/serverCapabilities.ts';
import { resetServerMetaForTests } from '../../web/src/serverMeta.ts';
import { resetServerBaseForTests, setServerBaseForTests } from '../../web/src/serverBase.ts';

const scope = globalThis as unknown as Record<string, unknown>;
const previousWindow = scope.window;
const previousFetch = globalThis.fetch;

function restoreGlobals(): void {
  if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
  else Reflect.set(globalThis, 'window', previousWindow);
  globalThis.fetch = previousFetch;
}

function responseJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function captureLogs(): {
  report: (level: string, msg: string, data?: Record<string, unknown>) => void;
  logs: Array<{ level: string; msg: string; data?: Record<string, unknown> }>;
} {
  const logs: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  return {
    logs,
    report: (level, msg, data) => logs.push({ level, msg, ...(data ? { data } : {}) }),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test.beforeEach(() => {
  resetServerCapabilitiesForTests();
  resetServerMetaForTests();
  resetServerBaseForTests();
  setServerBaseForTests('https://server.example:8443');
});

test.after(() => {
  resetServerCapabilitiesForTests();
  resetServerMetaForTests();
  resetServerBaseForTests();
  restoreGlobals();
});

test('readMetaCapabilities keeps known capabilities in server order and ignores unknown names', () => {
  const advertised = [...serverAdvertisedCapabilities(PROTOCOL_EPOCH)];
  assert.ok(advertised.includes(SESSION_BOUNDED_DETAIL_CAPABILITY));
  assert.ok(advertised.includes(SESSION_STATE_WATCH_CAPABILITY));
  const full = readMetaCapabilities({ capabilities: advertised });
  assert.equal(full.invalidReason, null);
  assert.deepEqual(full.capabilities, advertised);

  const filtered = readMetaCapabilities({
    capabilities: ['future_capability', 'resync', 'another_future', 'resync', ...advertised.slice(1)],
  });
  assert.equal(filtered.invalidReason, null);
  assert.deepEqual(filtered.capabilities, ['resync', ...advertised.slice(1)]);
});

test('readMetaCapabilities treats a missing field as the old-server baseline with no error', () => {
  for (const meta of [{}, { tokenRequired: true, version: 0.2 }, { capabilities: undefined }]) {
    assert.deepEqual(readMetaCapabilities(meta), { capabilities: [], invalidReason: null });
  }
});

test('readMetaCapabilities flags malformed meta and malformed capability lists', () => {
  for (const meta of [null, undefined, 'text', 42, [], [1]]) {
    assert.deepEqual(readMetaCapabilities(meta), { capabilities: [], invalidReason: 'invalid_meta' }, String(meta));
  }
  for (const capabilities of ['resync', null, {}, [1], ['resync', 2], ['resync', null]]) {
    assert.deepEqual(
      readMetaCapabilities({ capabilities }),
      { capabilities: [], invalidReason: 'invalid_capabilities' },
      JSON.stringify(capabilities),
    );
  }
});

test('applyServerMetaCapabilities updates serverSupports and logs malformed fields once', () => {
  const { report, logs } = captureLogs();
  assert.equal(serverSupports('resync'), false);
  applyServerMetaCapabilities({ capabilities: ['resync'] }, report as never);
  assert.equal(serverSupports('resync'), true);
  assert.equal(serverSupports('view_subscription'), false);
  assert.deepEqual(logs, []);

  applyServerMetaCapabilities({ capabilities: 'resync' }, report as never);
  assert.equal(serverSupports('resync'), false);
  assert.deepEqual(logs, [{ level: 'warn', msg: 'server_meta_invalid', data: { reason: 'invalid_capabilities' } }]);

  applyServerMetaCapabilities([], report as never);
  assert.deepEqual(logs[1], { level: 'warn', msg: 'server_meta_invalid', data: { reason: 'invalid_meta' } });

  // Missing capabilities is the old-server baseline and must not log.
  applyServerMetaCapabilities({ tokenRequired: true }, report as never);
  assert.equal(logs.length, 2);
});

test('loadServerCapabilities reads /api/meta once and applies its capabilities', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return responseJson({ capabilities: [...serverAdvertisedCapabilities(PROTOCOL_EPOCH)] });
  }) as typeof fetch;
  const { report, logs } = captureLogs();
  await loadServerCapabilities({ log: report as never });
  assert.deepEqual(urls, ['https://server.example:8443/api/meta']);
  assert.equal(serverSupports('resync'), true);
  assert.equal(serverSupports('view_subscription'), true);
  assert.deepEqual(logs, []);
});

test('loadServerCapabilities treats an old server without capabilities as baseline', async () => {
  globalThis.fetch = (async () => responseJson({ tokenRequired: true, version: '0.2.2' })) as typeof fetch;
  const { report, logs } = captureLogs();
  await loadServerCapabilities({ log: report as never });
  assert.equal(serverSupports('resync'), false);
  assert.deepEqual(logs, []);
});

test('loadServerCapabilities reports failures with stable reasons and never throws', async () => {
  let mode: '404' | 'bad-json' | '401' | 'network' = '404';
  globalThis.fetch = (async () => {
    if (mode === '404') return responseJson({ error: 'missing' }, 404);
    if (mode === '401') return responseJson({ error: 'unauthorized' }, 401);
    if (mode === 'bad-json') return new Response('not json', { status: 200 });
    throw new Error('network down');
  }) as typeof fetch;
  const { report, logs } = captureLogs();

  await loadServerCapabilities({ log: report as never });
  await loadServerCapabilities({ force: true, log: report as never });
  mode = 'bad-json';
  await loadServerCapabilities({ force: true, log: report as never });
  mode = '401';
  await loadServerCapabilities({ force: true, log: report as never });
  mode = 'network';
  await loadServerCapabilities({ force: true, log: report as never });

  assert.deepEqual(logs, [
    { level: 'warn', msg: 'server_meta_invalid', data: { reason: 'http_404' } },
    { level: 'warn', msg: 'server_meta_invalid', data: { reason: 'http_404' } },
    { level: 'warn', msg: 'server_meta_invalid', data: { reason: 'invalid_response' } },
    { level: 'warn', msg: 'server_meta_invalid', data: { reason: 'unavailable' } },
  ]);
});

test('a failed forced refresh keeps the previously loaded capabilities', async () => {
  let mode: 'first' | 'fail' | 'empty' = 'first';
  globalThis.fetch = (async () => {
    if (mode === 'fail') return responseJson({ error: 'unavailable' }, 503);
    if (mode === 'empty') return responseJson({ capabilities: [] });
    return responseJson({ capabilities: ['resync', 'view_subscription'] });
  }) as typeof fetch;
  const { report, logs } = captureLogs();

  await loadServerCapabilities({ log: report as never });
  assert.equal(serverSupports('resync'), true);
  assert.equal(serverSupports('view_subscription'), true);

  mode = 'fail';
  await loadServerCapabilities({ force: true, log: report as never });
  assert.equal(serverSupports('resync'), true, 'failed refresh must not reset to baseline');
  assert.equal(serverSupports('view_subscription'), true);
  assert.deepEqual(logs, [{ level: 'warn', msg: 'server_meta_invalid', data: { reason: 'http_503' } }]);

  mode = 'empty';
  await loadServerCapabilities({ force: true, log: report as never });
  assert.equal(serverSupports('resync'), false, 'a successful refresh replaces the set');
  assert.equal(serverSupports('view_subscription'), false);
  assert.equal(logs.length, 1);
});

test('a forced load ignores a slower older response', async () => {
  const first = deferred<Response>();
  const second = deferred<Response>();
  const pending = [first.promise, second.promise];
  globalThis.fetch = (async () => pending.shift()!) as typeof fetch;
  const { report, logs } = captureLogs();

  const stale = loadServerCapabilities({ log: report as never });
  const fresh = loadServerCapabilities({ force: true, log: report as never });
  second.resolve(responseJson({ capabilities: ['resync'] }));
  await fresh;
  assert.equal(serverSupports('resync'), true);
  first.resolve(responseJson({ capabilities: [] }));
  await stale;
  assert.equal(serverSupports('resync'), true, 'the older generation does not overwrite newer metadata');
  assert.deepEqual(logs, []);
});

test('a single non-forced load is shared while it is pending', async () => {
  const pending = deferred<Response>();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return pending.promise;
  }) as typeof fetch;
  const a = loadServerCapabilities();
  const b = loadServerCapabilities();
  assert.equal(a, b);
  assert.equal(calls, 1);
  pending.resolve(responseJson({ capabilities: ['resync'] }));
  await a;
  assert.equal(serverSupports('resync'), true);
});

test('serverCapabilityNotice returns null when supported and logs missing ones', () => {
  const { report, logs } = captureLogs();
  assert.equal(serverCapabilityNotice('resync', report as never), '当前服务端版本过旧，请更新 Hermit 服务端');
  assert.deepEqual(logs, [{ level: 'warn', msg: 'server_capability_missing', data: { capability: 'resync' } }]);

  applyServerMetaCapabilities({ capabilities: ['resync'] }, report as never);
  logs.length = 0;
  assert.equal(serverCapabilityNotice('resync', report as never), null);
  assert.deepEqual(logs, []);
});

test('installServerCapabilities loads with a token and refreshes on token change once', async () => {
  const token = 'token-a';
  const scope = globalThis as unknown as Record<string, unknown>;
  const previousWindow = scope.window;
  Reflect.set(globalThis, 'window', {
    location: { origin: 'https://server.example:8443' },
    hermitDesktop: {
      getToken: () => token,
      refreshToken: () => token,
    },
  });
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return responseJson({ capabilities: urls.length === 1 ? ['resync'] : [] });
  }) as typeof fetch;
  try {
    resetServerCapabilitiesForTests();
    installServerCapabilities();
    installServerCapabilities();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(urls, ['https://server.example:8443/api/meta']);
    assert.equal(serverSupports('resync'), true);

    setToken('token-b');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(urls, ['https://server.example:8443/api/meta', 'https://server.example:8443/api/meta']);
    assert.equal(serverSupports('resync'), false);
  } finally {
    resetServerCapabilitiesForTests();
    resetServerMetaForTests();
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
    else Reflect.set(globalThis, 'window', previousWindow);
  }
});

test('first hello reuses the initial load and a reconnect refreshes metadata', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return responseJson({ capabilities: urls.length === 1 ? ['resync'] : [] });
  }) as typeof fetch;
  const { report } = captureLogs();

  await loadServerCapabilities({ log: report as never });
  await refreshServerCapabilitiesAfterHello(false);
  assert.deepEqual(urls, ['https://server.example:8443/api/meta']);
  assert.equal(serverSupports('resync'), true);

  await refreshServerCapabilitiesAfterHello(true);
  assert.equal(urls.length, 2);
  assert.equal(serverSupports('resync'), false);
});

test('first hello retries a failed initial load', async () => {
  let failed = false;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    if (!failed) {
      failed = true;
      return responseJson({ error: 'unavailable' }, 503);
    }
    return responseJson({ capabilities: ['resync'] });
  }) as typeof fetch;
  const { report } = captureLogs();

  await loadServerCapabilities({ log: report as never });
  assert.equal(urls.length, 1);
  assert.equal(serverSupports('resync'), false);

  await refreshServerCapabilitiesAfterHello(false);
  assert.equal(urls.length, 2);
  assert.equal(serverSupports('resync'), true);
});

test('first hello reuses a pending initial load without another request', async () => {
  const pending = deferred<Response>();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return pending.promise;
  }) as typeof fetch;
  const { report } = captureLogs();

  const initial = loadServerCapabilities({ log: report as never });
  const hello = refreshServerCapabilitiesAfterHello(false);
  assert.equal(calls, 1);
  pending.resolve(responseJson({ capabilities: ['resync'] }));
  await Promise.all([initial, hello]);
  assert.equal(calls, 1);
  assert.equal(serverSupports('resync'), true);
});
