import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { Item, SessionOutlinePage } from '@hermit/protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-outline-route-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_TOKEN = '{{SECRET_route-outline-token}}';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { checkHttpAccess } = await import('./auth.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { recordSessionOrigin, __resetAppStateForTests } = await import('../state/app-state.js');
const { buildOutlineProjection } = await import('../transcript/outline.js');

const summary = (id: string) => ({
  id,
  projectPath: '/tmp/project',
  title: 'Outline route',
  backend: 'claude-code' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  messageCount: 1,
});
const listed = new Map<string, ReturnType<typeof summary>>();
const files = new Map<string, string>();
const legacyDetails = new Map<string, { summary: ReturnType<typeof summary>; items: Item[]; turns: unknown[] }>();
let outlineCalls = 0;

const items: Item[] = Array.from({ length: 7 }, (_, i) => ({
  kind: 'user',
  id: `u${i}`,
  text: `prompt ${i}`,
  timestamp: null,
}));

const fakePool = {
  outline: async (input: { backend?: string | null; emptyBase?: unknown }) => {
    outlineCalls += 1;
    return buildOutlineProjection(input.backend ?? 'claude-code', input.emptyBase ? [] : items);
  },
};

const runManager = {
  isWorking: () => false,
  isRunning: () => false,
  sessionActivity: () => null,
  taskSnapshot: () => undefined,
  runStartedAt: () => null,
  refreshTasks: async () => null,
};
const transcript = {
  listSessions: () => [...listed.values()],
  getSession: (id: string) => legacyDetails.get(id) ?? null,
  transcriptFile: (id: string) => files.get(id) ?? null,
  hasSession: (id: string) => listed.has(id),
  sessionsForProject: (projectPath: string) => [...listed.values()].filter((s) => s.projectPath === projectPath),
  projectIdFor: () => 'project',
  projectPathFromId: () => null,
  listProjects: () => [],
  knownProjectPaths: () => new Set<string>(),
};
const baseDeps = {
  runManager,
  transcript,
  prompts: new PromptStore(root),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
};

