import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { ProjectInfo, SessionSummary } from '@hermit/protocol';

/**
 * HTTP route for moving a Claude session between sidebar projects. The route
 * validates the target against sidebar projects and delegates the actual move
 * to the runtime action; tests inject a fake control stream and isolated
 * config/state directories, so no runtime process or transcript moves for real.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-relocate-http-'));
for (const name of ['proj-a', 'proj-b', 'proj-d']) {
  fs.mkdirSync(path.join(root, name), { recursive: true });
}
const dirA = fs.realpathSync(path.join(root, 'proj-a'));
const dirB = fs.realpathSync(path.join(root, 'proj-b'));
const dirD = fs.realpathSync(path.join(root, 'proj-d'));
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.CODEX_HOME = path.join(root, 'codex');
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [
      { path: dirA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: dirB, name: 'B', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

await import('../claude/backend.js');
await import('../codex/backend.js');
const { setRecordedBackendSource } = await import('../agent/registry.js');
const { CodedError } = await import('../coded-error.js');
const { getSessionState, recordSessionOrigin } = await import('../state/app-state.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { apiRouter } = await import('./api.js');

const summaries = new Map<string, SessionSummary>();
setRecordedBackendSource((id) => summaries.get(id)?.backend ?? null);

function summary(id: string, backend: SessionSummary['backend'], projectPath: string): SessionSummary {
  return {
    id,
    backend,
    projectId: `id-${path.basename(projectPath)}`,
    projectPath,
    title: '标题',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
  };
}

function project(target: string, name: string, exists = true): ProjectInfo {
  return { id: `id-${path.basename(target)}`, path: target, name, sessionCount: 0, lastActiveAt: null, exists };
}

let projects: ProjectInfo[] = [project(dirA, 'A'), project(dirB, 'B')];
let runtimeSessions = new Set<string>();
const running = new Set<string>();
let guard: { status: 'clear' } | { status: 'held'; control: Record<string, unknown> } = { status: 'clear' };
let relocateCalls: { target: string; trust?: { trustAccepted?: boolean; trustedDirectory?: string } }[] = [];
let relocateResponse: (call: {
  target: string;
  trust?: { trustAccepted?: boolean; trustedDirectory?: string };
}) => unknown = () => ({
  status: 'error',
});
let relocateThrows: Error | null = null;
let closedStreams = 0;
const notifications: string[][] = [];

const relocating = new Set<string>();
const runManager = {
  isWorking: () => false,
  isRunning: (id: string) => running.has(id),
  isRelocating: (id: string) => relocating.has(id),
  beginRelocation: (id: string) => {
    if (relocating.has(id) || running.has(id)) return false;
    relocating.add(id);
    return true;
  },
  endRelocation: (id: string) => {
    relocating.delete(id);
  },
  sessionActivity: () => null,
  taskSnapshot: () => null,
  runStartedAt: () => null,
  refreshTasks: async () => null,
};

const transcript = {
  listSessions: () => [...summaries.values()],
  listedSummary: (id: string) => summaries.get(id) ?? null,
  getSession: (id: string) => {
    const found = summaries.get(id);
    if (!found || !runtimeSessions.has(id)) return null;
    return { summary: found, items: [], turns: [] };
  },
  hasSession: (id: string) => runtimeSessions.has(id),
  transcriptFile: (id: string) => (runtimeSessions.has(id) ? path.join(root, `${id}.jsonl`) : null),
  listProjects: () => projects,
  listProjectsAsync: async () => projects,
  sessionsForProject: () => [],
  projectIdFor: (target: string) => `id-${path.basename(target)}`,
  projectPathFromId: (id: string) => (id === 'id-proj-a' ? dirA : id === 'id-proj-b' ? dirB : null),
  knownProjectPaths: () => new Set(projects.map((item) => item.path)),
};

const prompts = new PromptStore();
const deps = {
  runManager,
  transcript,
  prompts,
  broadcast: () => {},
  notifySessionsChanged: (ids: string[]) => {
    notifications.push(ids);
  },
  sessionsRevision: () => 1,
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
  controls: {
    assertWritable: async () => guard,
    current: () => (guard.status === 'held' ? guard.control : null),
    refreshOccupancy: async () => guard,
  },
  sessionActionDeps: {
    resolveSummary: (id: string) => summaries.get(id) ?? null,
    relocateQuery: () =>
      ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        setCwd: async (target: string, trust?: { trustAccepted?: boolean; trustedDirectory?: string }) => {
          const call = { target, ...(trust ? { trust } : {}) };
          relocateCalls.push(call);
          if (relocateThrows) throw relocateThrows;
          return relocateResponse(call);
        },
        close: () => {
          closedStreams += 1;
        },
      }) as never,
  },
};

const app = express();
app.use(express.json());
app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

async function request(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/sessions/claude-move/relocate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

test.before(async () => {
  summaries.set('claude-move', summary('claude-move', 'claude-code', dirA));
  summaries.set('codex-move', summary('codex-move', 'codex', dirA));
  summaries.set('record-only', summary('record-only', 'claude-code', dirA));
  runtimeSessions = new Set(['claude-move', 'codex-move']);
  await recordSessionOrigin('claude-move', {
    backend: 'claude-code',
    projectPath: dirA,
    titleSeed: '标题',
    startedAt: '2026-01-01T00:00:00.000Z',
    runId: 'run-move',
  });
});

test('malformed bodies and trust fields are rejected before any runtime call', async () => {
  assert.equal((await request({})).status, 400);
  assert.equal((await request({ projectPath: '  ' })).body.code, 'request_malformed');
  assert.equal((await request({ projectPath: dirB, trustAccepted: 'yes' })).body.code, 'request_malformed');
  assert.equal((await request({ projectPath: dirB, trustAccepted: true })).body.code, 'request_malformed');
  assert.equal((await request({ projectPath: dirB, trustedDirectory: dirB })).body.code, 'request_malformed');
  assert.equal(relocateCalls.length, 0);
});

test('missing, unsupported, record-only, running and controlled sessions are rejected', async () => {
  const missing = await fetch(`${base}/sessions/nope/relocate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectPath: dirB }),
  });
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { code?: string }).code, 'session_missing');

  summaries.set('claude-move', summary('claude-move', 'codex', dirA));
  assert.equal((await request({ projectPath: dirB })).body.code, 'session_backend_unsupported');
  summaries.set('claude-move', summary('claude-move', 'claude-code', dirA));

  summaries.set('ghost', summary('ghost', 'claude-code', dirA));
  const ghost = await fetch(`${base}/sessions/ghost/relocate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectPath: dirB }),
  });
  assert.equal(ghost.status, 404);
  assert.equal(((await ghost.json()) as { code?: string }).code, 'session_missing');
  summaries.delete('ghost');

  running.add('claude-move');
  const busy = await request({ projectPath: dirB });
  running.delete('claude-move');
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'session_relocate_running');

  guard = {
    status: 'held',
    control: { holder: 'background', phase: 'running', action: 'stop', revision: 'r1' },
  };
  const held = await request({ projectPath: dirB });
  guard = { status: 'clear' };
  assert.equal(held.status, 409);
  assert.equal(held.body.code, 'session_controlled');
  assert.equal(relocateCalls.length, 0);
});

test('target must be a registered existing directory and differ from the session project', async () => {
  const unregistered = await request({ projectPath: dirD });
  assert.equal(unregistered.status, 400);
  assert.equal(unregistered.body.code, 'project_not_registered');

  projects = [project(dirA, 'A'), project(dirB, 'B'), project(path.join(root, 'missing'), 'Missing', false)];
  const missing = await request({ projectPath: path.join(root, 'missing') });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'project_missing');

  const deleted = path.join(root, 'deleted-dir');
  fs.mkdirSync(deleted);
  projects = [project(dirA, 'A'), project(dirB, 'B'), project(deleted, 'Deleted', true)];
  fs.rmdirSync(deleted);
  const gone = await request({ projectPath: deleted });
  assert.equal(gone.status, 404);
  assert.equal(gone.body.code, 'project_missing');
  projects = [project(dirA, 'A'), project(dirB, 'B')];

  const same = await request({ projectPath: dirA });
  assert.equal(same.status, 400);
  assert.equal(same.body.code, 'session_relocate_same_project');

  const wrongTrust = await request({ projectPath: dirB, trustAccepted: true, trustedDirectory: dirA });
  assert.equal(wrongTrust.status, 400);
  assert.equal(wrongTrust.body.code, 'request_malformed');
  assert.equal(relocateCalls.length, 0);
});

test('needs_trust answers without touching state, then trusted retry relocates and updates attribution', async () => {
  notifications.length = 0;
  relocateCalls = [];
  relocateResponse = () => ({ status: 'needs_trust', directory: dirB, trust_root: path.dirname(dirB) });
  const first = await request({ projectPath: dirB });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, {
    ok: false,
    status: 'needs_trust',
    directory: dirB,
    trustRoot: path.dirname(dirB),
  });
  assert.equal(getSessionState('claude-move').projectPath, dirA);
  assert.equal(notifications.length, 0);
  assert.equal(closedStreams, 1);
  assert.deepEqual(relocateCalls, [{ target: dirB }]);

  relocateCalls = [];
  relocateResponse = () => ({ status: 'ok', cwd: dirB, changed: true, transcript_relocated: true });
  const second = await request({ projectPath: dirB, trustAccepted: true, trustedDirectory: dirB });
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, {
    ok: true,
    status: 'relocated',
    sessionId: 'claude-move',
    projectPath: dirB,
    projectId: 'id-proj-b',
  });
  assert.deepEqual(relocateCalls, [{ target: dirB, trust: { trustAccepted: true, trustedDirectory: dirB } }]);
  assert.equal(getSessionState('claude-move').projectPath, dirB);
  assert.deepEqual(notifications, [['claude-move']]);
  assert.equal(closedStreams, 2);
});

test('the relocation lock spans the runtime call and releases when it settles', async () => {
  relocateCalls = [];
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  relocateResponse = async () => {
    entered();
    await gate;
    return { status: 'needs_trust', directory: dirB, trust_root: path.dirname(dirB) };
  };
  const pending = request({ projectPath: dirB });
  await enteredPromise;
  assert.equal(relocating.has('claude-move'), true);
  assert.equal(runManager.beginRelocation('claude-move'), false);
  release();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(relocating.has('claude-move'), false);
});

test('runtime failure maps to session_relocate_failed and leaves attribution untouched', async () => {
  notifications.length = 0;
  relocateCalls = [];
  relocateResponse = () => ({ status: 'error' });
  const failed = await request({ projectPath: dirB });
  assert.equal(failed.status, 400);
  assert.equal(failed.body.code, 'session_relocate_failed');
  assert.equal(getSessionState('claude-move').projectPath, dirB);
  assert.equal(notifications.length, 0);

  relocateThrows = new CodedError('session_relocate_failed', '拒绝写入');
  try {
    const coded = await request({ projectPath: dirB });
    assert.equal(coded.status, 400);
    assert.equal(coded.body.code, 'session_relocate_failed');
  } finally {
    relocateThrows = null;
  }
});
