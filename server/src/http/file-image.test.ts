import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-file-image-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_TOKEN = 'file-image-test-token';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { MAX_IMAGE_PREVIEW_BYTES } = await import('./file-image-url.js');

const project = fs.realpathSync(fs.mkdtempSync(path.join(root, 'project-')));
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
fs.writeFileSync(path.join(project, 'shot.png'), PNG);
fs.writeFileSync(path.join(project, 'notes.txt'), 'hello');
// A sparse file keeps the over-limit case cheap while still starting with a
// valid PNG signature, so the read route classifies it as an image.
const bigImage = path.join(project, 'huge.png');
fs.writeFileSync(bigImage, PNG);
fs.truncateSync(bigImage, MAX_IMAGE_PREVIEW_BYTES + 1);

const deps = {
  runManager: { isRunning: () => false },
  transcript: {
    knownProjectPaths: () => new Set([project]),
    hasSession: () => false,
    transcriptFile: () => null,
  },
  prompts: {},
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
};

const app = express();
app.use(express.json());
app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const base = `${origin}/api`;

test.after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function readFile(name: string): Promise<Record<string, unknown>> {
  const query = `cwd=${encodeURIComponent(project)}&path=${encodeURIComponent(name)}`;
  const response = await fetch(`${base}/files/read?${query}`);
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, unknown>;
}

test('an image preview returns a signed URL instead of base64 JSON', async () => {
  const body = await readFile('shot.png');
  assert.equal(body.kind, 'image');
  assert.equal(body.mediaType, 'image/png');
  assert.equal(body.size, PNG.length);
  assert.equal(body.truncated, false);
  assert.equal(body.dataUrl, undefined);
  assert.match(String(body.url), /^\/api\/files\/image\?/);
});

test('the signed URL serves the bytes without a token', async () => {
  const body = await readFile('shot.png');
  const response = await fetch(`${origin}${body.url}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('cache-control'), 'private, no-cache');
  assert.ok(response.headers.get('etag'));
  assert.ok(response.headers.get('last-modified'));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);

  // Range stays available: the route streams, it does not load the file into
  // a JSON string.
  const ranged = await fetch(`${origin}${body.url}`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), `bytes 0-3/${PNG.length}`);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), PNG.subarray(0, 4));
});

test('a forged image URL is refused', async () => {
  const body = await readFile('shot.png');
  const url = new URL(`${origin}${body.url}`);
  url.searchParams.set('sig', 'A'.repeat(43));
  const response = await fetch(url);
  assert.equal(response.status, 404);
});

test('an image over the preview limit has no URL', async () => {
  const body = await readFile('huge.png');
  assert.equal(body.kind, 'image');
  assert.equal(body.truncated, true);
  assert.equal(body.url, undefined);
});

test('text files keep the 1 MB preview path', async () => {
  const body = await readFile('notes.txt');
  assert.equal(body.kind, 'text');
  assert.equal(body.content, 'hello');
  assert.equal(body.url, undefined);
});

test('an unchanged signed URL revalidates with a 304', async () => {
  const body = await readFile('shot.png');
  const first = await fetch(`${origin}${body.url}`);
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag);
  const second = await fetch(`${origin}${body.url}`, {
    headers: { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' },
  });
  assert.equal(second.status, 304);
});

test('replacing or deleting the file invalidates an old signed URL', async () => {
  const file = path.join(project, 'mutable.png');
  fs.writeFileSync(file, PNG);
  const oldUrl = String((await readFile('mutable.png')).url);

  const replacement = Buffer.concat([PNG, Buffer.from('changed')]);
  fs.writeFileSync(file, replacement);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file, future, future);

  const directOld = await fetch(`${origin}${oldUrl}`);
  assert.equal(directOld.status, 404);

  const fresh = await readFile('mutable.png');
  assert.equal(fresh.size, replacement.length);
  assert.notEqual(fresh.url, oldUrl);
  const oldViaRead = await fetch(`${base}/files/image?${new URL(oldUrl, origin).searchParams}`);
  assert.equal(oldViaRead.status, 404);

  const freshBytes = await fetch(`${origin}${fresh.url}`);
  assert.equal(freshBytes.status, 200);
  assert.deepEqual(Buffer.from(await freshBytes.arrayBuffer()), replacement);

  fs.rmSync(file);
  assert.equal((await fetch(`${origin}${fresh.url}`)).status, 404);
  const missing = await fetch(
    `${base}/files/read?cwd=${encodeURIComponent(project)}&path=${encodeURIComponent('mutable.png')}`,
  );
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { code?: string }).code, 'file_missing');
});

test('a zero-byte file is not classified as an image', async () => {
  fs.writeFileSync(path.join(project, 'empty.png'), '');
  const body = await readFile('empty.png');
  assert.equal(body.kind, 'text');
  assert.equal(body.url, undefined);
});
