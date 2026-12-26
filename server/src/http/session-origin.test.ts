import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

/**
 * A run-created session has a Hermit record before the runtime's transcript has
 * anything the read model lists. These routes must answer from that record:
 * list, detail, the "session is known" checks and delete. The state and config
 * files are isolated per test module, like the other route tests.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-origin-route-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_TOKEN = '{{SECRET_p8m3x2qw}}';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { recordSessionOrigin, getSessionState, setPinned, __resetAppStateForTests } = await import(
  '../state/app-state.js'
);
const { projectIdFor } = await import('../claude/project-id.js');
const { CONFIG_FILE, STATE_FILE } = await import('../config.js');
const promptStore = new PromptStore();

type FakeSummary = Record<string, unknown> & { id: string; projectPath: string };

const transcriptSessions: FakeSummary[] = [];
const transcriptDetails = new Map<string, Record<string, unknown>>();
/**
 * The combined transcript source answers "a backend owns this id" from the
 * recorded backend, not from a file — a record-only session can therefore be
 * `hasSession` without having a detail. The delete path must not confuse the
 * two.
 */
let recordedBackendOwnsId = false;
const runManager = {
  isWorking: () => false,
  isRunning: () => false,
  sessionActivity: () => null,
  taskSnapshot: () => undefined,
  runStartedAt: () => null,
  refreshTasks: async () => null,
};
const deps = {
  runManager,
  transcript: {
    listSessions: () => transcriptSessions,
    getSession: (id: string) => transcriptDetails.get(id) ?? null,
    hasSession: (id: string) => recordedBackendOwnsId || transcriptDetails.has(id),
    sessionsForProject: (projectPath: string) =>
      transcriptSessions.filter((session) => session.projectPath === projectPath),
    projectIdFor,
    projectPathFromId: (id: string) => {
      try {
        const value = Buffer.from(id, 'base64url').toString('utf8');
        return value.startsWith('/') ? value : null;
      } catch {
        return null;
      }
    },
    listProjects: () => [],
    knownProjectPaths: () => new Set(),
  },
  prompts: promptStore,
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

const A = '/repo/a';
const B = '/repo/b';
const originStartedAt = '2026-01-02T03:04:05.000Z';

function fakeSummary(id: string, projectPath: string, overrides: Record<string, unknown> = {}): FakeSummary {
  return {
    id,
    projectId: projectIdFor(projectPath),
    projectPath,
    backend: 'claude-code',
    title: '真实标题',
    createdAt: originStartedAt,
    updatedAt: originStartedAt,
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 120,
    ...overrides,
  };
}

function reset(): void {
  fs.rmSync(path.join(path.dirname(CONFIG_FILE), 'config-backups'), { recursive: true, force: true });
  fs.rmSync(`${CONFIG_FILE}.intent.json`, { force: true });
  fs.rmSync(`${CONFIG_FILE}.revision-floor.json`, { force: true });
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      projects: [
        { path: A, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' },
        { path: B, name: 'B', addedAt: '2026-01-01T00:00:00.000Z' },
      ],
    }),
  );
  transcriptSessions.length = 0;
  transcriptDetails.clear();
  recordedBackendOwnsId = false;
  fs.rmSync(STATE_FILE, { force: true });
  __resetAppStateForTests();
}

async function call(url: string, method = 'GET'): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${url}`, { method });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function record(id: string, projectPath: string, titleSeed = '第一条消息', runId = `run-${id}`): Promise<void> {
  await recordSessionOrigin(id, {
    backend: 'claude-code',
    projectPath,
    titleSeed,
    startedAt: originStartedAt,
    runId,
  });
}

test('list, compact list, changes and detail carry the adopting run id', async () => {
  reset();
  await record('origin-run', A, '第一条消息', 'run-origin-route');

  const list = await call('/sessions');
  assert.equal((list.body as unknown as Record<string, unknown>[])[0]?.originRunId, 'run-origin-route');

  const compact = await call('/sessions?compact=1');
  assert.equal((compact.body as unknown as Record<string, unknown>[])[0]?.originRunId, 'run-origin-route');

  const detail = await call('/sessions/origin-run');
  assert.equal((detail.body.summary as Record<string, unknown>).originRunId, 'run-origin-route');

  const changesRes = await fetch(`${base}/sessions/changes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['origin-run'] }),
  });
  assert.equal(changesRes.status, 200);
  const changes = (await changesRes.json()) as { sessions: Record<string, unknown>[] };
  assert.equal(changes.sessions[0]?.originRunId, 'run-origin-route');
});

test('a record-only session is listed and its detail is a synthetic empty transcript', async () => {
  reset();
  await record('origin-list', A, '修一下 <tag>标题</tag>');

  const list = await call('/sessions');
  assert.equal(list.status, 200);
  const rows = list.body as unknown as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, 'origin-list');
  assert.equal(rows[0]!.title, '修一下 标题');
  assert.equal(rows[0]!.projectPath, A);
  assert.equal(rows[0]!.messageCount, 0);
  assert.equal(rows[0]!.backend, 'claude-code');

  const detail = await call('/sessions/origin-list');
  assert.equal(detail.status, 200);
  assert.equal((detail.body.summary as Record<string, unknown>).id, 'origin-list');
  assert.deepEqual(detail.body.items, []);
  assert.deepEqual(detail.body.turns, []);
});

