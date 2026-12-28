import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEV_BOOTSTRAP_SCRIPT,
  STATIC_SECURITY_HEADERS,
  cacheControlFor,
  contentSecurityPolicy,
  contentTypeFor,
  hasExplicitContentType,
  inlineScriptHashes,
  isPathInside,
  planAppRequest,
  scriptHash,
  securityHeaders,
  shellDelivery,
} from '../../packages/web-shell/src/index.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const sourceIndex = fs.readFileSync(path.join(repoRoot, 'web', 'index.html'), 'utf8');

test('hashes only inline scripts and keeps src scripts out', () => {
  const html = [
    '<script src="/assets/app.js"></script>',
    '<script>window.__HERMIT_DEV__=true</script>',
    '<script type="module" src="/assets/index.js"></script>',
  ].join('');
  assert.deepEqual(inlineScriptHashes(html), [scriptHash('window.__HERMIT_DEV__=true')]);
});

test('keeps script-src closed unless a hash is supplied', () => {
  const policy = contentSecurityPolicy();
  assert.match(policy, /script-src 'self';/);
  const scriptSrc = /script-src ([^;]+)/.exec(policy)?.[1] ?? '';
  assert.doesNotMatch(scriptSrc, /unsafe-inline/);
  assert.doesNotMatch(scriptSrc, /unsafe-eval/);
});

