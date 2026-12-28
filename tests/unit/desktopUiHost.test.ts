import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { scriptHash } from '../../packages/web-shell/src/index.ts';
import { desktopEventLevel } from '../../desktop/electron/log.ts';
import {
  PROXY_FETCH_OPTIONS,
  createUiRequestHandler,
  fetchProxied,
  inspectUiBundle,
  resolveUiDirectory,
  servingModeFor,
  type UiLogScalar,
} from '../../desktop/electron/uiHost.ts';

const tempRoots: string[] = [];

function tempDir(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `hermit-ui-host-${name}-`));
  tempRoots.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

const INLINE = "window.__fixture='ok'";
const FIXTURE_HTML = `<!doctype html><html><head><meta charset="utf-8"><script>${INLINE}</script></head><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>`;

function writeFile(file: string, content: string | Uint8Array): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeUi(name = 'ui', html = FIXTURE_HTML): string {
  const root = path.join(tempDir(name), 'ui');
  writeFile(path.join(root, 'index.html'), html);
  writeFile(path.join(root, 'assets', 'app.js'), 'window.__asset=1;');
  writeFile(path.join(root, 'assets', 'app.css'), 'body{}');
  writeFile(path.join(root, 'favicon.ico'), new Uint8Array([0, 1, 2, 3]));
  return root;
}

