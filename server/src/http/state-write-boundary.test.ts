import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-state-write-boundary-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_TOKEN = '{{SECRET_v0b3x9kT}}';
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude-config');
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions'), { recursive: true });

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { recordSessionOrigin, getSessionState, setSessionBackend } = await import('../state/app-state.js');
const { InteractiveCanceledError, InteractiveJobError, InteractivePoolUnavailableError, InteractiveQueueFullError } =
  await import('../transcript/interactive-pool.js');
const { projectIdFor } = await import('../claude/project-id.js');
const promptStore = new PromptStore();

const sessions = new Map<string, Record<string, unknown>>();
const files = new Map<string, string>();
let getSessionCalls = 0;
let metaCalls = 0;
let detailCalls = 0;
let metaFailure: Error | null = null;
let metaAbortable = false;
let metaSignal: AbortSignal | undefined;
let subagentFailure: Error | null = null;
let subagentCancelMode = false;
let subagentCancel: ((error: Error) => void) | null = null;
const routeSignals = new Map<string, AbortSignal>();
const metaSummaries = new Map<string, Record<string, unknown>>();
const runState = {
  isWorking: false,
  isRunning: false,
  activity: null as Record<string, unknown> | null,
};

const runManager = {
  isWorking: () => runState.isWorking,
  isRunning: () => runState.isRunning,
  sessionActivity: () => runState.activity,
  taskSnapshot: () => null,
  runStartedAt: () => (runState.isRunning ? '2026-01-01T00:02:00.000Z' : null),
  liveAgentIds: () => [],
  refreshTasks: async () => null,
};

