import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import express from 'express';
import type { ProjectInfo, SessionDetail, SessionSummary } from '@hermit/protocol';

/**
 * W0 route transcript-boundary spy (expanded S1 baseline).
 *
 * Counts calls made through the injected `deps.transcript` port for every
 * HTTP route below, including project create/rename/merge/unmerge/delete/open
 * and the record-only `DELETE /sessions/:id` path. Native-action router
 * calls (fork/rename/plan-approval) resolve through the registry `transcripts`
 * port and are counted in `server/src/agent/transcript-port-spy.test.ts`
 * (including the HTTP `POST /sessions/:id/plan-approval` route); RunManager
 * callback wiring is counted in `run-callbacks-spy.test.ts`, and read-model /
 * search background parsing has the independent
 * `server/src/read-model/background-parse-baseline.test.ts` baseline.
 * `/internal/:line` uses `hasSession` -> `transcriptFile` and then reads the
 * returned file directly with `readTranscriptRow`. State writes still parse
 * the full session through `mergedSession` (before and after the mutation) and
 * are the baseline to drop to zero once W2.3 moves them to the projection.
 *
 * Set `HERMIT_PERF_SPY_OUT` to also write the collected table as evidence.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-route-parser-spy-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_TOKEN = 'spy-test-token';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });

// The `/projects/:id/open` route calls the shell module directly instead of
// going through `deps`; replace the system opener so tests never launch
// Finder/Explorer/xdg-open on the host running the suite.
const systemOpens: string[] = [];
const realShell = await import('./shell.js');
mock.module('./shell.js', {
  namedExports: {
    ...realShell,
    openPathInSystem: async (target: string) => {
      systemOpens.push(`open:${target}`);
    },
    revealPathInSystem: async (target: string) => {
      systemOpens.push(`reveal:${target}`);
    },
  },
});

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { CONFIG_FILE, initializeConfigRecovery } = await import('../config.js');
const { projectIdFor } = await import('../claude/project-id.js');

for (const name of ['spy', 'other', 'new']) fs.mkdirSync(path.join(root, name), { recursive: true });
const PROJECT = fs.realpathSync(path.join(root, 'spy'));
const PROJECT_ID = projectIdFor(PROJECT);
const OTHER = fs.realpathSync(path.join(root, 'other'));
const OTHER_ID = projectIdFor(OTHER);
const NEW_DIR = fs.realpathSync(path.join(root, 'new'));
const sessionRows: SessionSummary[] = [
  {
    id: 'sess-1',
    projectId: PROJECT_ID,
    projectPath: PROJECT,
    backend: 'claude-code',
    title: 'Session one',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
  },
  {
    id: 'sess-2',
    projectId: PROJECT_ID,
    projectPath: PROJECT,
    backend: 'claude-code',
    title: 'Session two',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
  },
];

const projectRows: ProjectInfo[] = [
  {
    id: PROJECT_ID,
    path: PROJECT,
    name: 'Spy',
    sessionCount: sessionRows.length,
    lastActiveAt: '2026-01-02T00:00:00.000Z',
    exists: true,
  },
];

let calls: string[] = [];
const count = (name: string) => {
  calls.push(name);
};
const transcriptPath = path.join(root, 'sess-1.jsonl');
fs.writeFileSync(
  transcriptPath,
  `${JSON.stringify({ type: 'user', sessionId: 'sess-1', message: { role: 'user', content: 'spy row' } })}\n`,
);
const transcript = {
  listSessions: () => {
    count('listSessions');
    return sessionRows;
  },
  listedSummary: (id: string) => {
    count(`listedSummary:${id}`);
    return sessionRows.find((row) => row.id === id) ?? null;
  },
  getSession: (id: string): SessionDetail | null => {
    count(`getSession:${id}`);
    const summary = sessionRows.find((row) => row.id === id);
    return summary ? { summary, items: [], turns: [] } : null;
  },
  hasSession: (id: string) => {
    count(`hasSession:${id}`);
    return sessionRows.some((row) => row.id === id);
  },
  transcriptFile: (id: string): string | null => {
    count(`transcriptFile:${id}`);
    return id === 'sess-1' ? transcriptPath : null;
  },
  listProjects: () => {
    count('listProjects');
    return projectRows;
  },
  listProjectsAsync: async () => {
    count('listProjectsAsync');
    return projectRows;
  },
  sessionsForProject: (projectPath: string) => {
    count(`sessionsForProject:${projectPath}`);
    return sessionRows.filter((row) => row.projectPath === projectPath);
  },
  projectIdFor: (projectPath: string) => {
    count(`projectIdFor:${projectPath}`);
    return projectIdFor(projectPath);
  },
  projectPathFromId: (id: string): string | null => {
    count(`projectPathFromId:${id}`);
    try {
      const value = Buffer.from(id, 'base64url').toString('utf8');
      return value.startsWith('/') ? value : null;
    } catch {
      return null;
    }
  },
  knownProjectPaths: () => {
    count('knownProjectPaths');
    return new Set([PROJECT]);
  },
  readGoal: () => {
    count('readGoal');
    return null;
  },
  readSessionPermissionMode: () => {
    count('readSessionPermissionMode');
    return null;
  },
};

const deps = {
  runManager: {
    isWorking: () => false,
    isRunning: () => false,
    runStartedAt: () => null,
    taskSnapshot: () => null,
    sessionActivity: () => null,
    refreshTasks: async () => null,
    liveAgentIds: () => [],
    taskOutput: async () => null,
  },
  transcript,
  prompts: new PromptStore(),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  sessionsRevision: () => 1,
  runtime: {},
  revealPath: async () => {},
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

fs.writeFileSync(
  CONFIG_FILE,
  JSON.stringify({
    projects: [
      { path: PROJECT, name: 'Spy', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: OTHER, name: 'Other', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    projectVisibility: 'all',
    hiddenProjects: [],
  }),
);
await initializeConfigRecovery();

test.after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

type SpyCase = {
  route: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  expectedStatus: number;
};

const cases: SpyCase[] = [
  { route: 'GET /projects', method: 'GET', path: '/projects', expectedStatus: 200 },
  { route: 'GET /sessions?compact=1', method: 'GET', path: '/sessions?compact=1', expectedStatus: 200 },
  {
    route: 'GET /sessions?projectId=',
    method: 'GET',
    path: `/sessions?projectId=${PROJECT_ID}`,
    expectedStatus: 200,
  },
  {
    route: 'POST /sessions/changes',
    method: 'POST',
    path: '/sessions/changes',
    body: { ids: ['sess-1'] },
    expectedStatus: 200,
  },
  { route: 'GET /sessions/:id', method: 'GET', path: '/sessions/sess-1', expectedStatus: 200 },
  { route: 'GET /sessions/:id?after=', method: 'GET', path: '/sessions/sess-1?after=item-0', expectedStatus: 200 },
  {
    route: 'GET /sessions/:id/internal/:line',
    method: 'GET',
    path: '/sessions/sess-1/internal/0',
    expectedStatus: 200,
  },
  {
    route: 'GET /sessions/:id/goal',
    method: 'GET',
    path: '/sessions/sess-1/goal',
    expectedStatus: 200,
  },
  {
    route: 'GET /sessions/:id/turn-diff',
    method: 'GET',
    path: '/sessions/sess-1/turn-diff',
    expectedStatus: 400,
  },
  {
    route: 'GET /sessions/:id/subagents',
    method: 'GET',
    path: '/sessions/sess-1/subagents',
    expectedStatus: 200,
  },
  {
    route: 'GET /sessions/:id/tasks',
    method: 'GET',
    path: '/sessions/sess-1/tasks',
    expectedStatus: 200,
  },
  {
    route: 'POST /sessions/:id/reveal',
    method: 'POST',
    path: '/sessions/sess-1/reveal',
    expectedStatus: 200,
  },
  {
    route: 'POST /sessions/:id/effort',
    method: 'POST',
    path: '/sessions/sess-1/effort',
    body: { effort: 'high' },
    expectedStatus: 200,
  },
  {
    route: 'GET /search/sessions',
    method: 'GET',
    path: '/search/sessions?q=spy',
    expectedStatus: 200,
  },
  {
    route: 'POST /sessions/:id/pin',
    method: 'POST',
    path: '/sessions/sess-1/pin',
    body: { pinned: true },
    expectedStatus: 200,
  },
  {
    route: 'POST /sessions/:id/unread',
    method: 'POST',
    path: '/sessions/sess-1/unread',
    body: { unread: true },
    expectedStatus: 200,
  },
  {
    route: 'POST /sessions/:id/archive',
    method: 'POST',
    path: '/sessions/sess-1/archive',
    body: { archived: true },
    expectedStatus: 200,
  },
  {
    route: 'POST /sessions/:id/model',
    method: 'POST',
    path: '/sessions/sess-1/model',
    body: { model: 'claude-opus-5' },
    expectedStatus: 200,
  },
  {
    route: 'PATCH /projects/:id',
    method: 'PATCH',
    path: `/projects/${PROJECT_ID}`,
    body: { name: 'Spy Renamed' },
    expectedStatus: 200,
  },
  {
    route: 'POST /projects',
    method: 'POST',
    path: '/projects',
    body: { path: NEW_DIR },
    expectedStatus: 200,
  },
  {
    route: 'POST /projects/restore',
    method: 'POST',
    path: '/projects/restore',
    body: { path: PROJECT },
    expectedStatus: 200,
  },
  {
    route: 'POST /projects/merge',
    method: 'POST',
    path: '/projects/merge',
    body: { from: OTHER, to: PROJECT },
    expectedStatus: 200,
  },
  {
    route: 'POST /projects/unmerge',
    method: 'POST',
    path: '/projects/unmerge',
    body: { from: OTHER },
    expectedStatus: 200,
  },
  {
    route: 'DELETE /projects/:id',
    method: 'DELETE',
    path: `/projects/${OTHER_ID}`,
    expectedStatus: 200,
  },
  {
    route: 'POST /projects/:id/open',
    method: 'POST',
    path: `/projects/${PROJECT_ID}/open`,
    expectedStatus: 200,
  },
];

const report: Array<{ route: string; method: string; status: number; calls: string[] }> = [];

for (const entry of cases) {
  calls = [];
  const response = await fetch(`${base}${entry.path}`, {
    method: entry.method,
    headers: entry.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: entry.body === undefined ? undefined : JSON.stringify(entry.body),
  });
  await response.text();
  assert.equal(response.status, entry.expectedStatus, `${entry.route} status`);
  report.push({ route: entry.route, method: entry.method, status: response.status, calls: [...calls] });
}

// Restore state writes used above so the sandbox state stays clean.
await fetch(`${base}/sessions/sess-1/pin`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ pinned: false }),
});
await fetch(`${base}/sessions/sess-1/unread`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ unread: false }),
});
await fetch(`${base}/sessions/sess-1/archive`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ archived: false }),
});
await fetch(`${base}/sessions/sess-1/model`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: null }),
});

const outFile = process.env.HERMIT_PERF_SPY_OUT;
if (outFile) {
  fs.writeFileSync(outFile, `${JSON.stringify({ kind: 'perf-route-spy', version: 1, routes: report }, null, 2)}\n`);
}

test('route parser spy records transcript boundary calls', () => {
  const byRoute = new Map(report.map((entry) => [entry.route, entry.calls]));

  // List surfaces read the transcript summary list, never a full detail.
  assert.equal(byRoute.get('GET /projects')?.includes('listProjectsAsync'), true);
  assert.equal(byRoute.get('GET /sessions?compact=1')?.includes('getSession:sess-1'), false);
  assert.equal(byRoute.get('GET /sessions?projectId=')?.includes(`sessionsForProject:${PROJECT}`), true);

  // Detail surfaces parse one session through the transcript port.
  assert.equal(byRoute.get('GET /sessions/:id')?.includes('getSession:sess-1'), true);
  assert.equal(byRoute.get('GET /sessions/:id?after=')?.includes('getSession:sess-1'), true);
  assert.equal(byRoute.get('GET /sessions/:id/internal/:line')?.includes('transcriptFile:sess-1'), true);
  assert.equal(byRoute.get('GET /sessions/:id/turn-diff')?.includes('getSession:sess-1'), true);
  assert.equal(byRoute.get('GET /sessions/:id/goal')?.includes('hasSession:sess-1'), true);
  assert.equal(byRoute.get('GET /sessions/:id/subagents')?.includes('hasSession:sess-1'), true);
  assert.equal(byRoute.get('GET /sessions/:id/tasks')?.includes('hasSession:sess-1'), true);
  assert.equal(byRoute.get('POST /sessions/:id/reveal')?.includes('transcriptFile:sess-1'), true);
  assert.equal(byRoute.get('GET /search/sessions')?.some((call) => call.startsWith('getSession:')) ?? false, false);

  // `/sessions/changes` reads one indexed summary and builds projects once.
  const changesCalls = byRoute.get('POST /sessions/changes') ?? [];
  assert.equal(changesCalls.includes('listedSummary:sess-1'), true);
  assert.equal(changesCalls.includes('listSessions'), false);
  assert.equal(changesCalls.filter((call) => call === 'listProjectsAsync').length, 1);

  // Project maintenance routes touch the transcript boundary only where they
  // need project id/path mapping or the source session list.
  assert.equal(byRoute.get('PATCH /projects/:id')?.includes(`projectPathFromId:${PROJECT_ID}`), true);
  assert.equal(byRoute.get('PATCH /projects/:id')?.includes(`projectIdFor:${PROJECT}`), true);
  assert.equal(byRoute.get('POST /projects')?.includes(`projectIdFor:${NEW_DIR}`), true);
  assert.equal(byRoute.get('POST /projects/restore')?.includes(`projectIdFor:${PROJECT}`), true);
  assert.equal(byRoute.get('POST /projects/merge')?.includes('listSessions'), true);
  assert.equal(byRoute.get('POST /projects/unmerge')?.length, 0);
  const deleteProjectCalls = byRoute.get('DELETE /projects/:id') ?? [];
  assert.equal(deleteProjectCalls.includes(`projectPathFromId:${OTHER_ID}`), true);
  assert.equal(deleteProjectCalls.includes(`sessionsForProject:${OTHER}`), true);
  assert.equal(byRoute.get('POST /projects/:id/open')?.includes('knownProjectPaths'), true);
  assert.deepEqual(systemOpens, [`open:${PROJECT}`]);

  // The extra state write parses the full session before and after like the
  // other mutations.
  assert.equal(byRoute.get('POST /sessions/:id/effort')?.filter((call) => call.startsWith('getSession:')).length, 2);

  // State writes currently call mergedSession before and after writing, each
  // with a full getSession parse. This is the baseline debt W2 removes.
  for (const route of [
    'POST /sessions/:id/pin',
    'POST /sessions/:id/unread',
    'POST /sessions/:id/archive',
    'POST /sessions/:id/model',
  ]) {
    const getCalls = byRoute.get(route)?.filter((call) => call.startsWith('getSession:')) ?? [];
    assert.equal(getCalls.length, 2, `${route} full parses`);
  }
});

test('internal line route reads the returned transcript file row', async () => {
  const response = await fetch(`${base}/sessions/sess-1/internal/0`, {
    headers: { 'Accept-Encoding': 'identity' },
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { raw?: string };
  assert.match(body.raw ?? '', /spy row/);
});

test('DELETE /sessions/:id record-only path counts its transcript probes', async () => {
  const { recordSessionOrigin } = await import('../state/app-state.js');
  await recordSessionOrigin('sess-origin', {
    backend: 'claude-code',
    projectPath: PROJECT,
    titleSeed: 'Origin only',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  calls = [];
  const response = await fetch(`${base}/sessions/sess-origin`, { method: 'DELETE' });
  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.filter((call) => call.startsWith('getSession:')),
    ['getSession:sess-origin', 'getSession:sess-origin'],
  );
  assert.equal(calls.includes('transcriptFile:sess-origin'), true);
  if (process.env.HERMIT_PERF_SPY_OUT) {
    const output = JSON.parse(fs.readFileSync(process.env.HERMIT_PERF_SPY_OUT, 'utf8')) as {
      routes: Array<{ route: string; calls: string[] }>;
    };
    output.routes.push({ route: 'DELETE /sessions/:id', calls: [...calls] });
    fs.writeFileSync(process.env.HERMIT_PERF_SPY_OUT, `${JSON.stringify(output, null, 2)}\n`);
  }
});

test('pool-injected routes keep getSession at zero on detail, state writes, sidebar move and internal reads', async () => {
  const { setSessionBackend } = await import('../state/app-state.js');
  await setSessionBackend('sess-1', 'claude-code');
  const poolCalls: string[] = [];
  const summaryFor = (id: string) => sessionRows.find((row) => row.id === id) ?? null;
  const fakePool = {
    meta: async (input: { sessionId: string }) => {
      poolCalls.push(`meta:${input.sessionId}`);
      const summary = summaryFor(input.sessionId);
      return summary ? { summary } : null;
    },
    detail: async (input: { sessionId: string }) => {
      poolCalls.push(`detail:${input.sessionId}`);
      const summary = summaryFor(input.sessionId);
      return { summary, items: [], turns: [], branches: [], hasMoreBefore: false };
    },
    detailStream: async () => {},
    line: async (input: { sessionId: string }) => {
      poolCalls.push(`line:${input.sessionId}`);
      return { raw: '{"spy":true}' };
    },
    turnDiff: async (input: { sessionId: string }) => {
      poolCalls.push(`turnDiff:${input.sessionId}`);
      return null;
    },
    subagents: async (input: { sessionId: string }) => {
      poolCalls.push(`subagents:${input.sessionId}`);
      return [];
    },
    subagent: async (input: { sessionId: string; agentId: string }) => {
      poolCalls.push(`subagent:${input.sessionId}:${input.agentId}`);
      return null;
    },
    exportPrepare: async (input: { sessionId: string }) => {
      poolCalls.push(`exportPrepare:${input.sessionId}`);
      const summary = summaryFor(input.sessionId);
      return summary ? { summary, itemCount: 1, itemIds: ['u1'], messageIds: [], toolUseIds: [] } : null;
    },
    exportStream: async (
      input: { sessionId: string },
      handlers: {
        onMeta: (meta: { filename?: string; contentType?: string }) => Promise<{ gzip: boolean } | null>;
        onChunk: (chunk: Uint8Array) => Promise<void>;
      },
    ) => {
      poolCalls.push(`exportStream:${input.sessionId}`);
      const decision = await handlers.onMeta({ filename: 'session.md', contentType: 'text/markdown; charset=utf-8' });
      if (!decision) return null;
      await handlers.onChunk(Buffer.from('# hi\n'));
      return undefined;
    },
    cancelSession: (sessionId: string) => {
      poolCalls.push(`cancel:${sessionId}`);
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter({ ...deps, interactivePool: fakePool } as unknown as Parameters<typeof apiRouter>[0]));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const poolBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const request = async (method: string, route: string, body?: unknown) => {
    calls = [];
    poolCalls.length = 0;
    const response = await fetch(`${poolBase}${route}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    await response.text();
    assert.deepEqual(
      calls.filter((call) => call.startsWith('getSession:')),
      [],
      `${method} ${route} main-thread getSession`,
    );
    return response;
  };
  try {
    const detail = await request('GET', '/sessions/sess-1?limit=1');
    assert.equal(detail.status, 200);
    assert.equal(poolCalls.includes('detail:sess-1'), true);

    const line = await request('GET', '/sessions/sess-1/internal/0');
    assert.equal(line.status, 200);
    assert.equal(poolCalls.includes('line:sess-1'), true);

    const diff = await request('GET', '/sessions/sess-1/turn-diff?turnId=t1&path=%2Ftmp%2Fx');
    assert.equal(diff.status, 404);
    assert.equal(poolCalls.includes('turnDiff:sess-1'), true);

    const agents = await request('GET', '/sessions/sess-1/subagents');
    assert.equal(agents.status, 200);
    assert.equal(poolCalls.includes('subagents:sess-1'), true);

    const agent = await request('GET', '/sessions/sess-1/subagents/agent-1');
    assert.equal(agent.status, 404);
    assert.equal(poolCalls.includes('subagent:sess-1:agent-1'), true);

    calls = [];
    poolCalls.length = 0;
    const prepareResponse = await fetch(`${poolBase}/sessions/sess-1/export/prepare?format=markdown&locale=en`);
    assert.equal(prepareResponse.status, 200);
    const prepared = (await prepareResponse.json()) as { streamUrl?: string; filename?: string };
    assert.match(prepared.streamUrl ?? '', /\/api\/sessions\/sess-1\/export\/stream\?/);
    assert.match(prepared.filename ?? '', /^Session one-.*\.md$/);
    assert.deepEqual(
      calls.filter((call) => call.startsWith('getSession:')),
      [],
      'GET export prepare main-thread getSession',
    );
    assert.equal(poolCalls.includes('exportPrepare:sess-1'), true);

    calls = [];
    poolCalls.length = 0;
    const streamResponse = await fetch(`${poolBase}/sessions/sess-1/export/stream?format=markdown&locale=en`);
    assert.equal(streamResponse.status, 200);
    assert.equal(await streamResponse.text(), '# hi\n');
    assert.match(streamResponse.headers.get('content-disposition') ?? '', /session\.md/);
    assert.deepEqual(
      calls.filter((call) => call.startsWith('getSession:')),
      [],
      'GET export stream main-thread getSession',
    );
    assert.equal(poolCalls.includes('exportStream:sess-1'), true);

    // Pool failures map to explicit retryable contracts without a main-thread fallback.
    const { InteractiveJobError, InteractivePoolUnavailableError } = await import('../transcript/interactive-pool.js');
    const originalPrepare = fakePool.exportPrepare;
    const originalStream = fakePool.exportStream;
    try {
      let prepareAttempts = 0;
      fakePool.exportPrepare = async () => {
        prepareAttempts += 1;
        throw new InteractiveJobError('transcript_changed', 'changed');
      };
      calls = [];
      const changedPrepare = await fetch(`${poolBase}/sessions/sess-1/export/prepare?format=markdown`);
      assert.equal(changedPrepare.status, 409);
      assert.equal(prepareAttempts, 2);
      await changedPrepare.text();
      assert.deepEqual(
        calls.filter((call) => call.startsWith('getSession:')),
        [],
      );

      fakePool.exportPrepare = async () => {
        throw new InteractivePoolUnavailableError();
      };
      calls = [];
      const unavailablePrepare = await fetch(`${poolBase}/sessions/sess-1/export/prepare?format=markdown`);
      assert.equal(unavailablePrepare.status, 503);
      await unavailablePrepare.text();
      assert.deepEqual(
        calls.filter((call) => call.startsWith('getSession:')),
        [],
      );

      fakePool.exportStream = async () => {
        throw new InteractivePoolUnavailableError();
      };
      calls = [];
      const unavailableStream = await fetch(`${poolBase}/sessions/sess-1/export/stream?format=markdown`);
      assert.equal(unavailableStream.status, 503);
      await unavailableStream.text();
      assert.deepEqual(
        calls.filter((call) => call.startsWith('getSession:')),
        [],
      );
    } finally {
      fakePool.exportPrepare = originalPrepare;
      fakePool.exportStream = originalStream;
    }

    const move = await request('POST', '/preferences/sidebar', {
      command: { type: 'move-session-to-project', sessionId: 'sess-1' },
    });
    assert.equal(move.status, 200);

    for (const [route, body] of [
      ['/sessions/sess-1/pin', { pinned: true }],
      ['/sessions/sess-1/unread', { unread: true }],
      ['/sessions/sess-1/archive', { archived: true }],
      ['/sessions/sess-1/model', { model: 'claude-opus-5' }],
      ['/sessions/sess-1/effort', { effort: 'high' }],
    ] as const) {
      const response = await request('POST', route, body);
      assert.equal(response.status, 200, route);
    }

    const { recordSessionOrigin, getSessionState } = await import('../state/app-state.js');
    await recordSessionOrigin('sess-pool-record', {
      backend: 'codex',
      projectPath: PROJECT,
      titleSeed: 'Pool record only',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const recordDelete = await request('DELETE', '/sessions/sess-pool-record');
    assert.equal(recordDelete.status, 200);
    assert.deepEqual(getSessionState('sess-pool-record'), {});
    assert.equal(poolCalls.includes('cancel:sess-pool-record'), true);

    // Restore state written above for later tests.
    await fetch(`${poolBase}/sessions/sess-1/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: false }),
    });
    await fetch(`${poolBase}/sessions/sess-1/unread`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unread: false }),
    });
    await fetch(`${poolBase}/sessions/sess-1/archive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ archived: false }),
    });
    await fetch(`${poolBase}/sessions/sess-1/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: null }),
    });
  } finally {
    server.close();
  }
});
