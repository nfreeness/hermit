import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-ws-ticket-route-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');
process.env.HERMIT_TOKEN = 'ws-ticket-route-owner-token';

const { apiRouter } = await import('./api.js');
const { attachIdentity, checkHttpAccess } = await import('./auth.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { consumeWsTicket } = await import('../state/ws-tickets.js');
const { LEGACY_DEVICE_ID } = await import('../state/devices.js');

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
app.use('/api', async (req, res, next) => {
  const access = await checkHttpAccess(req);
  if (!access.ok) {
    res.status(access.status).json({ error: access.error ?? 'unauthorized' });
    return;
  }
  attachIdentity(req, access.identity);
  next();
});
app.use('/api', apiRouter(deps));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(async () => {
  server.close();
  const { flushAudit } = await import('../state/audit.js');
  await flushAudit();
  rmSync(stateDir, { recursive: true, force: true });
});

async function mint(body?: unknown, authorized = true): Promise<Response> {
  return fetch(`${base}/ws-ticket`, {
    method: 'POST',
    headers: {
      ...(authorized ? { authorization: `Bearer ${process.env.HERMIT_TOKEN}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test('a ticket carries the validated client descriptor', async () => {
  const response = await mint({
    client: { clientId: '0123456789abcdef01', app: 'desktop', appVersion: '1.2.3' },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { ticket } = (await response.json()) as { ticket: string };
  assert.deepEqual(consumeWsTicket(ticket), {
    deviceId: LEGACY_DEVICE_ID,
    legacy: true,
    client: { clientId: '0123456789abcdef01', app: 'desktop', appVersion: '1.2.3' },
  });
});

test('malformed client fields are dropped without failing the ticket', async () => {
  const response = await mint({ client: { clientId: 'bad id!', app: 'tv', appVersion: '1.0' } });
  assert.equal(response.status, 200);
  const { ticket } = (await response.json()) as { ticket: string };
  assert.deepEqual(consumeWsTicket(ticket), {
    deviceId: LEGACY_DEVICE_ID,
    legacy: true,
    client: { appVersion: '1.0' },
  });
});

test('a missing or non-object client body keeps the old ticket shape', async () => {
  for (const body of [undefined, {}, { client: null }, { client: ['x'] }, { client: { clientId: 42 } }]) {
    const response = await mint(body);
    assert.equal(response.status, 200);
    const { ticket } = (await response.json()) as { ticket: string };
    assert.deepEqual(consumeWsTicket(ticket), { deviceId: LEGACY_DEVICE_ID, legacy: true });
  }
});

test('an unauthenticated request is refused', async () => {
  const response = await mint({ client: { clientId: 'tab-1' } }, false);
  assert.equal(response.status, 401);
});
