import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

// The route writes a device record and reads the owner token at import time.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-pair-route-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'pair-route-owner-token';

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { clearPairingCode, createPairingCode } = await import('../state/pairing.js');
const { applyPublicState, resetPublicStateForTests } = await import('../state/public-access.js');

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
};

const app = express();
app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(() => {
  server.close();
  resetPublicStateForTests();
  clearPairingCode();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function publicEntry(): void {
  applyPublicState({
    funnelOrigins: ['https://box.tail0.ts.net'],
    envOrigins: [],
    probeOk: true,
    tailnetHttpsHosts: ['box.tail0.ts.net'],
  });
}

function privateEntry(): void {
  applyPublicState({
    funnelOrigins: [],
    envOrigins: [],
    probeOk: true,
    tailnetHttpsHosts: [],
  });
}

async function pair(body: Record<string, unknown>): Promise<Response> {
  return fetch(`${base}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('without a public entry the six-digit code alone still pairs', async () => {
  privateEntry();
  const { code } = createPairingCode();
  const response = await pair({ code });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { token?: string };
  assert.equal(typeof body.token, 'string');
});

test('with a public entry a missing secret is called out, not charged', async () => {
  publicEntry();
  const { code, secret } = createPairingCode();
  const missing = await pair({ code });
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as { code?: string }).code, 'pair_secret_required');

  // The missing secret did not spend the code or burn an attempt.
  const wrong = await pair({ code, secret: 'x'.repeat(22) });
  assert.equal(wrong.status, 400);
  assert.equal(((await wrong.json()) as { code?: string }).code, 'pair_code_invalid');

  const right = await pair({ code, secret });
  assert.equal(right.status, 200);
  assert.equal(typeof ((await right.json()) as { token?: string }).token, 'string');
});

test('minting a code survives a failed public-entry probe', async () => {
  const failing = {
    ...deps,
    // A probe that rejects is the dangerous case: it must close the gate and
    // must not turn the request into a 500.
    refreshPublicMode: async () => {
      throw new Error('tailscale CLI timed out');
    },
  };
  const failingApp = express();
  failingApp.use('/api', apiRouter(failing as unknown as Parameters<typeof apiRouter>[0]));
  const failingServer = failingApp.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => failingServer.once('listening', resolve));
  try {
    const port = (failingServer.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/devices/pair-code`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.HERMIT_TOKEN}` },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      code?: unknown;
      secret?: unknown;
      formatted?: unknown;
      secretRequired?: unknown;
    };
    assert.match(String(body.code), /^\d{6}$/);
    assert.equal(typeof body.secret, 'string');
    assert.equal(typeof body.formatted, 'string');
    // Fail closed: the owner still gets a secret, and the panel says so.
    assert.equal(body.secretRequired, true);
  } finally {
    await new Promise<void>((resolve) => failingServer.close(() => resolve()));
  }
});
