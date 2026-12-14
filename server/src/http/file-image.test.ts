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
  assert.equal(response.headers.get('cache-control'), 'private, max-age=86400, immutable');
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