function makeHandler(
  overrides: {
    now?: () => number;
    fetch?: (request: Request, init: { bypassCustomProtocolHandlers: boolean }) => Promise<Response>;
  } = {},
) {
  const root = makeUi();
  const inspected = inspectUiBundle(root);
  assert.equal(inspected.ok, true);
  if (!inspected.ok) throw new Error('fixture bundle invalid');
  const logs: Array<{ event: string; data: Record<string, UiLogScalar> }> = [];
  const fetched: Array<{ request: Request; init: { bypassCustomProtocolHandlers: boolean } }> = [];
  const fetchImpl =
    overrides.fetch ??
    (async (request: Request, init: { bypassCustomProtocolHandlers: boolean }) => {
      fetched.push({ request, init });
      return new Response(`proxied:${new URL(request.url).pathname}`, {
        status: 200,
        headers: { 'X-Server-Custom': 'yes' },
      });
    });
  const handler = createUiRequestHandler({
    bundle: inspected.bundle,
    appOrigin: 'http://127.0.0.1:8787',
    fetch: fetchImpl,
    log: (event, data) => logs.push({ event, data }),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  return { root, handler, logs, fetched };
}

test('inspectUiBundle accepts a complete build and rejects missing or damaged ones', () => {
  const good = makeUi('good');
  const inspection = inspectUiBundle(good);
  assert.equal(inspection.ok, true);
  if (!inspection.ok) return;
  assert.equal(inspection.bundle.indexHtml, FIXTURE_HTML);
  assert.ok(inspection.bundle.shellCsp.includes(scriptHash(INLINE)));
  assert.doesNotMatch(/script-src ([^;]+)/.exec(inspection.bundle.shellCsp)?.[1] ?? '', /unsafe-inline/);
  assert.ok(inspection.bundle.plainCsp.startsWith("default-src 'self'"));
  assert.ok(!inspection.bundle.shellCsp.includes('window.__HERMIT_DEV__'));

  const missingDirPath = path.join(tempDir('missing'), 'nope');
  const missingDir = inspectUiBundle(missingDirPath);
  assert.deepEqual(missingDir, {
    ok: false,
    dir: missingDirPath,
    problem: 'missing',
    reason: 'ui_dir_missing',
  });

  const noIndex = tempDir('no-index');
  writeFile(path.join(noIndex, 'assets', 'app.js'), 'x');
  assert.equal(inspectUiBundle(noIndex).ok, false);
  assert.equal((inspectUiBundle(noIndex) as { problem?: string }).problem, 'missing');
  assert.equal((inspectUiBundle(noIndex) as { reason?: string }).reason, 'index_missing');

  const emptyIndex = path.join(tempDir('empty-index'), 'ui');
  writeFile(path.join(emptyIndex, 'index.html'), '   \n');
  writeFile(path.join(emptyIndex, 'assets', 'app.js'), 'x');
  const empty = inspectUiBundle(emptyIndex);
  assert.equal(empty.ok, false);
  assert.equal((empty as { problem?: string }).problem, 'invalid');
  assert.equal((empty as { reason?: string }).reason, 'index_empty');

  const noAssets = path.join(tempDir('no-assets'), 'ui');
  writeFile(path.join(noAssets, 'index.html'), FIXTURE_HTML);
  const missingAssets = inspectUiBundle(noAssets);
  assert.equal(missingAssets.ok, false);
  assert.equal((missingAssets as { reason?: string }).reason, 'assets_missing');

  const emptyAssetsDir = path.join(tempDir('empty-assets'), 'ui');
  writeFile(path.join(emptyAssetsDir, 'index.html'), FIXTURE_HTML);
  mkdirSync(path.join(emptyAssetsDir, 'assets'));
  const emptyAssets = inspectUiBundle(emptyAssetsDir);
  assert.equal(emptyAssets.ok, false);
  assert.equal((emptyAssets as { reason?: string }).reason, 'assets_empty');

  const unreadableIndex = path.join(tempDir('bad-index'), 'ui');
  mkdirSync(path.join(unreadableIndex, 'index.html'), { recursive: true });
  writeFile(path.join(unreadableIndex, 'assets', 'app.js'), 'x');
  const unreadable = inspectUiBundle(unreadableIndex);
  assert.equal(unreadable.ok, false);
  assert.equal((unreadable as { reason?: string }).reason, 'index_unreadable');
});

test('the CSP hash follows the actual index.html inline script', () => {
  const one = inspectUiBundle(makeUi('csp-one', '<html><head><script>a=1</script></head></html>'));
  const two = inspectUiBundle(makeUi('csp-two', '<html><head><script>b=2</script></head></html>'));
  assert.equal(one.ok, true);
  assert.equal(two.ok, true);
  if (!one.ok || !two.ok) return;
  assert.ok(one.bundle.shellCsp.includes(scriptHash('a=1')));
  assert.ok(!one.bundle.shellCsp.includes(scriptHash('b=2')));
  assert.ok(two.bundle.shellCsp.includes(scriptHash('b=2')));
  assert.notEqual(one.bundle.shellCsp, two.bundle.shellCsp);
});

test('servingModeFor only selects Vite for an unpackaged shell with a URL', () => {
  assert.deepEqual(servingModeFor({ packaged: false, env: { HERMIT_DESKTOP_URL: 'http://localhost:5173' } }), {
    mode: 'vite',
    viteUrl: 'http://localhost:5173',
  });
  assert.deepEqual(servingModeFor({ packaged: false, env: { HERMIT_DESKTOP_URL: '  ' } }), {
    mode: 'local',
    viteUrl: '',
  });
  assert.deepEqual(servingModeFor({ packaged: false, env: {} }), { mode: 'local', viteUrl: '' });
  assert.deepEqual(servingModeFor({ packaged: true, env: { HERMIT_DESKTOP_URL: 'http://localhost:5173' } }), {
    mode: 'local',
    viteUrl: '',
  });
});

test('resolveUiDirectory fixes packaged resources and allows dev overrides only unpackaged', () => {
  assert.equal(
    resolveUiDirectory({
      packaged: true,
      appPath: '/repo/desktop',
      resourcesPath: '/Applications/Hermit.app/Contents/Resources',
      env: { HERMIT_DESKTOP_UI_DIR: '/tmp/evil' },
    }),
    '/Applications/Hermit.app/Contents/Resources/ui',
  );
  assert.equal(
    resolveUiDirectory({
      packaged: false,
      appPath: '/repo/desktop',
      resourcesPath: '/unused',
      env: {},
    }),
    path.resolve('/repo/web/dist'),
  );
  assert.equal(
    resolveUiDirectory({
      packaged: false,
      appPath: '/repo/desktop',
      resourcesPath: '/unused',
      env: { HERMIT_DESKTOP_UI_DIR: '/tmp/ui-alt' },
    }),
    path.resolve('/tmp/ui-alt'),
  );
});

test('proxy fetch always bypasses custom protocol handlers and keeps the request', async () => {
  const request = new Request('http://127.0.0.1:8787/api/health');
  let seenRequest: Request | null = null;
  let seenInit: { bypassCustomProtocolHandlers: boolean } | null = null;
  const response = await fetchProxied(async (input, init) => {
    seenRequest = input;
    seenInit = init;
    return new Response('ok');
  }, request);
  assert.equal(seenRequest, request);
  assert.deepEqual(seenInit, { bypassCustomProtocolHandlers: true });
  assert.deepEqual(PROXY_FETCH_OPTIONS, { bypassCustomProtocolHandlers: true });
  assert.equal(await response.text(), 'ok');
});

test('proxies API, WebSocket and non-GET paths with query and body intact', async () => {
  const { handler, fetched, logs } = makeHandler();
  const cases: Array<{ request: Request; path: string }> = [
    { request: new Request('http://127.0.0.1:8787/api/health?x=1', { method: 'GET' }), path: '/api/health' },
    { request: new Request('http://127.0.0.1:8787/api', { method: 'GET' }), path: '/api' },
    { request: new Request('http://127.0.0.1:8787/api%2Fhealth', { method: 'GET' }), path: '/api%2Fhealth' },
    { request: new Request('http://127.0.0.1:8787/%61pi/health', { method: 'GET' }), path: '/%61pi/health' },
    { request: new Request('http://127.0.0.1:8787/ws?ticket=t1', { method: 'GET' }), path: '/ws' },
    { request: new Request('http://127.0.0.1:8787/ws/term?ticket=t2', { method: 'GET' }), path: '/ws/term' },
    {
      request: new Request('http://127.0.0.1:8787/assets/app.js', {
        method: 'POST',
        body: 'upload',
        headers: { 'Content-Type': 'text/plain', Authorization: 'Bearer secret' },
      }),
      path: '/assets/app.js',
    },
  ];
  for (const item of cases) {
    const response = await handler(item.request);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-server-custom'), 'yes');
    assert.equal(await response.text(), `proxied:${item.path}`);
  }
  assert.equal(fetched.length, cases.length);
  for (const call of fetched) {
    assert.equal(call.init.bypassCustomProtocolHandlers, true);
  }
  assert.equal(await fetched[0]?.request.text(), '');
  assert.deepEqual(fetched[6]?.request.headers.get('authorization'), 'Bearer secret');
  assert.equal(fetched[5]?.request.url, 'http://127.0.0.1:8787/ws/term?ticket=t2');
  assert.equal(logs.length, 0);
});

test('preserves proxy status, headers and streaming response', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('one'));
      controller.enqueue(new TextEncoder().encode('two'));
      controller.close();
    },
  });
  const { handler } = makeHandler({
    fetch: async () =>
      new Response(body, {
        status: 201,
        headers: { 'Content-Type': 'text/event-stream', 'X-Server-Custom': 'stream' },
      }),
  });
  const response = await handler(new Request('http://127.0.0.1:8787/api/stream'));
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('x-server-custom'), 'stream');
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  assert.equal(await response.text(), 'onetwo');
});