test('adds supplied hashes to script-src', () => {
  const policy = contentSecurityPolicy([scriptHash('a()')]);
  assert.match(policy, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
});

test('blocks plugins, framing and base rewriting', () => {
  const policy = contentSecurityPolicy();
  assert.match(policy, /object-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /base-uri 'self'/);
  assert.match(policy, /form-action 'self'/);
});

test('allows the local socket and worker paths the app uses', () => {
  const policy = contentSecurityPolicy();
  assert.match(policy, /connect-src 'self' ws: wss:/);
  assert.match(policy, /worker-src 'self' blob:/);
  assert.match(policy, /img-src 'self' data: blob: http: https:/);
});

test('source web/index.html hashes its single inline bootstrap script', () => {
  const hashes = inlineScriptHashes(sourceIndex);
  assert.equal(hashes.length, 1);
  assert.match(hashes[0] ?? '', /^'sha256-[A-Za-z0-9+/=]+'$/);
  const plain = shellDelivery(sourceIndex, { dev: false });
  assert.equal(plain.html, sourceIndex);
  assert.equal(plain.csp, contentSecurityPolicy(hashes));
  const scriptSrc = /script-src ([^;]+)/.exec(plain.csp)?.[1] ?? '';
  assert.equal(scriptSrc.split(' ').length, 2);
  assert.doesNotMatch(scriptSrc, /unsafe-inline/);
  const distIndex = path.join(repoRoot, 'web', 'dist', 'index.html');
  if (fs.existsSync(distIndex)) {
    const built = fs.readFileSync(distIndex, 'utf8');
    assert.deepEqual(inlineScriptHashes(built), hashes, 'built index keeps the source inline script hash');
  }
});

test('dev delivery injects the flag script and hashes it too', () => {
  const dev = shellDelivery(sourceIndex, { dev: true });
  assert.ok(dev.html.includes(`<script>${DEV_BOOTSTRAP_SCRIPT}</script></head>`));
  assert.equal(dev.html.replace(`<script>${DEV_BOOTSTRAP_SCRIPT}</script></head>`, '</head>'), sourceIndex);
  assert.equal(dev.csp, contentSecurityPolicy([...inlineScriptHashes(sourceIndex), scriptHash(DEV_BOOTSTRAP_SCRIPT)]));
  assert.ok(inlineScriptHashes(dev.html).includes(scriptHash(DEV_BOOTSTRAP_SCRIPT)));
  assert.ok(inlineScriptHashes(sourceIndex).every((hash) => dev.csp.includes(hash)));
});

test('a document without </head> is not modified but still gets the dev hash', () => {
  const noHead = '<html><body><script>a=1</script></body></html>';
  const dev = shellDelivery(noHead, { dev: true });
  assert.equal(dev.html, noHead);
  assert.ok(dev.csp.includes(scriptHash(DEV_BOOTSTRAP_SCRIPT)));
});

test('classifies API, WebSocket and non-GET requests as proxy', () => {
  for (const method of ['GET', 'HEAD']) {
    for (const pathname of ['/api', '/api/', '/api/health', '/ws', '/ws/term']) {
      assert.deepEqual(planAppRequest(method, pathname), { action: 'proxy' }, `${method} ${pathname}`);
    }
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    assert.deepEqual(planAppRequest(method, '/assets/app.js'), { action: 'proxy' });
    assert.deepEqual(planAppRequest(method, '/'), { action: 'proxy' });
  }
});

test('decodes the path once before proxy classification', () => {
  assert.deepEqual(planAppRequest('GET', '/api%2Fhealth'), { action: 'proxy' });
  assert.deepEqual(planAppRequest('GET', '/%61pi/health'), { action: 'proxy' });
  assert.deepEqual(planAppRequest('GET', '/%77s/term'), { action: 'proxy' });
  // Prefix lookalikes stay local.
  assert.deepEqual(planAppRequest('GET', '/apiX'), { action: 'index' });
  assert.deepEqual(planAppRequest('GET', '/wsX'), { action: 'index' });
});

test('classifies local static files and SPA routes', () => {
  assert.deepEqual(planAppRequest('GET', '/'), { action: 'index' });
  assert.deepEqual(planAppRequest('GET', '/pair'), { action: 'index' });
  assert.deepEqual(planAppRequest('GET', '/session/abc'), { action: 'index' });
  assert.deepEqual(planAppRequest('HEAD', '/'), { action: 'index' });
  assert.deepEqual(planAppRequest('GET', '/assets/app.js'), {
    action: 'file',
    relativePath: 'assets/app.js',
    category: 'asset',
    extension: '.js',
  });
  assert.deepEqual(planAppRequest('GET', '/assets/app'), {
    action: 'file',
    relativePath: 'assets/app',
    category: 'asset',
    extension: '',
  });
  assert.deepEqual(planAppRequest('GET', '/favicon.ico'), {
    action: 'file',
    relativePath: 'favicon.ico',
    category: 'root',
    extension: '.ico',
  });
  assert.deepEqual(planAppRequest('GET', '/manifest.webmanifest'), {
    action: 'file',
    relativePath: 'manifest.webmanifest',
    category: 'root',
    extension: '.webmanifest',
  });
  assert.deepEqual(planAppRequest('GET', '/unknown.ext'), {
    action: 'file',
    relativePath: 'unknown.ext',
    category: 'root',
    extension: '.ext',
  });
});

test('directory requests under assets never list or fall back to index', () => {
  assert.deepEqual(planAppRequest('GET', '/assets'), { action: 'reject', status: 404, reason: 'directory' });
  assert.deepEqual(planAppRequest('GET', '/assets/'), { action: 'reject', status: 404, reason: 'directory' });
  assert.deepEqual(planAppRequest('GET', '/assets/sub/'), { action: 'reject', status: 404, reason: 'directory' });
  assert.deepEqual(planAppRequest('GET', '/assets//app.js'), {
    action: 'reject',
    status: 404,
    reason: 'path_shape',
  });
});

test('rejects traversal, encoded dots, backslashes, NUL and malformed encoding', () => {
  const bad = [
    '/../etc/passwd',
    '/assets/../secret',
    '/%2e%2e/etc/passwd',
    '/assets/%2e%2e/secret',
    '/%2E%2E/secret',
    '/a%5c..%5cb',
    '/a\\b',
    '/a%00b',
    '/%',
    'not-a-path',
  ];
  for (const pathname of bad) {
    const plan = planAppRequest('GET', pathname);
    assert.equal(plan.action, 'reject', pathname);
    assert.equal(plan.action === 'reject' ? plan.status : 0, 400, pathname);
  }
});

test('double-encoded dots stay literal and never escape the UI root', () => {
  const plan = planAppRequest('GET', '/%252e%252e/secret.txt');
  assert.equal(plan.action, 'file');
  if (plan.action === 'file') {
    assert.equal(plan.relativePath, '%2e%2e/secret.txt');
    assert.equal(plan.category, 'root');
  }
});

test('serves MIME types for every extension a real web/dist emits', () => {
  assert.equal(contentTypeFor('index.html'), 'text/html; charset=utf-8');
  assert.equal(contentTypeFor('assets/app.js'), 'text/javascript; charset=utf-8');
  assert.equal(contentTypeFor('assets/app.mjs'), 'text/javascript; charset=utf-8');
  assert.equal(contentTypeFor('assets/app.css'), 'text/css; charset=utf-8');
  assert.equal(contentTypeFor('assets/app.png'), 'image/png');
  assert.equal(contentTypeFor('favicon.ico'), 'image/x-icon');
  assert.equal(contentTypeFor('manifest.webmanifest'), 'application/manifest+json; charset=utf-8');
  assert.equal(contentTypeFor('assets/font.woff2'), 'font/woff2');
  assert.equal(contentTypeFor('assets/font.woffe'), 'application/octet-stream');
  assert.equal(contentTypeFor('assets/icon.svg'), 'image/svg+xml; charset=utf-8');
  assert.equal(contentTypeFor('assets/data.json'), 'application/json; charset=utf-8');
  assert.equal(hasExplicitContentType('assets/app.js'), true);
  assert.equal(hasExplicitContentType('assets/unknown.xyz'), false);

  // Built assets are not guaranteed in `pnpm test:unit` (build runs after),
  // but when present every extension they actually use must be mapped.
  const dist = path.join(repoRoot, 'web', 'dist');
  if (fs.existsSync(dist)) {
    const visit = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) visit(full);
        else if (entry.isFile()) {
          assert.ok(
            hasExplicitContentType(entry.name),
            `web/dist emits unmapped extension ${path.relative(dist, full)}`,
          );
        }
      }
    };
    visit(dist);
  }
});

