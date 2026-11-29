import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

// Config and app state are isolated so a route test never touches the
// developer's real `~/.hermit-ai`.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-reveal-route-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_TOKEN = 'reveal-route-test-token';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');

const transcriptFile = path.join(root, 'projects', 'encoded', 'session-1.jsonl');
fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
fs.writeFileSync(transcriptFile, '');

/** The file the fake transcript source knows; `null` makes every id a miss. */
let knownFile: string | null = transcriptFile;
/** What the injected reveal seam received. */
let revealed: string | null = null;
/** When set, the seam behaves like a host with no working file manager. */
let revealError: Error | null = null;

const deps = {
  runManager: {},
  transcript: {
    knownProjectPaths: () => new Set<string>(),
    transcriptFile: (id: string) => (id === 'session-1' ? knownFile : null),
  },
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {},
  revealPath: async (target: string) => {
    if (revealError) throw revealError;
    revealed = target;
  },
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
};

const app = express();
app.use(express.json());
app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function reveal(id: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/sessions/${encodeURIComponent(id)}/reveal`, {
    method: 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('revealing a session without a transcript file is a miss', async () => {
  knownFile = null;
  revealed = null;
  const result = await reveal('session-1');
  assert.equal(result.status, 404);
  assert.equal(result.body.code, 'session_missing');
  assert.equal(revealed, null);
});

test('revealing a known session hands its transcript file to the host', async () => {
  knownFile = transcriptFile;
  revealed = null;
  const result = await reveal('session-1');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true });
  assert.equal(revealed, transcriptFile);
});

test('a client-supplied path cannot replace the transcript file', async () => {
  knownFile = transcriptFile;
  revealed = null;
  const result = await reveal('session-1', { path: '/etc/passwd', cwd: '/tmp' });
  assert.equal(result.status, 200);
  assert.equal(revealed, transcriptFile);
});

test('a host without a working opener reports open_failed', async () => {
  knownFile = transcriptFile;
  revealError = new Error('spawn open ENOENT');
  try {
    const result = await reveal('session-1');
    assert.equal(result.status, 500);
    assert.equal(result.body.code, 'open_failed');
  } finally {
    revealError = null;
  }
});
