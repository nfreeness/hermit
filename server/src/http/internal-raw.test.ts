import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { Item } from '@hermit/protocol';
import { readTranscriptRow, withoutInternalRaw } from './internal-raw.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-internal-raw-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_TOKEN = 'internal-raw-test-token';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');

const transcriptFile = path.join(root, 'projects', 'encoded', 'session-1.jsonl');
fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
fs.writeFileSync(
  transcriptFile,
  [
    JSON.stringify({ type: 'mode', mode: 'normal', timestamp: '2026-01-01T10:00:00.000Z' }),
    JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: '2026-01-01T10:00:01.000Z',
    }),
  ].join('\n') + '\n',
);

const deps = {
  runManager: { isRunning: () => true },
  transcript: {
    knownProjectPaths: () => new Set<string>(),
    hasSession: (id: string) => id === 'session-1',
    transcriptFile: (id: string) => (id === 'session-1' ? transcriptFile : null),
  },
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
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function internal(overrides: Partial<Extract<Item, { kind: 'internal' }>> = {}): Extract<Item, { kind: 'internal' }> {
  return { kind: 'internal', id: 'i1', timestamp: null, type: 'mode', text: 'normal', ...overrides };
}

test('the detail payload keeps summaries and drops raw rows', () => {
  const items: Item[] = [internal({ raw: '{"mode":"normal"}', line: 0 }), internal({ id: 'i2', line: 1 })];
  const stripped = withoutInternalRaw(items);
  assert.equal(stripped[0]?.kind === 'internal' ? stripped[0].raw : 'x', undefined);
  assert.equal(stripped[0]?.kind === 'internal' ? stripped[0].line : undefined, 0);
  // An item with nothing to strip keeps its identity.
  assert.equal(stripped[1], items[1]);
});

test('readTranscriptRow counts the same lines as the parser', async () => {
  assert.equal((await readTranscriptRow(transcriptFile, 0))?.type, 'mode');
  assert.equal((await readTranscriptRow(transcriptFile, 1))?.operation, 'enqueue');
  assert.equal(await readTranscriptRow(transcriptFile, 2), null);
  assert.equal(await readTranscriptRow(transcriptFile, -1), null);
});

test('the raw route reads one row by line', async () => {
  const response = await fetch(`${base}/sessions/session-1/internal/1`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { raw: string };
  assert.ok(body.raw.includes('"operation": "enqueue"'));
  // The summary payload never carries the raw copy.
  assert.ok(!body.raw.includes('"raw"'));
});

test('the raw route reports a miss for an unknown session or row', async () => {
  const missingSession = await fetch(`${base}/sessions/other/internal/0`);
  assert.equal(missingSession.status, 404);
  assert.equal(((await missingSession.json()) as { code: string }).code, 'session_missing');
  const missingRow = await fetch(`${base}/sessions/session-1/internal/9`);
  assert.equal(missingRow.status, 404);
  assert.equal(((await missingRow.json()) as { code: string }).code, 'row_missing');
  const badLine = await fetch(`${base}/sessions/session-1/internal/nope`);
  assert.equal(badLine.status, 400);
  assert.equal(((await badLine.json()) as { code: string }).code, 'request_malformed');
});