test('a transcript with the same id wins and is not listed twice', async () => {
  reset();
  await record('origin-dup', A, '旧种子');
  transcriptSessions.push(fakeSummary('origin-dup', A, { title: '真实标题' }));

  const list = await call('/sessions');
  const rows = list.body as unknown as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.title, '真实标题');
  assert.equal(rows[0]!.messageCount, 2);
});

test('a filtered-out transcript keeps the origin summary in detail and mutations', async () => {
  reset();
  await record('origin-filtered', A, '第一条消息');
  // The read model parses the file on demand but filters control-row-only
  // transcripts out of the list. Detail and mutations must use the same
  // source as the list instead of switching to this empty summary.
  transcriptDetails.set('origin-filtered', {
    summary: fakeSummary('origin-filtered', A, { title: '', messageCount: 0 }),
    items: [],
    turns: [],
  });

  const list = await call('/sessions');
  const rows = list.body as unknown as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.title, '第一条消息');

  const detail = await call('/sessions/origin-filtered');
  assert.equal(detail.status, 200);
  assert.equal((detail.body.summary as Record<string, unknown>).title, '第一条消息');
  assert.deepEqual(detail.body.items, []);
  assert.deepEqual(detail.body.turns, []);

  const pin = await fetch(`${base}/sessions/origin-filtered/pin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  });
  assert.equal(pin.status, 200);
  const pinBody = (await pin.json()) as { session: Record<string, unknown> };
  assert.equal(pinBody.session.title, '第一条消息');

  // Once the transcript is listed, its summary wins everywhere.
  transcriptDetails.set('origin-filtered', {
    summary: fakeSummary('origin-filtered', A, { title: '真实标题' }),
    items: [],
    turns: [],
  });
  transcriptSessions.push(fakeSummary('origin-filtered', A, { title: '真实标题' }));
  const listedDetail = await call('/sessions/origin-filtered');
  assert.equal((listedDetail.body.summary as Record<string, unknown>).title, '真实标题');
  const unpin = await fetch(`${base}/sessions/origin-filtered/pin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pinned: false }),
  });
  const unpinBody = (await unpin.json()) as { session: Record<string, unknown> };
  assert.equal(unpinBody.session.title, '真实标题');
  await setPinned('origin-filtered', false);
});

test('the project filter includes origin records of that project only', async () => {
  reset();
  await record('origin-a', A);
  await record('origin-b', B);
  transcriptSessions.push(fakeSummary('transcript-b', B));

  const projectA = await call(`/sessions?projectId=${encodeURIComponent(projectIdFor(A))}`);
  assert.equal(projectA.status, 200);
  assert.deepEqual(
    (projectA.body as unknown as Record<string, unknown>[]).map((row) => row.id),
    ['origin-a'],
  );

  const projectB = await call(`/sessions?projectId=${encodeURIComponent(projectIdFor(B))}`);
  assert.deepEqual((projectB.body as unknown as Record<string, unknown>[]).map((row) => row.id).sort(), [
    'origin-b',
    'transcript-b',
  ]);
});

test('session-known routes answer for a record-only session', async () => {
  reset();
  await record('origin-known', A);

  const tasks = await call('/sessions/origin-known/tasks');
  assert.equal(tasks.status, 200);
  assert.deepEqual(tasks.body.tasks, []);

  const subagents = await call('/sessions/origin-known/subagents');
  assert.equal(subagents.status, 200);
  assert.deepEqual(subagents.body, []);

  assert.equal((await call('/sessions/nobody')).status, 404);
});

test('pinning a record-only session is accepted', async () => {
  reset();
  await record('origin-pin', A);
  const response = await fetch(`${base}/sessions/origin-pin/pin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  });
  assert.equal(response.status, 200);
  assert.ok(getSessionState('origin-pin').pinnedAt);
  await setPinned('origin-pin', false);
});

test('deleting a record-only session clears only Hermit state', async () => {
  reset();
  await record('origin-delete', A);
  // Production's combined source knows the backend from the record, so it
  // reports the id as known even though there is no transcript file.
  recordedBackendOwnsId = true;

  const deleted = await fetch(`${base}/sessions/origin-delete`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.deepEqual(getSessionState('origin-delete'), {});
  assert.equal((await call('/sessions/origin-delete')).status, 404);
  const list = await call('/sessions');
  assert.deepEqual(list.body, []);
});

test('deleting an unknown session still reports missing', async () => {
  reset();
  const deleted = await fetch(`${base}/sessions/ghost`, { method: 'DELETE' });
  assert.equal(deleted.status, 404);
});
