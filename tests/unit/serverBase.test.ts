import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createServerBase,
  normalizeServerOrigin,
  resetServerBaseForTests,
  resolveServerBase,
  serverAssetUrl,
  serverOrigin,
  serverUrl,
  serverWsUrl,
  setServerBaseForTests,
  setServerBaseInvalidReporter,
} from '../../web/src/serverBase.ts';

const scope = globalThis as unknown as Record<string, unknown>;
const previousWindow = scope.window;

function setWindow(value: unknown): void {
  if (value === undefined) Reflect.deleteProperty(globalThis, 'window');
  else Reflect.set(globalThis, 'window', value);
}

function restoreWindow(): void {
  if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
  else Reflect.set(globalThis, 'window', previousWindow);
}

test.afterEach(() => {
  resetServerBaseForTests();
  restoreWindow();
});

test('normalizeServerOrigin accepts only bare http(s) origins and strips trailing slashes', () => {
  assert.equal(normalizeServerOrigin('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeServerOrigin('https://server.example:8443/'), 'https://server.example:8443');
  assert.equal(normalizeServerOrigin('  https://server.example  '), 'https://server.example');
  assert.equal(normalizeServerOrigin('https://server.example:443'), 'https://server.example');
  assert.equal(normalizeServerOrigin('HTTP://LOCALHOST:8787/'), 'http://localhost:8787');
  assert.equal(normalizeServerOrigin('http://server.example:8787/ '), 'http://server.example:8787');

  for (const raw of [
    '',
    '   ',
    null,
    undefined,
    42,
    true,
    {},
    'ws://server.example',
    'file:///tmp/index.html',
    'javascript:alert(1)',
    '//server.example',
    'server.example:8787',
    'http://server.example/path',
    'http://server.example/?x=1',
    'http://server.example/#hash',
    'http://user@server.example',
    'http://user:pass@server.example',
    'http://server.example\\evil',
    'https://server.\nexample',
  ]) {
    assert.equal(normalizeServerOrigin(raw), null, JSON.stringify(raw));
  }
});

test('createServerBase joins only root-relative paths and maps websocket schemes', () => {
  const base = createServerBase('https://server.example:8443/');
  assert.equal(base.origin, 'https://server.example:8443');
  assert.equal(base.url('/api/meta'), 'https://server.example:8443/api/meta');
  assert.equal(base.url('/api/sessions/a%20b?x=1'), 'https://server.example:8443/api/sessions/a%20b?x=1');
  assert.equal(base.assetUrl('/api/files/image?sig=abc'), 'https://server.example:8443/api/files/image?sig=abc');
  assert.equal(
    base.wsUrl('/ws?ticket=t&capabilities=resync'),
    'wss://server.example:8443/ws?ticket=t&capabilities=resync',
  );
  assert.equal(base.wsUrl('/ws/term?view=v&ticket=t'), 'wss://server.example:8443/ws/term?view=v&ticket=t');

  for (const passthrough of [
    'https://cdn.example/a.png',
    'http://cdn.example/a.png',
    '//cdn.example/a.png',
    'data:image/png;base64,AAAA',
    'blob:https://server.example/123',
    '',
    'api/relative',
  ]) {
    assert.equal(base.url(passthrough), passthrough, `url ${passthrough}`);
    assert.equal(base.assetUrl(passthrough), passthrough, `assetUrl ${passthrough}`);
  }
  assert.equal(base.wsUrl('https://server.example/ws?x=1'), 'wss://server.example/ws?x=1');
  assert.equal(base.wsUrl('http://server.example/ws?x=1'), 'ws://server.example/ws?x=1');
  assert.equal(base.wsUrl('//server.example/ws'), '//server.example/ws');

  const plain = createServerBase('http://127.0.0.1:8787');
  assert.equal(plain.wsUrl('/ws?ticket=t'), 'ws://127.0.0.1:8787/ws?ticket=t');

  const empty = createServerBase('');
  assert.equal(empty.origin, '');
  assert.equal(empty.url('/api/meta'), '/api/meta');
  assert.equal(empty.assetUrl('/api/files/image'), '/api/files/image');
  assert.equal(empty.wsUrl('/ws?ticket=t'), '/ws?ticket=t');
});

test('resolveServerBase prefers an explicit valid origin, then desktop, then the document', () => {
  const mobile = resolveServerBase({
    mobileOrigin: 'https://mobile-server.example',
    desktopOrigin: 'https://desktop-server.example',
    documentOrigin: 'http://localhost:5173',
  });
  assert.equal(mobile.base.origin, 'https://mobile-server.example');
  assert.equal(mobile.source, 'mobile');
  assert.equal(mobile.invalidSource, null);

  const desktop = resolveServerBase({
    desktopOrigin: 'http://127.0.0.1:8787/',
    documentOrigin: 'http://localhost:5173',
  });
  assert.equal(desktop.base.origin, 'http://127.0.0.1:8787');
  assert.equal(desktop.source, 'desktop');
  assert.equal(desktop.invalidSource, null);

  for (const absent of [undefined, null, '', '   ']) {
    const fallback = resolveServerBase({
      mobileOrigin: absent,
      desktopOrigin: absent,
      documentOrigin: 'http://localhost:5173',
    });
    assert.equal(fallback.base.origin, 'http://localhost:5173', JSON.stringify(absent));
    assert.equal(fallback.source, 'document');
    assert.equal(fallback.invalidSource, null);
    assert.equal(fallback.base.url('/api/meta'), 'http://localhost:5173/api/meta');
    assert.equal(
      fallback.base.assetUrl('/api/files/image?sig=x'),
      '/api/files/image?sig=x',
      'document-origin assets stay root-relative',
    );
  }

  const noDocument = resolveServerBase({});
  assert.equal(noDocument.base.origin, '');
  assert.equal(noDocument.source, 'none');
  assert.equal(noDocument.invalidSource, null);
});

test('resolveServerBase falls back to the document and reports invalid explicit origins', () => {
  for (const desktopOrigin of ['http://server.example/path', 'ftp://server.example', 42, true]) {
    const resolved = resolveServerBase({ desktopOrigin, documentOrigin: 'https://document.example' });
    assert.equal(resolved.base.origin, 'https://document.example', JSON.stringify(desktopOrigin));
    assert.equal(resolved.source, 'document');
    assert.equal(resolved.invalidSource, 'desktop');
  }

  const invalidMobile = resolveServerBase({
    mobileOrigin: 'http://bad/path',
    desktopOrigin: 'https://desktop.example',
    documentOrigin: 'https://document.example',
  });
  assert.equal(invalidMobile.base.origin, 'https://document.example');
  assert.equal(invalidMobile.source, 'document');
  assert.equal(invalidMobile.invalidSource, 'mobile');

  // A valid mobile source wins before an invalid desktop value is considered.
  const mobileWins = resolveServerBase({
    mobileOrigin: 'https://mobile.example',
    desktopOrigin: 'http://bad/path',
    documentOrigin: 'https://document.example',
  });
  assert.equal(mobileWins.base.origin, 'https://mobile.example');
  assert.equal(mobileWins.source, 'mobile');
  assert.equal(mobileWins.invalidSource, null);

  const invalidDocument = resolveServerBase({ documentOrigin: 'not an origin' });
  assert.equal(invalidDocument.base.origin, '');
  assert.equal(invalidDocument.source, 'none');
  assert.equal(invalidDocument.invalidSource, 'document');

  const invalidWithoutDocument = resolveServerBase({ desktopOrigin: 'http://bad/path' });
  assert.equal(invalidWithoutDocument.base.origin, '');
  assert.equal(invalidWithoutDocument.source, 'none');
  assert.equal(invalidWithoutDocument.invalidSource, 'desktop');
});

test('module base reads the desktop bridge serverOrigin only when present', () => {
  setWindow({
    location: { origin: 'http://127.0.0.1:8787' },
    hermitDesktop: { appVersion: '0.2.2', serverOrigin: 'https://server.example:8443/' },
  });
  assert.equal(serverOrigin(), 'https://server.example:8443');
  assert.equal(serverUrl('/api/meta'), 'https://server.example:8443/api/meta');
  assert.equal(serverAssetUrl('/api/files/image?sig=x'), 'https://server.example:8443/api/files/image?sig=x');
  assert.equal(serverAssetUrl('https://cdn.example/a.png'), 'https://cdn.example/a.png');
  assert.equal(serverWsUrl('/ws?ticket=t'), 'wss://server.example:8443/ws?ticket=t');
});

test('old shells and Vite dev without serverOrigin fall back to location.origin', () => {
  for (const desktop of [{ appVersion: '0.2.2' }, {}, undefined]) {
    resetServerBaseForTests();
    setWindow({ location: { origin: 'http://localhost:5173' }, hermitDesktop: desktop });
    const reported: string[] = [];
    setServerBaseInvalidReporter((source) => reported.push(source));
    assert.equal(serverOrigin(), 'http://localhost:5173');
    assert.equal(serverUrl('/api/meta'), 'http://localhost:5173/api/meta');
    assert.equal(serverWsUrl('/ws?ticket=t'), 'ws://localhost:5173/ws?ticket=t');
    assert.deepEqual(reported, []);
  }
});

test('the optional future mobile origin is used only when present and valid', () => {
  // Current mobile shells have no serverOrigin field; the absent value stays on document origin.
  setWindow({
    location: { origin: 'http://127.0.0.1:8787' },
    hermitMobile: { bridgeVersion: 1, platform: 'ios', appVersion: '1.0.0' },
  });
  assert.equal(serverOrigin(), 'http://127.0.0.1:8787');

  resetServerBaseForTests();
  setWindow({
    location: { origin: 'http://127.0.0.1:8787' },
    hermitMobile: { serverOrigin: 'https://box.tailnet.example' },
    hermitDesktop: { serverOrigin: 'http://127.0.0.1:8787' },
  });
  assert.equal(serverOrigin(), 'https://box.tailnet.example');
  assert.equal(serverUrl('/api/health'), 'https://box.tailnet.example/api/health');
  assert.equal(serverWsUrl('/ws/term?ticket=t'), 'wss://box.tailnet.example/ws/term?ticket=t');

  resetServerBaseForTests();
  for (const mobileOrigin of ['', null, undefined, '   ']) {
    resetServerBaseForTests();
    setWindow({
      location: { origin: 'http://127.0.0.1:8787' },
      hermitMobile: { serverOrigin: mobileOrigin },
    });
    assert.equal(serverOrigin(), 'http://127.0.0.1:8787', JSON.stringify(mobileOrigin));
  }
});

test('an invalid explicit serverOrigin falls back to the document and is reported once', () => {
  setWindow({
    location: { origin: 'http://127.0.0.1:8787' },
    hermitDesktop: { serverOrigin: 'https://user:pass@server.example/path' },
  });
  const reported: string[] = [];
  setServerBaseInvalidReporter((source) => reported.push(source));
  assert.equal(serverOrigin(), 'http://127.0.0.1:8787');
  assert.equal(serverUrl('/api/meta'), 'http://127.0.0.1:8787/api/meta');
  assert.equal(serverWsUrl('/ws?ticket=t'), 'ws://127.0.0.1:8787/ws?ticket=t');
  assert.deepEqual(reported, ['desktop']);
  // The resolved base is cached: repeated calls do not re-report.
  assert.equal(serverUrl('/api/health'), 'http://127.0.0.1:8787/api/health');
  assert.deepEqual(reported, ['desktop']);
});

test('pending invalid reports flush when the reporter is installed later', () => {
  setWindow({
    location: { origin: 'http://127.0.0.1:8787' },
    hermitDesktop: { serverOrigin: 'not a url' },
  });
  assert.equal(serverOrigin(), 'http://127.0.0.1:8787');
  const reported: string[] = [];
  setServerBaseInvalidReporter((source) => reported.push(source));
  assert.deepEqual(reported, ['desktop']);
  // A second install does not replay already-flushed reports.
  const again: string[] = [];
  setServerBaseInvalidReporter((source) => again.push(source));
  assert.deepEqual(again, []);
});

test('no window keeps relative URLs unchanged for Node consumers', () => {
  resetServerBaseForTests();
  setWindow(undefined);
  assert.equal(serverOrigin(), '');
  assert.equal(serverUrl('/api/meta'), '/api/meta');
  assert.equal(serverAssetUrl('/api/files/image'), '/api/files/image');
  assert.equal(serverWsUrl('/ws?ticket=t'), '/ws?ticket=t');
});

test('test hook pins an explicit base without reading the window', () => {
  setWindow({
    location: { origin: 'http://127.0.0.1:8787' },
    hermitDesktop: { serverOrigin: 'http://127.0.0.1:8787' },
  });
  setServerBaseForTests('https://server.example:8443');
  assert.equal(serverOrigin(), 'https://server.example:8443');
  assert.equal(serverUrl('/api/meta'), 'https://server.example:8443/api/meta');
  assert.equal(serverAssetUrl('/api/files/image'), 'https://server.example:8443/api/files/image');
  assert.equal(serverWsUrl('/ws?ticket=t'), 'wss://server.example:8443/ws?ticket=t');
});