test('serves index for SPA routes with hashed CSP and no-cache', async () => {
  const { handler, fetched, logs } = makeHandler();
  for (const pathname of ['/', '/pair', '/session/abc?x=1']) {
    const response = await handler(new Request(`http://127.0.0.1:8787${pathname}`));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'no-cache');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    const csp = response.headers.get('content-security-policy') ?? '';
    assert.ok(csp.includes(scriptHash(INLINE)));
    assert.doesNotMatch(/script-src ([^;]+)/.exec(csp)?.[1] ?? '', /unsafe-inline/);
    assert.equal(await response.text(), FIXTURE_HTML);
  }
  assert.equal(fetched.length, 0);
  assert.equal(logs.length, 0);
});

test('HEAD returns headers without a body for index and files', async () => {
  const { handler } = makeHandler();
  const indexHead = await handler(new Request('http://127.0.0.1:8787/', { method: 'HEAD' }));
  assert.equal(indexHead.status, 200);
  assert.equal(indexHead.headers.get('content-length'), String(new TextEncoder().encode(FIXTURE_HTML).byteLength));
  assert.equal(await indexHead.text(), '');

  const fileHead = await handler(new Request('http://127.0.0.1:8787/assets/app.js', { method: 'HEAD' }));
  assert.equal(fileHead.status, 200);
  assert.equal(fileHead.headers.get('content-length'), '17');
  assert.equal(await fileHead.text(), '');
});