function makeApp(extra: Record<string, unknown> = {}, withAuth = true) {
  const app = express();
  app.use(express.json());
  if (withAuth) {
    app.use('/api', async (req, res, next) => {
      const access = await checkHttpAccess(req);
      if (!access.ok) {
        res.status(access.status).json({ error: access.error ?? 'unauthorized' });
        return;
      }
      next();
    });
  }
  app.use('/api', apiRouter({ ...baseDeps, ...extra } as unknown as Parameters<typeof apiRouter>[0]));
  const server = app.listen(0, '127.0.0.1');
  return new Promise<{ base: string; close: () => void }>((resolve) => {
    server.once('listening', () => {
      resolve({
        base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
        close: () => server.close(),
      });
    });
  });
}

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('outline route requires auth, validates query, caches and revalidates with ETag', async () => {
  listed.clear();
  files.clear();
  outlineCalls = 0;
  const id = 'outline-pool';
  listed.set(id, summary(id));
  const file = path.join(root, `${id}.jsonl`);
  fs.writeFileSync(file, 'line\n');
  files.set(id, file);
  const { base, close } = await makeApp({ interactivePool: fakePool });
  try {
    const unauthorized = await fetch(`${base}/sessions/${id}/outline`);
    assert.equal(unauthorized.status, 401);

    const auth = { authorization: `Bearer ${process.env.HERMIT_TOKEN}` };
    const first = await fetch(`${base}/sessions/${id}/outline?limit=3`, { headers: auth });
    assert.equal(first.status, 200);
    const page1 = (await first.json()) as SessionOutlinePage;
    assert.equal(page1.total, 7);
    assert.deepEqual(
      page1.items.map((entry) => entry.index),
      [4, 5, 6],
    );
    assert.ok(page1.olderCursor);
    assert.equal(first.headers.get('etag'), `"${page1.outlineVersion}"`);
    assert.equal(outlineCalls, 1);

    // Same version conditional request: 304 without a worker call.
    const notModified = await fetch(`${base}/sessions/${id}/outline`, {
      headers: { ...auth, 'if-none-match': `"${page1.outlineVersion}"` },
    });
    assert.equal(notModified.status, 304);
    assert.equal(outlineCalls, 1);

    // Paging hits the cached projection.
    const second = await fetch(`${base}/sessions/${id}/outline?limit=3&cursor=${page1.olderCursor}`, {
      headers: auth,
    });
    assert.equal(second.status, 200);
    const page2 = (await second.json()) as SessionOutlinePage;
    assert.deepEqual(
      page2.items.map((entry) => entry.index),
      [1, 2, 3],
    );
    assert.equal(page2.reset, undefined);
    assert.equal(outlineCalls, 1);

    // Invalid cursor resets to the latest page, still 200.
    const reset = await fetch(`${base}/sessions/${id}/outline?limit=3&cursor=bogus`, { headers: auth });
    assert.equal(reset.status, 200);
    const resetPage = (await reset.json()) as SessionOutlinePage;
    assert.equal(resetPage.reset, true);
    assert.deepEqual(
      resetPage.items.map((entry) => entry.index),
      [4, 5, 6],
    );

    // Invalid query shapes are rejected with a stable code.
    for (const query of ['limit=abc', 'limit=0', 'limit=-1', 'limit=1&limit=2', 'cursor=a&cursor=b']) {
      const bad = await fetch(`${base}/sessions/${id}/outline?${query}`, { headers: auth });
      assert.equal(bad.status, 400, query);
      assert.equal(((await bad.json()) as { code?: string }).code, 'request_malformed');
    }

    // Stat fingerprint change invalidates the projection cache.
    fs.appendFileSync(file, 'more\n');
    const changed = await fetch(`${base}/sessions/${id}/outline?limit=3`, { headers: auth });
    assert.equal(changed.status, 200);
    assert.equal(outlineCalls, 2);

    const missing = await fetch(`${base}/sessions/nope/outline`, { headers: auth });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code?: string }).code, 'session_missing');
  } finally {
    close();
  }
});

test('outline route answers origin-only sessions with an empty outline and never 404s', async () => {
  __resetAppStateForTests();
  const id = 'outline-origin-empty';
  await recordSessionOrigin(id, {
    backend: 'claude-code',
    projectPath: '/tmp/project',
    titleSeed: 'hello',
    startedAt: '2026-01-01T00:00:00.000Z',
    runId: 'run-outline-origin',
  });
  const { base, close } = await makeApp({ interactivePool: fakePool });
  try {
    const response = await fetch(`${base}/sessions/${id}/outline`, {
      headers: { authorization: `Bearer ${process.env.HERMIT_TOKEN}` },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as SessionOutlinePage;
    assert.equal(body.total, 0);
    assert.deepEqual(body.items, []);
    assert.equal(body.olderCursor, null);
    assert.equal(body.sessionId, id);
  } finally {
    close();
  }
});

test('outline route works on the legacy synchronous transcript path', async () => {
  __resetAppStateForTests();
  listed.clear();
  legacyDetails.clear();
  const id = 'outline-legacy';
  const legacySummary = summary(id);
  listed.set(id, legacySummary);
  legacyDetails.set(id, {
    summary: legacySummary,
    items,
    turns: [],
  });
  const { base, close } = await makeApp();
  try {
    const response = await fetch(`${base}/sessions/${id}/outline?limit=4`, {
      headers: { authorization: `Bearer ${process.env.HERMIT_TOKEN}` },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as SessionOutlinePage;
    assert.equal(body.total, 7);
    assert.deepEqual(
      body.items.map((entry) => entry.index),
      [3, 4, 5, 6],
    );
    assert.ok(body.olderCursor);
  } finally {
    close();
  }
});
