import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SessionDetail } from '@hermit/protocol';
import { api, exportDiagnostics, imageUrl, setToken } from '../../web/src/api.ts';
import { ClientLogger } from '../../web/src/diagnostics/clientLog.ts';
import { fetchExportStream, inlineImagesLocal, resolveExportImageUrls } from '../../web/src/export/export-client.ts';
import { buildExportWorkerRequest, exportImageFetchUrl } from '../../web/src/export/export-image-urls.ts';
import { currentExportOptions, downloadExportStream } from '../../web/src/export/session-export.ts';
import { loadNativeToken } from '../../web/src/mobile.ts';
import {
  resetServerBaseForTests,
  serverAssetUrl,
  serverOrigin,
  setServerBaseForTests,
} from '../../web/src/serverBase.ts';
import { resolveImageDisplayState } from '../../web/src/utils/markdown-images.ts';
import { fetchImageBlob } from '../../web/src/utils/image-fetch.ts';

const BASE = 'https://server.example:8443';
const scope = globalThis as unknown as Record<string, unknown>;
const previousWindow = scope.window;
const previousFetch = globalThis.fetch;
const previousLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const previousFileReaderDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'FileReader');
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

function restoreProperty(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else Reflect.deleteProperty(globalThis, name);
}

function setWindow(value: unknown): void {
  if (value === undefined) Reflect.deleteProperty(globalThis, 'window');
  else Reflect.set(globalThis, 'window', value);
}

function memoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, String(value));
    },
  };
}

test.beforeEach(() => {
  resetServerBaseForTests();
  setServerBaseForTests(BASE);
});

test.afterEach(() => {
  resetServerBaseForTests();
  setWindow(previousWindow);
  globalThis.fetch = previousFetch;
  restoreProperty('localStorage', previousLocalStorageDescriptor);
  restoreProperty('FileReader', previousFileReaderDescriptor);
});

test.after(() => {
  resetServerBaseForTests();
  setWindow(previousWindow);
  globalThis.fetch = previousFetch;
  restoreProperty('localStorage', previousLocalStorageDescriptor);
  restoreProperty('FileReader', previousFileReaderDescriptor);
});

test('api request, cached, index, upload, diagnostics and export prepare use the server base', async () => {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const path = new URL(url).pathname;
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
    if (path === '/api/meta') return new Response('{}', { status: 200 });
    if (path === '/api/sessions/s1') return new Response('{}', { status: 200 });
    if (path === '/api/projects') return new Response('[]', { status: 200 });
    if (path === '/api/sessions/changes') return new Response('{}', { status: 200 });
    if (path === '/api/attachments') {
      return new Response(
        JSON.stringify({
          image: { id: 'img-1', url: '/api/attachments/img-1', mediaType: 'image/png', byteLength: 1 },
        }),
        {
          status: 200,
        },
      );
    }
    if (path === '/api/diagnostics/export') {
      return new Response('bundle', {
        status: 200,
        headers: { 'content-disposition': 'attachment; filename="diag.jsonl.gz"' },
      });
    }
    if (path === '/api/sessions/s1/export/prepare') {
      return new Response(
        JSON.stringify({
          liveGap: false,
          liveItems: 0,
          transcriptVersion: null,
          streamUrl: '/api/sessions/s1/export/stream?format=html',
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  await api.meta();
  await api.session('s1');
  await api.projectsWithIndex();
  await api.sessionChanges(['s1', 's2']);
  await api.uploadAttachment(new Blob(['x'], { type: 'image/png' }), 'shot.png');
  const exported = await exportDiagnostics({ sources: ['server', 'desktop'], since: '2026-01-01' });
  const prepared = await api.prepareSessionExport('s1', { format: 'html', locale: 'zh-CN' });

  assert.deepEqual(
    calls.map((call) => call.url),
    [
      `${BASE}/api/meta`,
      `${BASE}/api/sessions/s1`,
      `${BASE}/api/projects`,
      `${BASE}/api/sessions/changes`,
      `${BASE}/api/attachments?name=shot.png`,
      `${BASE}/api/diagnostics/export?sources=server%2Cdesktop&since=2026-01-01`,
      `${BASE}/api/sessions/s1/export/prepare?format=html&locale=zh-CN`,
    ],
  );
  assert.equal(calls[3]?.method, 'POST');
  assert.equal(calls[4]?.method, 'POST');
  assert.equal(exported.filename, 'diag.jsonl.gz');
  assert.equal(prepared.streamUrl, `${BASE}/api/sessions/s1/export/stream?format=html`);
  assert.equal(
    imageUrl({ id: '1', url: '/api/attachments/a', mediaType: 'image/png', byteLength: 1 }),
    `${BASE}/api/attachments/a`,
  );
  assert.equal(
    imageUrl({ id: '2', url: 'https://cdn.example/a.png', mediaType: 'image/png', byteLength: 1 }),
    'https://cdn.example/a.png',
  );
});

test('tokenAccepted checks /api/health through the server base', async () => {
  const calls: Array<{ url: string; auth: string | null }> = [];
  setWindow({ location: { origin: 'http://127.0.0.1:8787' }, hermitDesktop: { getToken: () => 'token-a' } });
  const { tokenAccepted } = await import('../../web/src/ws.ts');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      auth: new Headers(init?.headers).get('authorization'),
    });
    return new Response(null, { status: calls.length === 1 ? 401 : 200 });
  }) as typeof fetch;

  assert.equal(await tokenAccepted(), false);
  assert.equal(await tokenAccepted(), true);
  assert.deepEqual(calls, [
    { url: `${BASE}/api/health`, auth: 'Bearer token-a' },
    { url: `${BASE}/api/health`, auth: 'Bearer token-a' },
  ]);
});

