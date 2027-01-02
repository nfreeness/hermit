import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  PROTOCOL_EPOCH,
  SESSION_BOUNDED_DETAIL_CAPABILITY,
  SESSION_STATE_WATCH_CAPABILITY,
  serverAdvertisedCapabilities,
} from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-protocol-epoch-route-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'protocol-epoch-test-token';
delete process.env.HERMIT_PROTOCOL_V2;

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');

const deps = {
  runManager: {
    openRunCount: () => 0,
    drainableRunCount: () => 0,
    activeTaskCount: () => 0,
  },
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

test('default off: /api/meta and /api/health omit protocolEpoch and keep 0.2.4 output', async () => {
  const meta = (await (await fetch(`${base}/meta`)).json()) as Record<string, unknown>;
  assert.equal('protocolEpoch' in meta, false);
  assert.deepEqual(meta.capabilities, [...serverAdvertisedCapabilities(1)]);
  assert.ok((meta.capabilities as string[]).includes(SESSION_BOUNDED_DETAIL_CAPABILITY));
  assert.ok((meta.capabilities as string[]).includes(SESSION_STATE_WATCH_CAPABILITY));
  assert.equal((meta.capabilities as string[]).includes('capability_table_v2'), false);

  const health = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
  assert.equal('protocolEpoch' in health, false);
  assert.equal(health.ok, true);
  assert.equal(health.version, '9.9.9');
});

test('protocol v2 enabled: /api/meta and /api/health append protocolEpoch and advertise epoch capabilities', async () => {
  (deps as { protocolV2?: boolean }).protocolV2 = true;
  try {
    const meta = (await (await fetch(`${base}/meta`)).json()) as Record<string, unknown>;
    assert.equal(meta.protocolEpoch, PROTOCOL_EPOCH);
    assert.deepEqual(meta.capabilities, [...serverAdvertisedCapabilities(PROTOCOL_EPOCH)]);
    assert.ok((meta.capabilities as string[]).includes('capability_table_v2'));
    assert.ok((meta.capabilities as string[]).includes('protocol_epoch'));
    assert.equal(meta.tokenRequired, true);
    assert.equal(meta.version, '9.9.9');

    const health = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
    assert.equal(health.protocolEpoch, PROTOCOL_EPOCH);
    assert.equal(health.ok, true);
    assert.equal(health.activeRuns, 0);
  } finally {
    delete (deps as { protocolV2?: boolean }).protocolV2;
  }
});
