import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extensionIconRef, extensionIconUrl, readExtensionIcon } from './icons.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-extension-icons-'));
const plugin = path.join(root, 'plugin');
fs.mkdirSync(path.join(plugin, 'assets'), { recursive: true });

// The route only checks the extension; these bytes never have to decode.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const logo = path.join(plugin, 'assets', 'logo.png');
fs.writeFileSync(logo, PNG);

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function queryOf(url: string): Record<string, unknown> {
  return Object.fromEntries(new URL(url, 'http://localhost').searchParams);
}

test('a logo inside the package becomes a readable capability URL', () => {
  const url = extensionIconUrl(logo, plugin);
  assert.ok(url);
  assert.match(url, /^\/api\/extensions\/icon\?p=/);
  const ref = extensionIconRef(queryOf(url));
  assert.equal(ref?.mediaType, 'image/png');
  assert.ok(ref);
  assert.deepEqual(readExtensionIcon(ref), PNG);
});

test('the same file keeps the same URL across resolutions', () => {
  assert.equal(extensionIconUrl(logo, plugin), extensionIconUrl(logo, plugin));
});

test('a path outside the allowed roots is refused', () => {
  const outside = path.join(root, 'outside.png');
  fs.writeFileSync(outside, PNG);
  assert.equal(extensionIconUrl(outside, plugin), null);
  assert.equal(extensionIconUrl(path.join(plugin, '..', 'outside.png'), plugin), null);
  // A second root is allowed, as long as the file sits inside one of them.
  assert.ok(extensionIconUrl(outside, [plugin, root]));
});

test('missing files, unsupported formats and oversized files have no URL', () => {
  assert.equal(extensionIconUrl(path.join(plugin, 'assets', 'missing.png'), plugin), null);

  const svg = path.join(plugin, 'assets', 'icon.svg');
  fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.equal(extensionIconUrl(svg, plugin), null);

  const huge = path.join(plugin, 'assets', 'huge.png');
  fs.writeFileSync(huge, Buffer.alloc(2 * 1024 * 1024 + 1));
  assert.equal(extensionIconUrl(huge, plugin), null);
});

test('a tampered query is refused', () => {
  const url = extensionIconUrl(logo, plugin);
  assert.ok(url);
  const query = queryOf(url);
  assert.equal(extensionIconRef({ ...query, s: '999' }), null);
  assert.equal(extensionIconRef({ ...query, m: '0' }), null);
  assert.equal(extensionIconRef({ ...query, sig: 'A'.repeat(43) }), null);
  assert.equal(extensionIconRef({ ...query, p: Buffer.from('/etc/passwd').toString('base64url') }), null);
  assert.equal(extensionIconRef({}), null);
});

test('a file replaced after signing is refused', () => {
  const copy = path.join(plugin, 'assets', 'copy.png');
  fs.writeFileSync(copy, PNG);
  const url = extensionIconUrl(copy, plugin);
  assert.ok(url);
  fs.writeFileSync(copy, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]));
  assert.equal(extensionIconRef(queryOf(url)), null);
});