function summary(id: string, projectPath: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId: projectIdFor(projectPath),
    projectPath,
    backend: 'claude-code',
    title: `listed ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 100,
    ...overrides,
  };
}

function writeControlTranscript(id: string): string {
  const file = path.join(root, `${id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'queue-operation', operation: 'enqueue' })}\n`);
  return file;
}

function writeSubstantiveTranscript(id: string): string {
  const file = path.join(root, `${id}.jsonl`);
  const rows = [
    { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hello' } },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

const fakePool = {
  meta: async (input: { sessionId: string; file?: string | null; backend?: string; signal?: AbortSignal }) => {
    metaCalls += 1;
    metaSignal = input.signal;
    if (metaAbortable) {
      return await new Promise((_resolve, reject) => {
        const signal = input.signal;
        if (!signal) {
          reject(new Error('meta request has no AbortSignal'));
          return;
        }
        if (signal.aborted) {
          reject(new InteractiveCanceledError());
          return;
        }
        signal.addEventListener('abort', () => reject(new InteractiveCanceledError()), { once: true });
      });
    }
    if (metaFailure) throw metaFailure;
    const existing = metaSummaries.get(input.sessionId);
    if (existing) return { summary: existing };
    const base = summary(input.sessionId, '/repo/worker-meta', {
      backend: input.backend ?? 'claude-code',
      title: `worker meta ${input.sessionId}`,
    });
    metaSummaries.set(input.sessionId, base);
    return { summary: base };
  },
  detail: async (input: {
    sessionId: string;
    emptyBase?: { summary: Record<string, unknown>; items: unknown[]; turns: unknown[] };
  }) => {
    detailCalls += 1;
    if (input.emptyBase)
      return { summary: input.emptyBase.summary, items: [], turns: [], branches: [], hasMoreBefore: false };
    const listed = sessions.get(input.sessionId);
    const base = listed ?? metaSummaries.get(input.sessionId) ?? summary(input.sessionId, '/repo/worker-meta');
    return {
      summary: base,
      items: [{ id: 'item-1', kind: 'user', turnId: 't1', timestamp: '2026-01-01T00:00:00Z', text: 'hi' }],
      turns: [],
    };
  },
  detailStream: async () => {
    throw new Error('state-write tests use paged detail');
  },
  line: async (input: { signal?: AbortSignal }) => await abortable('line', input.signal),
  turnDiff: async (input: { signal?: AbortSignal }) => await abortable('turnDiff', input.signal),
  subagents: async (input: { signal?: AbortSignal }) => {
    routeSignals.set('subagents', input.signal as AbortSignal);
    if (subagentFailure) throw subagentFailure;
    if (subagentCancelMode) {
      return await new Promise<never>((_resolve, reject) => {
        subagentCancel = reject;
        input.signal?.addEventListener('abort', () => reject(new InteractiveCanceledError()), { once: true });
      });
    }
    return await abortable('subagents', input.signal);
  },
  subagent: async (input: { signal?: AbortSignal }) => await abortable('subagent', input.signal),
};

function abortable(method: string, signal?: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (!signal) {
      reject(new Error(`${method} request has no AbortSignal`));
      return;
    }
    routeSignals.set(method, signal);
    if (signal.aborted) {
      reject(new InteractiveCanceledError());
      return;
    }
    signal.addEventListener('abort', () => reject(new InteractiveCanceledError()), { once: true });
  });
}

function deps() {
  return {
    runManager,
    transcript: {
      listSessions: () => [...sessions.values()],
      listedSummary: (id: string) => sessions.get(id) ?? null,
      getSession: () => {
        getSessionCalls += 1;
        throw new Error('main-thread parse must not run on pooled state-write path');
      },
      hasSession: (id: string) => files.has(id) || sessions.has(id),
      transcriptFile: (id: string) => files.get(id) ?? null,
      sessionsForProject: (projectPath: string) => [...sessions.values()].filter((s) => s.projectPath === projectPath),
      projectIdFor,
      projectPathFromId: () => null,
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
    interactivePool: fakePool,
  };
}

async function startApp(): Promise<{ base: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter(deps() as never));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function writeRegistryRow(
  sessionId: string,
  row: {
    status: string;
    waitingFor?: string | null;
    pid?: number;
    entrypoint?: string;
    statusUpdatedAt?: number;
  },
): void {
  const now = Date.now();
  fs.writeFileSync(
    path.join(process.env.CLAUDE_CONFIG_DIR!, 'sessions', `${sessionId}.json`),
    JSON.stringify({
      sessionId,
      cwd: '/repo/external',
      pid: row.pid ?? process.ppid,
      status: row.status,
      entrypoint: row.entrypoint ?? 'cli',
      kind: 'interactive',
      waitingFor: row.waitingFor ?? null,
      startedAt: now - 60_000,
      updatedAt: now,
      statusUpdatedAt: row.statusUpdatedAt ?? now,
    }),
  );
}

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('origin not listed keeps origin summary and empty items on detail and pin for unwritten, control-only and written-but-unlisted transcripts', async () => {
  const cases: { id: string; file: 'none' | 'control' | 'written' }[] = [
    { id: 'origin-unwritten', file: 'none' },
    { id: 'origin-control', file: 'control' },
    { id: 'origin-written', file: 'written' },
  ];
  for (const item of cases) {
    await recordSessionOrigin(item.id, {
      backend: 'claude-code',
      projectPath: `/repo/${item.id}`,
      titleSeed: `origin ${item.id}`,
      startedAt: '2026-01-02T00:00:00.000Z',
      runId: 'run-test',
    });
    if (item.file === 'control') files.set(item.id, writeControlTranscript(item.id));
    if (item.file === 'written') files.set(item.id, writeSubstantiveTranscript(item.id));
  }
  const app = await startApp();
  try {
    for (const item of cases) {
      getSessionCalls = 0;
      metaCalls = 0;
      detailCalls = 0;
      const detail = await fetch(`${app.base}/sessions/${item.id}?limit=10`);
      assert.equal(detail.status, 200, item.id);
      const body = (await detail.json()) as {
        summary: Record<string, unknown>;
        items: unknown[];
        branches?: unknown[];
        hasMoreBefore?: boolean;
      };
      assert.equal(body.summary.id, item.id);
      assert.match(String(body.summary.title), /^origin /, item.id);
      assert.equal(body.summary.projectPath, `/repo/${item.id}`, item.id);
      assert.deepEqual(body.items, [], item.id);
      assert.deepEqual(body.branches, [], item.id);
      assert.equal(body.hasMoreBefore, false, item.id);
      assert.equal(detailCalls, 1, item.id);
      assert.equal(metaCalls, 0, item.id);
      assert.equal(getSessionCalls, 0, item.id);

      const pin = await fetch(`${app.base}/sessions/${item.id}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned: true }),
      });
      assert.equal(pin.status, 200, item.id);
      const pinned = (await pin.json()) as { ok: boolean; session: Record<string, unknown> };
      assert.equal(pinned.ok, true);
      assert.equal(pinned.session.id, item.id);
      assert.match(String(pinned.session.title), /^origin /, item.id);
      assert.ok(pinned.session.pinnedAt, item.id);
      assert.equal((getSessionState(item.id) as { pinnedAt?: string }).pinnedAt !== undefined, true);
      assert.equal(metaCalls, 0, item.id);
      assert.equal(getSessionCalls, 0, item.id);
    }

    // Once the written transcript joins the listed projection, detail/state
    // responses switch to the listed summary without calling meta again.
    const id = 'origin-written';
    sessions.set(id, summary(id, `/repo/${id}`, { title: 'listed after write' }));
    metaCalls = 0;
    detailCalls = 0;
    const listedDetail = await fetch(`${app.base}/sessions/${id}?limit=10`);
    assert.equal(listedDetail.status, 200);
    const listedBody = (await listedDetail.json()) as { summary: Record<string, unknown>; items: { id: string }[] };
    assert.equal(listedBody.summary.title, 'listed after write');
    assert.deepEqual(
      listedBody.items.map((entry) => entry.id),
      ['item-1'],
    );
    assert.equal(detailCalls, 1);
    assert.equal(metaCalls, 0);
    const unpin = await fetch(`${app.base}/sessions/${id}/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: false }),
    });
    assert.equal(unpin.status, 200);
    const unpinned = (await unpin.json()) as { session: Record<string, unknown> };
    assert.equal(unpinned.session.title, 'listed after write');
    assert.equal(unpinned.session.pinnedAt, undefined);
    assert.equal(metaCalls, 0);
    assert.equal(getSessionCalls, 0);
  } finally {
    await app.close();
  }
});

test('non-origin control-row transcript resolves its summary through the worker metadata job for pin', async () => {
  const id = 'control-non-origin';
  files.set(id, writeControlTranscript(id));
  const app = await startApp();
  try {
    getSessionCalls = 0;
    metaCalls = 0;
    detailCalls = 0;
    metaFailure = null;
    const pin = await fetch(`${app.base}/sessions/${id}/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    assert.equal(pin.status, 200);
    const body = (await pin.json()) as { session: Record<string, unknown> };
    assert.equal(body.session.id, id);
    assert.equal(body.session.title, `worker meta ${id}`);
    assert.ok(body.session.pinnedAt);
    assert.ok(metaCalls >= 1);
    assert.equal(detailCalls, 0);
    const callsAfterPin = metaCalls;
    assert.equal(getSessionCalls, 0);

    const missing = await fetch(`${app.base}/sessions/unknown-file/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    assert.equal(missing.status, 404);
    assert.equal(metaCalls, callsAfterPin);
  } finally {
    metaFailure = null;
    await app.close();
  }
});

test('projection hit state writes skip the metadata job and keep listed summary', async () => {
  const id = 'projection-hit';
  files.set(id, writeSubstantiveTranscript(id));
  sessions.set(
    id,
    summary(id, `/repo/${id}`, {
      title: 'projected title',
      permissionMode: 'plan',
      planBaseMode: 'default',
    }),
  );
  const app = await startApp();
  try {
    metaCalls = 0;
    detailCalls = 0;
    getSessionCalls = 0;
    const res = await fetch(`${app.base}/sessions/${id}/unread`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unread: true }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { session: Record<string, unknown> };
    assert.equal(body.session.title, 'projected title');
    assert.equal(body.session.permissionMode, 'plan');
    assert.ok(body.session.unreadAt);
    assert.equal(metaCalls, 0);
    assert.equal(detailCalls, 0);
    assert.equal(getSessionCalls, 0);
  } finally {
    await app.close();
  }
});

test('state-write responses keep running, external waiting and prompt binding live fields', async () => {
  const runningId = 'write-running';
  files.set(runningId, writeSubstantiveTranscript(runningId));
  sessions.set(runningId, summary(runningId, `/repo/${runningId}`, { title: 'running session' }));
  promptStore.saveBinding(runningId, {
    backend: 'claude-code',
    kind: 'preset',
    promptId: 'runtime_default',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const waitingId = 'write-external-waiting';
  files.set(waitingId, writeSubstantiveTranscript(waitingId));
  sessions.set(waitingId, summary(waitingId, `/repo/${waitingId}`, { title: 'waiting session' }));
  writeRegistryRow(waitingId, {
    status: 'waiting',
    waitingFor: 'permission prompt',
    statusUpdatedAt: 1_700_000_000_000,
  });
  const { externalSessionsFresh } = await import('../claude/session-registry.js');
  externalSessionsFresh();
  const app = await startApp();
  try {
    runState.isWorking = true;
    runState.isRunning = true;
    runState.activity = { kind: 'acting', label: 'working', since: '2026-01-01T00:02:00.000Z' };
    const running = await fetch(`${app.base}/sessions/${runningId}/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    assert.equal(running.status, 200);
    const runningBody = (await running.json()) as { session: Record<string, unknown> };
    assert.equal(runningBody.session.running, true);
    assert.equal(runningBody.session.held, true);
    assert.equal(runningBody.session.runningSource, 'hermit');
    assert.equal(runningBody.session.heldBy, 'hermit');
    assert.deepEqual(runningBody.session.activity, runState.activity);
    assert.ok(runningBody.session.systemPrompt, 'prompt binding is included in state-write response');

    runState.isWorking = false;
    runState.isRunning = false;
    runState.activity = null;
    const waiting = await fetch(`${app.base}/sessions/${waitingId}/unread`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unread: true }),
    });
    assert.equal(waiting.status, 200);
    const waitingBody = (await waiting.json()) as { session: Record<string, unknown> };
    assert.equal(waitingBody.session.running, false);
    assert.equal(waitingBody.session.held, true);
    assert.equal(waitingBody.session.heldBy, 'terminal');
    assert.equal(typeof waitingBody.session.waitingEpisode, 'string');
    assert.equal(waitingBody.session.waitingAcked, false);

    const episode = String(waitingBody.session.waitingEpisode);
    const ack = await fetch(`${app.base}/sessions/${waitingId}/waiting-ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ episode }),
    });
    assert.equal(ack.status, 200);
    const ackBody = (await ack.json()) as { session: Record<string, unknown> };
    assert.equal(ackBody.session.waitingAcked, true);
  } finally {
    runState.isWorking = false;
    runState.isRunning = false;
    runState.activity = null;
    await app.close();
  }
});

test('state writes preserve interactive pool error codes and do not mutate state on failure', async () => {
  const id = 'state-write-errors';
  files.set(id, writeControlTranscript(id));
  const app = await startApp();
  try {
    const cases: {
      action: string;
      body: Record<string, unknown>;
      error: Error;
      status: number;
      code: string;
    }[] = [
      {
        action: 'pin',
        body: { pinned: true },
        error: new InteractivePoolUnavailableError(),
        status: 503,
        code: 'transcript_pool_unavailable',
      },
      {
        action: 'unread',
        body: { unread: true },
        error: new InteractiveQueueFullError(),
        status: 503,
        code: 'transcript_pool_busy',
      },
      {
        action: 'model',
        body: { model: 'claude-opus-5' },
        error: new InteractiveJobError('transcript_changed', 'transcript changed'),
        status: 409,
        code: 'transcript_changed',
      },
      {
        action: 'archive',
        body: { archived: true },
        error: new InteractiveJobError('error', 'worker failed'),
        status: 502,
        code: 'transcript_job_failed',
      },
    ];
    for (const item of cases) {
      metaFailure = item.error;
      getSessionCalls = 0;
      const res = await fetch(`${app.base}/sessions/${id}/${item.action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(item.body),
      });
      assert.equal(res.status, item.status, item.action);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, item.code, item.action);
      assert.equal(getSessionCalls, 0, item.action);
      const state = getSessionState(id) as Record<string, unknown>;
      assert.equal(state.pinnedAt, undefined, `${item.action} pinnedAt`);
      assert.equal(state.unreadAt, undefined, `${item.action} unreadAt`);
      assert.equal(state.archivedAt, undefined, `${item.action} archivedAt`);
      assert.equal(state.model, undefined, `${item.action} model`);
      assert.equal(state.preferredEffort, undefined, `${item.action} preferredEffort`);
    }
    metaFailure = new InteractiveCanceledError();
    const canceled = await fetch(`${app.base}/sessions/${id}/effort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ effort: 'high' }),
    });
    assert.equal(canceled.status, 499);
    assert.equal(await canceled.text(), '');
    assert.equal(getSessionCalls, 0);
    assert.equal((getSessionState(id) as Record<string, unknown>).preferredEffort, undefined);

    metaFailure = new InteractiveCanceledError('session');
    const sessionCanceled = await fetch(`${app.base}/sessions/${id}/effort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ effort: 'high' }),
    });
    assert.equal(sessionCanceled.status, 409);
    assert.equal(((await sessionCanceled.json()) as { code?: string }).code, 'transcript_job_canceled');
    assert.equal(getSessionCalls, 0);
    assert.equal((getSessionState(id) as Record<string, unknown>).preferredEffort, undefined);
  } finally {
    metaFailure = null;
    await app.close();
  }
});

