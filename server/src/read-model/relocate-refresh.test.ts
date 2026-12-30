import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { ProjectInfo, SessionSummary } from '@hermit/protocol';

/**
 * Native relocation moves the transcript between project directories. The
 * read model must follow the index's new file path instead of treating the
 * old snapshot path as deleted, and a targeted refresh must expose the new
 * project before the dirty debounce.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-relocate-refresh-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projA = path.join(root, 'proj-a');
const projB = path.join(root, 'proj-b');
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
for (const dir of [projectsDir, projA, projB, path.join(root, 'state')]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [
      { path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: projB, name: 'B', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    projectVisibility: 'all',
    hiddenProjects: [],
  }),
);

const {
  __resetReadModelForTests,
  notifySessionsChanged,
  readModelStatus,
  refreshReadModelSession,
  shutdownReadModel,
  startReadModel,
} = await import('./index.js');
await import('../claude/backend.js');
const { getSnapshot, listSessions } = await import('./model.js');
const { requestSessionProbe } = await import('./session-index.js');
const { apiRouter } = await import('../http/api.js');
const { PromptStore } = await import('../agent/system-prompts.js');

test.after(async () => {
  await shutdownReadModel();
  __resetReadModelForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

function rows(id: string): Record<string, unknown>[] {
  return [
    {
      type: 'user',
      sessionId: id,
      cwd: projA,
      uuid: 'u1',
      timestamp: '2026-11-05T13:00:00.000Z',
      message: { role: 'user', content: 'hello' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: projA,
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-11-05T13:00:05.000Z',
      message: { id: 'msg-1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
    },
  ];
}

function writeTranscript(id: string): string {
  const dir = path.join(projectsDir, '-proj-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(
    file,
    `${rows(id)
      .map((row) => JSON.stringify(row))
      .join('\n')}\n`,
  );
  return file;
}

function moveTranscript(source: string, id: string): string {
  const dir = path.join(projectsDir, '-proj-b');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${id}.jsonl`);
  const relocated = { type: 'relocated', relocatedCwd: projB, timestamp: '2026-11-05T13:01:00.000Z' };
  fs.writeFileSync(target, `${[...rows(id), relocated].map((row) => JSON.stringify(row)).join('\n')}\n`);
  fs.rmSync(source);
  return target;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('relocation notify and targeted refresh follow the moved transcript', async () => {
  writeTranscript('relocate-notify');
  writeTranscript('relocate-refresh');
  writeTranscript('relocate-route');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => readModelStatus().ready && !readModelStatus().building && !readModelStatus().textBuilding);
  await waitFor(
    () =>
      getSnapshot().sessions.has('relocate-notify') &&
      getSnapshot().sessions.has('relocate-refresh') &&
      getSnapshot().sessions.has('relocate-route'),
  );
  assert.equal(getSnapshot().sessions.get('relocate-notify')?.summary.projectPath, projA);
  assert.equal(getSnapshot().sessions.get('relocate-refresh')?.summary.projectPath, projA);
  assert.equal(getSnapshot().sessions.get('relocate-route')?.summary.projectPath, projA);

  const target1 = moveTranscript(path.join(projectsDir, '-proj-a', 'relocate-notify.jsonl'), 'relocate-notify');
  await requestSessionProbe('relocate-notify', 'claude-code', { reason: 'relocate', throttle: false });
  notifySessionsChanged(['relocate-notify']);
  await waitFor(() => getSnapshot().sessions.get('relocate-notify')?.summary.projectPath === projB);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(getSnapshot().sessions.get('relocate-notify')?.file, target1);
  assert.equal(getSnapshot().sessions.get('relocate-notify')?.summary.projectPath, projB);
  assert.ok(listSessions().some((session) => session.id === 'relocate-notify'));

  const target2 = moveTranscript(path.join(projectsDir, '-proj-a', 'relocate-refresh.jsonl'), 'relocate-refresh');
  await requestSessionProbe('relocate-refresh', 'claude-code', { reason: 'relocate', throttle: false });
  await refreshReadModelSession('relocate-refresh');
  assert.equal(getSnapshot().sessions.get('relocate-refresh')?.file, target2);
  assert.equal(getSnapshot().sessions.get('relocate-refresh')?.summary.projectPath, projB);
});

test('the relocate route awaits the read-model refresh before responding', async () => {
  const id = 'relocate-route';
  const routeSummary: SessionSummary = {
    id,
    backend: 'claude-code',
    projectId: 'id-a',
    projectPath: projA,
    title: 'route title',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
  };
  const projects: ProjectInfo[] = [
    { id: 'id-a', path: projA, name: 'A', sessionCount: 1, lastActiveAt: null, exists: true },
    { id: 'id-b', path: projB, name: 'B', sessionCount: 0, lastActiveAt: null, exists: true },
  ];
  const transcript = {
    listSessions: () => [routeSummary],
    listedSummary: (sessionId: string) => (sessionId === id ? routeSummary : null),
    getSession: (sessionId: string) => (sessionId === id ? { summary: routeSummary, items: [], turns: [] } : null),
    hasSession: (sessionId: string) => sessionId === id,
    transcriptFile: (sessionId: string) => (sessionId === id ? path.join(root, `${id}.jsonl`) : null),
    listProjects: () => projects,
    listProjectsAsync: async () => projects,
    sessionsForProject: () => [],
    projectIdFor: (projectPath: string) => (projectPath === projB ? 'id-b' : 'id-a'),
    projectPathFromId: (projectId: string) => (projectId === 'id-b' ? projB : projA),
    knownProjectPaths: () => new Set(projects.map((item) => item.path)),
  };
  let targetFile = '';
  const deps = {
    runManager: {
      isWorking: () => false,
      isRunning: () => false,
      isRelocating: () => false,
      beginRelocation: () => true,
      endRelocation: () => {},
      sessionActivity: () => null,
      taskSnapshot: () => null,
      runStartedAt: () => null,
      refreshTasks: async () => null,
    },
    transcript,
    prompts: new PromptStore(),
    broadcast: () => {},
    notifySessionsChanged,
    sessionsRevision: () => 1,
    runtime: {},
    rotateAccessToken: async () => ({ token: '' }),
    revokeDevice: () => null,
    refreshPublicMode: async () => {},
    controls: {
      assertWritable: async () => ({ status: 'clear' }),
      current: () => null,
      refreshOccupancy: async () => ({ status: 'clear' }),
    },
    sessionActionDeps: {
      resolveSummary: (sessionId: string) => (sessionId === id ? routeSummary : null),
      relocateQuery: () =>
        ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
          setCwd: async () => {
            targetFile = moveTranscript(path.join(projectsDir, '-proj-a', `${id}.jsonl`), id);
            routeSummary.projectPath = projB;
            return { status: 'ok', cwd: projB, transcript_relocated: true };
          },
          close: () => {},
        }) as never,
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const response = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sessions/${id}/relocate`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectPath: projB }),
      },
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok?: boolean; projectPath?: string };
    assert.equal(body.ok, true);
    assert.equal(body.projectPath, projB);
    assert.equal(getSnapshot().sessions.get(id)?.file, targetFile);
    assert.equal(getSnapshot().sessions.get(id)?.summary.projectPath, projB);
    assert.ok(listSessions().some((session) => session.id === id));
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(getSnapshot().sessions.get(id)?.file, targetFile);
    assert.equal(getSnapshot().sessions.get(id)?.summary.projectPath, projB);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
