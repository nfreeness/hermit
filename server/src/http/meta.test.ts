import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  SERVER_CAPABILITIES,
  SESSION_BOUNDED_DETAIL_CAPABILITY,
  SESSION_STATE_WATCH_CAPABILITY,
  serverAdvertisedCapabilities,
} from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-meta-route-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'meta-route-owner-token';

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');

const deps = {
  runManager: {},
  transcript: { knownProjectPaths: () => [] },
  prompts: new PromptStore(stateDir),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: { version: '9.9.9', buildId: 'build-123', port: 8787 },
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
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('/meta advertises the protocol capability list alongside the legacy fields', async () => {
  const first = await fetch(`${base}/meta`);
  assert.equal(first.status, 200);
  const meta = (await first.json()) as Record<string, unknown>;
  const advertised = [...serverAdvertisedCapabilities(1)];
  assert.deepEqual(meta.capabilities, advertised);
  assert.deepEqual(advertised, [
    ...SERVER_CAPABILITIES,
    SESSION_BOUNDED_DETAIL_CAPABILITY,
    SESSION_STATE_WATCH_CAPABILITY,
  ]);
  assert.equal(new Set(meta.capabilities as string[]).size, advertised.length);
  assert.equal(meta.tokenRequired, true);
  assert.equal(meta.version, '9.9.9');
  assert.equal(meta.buildId, 'build-123');
  assert.equal(meta.port, 8787);
  assert.equal(typeof meta.home, 'string');
  assert.equal(typeof meta.projectsDir, 'string');
  assert.equal(typeof meta.serverTime, 'string');
  assert.equal(typeof meta.timeZone, 'string');

  const second = (await (await fetch(`${base}/meta`)).json()) as { capabilities: string[] };
  assert.deepEqual(second.capabilities, meta.capabilities, 'capability order is stable across requests');
});

test('legacy clients that ignore unknown fields still read meta', async () => {
  // Old UI reads only known keys and ignores anything new.
  const meta = (await (await fetch(`${base}/meta`)).json()) as Record<string, unknown>;
  for (const key of ['tokenRequired', 'home', 'projectsDir', 'version', 'buildId', 'port', 'serverTime', 'timeZone']) {
    assert.ok(key in meta, `legacy key ${key} stays present`);
  }
});
