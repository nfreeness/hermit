import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

/**
 * HTTP contract for sidebar moves and section creation: pin state is
 * independent from section membership, and creating a section with a session
 * validates the session before applying the atomic write.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-sidebar-route-'));
process.env.HERMIT_DATA_DIR = root;
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_TOKEN = 'test-token';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { recordSessionOrigin, getSessionState, setArchived, __resetAppStateForTests } = await import(
  '../state/app-state.js'
);
const { projectIdFor } = await import('../claude/project-id.js');
const {
  CONFIG_FILE,
  CONFIG_BACKUPS_DIR,
  STATE_FILE,
  CONFIG_INTENT_FILE,
  CONFIG_FLOOR_FILE,
  initializeConfigRecovery,
  reloadConfigFromDisk,
  __resetConfigRecoveryForTests,
} = await import('../config.js');

const promptStore = new PromptStore();
const notifications: Array<{ ids: string[]; options?: { reparse?: boolean } }> = [];
const deps = {
  runManager: {
    isWorking: () => false,
    isRunning: () => false,
    isRelocating: () => false,
    taskSnapshot: () => undefined,
    runStartedAt: () => null,
    sessionActivity: () => null,
    refreshTasks: async () => null,
  },
  transcript: {
    listSessions: () => [],
    getSession: () => null,
    hasSession: () => false,
    sessionsForProject: () => [],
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
  notifySessionsChanged: (ids: string[], options?: { reparse?: boolean }) =>
    notifications.push({ ids, ...(options ? { options } : {}) }),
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

const projectA = { path: '/repo/a', name: 'A', addedAt: '2026-01-01T00:00:00.000Z' };

function removePath(target: string): void {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
    else fs.unlinkSync(target);
  } catch {
    /* absent */
  }
}

async function reset(): Promise<void> {
  __resetConfigRecoveryForTests();
  removePath(CONFIG_FILE);
  removePath(CONFIG_BACKUPS_DIR);
  removePath(CONFIG_INTENT_FILE);
  removePath(CONFIG_FLOOR_FILE);
  removePath(STATE_FILE);
  __resetAppStateForTests();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  reloadConfigFromDisk();
  await initializeConfigRecovery();
  notifications.length = 0;
}

async function call(
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${url}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function recordSession(id: string, projectPath: string): Promise<void> {
  await recordSessionOrigin(id, {
    backend: 'claude-code',
    projectPath,
    titleSeed: '第一条消息',
    startedAt: '2026-01-02T03:04:05.000Z',
    runId: 'run-test',
  });
}

function sectionMembers(body: Record<string, unknown>): Array<[string, string[]]> {
  const sections = (body.sidebarSections ?? []) as Array<{ name: string; sessionIds: string[] }>;
  return sections.map((section) => [section.name, section.sessionIds]);
}

test('sidebar moves keep pin state independent and create-section moves atomically', async () => {
  await reset();
  await recordSession('s1', projectA.path);

  const pinned = await call('POST', '/sessions/s1/pin', { pinned: true });
  assert.equal(pinned.status, 200);
  const ranked = await call('POST', '/preferences/sidebar', {
    command: { type: 'reorder-pinned', order: ['s1'] },
  });
  assert.equal(ranked.status, 200);
  assert.deepEqual(ranked.body.pinnedOrder, ['s1']);
  notifications.length = 0;

  const created = await call('POST', '/preferences/sidebar', {
    command: { type: 'create-section', name: 'One' },
  });
  assert.equal(created.status, 200);
  const sectionId = (created.body.sidebarSections as Array<{ id: string }>)[0]?.id;
  assert.ok(sectionId);

  const moved = await call('POST', '/preferences/sidebar', {
    command: { type: 'move-session-to-section', sessionId: 's1', sectionId },
  });
  assert.equal(moved.status, 200);
  assert.deepEqual(sectionMembers(moved.body), [['One', ['s1']]]);
  assert.deepEqual(moved.body.pinnedOrder, ['s1']);
  assert.ok(getSessionState('s1').pinnedAt);

  const movedFresh = await call('POST', '/preferences/sidebar', {
    command: { type: 'create-section', name: 'Fresh', sessionId: 's1' },
  });
  assert.equal(movedFresh.status, 200);
  assert.deepEqual(sectionMembers(movedFresh.body), [
    ['One', []],
    ['Fresh', ['s1']],
  ]);
  assert.deepEqual(movedFresh.body.pinnedOrder, ['s1']);
  assert.ok(getSessionState('s1').pinnedAt);

  const removed = await call('POST', '/preferences/sidebar', {
    command: { type: 'move-session-to-project', sessionId: 's1' },
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(sectionMembers(removed.body), [
    ['One', []],
    ['Fresh', []],
  ]);
  assert.deepEqual(removed.body.pinnedOrder, ['s1']);
  assert.ok(getSessionState('s1').pinnedAt);
  assert.deepEqual(notifications, []);

  const unpinned = await call('POST', '/sessions/s1/pin', { pinned: false });
  assert.equal(unpinned.status, 200);
  assert.deepEqual(unpinned.body.pinnedOrder ?? [], []);
  assert.equal(getSessionState('s1').pinnedAt, undefined);
});

test('create-section with a session validates the session before writing', async () => {
  await reset();
  await recordSession('archived', projectA.path);
  await setArchived('archived', true);

  const missing = await call('POST', '/preferences/sidebar', {
    command: { type: 'create-section', name: 'Ghost', sessionId: 'missing' },
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'session_missing');

  const archived = await call('POST', '/preferences/sidebar', {
    command: { type: 'create-section', name: 'Hidden', sessionId: 'archived' },
  });
  assert.equal(archived.status, 409);
  assert.equal(archived.body.code, 'session_archived');

  const archivedMove = await call('POST', '/preferences/sidebar', {
    command: { type: 'move-session-to-project', sessionId: 'archived' },
  });
  assert.equal(archivedMove.status, 409);
  assert.equal(archivedMove.body.code, 'session_archived');

  const malformed = await call('POST', '/preferences/sidebar', {
    command: { type: 'create-section', name: 'Bad', sessionId: '' },
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, 'request_malformed');

  const preferences = await call('GET', '/preferences');
  assert.equal(preferences.status, 200);
  assert.deepEqual(preferences.body.sidebarSections ?? [], []);
});
