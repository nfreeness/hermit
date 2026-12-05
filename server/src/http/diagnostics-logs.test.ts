import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

/**
 * The endpoint reads the same file the process logger writes, so the sandbox
 * is installed before the module graph resolves `STATE_DIR`. The token gate is
 * mounted here exactly as `index.ts` mounts it: this file is about the route
 * behind that gate, and an unauthenticated read must not answer.
 */
const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-diagnostics-logs-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'diagnostics-owner-token';

const { apiRouter } = await import('./api.js');
const { checkHttpAccess } = await import('./auth.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { SERVER_LOG_FILE } = await import('../logging/index.js');

const deps = {
  runManager: {},
  transcript: { knownProjectPaths: () => [] },
  prompts: new PromptStore(stateDir),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
} as unknown as Parameters<typeof apiRouter>[0];

const app = express();
app.use('/api', (req, res, next) => {
  const access = checkHttpAccess(req);
  if (!access.ok) {
    res.status(access.status).json({ error: access.error ?? 'unauthorized' });
    return;
  }
  next();
});
app.use('/api', apiRouter(deps));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(() => {
  server.close();
  rmSync(stateDir, { recursive: true, force: true });
});

function entry(ts: string, level: string, msg: string, runId: string): string {
  return `${JSON.stringify({ ts, level, msg, bindings: { runId, backend: 'codex' } })}\n`;
}

mkdirSync(path.dirname(SERVER_LOG_FILE), { recursive: true });
appendFileSync(
  SERVER_LOG_FILE,
  [
    entry('2026-01-01T00:00:01.000Z', 'info', 'run_created', 'run-a'),
    entry('2026-01-01T00:00:02.000Z', 'warn', 'run_error', 'run-a'),
    entry('2026-01-01T00:00:03.000Z', 'info', 'turn_end', 'run-b'),
    entry('2026-01-01T00:00:04.000Z', 'error', 'http_error', 'run-b'),
  ].join(''),
);

async function get(query: string, authorized = true): Promise<Response> {
  return fetch(`${base}/diagnostics/logs${query}`, {
    headers: authorized ? { authorization: 'Bearer diagnostics-owner-token' } : {},
  });
}

test('the endpoint requires the owner token', async () => {
  const response = await get('', false);
  assert.equal(response.status, 401);
});

test('an authorized read returns newest first with the effective limit', async () => {
  const response = await get('?limit=2');
  assert.equal(response.status, 200);
  const body = (await response.json()) as { entries: { msg: string }[]; limit: number };
  assert.equal(body.limit, 2);
  assert.deepEqual(
    body.entries.map((line) => line.msg),
    ['http_error', 'turn_end'],
  );
});

test('limit is capped server-side', async () => {
  const response = await get('?limit=999999');
  const body = (await response.json()) as { limit: number; entries: unknown[] };
  assert.equal(body.limit, 1000);
  assert.equal(body.entries.length, 4);
});

test('runId filters to the run that wrote the line', async () => {
  const response = await get('?runId=run-a');
  const body = (await response.json()) as { entries: { msg: string; bindings: { runId: string } }[] };
  assert.deepEqual(
    body.entries.map((line) => line.msg),
    ['run_error', 'run_created'],
  );
  assert.ok(body.entries.every((line) => line.bindings.runId === 'run-a'));
});

test('level is a minimum severity', async () => {
  const response = await get('?level=warn');
  const body = (await response.json()) as { entries: { msg: string }[] };
  assert.deepEqual(
    body.entries.map((line) => line.msg),
    ['http_error', 'run_error'],
  );
});

test('an unknown level is a coded 4xx, not a silently empty answer', async () => {
  const response = await get('?level=loud');
  assert.equal(response.status, 400);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, 'request_malformed');
});