test('clientLog posts events through the server base with sanitized protocol fields', async () => {
  const calls: Array<{
    url: string;
    body: { events: Array<{ msg: string; level?: string; data?: Record<string, unknown> }> };
  }> = [];
  const logger = new ClientLogger({
    timerMs: 0,
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response('{}', { status: 202 });
    },
    getToken: () => 'log-token',
    descriptor: () => ({ clientId: 'tab-test', app: 'web' }),
  });
  logger.log('warn', 'server_base_invalid', { source: 'desktop', reason: 'invalid_origin', secret: 'must-not-send' });
  logger.log('warn', 'server_meta_invalid', { reason: 'invalid_capabilities' });
  logger.log('warn', 'server_capability_missing', { capability: 'resync' });
  await logger.flush();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${BASE}/api/diagnostics/client-log`);
  assert.deepEqual(
    calls[0]?.body.events.map((event) => ({ msg: event.msg, level: event.level, data: event.data })),
    [
      { msg: 'server_base_invalid', level: 'warn', data: { source: 'desktop', reason: 'invalid_origin' } },
      { msg: 'server_meta_invalid', level: 'warn', data: { reason: 'invalid_capabilities' } },
      { msg: 'server_capability_missing', level: 'warn', data: { capability: 'resync' } },
    ],
  );
  assert.equal(JSON.stringify(calls[0]?.body).includes('must-not-send'), false);
});

test('ready markdown images and lightbox fetches resolve through the server base', async () => {
  assert.deepEqual(resolveImageDisplayState({ status: 'ready', url: '/api/files/image?sig=abc', name: 'shot.png' }), {
    status: 'ready',
    url: `${BASE}/api/files/image?sig=abc`,
    name: 'shot.png',
  });
  assert.deepEqual(resolveImageDisplayState({ status: 'ready', url: 'https://cdn.example/a.png', name: 'a.png' }), {
    status: 'ready',
    url: 'https://cdn.example/a.png',
    name: 'a.png',
  });
  const loading = { status: 'loading' } as const;
  assert.equal(resolveImageDisplayState(loading), loading);

  const requests: string[] = [];
  const result = await fetchImageBlob('/api/files/image?sig=abc', (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Response(new Blob(['png'], { type: 'image/png' }), { status: 200 });
  }) as typeof fetch);
  assert.equal(requests[0], `${BASE}/api/files/image?sig=abc`);
  assert.equal(result.size, 3);
  await assert.rejects(
    () => fetchImageBlob('/api/files/missing', async () => new Response('missing', { status: 404 })),
    /图片读取失败/,
  );
});

test('session export origin, export stream and image helpers use the server base', async () => {
  assert.equal(currentExportOptions().origin, BASE);

  const chunks: Uint8Array[] = [];
  const requests: Array<{ url: string; auth: string | null }> = [];
  setWindow({
    location: { origin: 'http://127.0.0.1:8787' },
    hermitDesktop: { getToken: () => 'export-token' },
    showSaveFilePicker: async () => ({
      createWritable: async () => ({
        write: async (chunk: Uint8Array) => {
          chunks.push(chunk);
        },
        close: async () => {},
        abort: async () => {},
      }),
    }),
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      auth: new Headers(init?.headers).get('authorization'),
    });
    return new Response('export-bytes', { status: 200 });
  }) as typeof fetch;
  assert.equal(await downloadExportStream('/api/sessions/s1/export/stream?format=html', 'out.html'), true);
  assert.equal(requests[0]?.url, `${BASE}/api/sessions/s1/export/stream?format=html`);
  assert.equal(requests[0]?.auth, 'Bearer export-token');
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'export-bytes');

  const detail = {
    summary: {
      id: 's1',
      projectId: 'p',
      projectPath: '/repo',
      title: 'Session',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      messageCount: 1,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 1,
    },
    items: [
      {
        id: 'i1',
        kind: 'user',
        text: 'look',
        timestamp: null,
        images: [{ id: 'a', url: '/api/attachments/a', mediaType: 'image/png', byteLength: 1 }],
      },
    ],
  } as SessionDetail;
  assert.deepEqual(resolveExportImageUrls(detail), {
    '/api/attachments/a': `${BASE}/api/attachments/a`,
  });
  const request = buildExportWorkerRequest({
    id: 3,
    detail,
    format: 'html',
    options: currentExportOptions(),
    token: 'tok',
  });
  assert.equal(request.imageUrls?.['/api/attachments/a'], `${BASE}/api/attachments/a`);
  assert.equal(exportImageFetchUrl('/api/attachments/a', request.imageUrls), `${BASE}/api/attachments/a`);
  assert.equal(exportImageFetchUrl('/api/attachments/a', undefined), '/api/attachments/a');
  assert.equal(
    exportImageFetchUrl('/api/attachments/b', request.imageUrls),
    '/api/attachments/b',
    'an unmapped URL falls back to the original',
  );
  assert.equal(detail.items[0]?.kind === 'user' && detail.items[0].images?.[0]?.url, '/api/attachments/a');

  const inlineRequests: string[] = [];
  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob): void {
      void blob.arrayBuffer().then((buffer) => {
        this.result = `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(buffer).toString('base64')}`;
        this.onload?.();
      });
    }
  }
  Reflect.set(globalThis, 'FileReader', FakeFileReader);
  const inlined = await inlineImagesLocal(detail, 'tok', (async (input: RequestInfo | URL) => {
    inlineRequests.push(String(input));
    return new Response(new Blob(['png'], { type: 'image/png' }), { status: 200 });
  }) as typeof fetch);
  assert.deepEqual(inlineRequests, [`${BASE}/api/attachments/a`]);
  assert.deepEqual([...inlined.keys()], ['/api/attachments/a']);
  assert.match(inlined.get('/api/attachments/a') ?? '', /^data:image\/png;base64,/);

  const sink = {
    chunks: [] as Uint8Array[],
    write: async (chunk: Uint8Array) => {
      sink.chunks.push(chunk);
    },
    close: async () => {},
    abort: async () => {},
  };
  await fetchExportStream('/api/sessions/s1/export/stream?format=html', 'tok', sink, {
    fetchImpl: (async (input: RequestInfo | URL) => {
      inlineRequests.push(String(input));
      return new Response('ok', { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(inlineRequests.at(-1), `${BASE}/api/sessions/s1/export/stream?format=html`);
  assert.deepEqual(
    sink.chunks.map((chunk) => Buffer.from(chunk).toString('utf8')),
    ['ok'],
  );
});

test('mobile token keys use serverOrigin while browser localStorage keeps its own key', async () => {
  const storage = memoryStorage();
  Reflect.set(globalThis, 'localStorage', storage);
  const saved: Array<[string, string]> = [];
  const cleared: string[] = [];
  const loaded: string[] = [];
  const mobile = {
    serverOrigin: BASE,
    saveToken: async (origin: string, token: string) => {
      saved.push([origin, token]);
    },
    clearToken: async (origin: string) => {
      cleared.push(origin);
    },
    loadToken: async (origin: string) => {
      loaded.push(origin);
      return 'restored-token';
    },
  };
  setWindow({
    location: { origin: 'http://127.0.0.1:8787' },
    hermitMobile: mobile,
    setTimeout: globalThis.setTimeout.bind(globalThis),
  });
  resetServerBaseForTests();
  assert.equal(serverOrigin(), BASE);

  assert.equal(setToken('mobile-token'), true);
  assert.deepEqual(saved, [[BASE, 'mobile-token']]);
  assert.equal(storage.getItem('hermit.token'), 'mobile-token');
  assert.equal(
    await loadNativeToken(serverOrigin(), mobile as unknown as NonNullable<Parameters<typeof loadNativeToken>[1]>),
    'restored-token',
  );
  assert.deepEqual(loaded, [BASE]);

  assert.equal(setToken(''), true);
  assert.deepEqual(cleared, [BASE]);
  assert.equal(storage.getItem('hermit.token'), null);

  // Browser path: no native bridge calls, same localStorage key as before.
  setWindow({ location: { origin: BASE } });
  resetServerBaseForTests();
  assert.equal(setToken('browser-token'), true);
  assert.equal(storage.getItem('hermit.token'), 'browser-token');
  assert.equal(saved.length, 1);
  assert.equal(cleared.length, 1);
});

test('component consumers resolve server assets through serverAssetUrl and page routes stay relative', () => {
  const read = (path: string) => fs.readFileSync(`${repoRoot}web/src/${path}`, 'utf8');
  const expectations: Array<[string, string[]]> = [
    ['components/RightSidebar/FilesTab.tsx', ['src={serverAssetUrl(file.url)}']],
    [
      'components/preview/FilePreviewOverlay.tsx',
      ['serverAssetUrl(file.url!)', 'onClick={() => onOpenImage?.(serverAssetUrl(file.url!)'],
    ],
    ['components/extensions/shared.tsx', ['serverAssetUrl(lightRaw)', 'serverAssetUrl(iconUrlDark)']],
    ['components/MarkdownImage.tsx', ['resolveImageDisplayState(state)']],
    ['components/preview/ImageLightbox.tsx', ['serverAssetUrl(rawSource)', 'fetchImageBlob(']],
  ];
  for (const [file, snippets] of expectations) {
    const source = read(file);
    for (const snippet of snippets) assert.ok(source.includes(snippet), `${file} contains ${snippet}`);
  }

  assert.equal(serverAssetUrl('/api/files/image?a=1'), `${BASE}/api/files/image?a=1`);
  const bundle = read('components/TokenGate.tsx');
  assert.ok(bundle.includes("fetch(serverUrl('/api/local'))"));
  assert.ok(bundle.includes("location.assign('/pair')"));
  const phone = read('components/remote/PhonePanel.tsx');
  assert.ok(phone.includes('clearTokenFromNative(serverOrigin())'));
  const pair = read('PairPage.tsx');
  assert.ok(pair.includes('saveTokenToNative(serverOrigin(), result.token)'));
  const main = read('main.tsx');
  assert.ok(main.includes('loadNativeToken(serverOrigin(), bridge)'));
  assert.ok(main.includes('setServerBaseInvalidReporter((source) => {'));
  assert.ok(main.includes("logClientEvent('warn', 'server_base_invalid', { source, reason: 'invalid_origin' })"));
  assert.ok(main.includes('installServerCapabilities()'));

  const localExport = read('export/local-export.ts');
  assert.ok(localExport.includes('buildExportWorkerRequest({ id, detail, format, options, token })'));
  assert.ok(localExport.includes('target.postMessage(request)'));
  assert.ok(localExport.includes('inlineImagesLocal(detail, token)'));
  const worker = read('export/exportWorker.ts');
  assert.ok(worker.includes('exportImageFetchUrl(url, imageUrls)'));
  assert.ok(worker.includes('images.set(url, await toDataUrl(await response.blob()))'));
  assert.ok(!/fetch\(\s*url\b/.test(worker));
  const terminal = read('components/terminal/useTerminalSocket.ts');
  assert.ok(terminal.includes('serverWsUrl(`/ws/term?${query.toString()}`)'));
  assert.ok(!/location\.(protocol|host)\b/.test(terminal));
  const clientLog = read('diagnostics/clientLog.ts');
  assert.ok(!/fetchImpl\(\s*['"`]\//.test(clientLog));
  assert.ok(clientLog.includes("serverUrl('/api/diagnostics/client-log')"));

  // The only remaining direct root-relative fetch is the mobile-only update check.
  const sourceFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) sourceFiles.push(full);
    }
  };
  walk(`${repoRoot}web/src`);
  const directFetches: string[] = [];
  const origins: string[] = [];
  for (const file of sourceFiles) {
    const relative = file.slice(`${repoRoot}web/src/`.length);
    const source = fs.readFileSync(file, 'utf8');
    if (/fetch\(\s*['"`]\//.test(source)) directFetches.push(relative);
    if (relative !== 'serverBase.ts' && /location\.(origin|protocol|host)\b/.test(source)) origins.push(relative);
  }
  assert.deepEqual(directFetches, ['state/webUpdate.ts']);
  assert.deepEqual(origins, []);
  const update = read('state/webUpdate.ts');
  assert.ok(update.includes('if (!isMobileApp()) return;'));
  assert.ok(update.includes("fetch('/index.html'"));
});
