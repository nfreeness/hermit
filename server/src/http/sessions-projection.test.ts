import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { SessionActivity, SessionSummary } from '@hermit/protocol';

/**
 * W2.1 HTTP projection behavior: `/sessions` and `/sessions/changes` list the
 * same conversations (hidden/merged projects included), and every volatile
 * overlay source changes the response body and ETag without rebuilding the
 * stable base order/layout caches for pin/unread-only changes.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-sessions-projection-'));
const stateDir = path.join(root, 'state');
const dataDir = path.join(root, 'data');
const configFile = path.join(root, 'config.json');
const stateFile = path.join(dataDir, 'state.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_TOKEN = 'test-sess-proj-token';
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(path.join(root, 'claude', 'projects', '-tmp-a'), { recursive: true });

const projA = path.join(root, 'proj-a');
const projB = path.join(root, 'proj-b');
const projM = path.join(root, 'proj-merged');
fs.mkdirSync(projA, { recursive: true });
fs.mkdirSync(projB, { recursive: true });
fs.mkdirSync(projM, { recursive: true });

const model = await import('../read-model/model.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { CONFIG_FILE, reloadConfigFromDisk } = await import('../config.js');
const { projectIdFor, projectPathFromId } = await import('../claude/project-id.js');
const appState = await import('../state/app-state.js');
const changesStats = await import('./sessions-changes-stats.js');
const { apiRouter } = await import('./api.js');

const prompts = new PromptStore();
const working = new Set<string>();
const running = new Set<string>();
const activityById = new Map<string, SessionActivity | null>();
let transcriptListSessionsCalls = 0;
let transcriptListProjectsCalls = 0;

const runManager = {
  isWorking: (id: string) => working.has(id),
  isRunning: (id: string) => running.has(id),
  runStartedAt: () => null,
  taskSnapshot: () => null,
  sessionActivity: (id: string) => activityById.get(id) ?? null,
  refreshTasks: async () => null,
  liveAgentIds: () => [],
  taskOutput: async () => null,
  openRunCount: () => 0,
  drainableRunCount: () => 0,
  activeTaskCount: () => 0,
};

const transcript = {
  listSessions: () => {
    transcriptListSessionsCalls += 1;
    return model.listSessions();
  },
  listedSummary: (id: string) => model.listedSessionSummary(id),
  getSession: (id: string) => {
    const summary = model.listedSessionSummary(id);
    return summary ? { summary, items: [], turns: [] } : null;
  },
  hasSession: (id: string) => model.hasSession(id),
  transcriptFile: (id: string) => model.sessionFilePath(id),
  listProjects: () => model.listProjects(),
  listProjectsAsync: () => {
    transcriptListProjectsCalls += 1;
    return model.listProjectsAsync();
  },
  sessionsForProject: (projectPath: string) => model.sessionsForProject(projectPath),
  sessionsForProjectAsync: (projectPath: string) => model.sessionsForProjectAsync(projectPath),
  projectIdFor,
  projectPathFromId,
  knownProjectPaths: () => model.knownProjectPaths(),
  readGoal: () => null,
  readSessionPermissionMode: () => null,
};

let revision = 10;
const deps = {
  runManager,
  transcript,
  prompts,
  broadcast: () => {},
  notifySessionsChanged: () => {},
  sessionsRevision: () => revision,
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

test('sessions changes flight key is unambiguous and order independent', () => {
  const key = changesStats.sessionsChangesFlightKey;
  assert.equal(key(7, ['b', 'a']), key(7, ['a', 'b']));
  assert.notEqual(key(7, ['a']), key(8, ['a']));
  // The old NUL-joined key collided on ids containing the delimiter.
  assert.notEqual(key(7, ['a\u0000b']), key(7, ['a', 'b']));
  assert.notEqual(key(7, ['a\u0000b']), key(7, ['a', '\u0000b']));
});

test.after(() => {
  server.close();
  model.__setLayoutTtlForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function summary(id: string, projectPath: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: projectIdFor(projectPath),
    projectPath,
    backend: 'claude-code',
    title: `title ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 20,
    ...overrides,
  };
}

function install(rows: SessionSummary[], substantive = true): void {
  model.replaceSnapshot({
    sessions: new Map(
      rows.map((item) => [
        item.id,
        {
          id: item.id,
          backend: 'claude-code' as const,
          parserVersion: 2,
          file: path.join(root, 'claude', 'projects', '-tmp-a', `${item.id}.jsonl`),
          key: '1:20',
          summary: item,
          substantive,
        },
      ]),
    ),
    discoveredPaths: new Set(),
    builtAt: null,
  });
}

function writeConfig(value: unknown): void {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(value));
  reloadConfigFromDisk();
  model.refreshLayoutConfig();
}

async function reset(rows?: SessionSummary[]): Promise<void> {
  fs.rmSync(stateFile, { force: true });
  appState.__resetAppStateForTests();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [], projectVisibility: 'all', hiddenProjects: [] }));
  reloadConfigFromDisk();
  model.refreshLayoutConfig();
  working.clear();
  running.clear();
  activityById.clear();
  prompts.deleteBinding('s1');
  prompts.deleteBinding('origin-1');
  revision = 10;
  install(rows ?? [summary('s1', projA)]);
}

async function request(
  route: string,
  init?: RequestInit,
): Promise<{ status: number; etag: string | null; body: unknown }> {
  const response = await fetch(`${base}${route}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'accept-encoding': 'identity',
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const etag = response.headers.get('etag');
  const body = await response.json();
  return { status: response.status, etag, body };
}

function postChanges(ids: string[]): Promise<{ status: number; etag: string | null; body: unknown }> {
  return request('/sessions/changes', { method: 'POST', body: JSON.stringify({ ids }) });
}

test('concurrent identical changes requests share one build and one project listing', async () => {
  await reset([summary('s1', projA)]);
  const original = transcript.listProjectsAsync;
  const beforeProjects = transcriptListProjectsCalls;
  changesStats.__resetSessionsChangesStatsForTests();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  transcript.listProjectsAsync = async () => {
    transcriptListProjectsCalls += 1;
    await gate;
    return model.listProjectsAsync();
  };
  try {
    const pending = Promise.all(Array.from({ length: 6 }, () => postChanges(['s1', 's1'])));
    // Wait until every request reached the handler while the first build is
    // still blocked on the project listing; releasing earlier would let a late
    // request start a second build on a slow machine.
    for (let i = 0; i < 200 && changesStats.sessionsChangesStats().requests < 6; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(changesStats.sessionsChangesStats().requests, 6);
    release();
    const responses = await pending;
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, responses[0].body);
    }
    assert.equal(transcriptListProjectsCalls - beforeProjects, 1);
    const stats = changesStats.sessionsChangesStats();
    assert.equal(stats.requests, 6);
    assert.equal(stats.builds, 1);
    assert.equal(stats.coalesced, 5);
    assert.equal(stats.projectsCalls, 1);
    assert.equal(stats.inFlight, 0);
    assert.equal(stats.maxInFlight, 1);
  } finally {
    transcript.listProjectsAsync = original;
  }
});

test('hidden, merged and origin rows have the same set and order in /sessions and /sessions/changes', async () => {
  fs.rmSync(stateFile, { force: true });
  appState.__resetAppStateForTests();
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectVisibility: 'all',
      hiddenProjects: [projB],
      projectMerges: [{ from: projM, to: projA }],
    }),
  );
  model.refreshLayoutConfig();
  install([
    summary('s1', projA, { updatedAt: '2026-01-03T00:00:00.000Z' }),
    summary('b1', projB, { updatedAt: '2026-01-04T00:00:00.000Z' }),
    summary('m1', projM, { updatedAt: '2026-01-02T00:00:00.000Z' }),
    summary('cmd', projA, { messageCount: 0 }),
  ]);
  await appState.recordSessionOrigin('origin-1', {
    backend: 'claude-code',
    projectPath: projB,
    titleSeed: 'origin title',
    startedAt: '2026-01-05T00:00:00.000Z',
    runId: 'run-test',
  });
  await appState.setPinned('m1', true);

  const full = await request('/sessions?compact=1');
  assert.equal(full.status, 200);
  const fullRows = full.body as Record<string, unknown>[];
  const fullIds = fullRows.map((row) => row.id);
  assert.equal(fullIds[0], 'm1', 'pinned row leads the full list');
  assert.equal(fullIds.includes('b1'), true, 'hidden project transcript stays listed');
  assert.equal(fullIds.includes('m1'), true, 'merged source transcript stays listed');
  assert.equal(fullIds.includes('origin-1'), true, 'origin-only session stays listed');
  assert.equal(fullIds.includes('cmd'), false, 'command-only transcript is filtered');

  const changes = await postChanges(['origin-1', 'b1', 'cmd', 's1', 'gone', 'm1']);
  assert.equal(changes.status, 200);
  const changeRows = (changes.body as { sessions: Record<string, unknown>[] }).sessions;
  assert.deepEqual(
    changeRows.map((row) => row.id),
    fullIds.filter((id) => id !== undefined),
    'changes preserves the full list order including pinned rows',
  );
  assert.deepEqual((changes.body as { removed: string[] }).removed.sort(), ['cmd', 'gone']);
  for (const row of changeRows) {
    assert.equal(row.goal, undefined);
    assert.equal(row.context, undefined);
    assert.equal(row.lastTurnId, undefined);
  }
  assert.deepEqual(fullRows.find((row) => row.id === 'origin-1')?.title, 'origin title');
});

test('volatile overlay sources each change the response body and ETag', async () => {
  const sessionsRoute = async () => {
    const first = await request('/sessions?compact=1');
    assert.equal(first.status, 200);
    return first;
  };
  const sessionsFullRoute = async () => {
    const first = await request('/sessions');
    assert.equal(first.status, 200);
    return first;
  };
  const changesRoute = async () => {
    const first = await postChanges(['s1']);
    assert.equal(first.status, 200);
    return first;
  };
  const assertChanged = async (
    mutate: () => void | Promise<void>,
    route: 'sessions' | 'sessionsFull' | 'changes' | 'both',
    label?: string,
  ): Promise<void> => {
    if (route === 'sessions' || route === 'sessionsFull' || route === 'both') {
      const getRoute = route === 'sessionsFull' ? sessionsFullRoute : sessionsRoute;
      const before = await getRoute();
      await mutate();
      const after = await getRoute();
      assert.notEqual(after.etag, before.etag, label);
      assert.notDeepEqual(after.body, before.body, label);
      return;
    }
    const before = await changesRoute();
    await mutate();
    const after = await changesRoute();
    assert.notEqual(after.etag, before.etag, label);
    assert.notDeepEqual(after.body, before.body, label);
  };

  const cases: Array<{
    name: string;
    route: 'sessions' | 'sessionsFull' | 'changes' | 'both';
    mutate: () => void | Promise<void>;
  }> = [
    {
      name: 'transcript summary',
      route: 'both',
      mutate: () => {
        const current = model.getSnapshot().sessions.get('s1')!;
        model.getSnapshot().sessions.set('s1', {
          ...current,
          summary: { ...current.summary, title: 'changed title', updatedAt: '2026-02-01T00:00:00.000Z' },
        });
      },
    },
    {
      name: 'project statistics',
      route: 'changes',
      mutate: () => {
        model.getSnapshot().sessions.set('s2', {
          id: 's2',
          backend: 'claude-code',
          parserVersion: 2,
          file: path.join(root, 'claude', 'projects', '-tmp-a', 's2.jsonl'),
          key: '1:20',
          summary: summary('s2', projA, { updatedAt: '2026-02-02T00:00:00.000Z' }),
          substantive: true,
        });
      },
    },
    {
      name: 'project config name',
      route: 'changes',
      mutate: () => {
        writeConfig({
          projects: [{ path: projA, name: 'Renamed A', addedAt: '2026-01-01T00:00:00.000Z' }],
          projectVisibility: 'all',
          hiddenProjects: [],
        });
      },
    },
    {
      name: 'hidden rule',
      route: 'changes',
      mutate: () => {
        writeConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [projA] });
      },
    },
    {
      name: 'origin state',
      route: 'both',
      mutate: async () => {
        await appState.recordSessionOrigin('origin-1', {
          backend: 'claude-code',
          projectPath: projA,
          titleSeed: 'origin seed',
          startedAt: '2026-02-03T00:00:00.000Z',
          runId: 'run-test',
        });
      },
    },
    {
      name: 'pinnedAt state',
      route: 'both',
      mutate: async () => {
        await appState.setPinned('s1', true);
      },
    },
    {
      name: 'unreadAt state',
      route: 'both',
      mutate: async () => {
        await appState.setUnread('s1', true);
      },
    },
    {
      name: 'archivedAt state',
      route: 'both',
      mutate: async () => {
        await appState.setArchived('s1', true);
      },
    },
    {
      name: 'permissionMode state',
      route: 'both',
      mutate: async () => {
        await appState.setSessionModeState('s1', {
          permissionMode: 'plan',
          planBaseMode: 'default',
          bypassAvailable: false,
        });
      },
    },
    {
      name: 'context state',
      route: 'sessionsFull',
      mutate: async () => {
        await appState.setSessionContext('s1', {
          usedTokens: 42,
          maxTokens: 200,
          percentage: 21,
        });
      },
    },
    {
      name: 'model state',
      route: 'both',
      mutate: async () => {
        await appState.setSessionModel('s1', 'claude-sonnet-5-5');
      },
    },
    {
      name: 'effort state',
      route: 'both',
      mutate: async () => {
        await appState.setSessionEffort('s1', 'high');
      },
    },
    {
      name: 'run working/running state',
      route: 'both',
      mutate: () => {
        working.add('s1');
        running.add('s1');
      },
    },
    {
      name: 'live activity',
      route: 'both',
      mutate: () => {
        activityById.set('s1', { kind: 'tool', name: 'Bash', input: { description: 'run tests' } });
      },
    },
    {
      name: 'prompt binding',
      route: 'both',
      mutate: () => {
        prompts.saveBinding('s1', {
          backend: 'claude-code',
          kind: 'preset',
          createdAt: '2026-01-01T00:00:00.000Z',
        });
      },
    },
  ];

  for (const entry of cases) {
    await reset();
    await assertChanged(entry.mutate, entry.route, entry.name);
  }
});

test('worktree regrouping invalidates the cached layout', async () => {
  const repo = path.join(root, 'wt-repo');
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  const gitWorktree = path.join(repo, '.git', 'worktrees', 'feature');
  fs.mkdirSync(gitWorktree, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitWorktree}\n`);
  fs.rmSync(stateFile, { force: true });
  appState.__resetAppStateForTests();
  writeConfig({
    projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  install([summary('r1', repo), summary('w1', worktree)]);
  const before = await postChanges(['r1']);
  assert.equal(before.status, 200);
  const beforeProjects = (before.body as { projects: Record<string, unknown>[] }).projects;
  assert.equal(beforeProjects.length, 1);
  assert.equal(beforeProjects[0]?.sessionCount, 2);

  fs.rmSync(path.join(worktree, '.git'));
  model.invalidateLayout('worktree');
  const after = await postChanges(['r1']);
  assert.notEqual(after.etag, before.etag);
  const afterProjects = (after.body as { projects: Record<string, unknown>[] }).projects;
  assert.equal(afterProjects.length, 1);
  assert.equal(afterProjects[0]?.sessionCount, 1);
});

test('pin/unread writes do not rebuild base order, layout or statistics', async () => {
  await reset([summary('s1', projA), summary('s2', projA, { updatedAt: '2026-01-03T00:00:00.000Z' })]);
  await request('/sessions?compact=1');
  await postChanges(['s1']);
  model.__resetProjectionCountersForTests();

  await appState.setPinned('s1', true);
  await appState.setUnread('s1', true);
  transcriptListSessionsCalls = 0;
  transcriptListProjectsCalls = 0;
  const listed = await request('/sessions?compact=1');
  assert.equal(listed.status, 200);
  let stats = model.projectionCacheStats();
  assert.equal(stats.builds.baseOrder, 0);
  assert.equal(stats.builds.layout, 0);
  assert.equal(stats.builds.stats, 0);
  assert.ok(transcriptListSessionsCalls > 0);

  transcriptListSessionsCalls = 0;
  transcriptListProjectsCalls = 0;
  const changes = await postChanges(['s1']);
  assert.equal(changes.status, 200);
  stats = model.projectionCacheStats();
  assert.equal(transcriptListSessionsCalls, 0, '/changes does not walk the full session list');
  assert.equal(transcriptListProjectsCalls, 1, '/changes builds the project list once');
  assert.equal(stats.builds.baseOrder, 0, '/changes does not build the ordered base list');
  assert.equal(stats.builds.layout, 0);
  assert.equal(stats.builds.stats, 0);
});

test('metadata overlays stay correct after a projection reload without being stored in it', async () => {
  await reset([
    summary('s1', projA, { permissionMode: 'default', planBaseMode: null, bypassAvailable: false }),
    summary('s2', projA),
  ]);
  await appState.setPinned('s1', true);
  await appState.setUnread('s1', true);
  await appState.setSessionModel('s1', 'claude-opus-5');
  await appState.setSessionEffort('s1', 'high');
  await appState.setSessionFastMode('s1', true);
  await appState.setSessionUltracode('s1', false);
  await appState.setArchived('s2', true);

  // Simulate a fresh process projection snapshot: only transcript fields are
  // stored, while app-state is re-read from state.json.
  install([
    summary('s1', projA, { permissionMode: 'default', planBaseMode: null, bypassAvailable: false }),
    summary('s2', projA),
  ]);
  appState.__resetAppStateForTests();
  const storedS1 = model.getSnapshot().sessions.get('s1')?.summary;
  assert.equal(storedS1?.pinnedAt, undefined);
  assert.equal(storedS1?.unreadAt, undefined);
  assert.equal(storedS1?.archivedAt, undefined);
  assert.equal(storedS1?.preferredModel, undefined);

  const full = await request('/sessions?compact=1');
  assert.equal(full.status, 200);
  const rows = full.body as Record<string, unknown>[];
  const s1 = rows.find((row) => row.id === 's1');
  const s2 = rows.find((row) => row.id === 's2');
  assert.ok(s1 && s2);
  assert.ok(s1.pinnedAt);
  assert.ok(s1.unreadAt);
  assert.equal(s1.preferredModel, 'claude-opus-5');
  assert.equal(s1.preferredEffort, 'high');
  assert.equal(s1.preferredFastMode, true);
  assert.equal(s1.preferredUltracode, false);
  assert.equal(s1.permissionMode, 'default');
  assert.equal(s1.planBaseMode, null);
  assert.equal(s1.bypassAvailable, false);
  assert.ok(s2.archivedAt);
  assert.equal(s2.unreadAt, undefined);

  const changes = await postChanges(['s1', 's2']);
  assert.equal(changes.status, 200);
  const changeRows = (changes.body as { sessions: Record<string, unknown>[] }).sessions;
  const changedS1 = changeRows.find((row) => row.id === 's1');
  const changedS2 = changeRows.find((row) => row.id === 's2');
  assert.equal(changedS1?.pinnedAt, s1.pinnedAt);
  assert.equal(changedS1?.unreadAt, s1.unreadAt);
  assert.equal(changedS1?.preferredModel, 'claude-opus-5');
  assert.equal(changedS1?.preferredEffort, 'high');
  assert.equal(changedS1?.preferredFastMode, true);
  assert.equal(changedS1?.preferredUltracode, false);
  assert.equal(changedS1?.permissionMode, 'default');
  assert.equal(changedS2?.archivedAt, s2.archivedAt);
  assert.equal(changedS2?.unreadAt, undefined);
});
