import assert from 'node:assert/strict';
import test from 'node:test';
import {
  loadServerCapabilities,
  resetServerCapabilitiesForTests,
  serverSupports,
} from '../../web/src/serverCapabilities.ts';
import {
  getCachedServerMeta,
  loadServerMeta,
  onServerMeta,
  resetServerMetaForTests,
} from '../../web/src/serverMeta.ts';
import { resetServerBaseForTests, setServerBaseForTests } from '../../web/src/serverBase.ts';

const scope = globalThis as unknown as Record<string, unknown>;
const previousWindow = scope.window;
const previousFetch = globalThis.fetch;

function responseJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function restoreGlobals(): void {
  if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
  else Reflect.set(globalThis, 'window', previousWindow);
  globalThis.fetch = previousFetch;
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

test('capabilities and home share a single /api/meta request', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return responseJson({ home: '/Users/example', capabilities: ['resync'] });
  }) as typeof fetch;

  const [meta] = await Promise.all([loadServerMeta(), loadServerCapabilities()]);
  assert.deepEqual(urls, ['https://server.example:8443/api/meta']);
  assert.equal(meta.home, '/Users/example');
  assert.equal(serverSupports('resync'), true);
  assert.equal(getCachedServerMeta()?.home, '/Users/example');

  await loadServerMeta();
  assert.equal(urls.length, 1, 'a settled snapshot is reused until invalidated');
});

test('a token change loads a fresh snapshot and notifies listeners', async () => {
  let token = 'token-a';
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
    return responseJson({ home: `/Users/${token}`, capabilities: [] });
  }) as typeof fetch;
  const seen: string[] = [];
  const off = onServerMeta((meta) => seen.push(meta.home));
  try {
    const first = await loadServerMeta();
    assert.equal(first.home, '/Users/token-a');
    assert.deepEqual(seen, ['/Users/token-a']);

    token = 'token-b';
    assert.equal(getCachedServerMeta(), null, 'another token does not read the previous snapshot');
    const second = await loadServerMeta();
    assert.equal(second.home, '/Users/token-b');
    assert.equal(urls.length, 2);
    assert.deepEqual(seen, ['/Users/token-a', '/Users/token-b']);
    off();
  } finally {
    off();
    restoreGlobals();
    resetServerMetaForTests();
    resetServerCapabilitiesForTests();
    resetServerBaseForTests();
    setServerBaseForTests('https://server.example:8443');
  }
});