test('serves assets immutable and root files with hour cache', async () => {
  const { handler } = makeHandler();
  const asset = await handler(new Request('http://127.0.0.1:8787/assets/app.js'));
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const assetCsp = asset.headers.get('content-security-policy') ?? '';
  assert.doesNotMatch(assetCsp, /sha256-/);
  assert.equal(await asset.text(), 'window.__asset=1;');

  const icon = await handler(new Request('http://127.0.0.1:8787/favicon.ico?cachebust=1'));
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/x-icon');
  assert.equal(icon.headers.get('cache-control'), 'public, max-age=3600');
  assert.equal(icon.headers.get('content-length'), '4');

  const htmlFile = await handler(new Request('http://127.0.0.1:8787/index.html'));
  assert.equal(htmlFile.status, 200);
  assert.equal(htmlFile.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(htmlFile.headers.get('cache-control'), 'no-cache');
  assert.ok((htmlFile.headers.get('content-security-policy') ?? '').includes(scriptHash(INLINE)));
  assert.equal(await htmlFile.text(), FIXTURE_HTML);
});

test('missing assets and files return 404 without falling back to the server or index', async () => {
  const { handler, fetched, logs } = makeHandler();
  const asset = await handler(new Request('http://127.0.0.1:8787/assets/missing.js?token=secret'));
  assert.equal(asset.status, 404);
  assert.equal(fetched.length, 0);
  assert.deepEqual(logs[0], {
    event: 'ui_request_failed',
    data: { path: '/assets/missing.js', status: 404, reason: 'not_found' },
  });
  assert.ok(!JSON.stringify(logs).includes('secret'));
  assert.ok(!JSON.stringify(logs).includes('?'));

  const root = await handler(new Request('http://127.0.0.1:8787/missing.png'));
  assert.equal(root.status, 404);
  assert.equal(fetched.length, 0);

  const directory = await handler(new Request('http://127.0.0.1:8787/assets/'));
  assert.equal(directory.status, 404);
  assert.equal(directory.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal((logs.at(-1)?.data as { reason?: string } | undefined)?.reason, 'directory');
});

test('rejects traversal, encoded dots, backslashes, NUL and double encoding safely', async () => {
  const { root, handler, fetched } = makeHandler();
  const parent = path.dirname(root);
  writeFile(path.join(parent, 'secret.txt'), 'top-secret');
  writeFile(path.join(parent, 'ui-evil', 'secret.txt'), 'evil-secret');

  // Encoded slashes survive WHATWG URL normalization and exercise the
  // single-decode path check through the real Request object.
  const bad = [
    'http://127.0.0.1:8787/assets/%2e%2e%2fsecret.txt',
    'http://127.0.0.1:8787/%2e%2e%2fsecret.txt',
    'http://127.0.0.1:8787/a%5c..%5cb',
    'http://127.0.0.1:8787/a%00b',
    'http://127.0.0.1:8787/%',
  ];
  for (const url of bad) {
    const response = await handler(new Request(url));
    assert.equal(response.status, 400, url);
    assert.ok(!(await response.text()).includes('secret'));
  }
  // WHATWG URL normalization turns %2e%2e segments into `..` before the
  // handler; they collapse to a missing path and still never read the file.
  const normalized = await handler(new Request('http://127.0.0.1:8787/assets/%2e%2e/secret.txt'));
  assert.equal(normalized.status, 404);
  assert.ok(!(await normalized.text()).includes('secret'));
  const doubleEncoded = await handler(new Request('http://127.0.0.1:8787/%252e%252e/secret.txt'));
  assert.equal(doubleEncoded.status, 404);
  assert.ok(!(await doubleEncoded.text()).includes('secret'));
  const prefixLookalike = await handler(new Request('http://127.0.0.1:8787/ui-evil/secret.txt'));
  assert.equal(prefixLookalike.status, 404);
  assert.equal(fetched.length, 0);
});

test('rejects symlinks that leave the UI root or point at directories', async () => {
  const { root, handler } = makeHandler();
  const parent = path.dirname(root);
  const outside = path.join(parent, 'outside-secret.txt');
  writeFile(outside, 'outside-secret');
  symlinkSync(outside, path.join(root, 'escape.txt'));
  symlinkSync(path.join(root, 'assets'), path.join(root, 'dir-link.txt'));

  const outsideLink = await handler(new Request('http://127.0.0.1:8787/escape.txt'));
  assert.equal(outsideLink.status, 404);
  assert.ok(!(await outsideLink.text()).includes('outside-secret'));

  const dirLink = await handler(new Request('http://127.0.0.1:8787/dir-link.txt'));
  assert.equal(dirLink.status, 404);
});

test('logs proxy failures without query, token or body', async () => {
  const { handler, logs } = makeHandler({
    fetch: async () => {
      throw Object.assign(new TypeError('failed http://127.0.0.1:8787/api/echo?token=secret'), {
        code: 'ERR_CONNECTION_REFUSED',
      });
    },
  });
  const response = await handler(
    new Request('http://127.0.0.1:8787/api/echo?token=secret', {
      method: 'POST',
      body: JSON.stringify({ text: 'private-body' }),
      headers: { Authorization: 'Bearer secret-token' },
    }),
  );
  assert.equal(response.status, 502);
  // The UI translates from the stable code; the body never carries an English
  // sentence for the user to see.
  assert.deepEqual(await response.json(), {
    error: '无法连接 Hermit 服务，请稍后重试',
    code: 'server_unreachable',
  });
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.event, 'server_proxy_failed');
  assert.deepEqual(logs[0]?.data, {
    method: 'POST',
    path: '/api/echo',
    error: 'ERR_CONNECTION_REFUSED',
  });
  const serialized = JSON.stringify(logs);
  for (const secret of ['secret-token', 'private-body', '?token', '127.0.0.1:8787/api/echo?']) {
    assert.ok(!serialized.includes(secret), secret);
  }
});

test('logs Chromium net.fetch failures by stable net error token', async () => {
  const { handler, logs } = makeHandler({
    fetch: async () => {
      throw new Error('net::ERR_CONNECTION_REFUSED');
    },
  });
  const response = await handler(new Request('http://127.0.0.1:8787/api/sessions?token=secret'));
  assert.equal(response.status, 502);
  assert.deepEqual(logs[0]?.data, {
    method: 'GET',
    path: '/api/sessions',
    error: 'net::ERR_CONNECTION_REFUSED',
  });
});

test('other origins pass straight through without local UI headers or logs', async () => {
  const { handler, logs } = makeHandler({
    fetch: async (request, init) => {
      assert.deepEqual(init, { bypassCustomProtocolHandlers: true });
      assert.equal(new URL(request.url).pathname, '/logo.png');
      return new Response(null, {
        status: 204,
        headers: { 'X-External': 'yes' },
      });
    },
  });
  const response = await handler(new Request('https://cdn.example.com/logo.png?token=leak'));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('x-external'), 'yes');
  assert.equal(response.headers.get('content-security-policy'), null);
  assert.equal(response.headers.get('x-content-type-options'), null);
  assert.equal(await response.text(), '');
  assert.equal(logs.length, 0);
});

