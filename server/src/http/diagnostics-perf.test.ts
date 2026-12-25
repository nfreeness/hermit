import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-diagnostics-perf-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'diagnostics-perf-owner-token';

const { apiRouter } = await import('./api.js');
const { checkHttpAccess } = await import('./auth.js');
const { PromptStore } = await import('../agent/system-prompts.js');

test.after(() => rmSync(stateDir, { recursive: true, force: true }));

const snapshot = {
  at: '2026-01-01T00:00:00.000Z',
  observe: true as const,
  process: {
    pid: 1,
    uptimeSeconds: 2,
    memory: {
      rssBytes: 10,
      heapTotalBytes: 8,
      heapUsedBytes: 6,
      externalBytes: 4,
      arrayBuffersBytes: 2,
    },
    maxRssBytes: 12,
  },
  eventLoopDelayMs: { min: 0, mean: 1, p50: 1, p95: 2, p99: 3, max: 4, count: 5 },
  readModel: {
    ready: true,
    building: false,
    textBuilding: false,
    indexed: 1,
    total: 1,
    textIndexed: 1,
    textTotal: 1,
    pending: 0,
    degraded: false,
    builtAt: null,
  },
  caches: {
    transcript: { entries: 1, bytes: 10, limitEntries: 8, limitBytes: 128 },
    detail: { entries: 1, bytes: 10, limitEntries: 8 },
    summary: { entries: 1, limitEntries: 400 },
  },
  workers: {
    size: 2,
    disabled: false,
    stats: {
      index: {
        count: 1,
        totalMs: 1,
        maxMs: 1,
        peakHeapUsedMB: 1,
        peakRssMB: 1,
        peakMaxRssMB: 1,
        contentLimitFailures: 0,
      },
      cost: {
        count: 0,
        totalMs: 0,
        maxMs: 0,
        peakHeapUsedMB: 0,
        peakRssMB: 0,
        peakMaxRssMB: 0,
        contentLimitFailures: 0,
      },
    },
  },
  queues: {
    runs: { open: 0, drainable: 0, activeTasks: 0 },
    hub: {
      clients: 1,
      viewingOnlyClients: 0,
      pendingActivity: 0,
      bufferedAmountBytes: 0,
      maxBufferedAmountBytes: 0,
    },
  },
  readModelStore: {
    schemaVersion: 1,
    projectionVersion: 11,
    mode: 'sqlite' as const,
    available: true,
    loading: false,
    fallback: false,
    fallbackReason: null,
    queued: { sessions: 0, ignored: 0, paths: false, touch: false, persistRunning: false },
    dbBytes: 64,
    walBytes: 16,
    shmBytes: 8,
    totalBytes: 88,
    cacheSizeKib: -2048,
    cacheBytes: 2097152,
    mmapSizeBytes: 1048576,
    walAutocheckpointPages: 256,
    journalMode: 'wal',
    pageCount: 16,
    pageSize: 4096,
    freelistCount: 0,
    writes: 1,
    writeBytes: 100,
    checkpoints: 1,
    checkpointTruncates: 1,
    vacuumPagesFreed: 0,
  },
  disk: {
    readModelBytes: 100,
    readModelVersion: 11,
    readModelWrites: 1,
    readModelWriteBytes: 100,
    costs: { dbBytes: 10, walBytes: 2, shmBytes: 1 },
    sqlite: { cacheSizeKib: -262144, pageCount: 1, pageSize: 4096, freelistCount: 0 },
  },
};

const baseDeps = {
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

function makeApp(deps: Parameters<typeof apiRouter>[0]) {
  const app = express();
  app.use('/api', async (req, res, next) => {
    const access = await checkHttpAccess(req);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error ?? 'unauthorized' });
      return;
    }
    next();
  });
  app.use('/api', apiRouter(deps));
  return app;
}

test('perf diagnostics route is closed unless a snapshot source is wired', async () => {
  const app = makeApp(baseDeps);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const response = await fetch(`${base}/diagnostics/perf`, {
      headers: { authorization: `Bearer ${process.env.HERMIT_TOKEN}` },
    });
    assert.equal(response.status, 404);
  } finally {
    server.close();
  }
});

test('perf diagnostics requires auth and returns aggregates only', async () => {
  const app = makeApp({ ...baseDeps, perfSnapshot: () => snapshot } as Parameters<typeof apiRouter>[0]);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const unauthorized = await fetch(`${base}/diagnostics/perf`);
    assert.equal(unauthorized.status, 401);

    const response = await fetch(`${base}/diagnostics/perf`, {
      headers: { authorization: `Bearer ${process.env.HERMIT_TOKEN}` },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body, snapshot);
    const text = JSON.stringify(body);
    assert.equal(text.includes('/'), false);
    assert.equal(text.includes('ledger.sqlite'), false);
    assert.equal(text.includes('read-model.json'), false);
  } finally {
    server.close();
  }
});