test('cache headers distinguish index, immutable assets and root files', () => {
  assert.equal(cacheControlFor('index'), 'no-cache');
  assert.equal(cacheControlFor('asset', '.js'), 'public, max-age=31536000, immutable');
  assert.equal(cacheControlFor('root', '.html'), 'no-cache');
  assert.equal(cacheControlFor('root', '.png'), 'public, max-age=3600');
});

test('security headers include the shared baseline and chosen CSP', () => {
  const headers = securityHeaders(contentSecurityPolicy());
  assert.deepEqual(
    { ...STATIC_SECURITY_HEADERS },
    {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    },
  );
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['Referrer-Policy'], 'no-referrer');
  assert.equal(headers['X-Frame-Options'], 'DENY');
  assert.equal(headers['Content-Security-Policy'], contentSecurityPolicy());
});

test('isPathInside rejects prefix lookalikes and parents', () => {
  assert.equal(isPathInside('/tmp/ui', '/tmp/ui'), true);
  assert.equal(isPathInside('/tmp/ui', '/tmp/ui/assets/app.js'), true);
  assert.equal(isPathInside('/tmp/ui', '/tmp/ui-evil/secret.txt'), false);
  assert.equal(isPathInside('/tmp/ui', '/tmp/ui/../ui-evil/secret.txt'), false);
  assert.equal(isPathInside('/tmp/ui', '/tmp/other'), false);
});

test('a legacy UI bundle is delivered unchanged by the new server contract', () => {
  // Stand-in for an older web/dist: different inline script, old asset names.
  const legacyHtml = [
    '<!doctype html><html><head>',
    '<script>window.__LEGACY_THEME__="dark"</script>',
    '</head><body><div id="root"></div>',
    '<script type="module" src="/assets/legacy-index-0000.js"></script>',
    '</body></html>',
  ].join('');
  const hashes = inlineScriptHashes(legacyHtml);
  const delivery = shellDelivery(legacyHtml, { dev: false });
  assert.equal(delivery.html, legacyHtml);
  assert.equal(delivery.csp, contentSecurityPolicy(hashes));
  assert.notEqual(delivery.csp, shellDelivery(sourceIndex, { dev: false }).csp);

  // Routes and API paths an old client uses are still classified the same.
  assert.deepEqual(planAppRequest('GET', '/'), { action: 'index' });
  assert.deepEqual(planAppRequest('GET', '/pair'), { action: 'index' });
  assert.deepEqual(planAppRequest('GET', '/session/legacy'), { action: 'index' });
  for (const pathname of ['/api/meta', '/api/sessions', '/api/diagnostics/client-log', '/ws', '/ws/term']) {
    assert.deepEqual(planAppRequest('GET', pathname), { action: 'proxy' }, pathname);
  }
  const asset = planAppRequest('GET', '/assets/legacy-index-0000.js');
  assert.equal(asset.action, 'file');
  assert.equal(contentTypeFor('assets/legacy-index-0000.js'), 'text/javascript; charset=utf-8');
});