test('external proxy failure returns 502 without logging its URL', async () => {
  const { handler, logs } = makeHandler({
    fetch: async () => {
      throw new Error('external http://cdn.example.com/x?token=leak');
    },
  });
  const response = await handler(new Request('https://cdn.example.com/x?token=leak'));
  assert.equal(response.status, 502);
  assert.equal(logs.length, 0);
});

test('ui_request_failed is throttled per path and status', async () => {
  let clock = 1_000;
  const { handler, logs } = makeHandler({ now: () => clock });
  const missing = () => handler(new Request('http://127.0.0.1:8787/assets/missing.js'));
  await missing();
  await missing();
  assert.equal(logs.length, 1);
  clock += 4_999;
  await missing();
  assert.equal(logs.length, 1);
  clock += 1;
  await missing();
  assert.equal(logs.length, 2);
  await handler(new Request('http://127.0.0.1:8787/missing.png'));
  assert.equal(logs.length, 3);
});

test('desktop log level mapping covers the local UI events', () => {
  assert.equal(desktopEventLevel('ui_bundle_missing'), 'error');
  assert.equal(desktopEventLevel('ui_bundle_invalid'), 'error');
  assert.equal(desktopEventLevel('ui_load_failed'), 'warn');
  assert.equal(desktopEventLevel('server_proxy_failed'), 'warn');
  assert.equal(desktopEventLevel('ui_request_failed'), 'info');
});