test('state-write metadata job binds the client disconnect to its AbortSignal', async () => {
  const id = 'state-write-abort';
  files.set(id, writeControlTranscript(id));
  metaAbortable = true;
  metaSignal = undefined;
  const app = await startApp();
  try {
    const controller = new AbortController();
    const pending = fetch(`${app.base}/sessions/${id}/pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
      signal: controller.signal,
    }).catch(() => null);
    const deadline = Date.now() + 2000;
    while (!metaSignal && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    const signal = metaSignal as AbortSignal | undefined;
    if (!signal) assert.fail('meta job received an AbortSignal');
    const isAborted = (): boolean => signal.aborted;
    assert.equal(isAborted(), false);
    controller.abort();
    await pending;
    const waitDeadline = Date.now() + 1000;
    while (!isAborted() && Date.now() < waitDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(isAborted(), true);
    assert.equal((getSessionState(id) as { pinnedAt?: string }).pinnedAt, undefined);
  } finally {
    metaAbortable = false;
    await app.close();
  }
});

test('subagent cancellation is a 499 abort while real failures keep their error contracts', async () => {
  const id = 'route-cancel';
  files.set(id, writeSubstantiveTranscript(id));
  sessions.set(id, summary(id, `/repo/${id}`));
  await setSessionBackend(id, 'claude-code');
  const app = await startApp();
  try {
    // In-flight request canceled by the pool (view switch / connection change).
    subagentCancelMode = true;
    subagentCancel = null;
    const pending = fetch(`${app.base}/sessions/${id}/subagents`);
    const deadline = Date.now() + 2000;
    while (!subagentCancel && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    const reject = subagentCancel as ((error: Error) => void) | null;
    assert.ok(reject);
    subagentCancel = null;
    reject(new InteractiveCanceledError());
    const canceled = await pending;
    assert.equal(canceled.status, 499);
    assert.equal(canceled.headers.get('etag'), null);
    assert.equal(await canceled.text(), '');

    subagentCancel = null;
    const sessionPending = fetch(`${app.base}/sessions/${id}/subagents`);
    const sessionDeadline = Date.now() + 2000;
    while (!subagentCancel && Date.now() < sessionDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
    const rejectSession = subagentCancel as ((error: Error) => void) | null;
    assert.ok(rejectSession);
    subagentCancel = null;
    rejectSession(new InteractiveCanceledError('session'));
    const sessionCanceled = await sessionPending;
    assert.equal(sessionCanceled.status, 409);
    assert.equal(((await sessionCanceled.json()) as { code?: string }).code, 'transcript_job_canceled');
    subagentCancelMode = false;

    subagentFailure = new InteractivePoolUnavailableError();
    const unavailable = await fetch(`${app.base}/sessions/${id}/subagents`);
    assert.equal(unavailable.status, 503);
    assert.equal(((await unavailable.json()) as { code?: string }).code, 'transcript_pool_unavailable');

    subagentFailure = new InteractiveJobError('error', 'worker failed');
    const failed = await fetch(`${app.base}/sessions/${id}/subagents`);
    assert.equal(failed.status, 502);
    assert.equal(((await failed.json()) as { code?: string }).code, 'transcript_job_failed');
  } finally {
    subagentFailure = null;
    subagentCancelMode = false;
    subagentCancel = null;
    await app.close();
  }
});

test('line, turn-diff and subagent routes issue AbortSignals to the pool and bind disconnect', async () => {
  const id = 'route-abort';
  files.set(id, writeSubstantiveTranscript(id));
  sessions.set(id, summary(id, `/repo/${id}`));
  await setSessionBackend(id, 'claude-code');
  const app = await startApp();
  try {
    const endpoints: { method: string; path: string }[] = [
      { method: 'line', path: `/sessions/${id}/internal/0` },
      { method: 'turnDiff', path: `/sessions/${id}/turn-diff?turnId=t1&path=%2Ftmp%2Fx` },
      { method: 'subagents', path: `/sessions/${id}/subagents` },
      { method: 'subagent', path: `/sessions/${id}/subagents/agent-1` },
    ];
    for (const endpoint of endpoints) {
      routeSignals.delete(endpoint.method);
      const controller = new AbortController();
      const pending = fetch(`${app.base}${endpoint.path}`, { signal: controller.signal }).catch(() => null);
      const deadline = Date.now() + 2000;
      while (!routeSignals.has(endpoint.method) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const signal = routeSignals.get(endpoint.method);
      assert.ok(signal, `${endpoint.method} received an AbortSignal`);
      assert.equal(signal!.aborted, false, endpoint.method);
      controller.abort();
      await pending;
      const waitDeadline = Date.now() + 1000;
      while (!signal!.aborted && Date.now() < waitDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(signal!.aborted, true, endpoint.method);
    }
  } finally {
    await app.close();
  }
});
