import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { SessionActivity } from '@hermit/protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-sessions-sync-route-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_TOKEN = 'test-token-not-a-real-secret';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { CONFIG_FILE } = await import('../config.js');
const { projectIdFor } = await import('../claude/project-id.js');

const PROJECT = '/repo/sync';
let liveActivity: SessionActivity | null = null;
const transcriptSessions: Record<string, unknown>[] = [];
const transcriptProjects: Record<string, unknown>[] = [];
const deps = {
  runManager: {
    isWorking: () => false,
    isRunning: () => false,
    runStartedAt: () => null,
    taskSnapshot: () => null,
    sessionActivity: (id: string) => (id === 'live' ? liveActivity : null),
  },
  transcript: {
    listSessions: () => transcriptSessions,
    getSession: (id: string) => {
      const found = transcriptSessions.find((session) => session.id === id);
      return found ? { summary: found, items: [], turns: [] } : null;
    },
    listProjects: () => transcriptProjects,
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
    knownProjectPaths: () => new Set([PROJECT]),
  },
  prompts: new PromptStore(),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  sessionsRevision: () => 7,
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

const longPreview = '预览'.repeat(80);

function summary(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    projectId: projectIdFor(PROJECT),
    projectPath: PROJECT,
    backend: 'claude-code',
    title: `标题 ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 100,
    preview: longPreview,
    goal: { condition: '完成同步', status: 'active' },
    context: { usedTokens: 10, maxTokens: 200, percentage: 5 },
    lastTurnId: `turn-${id}`,
    ...overrides,
  };
}

function reset(sessions: Record<string, unknown>[]): void {
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({ projects: [{ path: PROJECT, name: 'Sync', addedAt: '2026-01-01T00:00:00.000Z' }] }),
  );
  transcriptSessions.length = 0;
  transcriptSessions.push(...sessions);
  transcriptProjects.length = 0;
  transcriptProjects.push({
    id: projectIdFor(PROJECT),
    path: PROJECT,
    name: 'Sync',
    sessionCount: sessions.length,
    lastActiveAt: '2026-01-02T00:00:00.000Z',
  });
}

async function getJson(url: string): Promise<{ status: number; headers: Headers; body: unknown }> {
  const response = await fetch(`${base}${url}`, { headers: { 'Accept-Encoding': 'identity' } });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function postChanges(ids: unknown): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/sessions/changes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Accept-Encoding': 'identity' },
    body: JSON.stringify({ ids }),
  });
  return {
    status: response.status,
    headers: response.headers,
    body: (await response.json()) as Record<string, unknown>,
  };
}

test('compact list drops detail fields, clips preview, and carries the revision', async () => {
  reset([summary('s1'), summary('s2', { preview: '短预览', goal: null, context: null })]);
  const full = (await getJson('/sessions')).body as Record<string, unknown>[];
  assert.equal(full[0]!.goal !== undefined, true);
  assert.equal(full[0]!.context !== undefined, true);
  assert.equal(full[0]!.lastTurnId, 'turn-s1');
  assert.equal(full[0]!.preview, longPreview);

  const compact = await getJson('/sessions?compact=1');
  assert.equal(compact.status, 200);
  assert.equal(compact.headers.get('x-hermit-sessions-revision'), '7');
  const rows = compact.body as Record<string, unknown>[];
  const first = rows.find((row) => row.id === 's1')!;
  assert.equal(first.goal, undefined);
  assert.equal(first.context, undefined);
  assert.equal(first.lastTurnId, undefined);
  assert.equal(typeof first.preview, 'string');
  assert.equal((first.preview as string).length, 80);
  const second = rows.find((row) => row.id === 's2')!;
  assert.equal(second.preview, '短预览');
});

test('session changes returns only requested summaries and reports missing ids', async () => {
  reset([summary('s1'), summary('s2')]);
  const response = await postChanges(['s1', 's1', 'gone']);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-hermit-index')?.includes('building=0'), true);
  assert.equal(response.body.revision, 7);
  const projects = response.body.projects as Record<string, unknown>[];
  assert.equal(projects.length, 1);
  assert.equal(projects[0]!.path, PROJECT);
  assert.equal(projects[0]!.sessionCount, 2);
  const sessions = response.body.sessions as Record<string, unknown>[];
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.id, 's1');
  assert.equal(sessions[0]!.goal, undefined);
  assert.equal(sessions[0]!.context, undefined);
  assert.equal((sessions[0]!.preview as string).length, 80);
  assert.deepEqual(response.body.removed, ['gone']);
});

test('session changes rejects malformed or oversized id lists', async () => {
  reset([summary('s1')]);
  assert.equal((await postChanges('s1')).status, 400);
  assert.equal((await postChanges([1])).status, 400);
  const tooMany = Array.from({ length: 501 }, (_, index) => `s${index}`);
  const oversized = await postChanges(tooMany);
  assert.equal(oversized.status, 400);
  assert.equal(oversized.body.code, 'request_malformed');
});

test('live session activity overrides the transcript-derived step in all summary views', async () => {
  reset([summary('live'), summary('idle')]);
  liveActivity = { kind: 'tool', name: 'Bash', input: { description: '跑测试' } };
  const list = (await getJson('/sessions')).body as Record<string, unknown>[];
  const live = list.find((row) => row.id === 'live')!;
  assert.deepEqual(live.activity, { kind: 'tool', name: 'Bash', input: { description: '跑测试' } });
  assert.equal(list.find((row) => row.id === 'idle')!.activity, undefined);

  const changes = await postChanges(['live']);
  const changed = (changes.body.sessions as Record<string, unknown>[])[0]!;
  assert.deepEqual(changed.activity, { kind: 'tool', name: 'Bash', input: { description: '跑测试' } });

  liveActivity = { kind: 'waiting', reason: 'background' };
  const detail = (await getJson('/sessions/live')).body as Record<string, unknown>;
  const detailSummary = (detail.summary ?? detail) as Record<string, unknown>;
  assert.deepEqual(detailSummary.activity, { kind: 'waiting', reason: 'background' });
  liveActivity = null;
});
