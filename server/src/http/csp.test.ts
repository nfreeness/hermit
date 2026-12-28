import assert from 'node:assert/strict';
import test from 'node:test';
import { contentSecurityPolicy, inlineScriptHashes, scriptHash } from '@hermit/web-shell';

test('hashes only inline scripts', () => {
  const html = [
    '<script src="/assets/app.js"></script>',
    '<script>window.__HERMIT_DEV__=true</script>',
    '<script type="module" src="/assets/index.js"></script>',
  ].join('');
  const hashes = inlineScriptHashes(html);
  assert.deepEqual(hashes, [scriptHash('window.__HERMIT_DEV__=true')]);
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
