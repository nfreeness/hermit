import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { Branch, TurnInfo } from '@hermit/protocol';

/**
 * Complete-metadata backfill over the real read-model tail projection and HTTP
 * router: a cold cache must resolve with full metadata for every concurrent
 * caller, persist the bounded metadata row, upgrade same-version tails without
 * letting a partial response win, reject stale versions, and fail explicitly
 * (never hang) on cancellation/failure.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-tail-metadata-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectPath = path.join(root, 'proj-a');
const configFile = path.join(root, 'config.json');
const stateDir = path.join(root, 'state');
const dataDir = path.join(root, 'data');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_TOKEN = 'session-tail-metadata-token';
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const MAIN = 'tail-meta-main';
const ERRORS = 'tail-meta-errors';
const ABORT_ONE = 'tail-meta-abort-one';
const ABORT_ALL = 'tail-meta-abort-all';
const OVERSIZED = 'tail-meta-oversized';
const OVERSIZED_ROW = 'tail-meta-oversized-row';
const BUSY = 'tail-meta-busy';

function writeTranscript(id: string, turns: number): string {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows: unknown[] = [];
  let parent: string | null = null;
  for (let i = 0; i < turns; i += 1) {
    // Long turn ids keep the full metadata above the 48 KiB frame budget.
    const u = `${id.slice(0, 8)}-${String(i).padStart(4, '0')}-${'a'.repeat(24)}`;
    const a = `assistant-${i}`;
    rows.push({
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: u,
      ...(parent ? { parentUuid: parent } : {}),
      timestamp: `2026-01-01T00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      message: { role: 'user', content: `question ${i}` },
    });
    rows.push({
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: a,
      parentUuid: u,
      timestamp: `2026-01-01T01:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      message: {
        id: `m${i}`,
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: `answer ${i}` }],
      },
    });
    rows.push({
      type: 'last-prompt',
      sessionId: id,
      lastPrompt: 'x',
      leafUuid: a,
    });
    parent = a;
  }
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function writeOversizedTranscript(id: string): string {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: 'u-oversized-row',
      timestamp: '2026-01-01T02:00:00.000Z',
      message: { role: 'user', content: 'huge answer below' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: 'a-oversized-row',
      parentUuid: 'u-oversized-row',
      timestamp: '2026-01-01T02:00:01.000Z',
      message: {
        id: 'm-oversized-row',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'x'.repeat(800 * 1024) }],
      },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

writeTranscript(MAIN, 500);
writeTranscript(ERRORS, 2);
writeTranscript(ABORT_ONE, 2);
writeTranscript(ABORT_ALL, 2);
writeTranscript(OVERSIZED, 2);
writeOversizedTranscript(OVERSIZED_ROW);
writeTranscript(BUSY, 2);

const readModel = await import('../read-model/index.js');
await import('../claude/backend.js');
const model = await import('../read-model/model.js');
const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { projectIdFor } = await import('../claude/project-id.js');
const { InteractiveCanceledError, InteractivePoolUnavailableError } = await import('../transcript/interactive-pool.js');
const { boundedTailInPool, cancelTailSession } = await import('../costs/worker-pool.js');

function syntheticTurns(count: number, prefix: string): TurnInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-turn-${i}-${'t'.repeat(24)}`,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:01.000Z',
    source: 'span',
  })) as TurnInfo[];
}

interface DetailInput {
  sessionId: string;
  signal?: AbortSignal;
}

interface FakeDetail {
  turns: TurnInfo[];
  branches: Branch[];
  summary?: unknown;
  items?: unknown[];
  hasMoreBefore?: boolean;
  before?: unknown;
}

const expectedTurns = new Map<string, TurnInfo[]>([
  [MAIN, syntheticTurns(500, 'main')],
  [ERRORS, syntheticTurns(2, 'errors')],
  [ABORT_ONE, syntheticTurns(2, 'abort-one')],
  [ABORT_ALL, syntheticTurns(2, 'abort-all')],
  [OVERSIZED, syntheticTurns(2, 'oversized')],
]);
const detailInputs: DetailInput[] = [];
let detailHandler: (input: DetailInput) => Promise<FakeDetail | null> = async (input) => ({
  turns: expectedTurns.get(input.sessionId) ?? [],
  branches: [],
});

const fakePool = {
  detail: (input: DetailInput) => {
    detailInputs.push(input);
    return detailHandler(input);
  },
};

const runManager = {
  isWorking: () => false,
  isRunning: () => false,
  sessionActivity: () => null,
  taskSnapshot: () => null,
  runStartedAt: () => null,
  refreshTasks: async () => null,
};

const transcript = {
  listSessions: () => model.listSessions(),
  listedSummary: (id: string) => model.listedSessionSummary(id),
  getSession: () => {
    throw new Error('main-thread parse must not run on the metadata completion path');
  },
  hasSession: (id: string) => model.hasSession(id),
  transcriptFile: (id: string) => model.sessionFilePath(id),
  sessionsForProject: (projectPathValue: string) =>
    model.listSessions().filter((session) => session.projectPath === projectPathValue),
  projectIdFor,
  projectPathFromId: () => null,
  listProjects: () => [],
  knownProjectPaths: () => new Set([projectPath]),
};

const deps = {
  runManager,
  transcript,
  prompts: new PromptStore(),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
  interactivePool: fakePool,
};

const app = express();
app.use(express.json());
app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test.before(async () => {
  readModel.startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => {
    const status = readModel.readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
  for (const id of [MAIN, ERRORS, ABORT_ONE, ABORT_ALL, OVERSIZED]) {
    await waitFor(() => Boolean(readModel.readModelTail(id)));
  }
});

test.after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await readModel.shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

test('cold metadata=complete coalesces concurrent callers, returns full metadata and persists one row', async () => {
  detailInputs.length = 0;
  const gate = deferred<void>();
  let hold = true;
  detailHandler = async (input) => {
    if (hold) await gate.promise;
    if (input.signal?.aborted) throw new InteractiveCanceledError();
    return { turns: expectedTurns.get(input.sessionId) ?? [], branches: [] };
  };

  const tailRes = await fetch(`${base}/sessions/${MAIN}?tail=1&acceptMetadataPartial=1`, {
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(tailRes.status, 200);
  const tail = (await tailRes.json()) as {
    metaVersion: string;
    metadataComplete: boolean;
    metadataPartial?: boolean;
    metadataOmitted?: { turns?: number };
    turns?: TurnInfo[];
    summary?: { id?: string };
    stateOrder?: { epoch?: string; ms?: number; seq?: number };
    tasks?: unknown[];
    tasksComplete?: boolean;
  };
  assert.equal(tail.metadataComplete, false);
  assert.equal(tail.metadataPartial, true);
  assert.ok((tail.metadataOmitted?.turns ?? 0) > 0, 'long history metadata is trimmed to a partial suffix');
  assert.equal(tail.summary?.id, MAIN, 'tail=1 returns the same response-captured summary');
  assert.equal(typeof tail.stateOrder?.ms, 'number', 'tail=1 binds stateOrder to the response capture');
  assert.equal(typeof tail.tasksComplete, 'boolean');
  const metaVersion = tail.metaVersion;
  assert.ok(metaVersion);

  await readModel.__flushReadModelPersistForTests();
  assert.equal(readModel.readModelStoreDiagnostics().stats?.tailMetaStoredRows ?? 0, 0);

  const url = `${base}/sessions/${MAIN}?metadata=complete&version=${encodeURIComponent(metaVersion)}`;
  const requests = Array.from({ length: 3 }, () => fetch(url, { signal: AbortSignal.timeout(5000) }));
  await waitFor(() => detailInputs.length === 1, 5000);
  await sleep(100);
  assert.equal(detailInputs.length, 1, 'concurrent callers must share one backfill job');
  gate.resolve();

  const responses = await Promise.all(requests);
  for (const response of responses) {
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      metaVersion: string;
      metadataComplete: boolean;
      metadataPartial?: boolean;
      metadataUncached?: boolean;
      turns?: TurnInfo[];
      summary?: { id?: string };
      stateOrder?: { epoch?: string; ms?: number; seq?: number };
      tasks?: unknown[];
      tasksComplete?: boolean;
    };
    assert.equal(body.metaVersion, metaVersion);
    assert.equal(body.metadataComplete, true);
    assert.equal(body.metadataPartial, undefined);
    assert.equal(body.metadataUncached, undefined);
    assert.equal(body.turns?.length, 500);
    assert.equal(body.summary?.id, MAIN, 'metadata=complete carries the response-captured summary');
    assert.equal(typeof body.stateOrder?.ms, 'number');
    assert.deepEqual(body.tasks, [], 'complete metadata returns an authoritative task list');
    assert.equal(body.tasksComplete, true);
  }
  assert.equal(detailInputs.length, 1);

  await readModel.__flushReadModelPersistForTests();
  const stats = readModel.readModelStoreDiagnostics().stats;
  assert.equal(stats?.tailMetaStoredRows, 1, 'complete metadata is persisted once per version');
  assert.ok((stats?.tailMetaStoredBytes ?? 0) > 0);

  // Same-version partial -> complete is one-way: later tail frames use the cache.
  const upgradedRes = await fetch(`${base}/sessions/${MAIN}?tail=1&acceptMetadataPartial=1`, {
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(upgradedRes.status, 200);
  const upgraded = (await upgradedRes.json()) as {
    metaVersion: string;
    metadataComplete: boolean;
    metadataPartial?: boolean;
    turns?: TurnInfo[];
    tasksComplete?: boolean;
    tasks?: unknown[];
  };
  assert.equal(upgraded.metaVersion, metaVersion);
  assert.equal(upgraded.metadataComplete, true);
  assert.equal(upgraded.metadataPartial, undefined);
  assert.equal(upgraded.turns?.length, 500);
  assert.equal(upgraded.tasksComplete, true);
  assert.deepEqual(upgraded.tasks, []);

  const cachedRes = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(cachedRes.status, 200);
  const cached = (await cachedRes.json()) as {
    metadataComplete: boolean;
    turns?: TurnInfo[];
    summary?: { id?: string };
    stateOrder?: { epoch?: string; ms?: number; seq?: number };
    tasksComplete?: boolean;
    tasks?: unknown[];
  };
  assert.equal(cached.metadataComplete, true);
  assert.equal(cached.turns?.length, 500);
  assert.equal(cached.summary?.id, MAIN);
  assert.equal(typeof cached.stateOrder?.ms, 'number');
  assert.equal(cached.tasksComplete, true);
  assert.deepEqual(cached.tasks, []);
  assert.equal(detailInputs.length, 1, 'a cached version must not start another backfill');

  hold = false;
  const staleRes = await fetch(`${base}/sessions/${MAIN}?metadata=complete&version=stale-version`, {
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(staleRes.status, 409);
  const stale = (await staleRes.json()) as { code: string; metaVersion?: string };
  assert.equal(stale.code, 'stale');
  assert.equal(stale.metaVersion, metaVersion);
});

test('metadata backfill failures and cancellations answer explicitly instead of hanging', async () => {
  detailInputs.length = 0;
  // Find the current version through a tail read first.
  const tailRes = await fetch(`${base}/sessions/${ERRORS}?tail=1&acceptMetadataPartial=1`, {
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(tailRes.status, 200);
  const { metaVersion } = (await tailRes.json()) as { metaVersion: string };
  const completeUrl = `${base}/sessions/${ERRORS}?metadata=complete&version=${encodeURIComponent(metaVersion)}`;

  detailHandler = async () => {
    throw new InteractiveCanceledError('session');
  };
  const canceled = await fetch(completeUrl, { signal: AbortSignal.timeout(5000) });
  assert.equal(canceled.status, 409);
  assert.equal(((await canceled.json()) as { code: string }).code, 'transcript_job_canceled');

  detailHandler = async () => {
    throw new InteractivePoolUnavailableError('interactive job timed out', 'timeout');
  };
  const timedOut = await fetch(completeUrl, { signal: AbortSignal.timeout(5000) });
  assert.equal(timedOut.status, 503);
  assert.equal(((await timedOut.json()) as { code: string }).code, 'transcript_pool_unavailable');

  detailHandler = async () => null;
  const empty = await fetch(completeUrl, { signal: AbortSignal.timeout(5000) });
  assert.equal(empty.status, 409);
  assert.equal(((await empty.json()) as { code: string }).code, 'transcript_job_canceled');
});

test('one aborted caller does not cancel the shared job for other waiters', async () => {
  detailInputs.length = 0;
  const tailRes = await fetch(`${base}/sessions/${ABORT_ONE}?tail=1&acceptMetadataPartial=1`, {
    signal: AbortSignal.timeout(5000),
  });
  const { metaVersion } = (await tailRes.json()) as { metaVersion: string };
  const completeUrl = `${base}/sessions/${ABORT_ONE}?metadata=complete&version=${encodeURIComponent(metaVersion)}`;

  const gate = deferred<void>();
  detailHandler = async (input) => {
    await gate.promise;
    if (input.signal?.aborted) throw new InteractiveCanceledError();
    return { turns: expectedTurns.get(input.sessionId) ?? [], branches: [] };
  };

  const firstAbort = new AbortController();
  const first = fetch(completeUrl, { signal: firstAbort.signal }).catch((error: unknown) => error);
  await waitFor(() => detailInputs.length === 1, 5000);
  const second = fetch(completeUrl, { signal: AbortSignal.timeout(5000) });
  await sleep(150);
  firstAbort.abort();
  await first;
  await sleep(100);
  assert.equal(detailInputs.length, 1);
  assert.equal(detailInputs[0]?.signal?.aborted, false, 'remaining waiter keeps the shared job alive');

  gate.resolve();
  const secondRes = await second;
  assert.equal(secondRes.status, 200);
  const secondBody = (await secondRes.json()) as { metadataComplete: boolean; turns?: TurnInfo[] };
  assert.equal(secondBody.metadataComplete, true);
  assert.equal(secondBody.turns?.length, 2);
});

test('cancelling the last waiter aborts its job and a later request starts a fresh one', async () => {
  detailInputs.length = 0;
  const tailRes = await fetch(`${base}/sessions/${ABORT_ALL}?tail=1&acceptMetadataPartial=1`, {
    signal: AbortSignal.timeout(5000),
  });
  const { metaVersion } = (await tailRes.json()) as { metaVersion: string };
  const completeUrl = `${base}/sessions/${ABORT_ALL}?metadata=complete&version=${encodeURIComponent(metaVersion)}`;

  let aborted = false;
  const abortedReady = deferred<void>();
  detailHandler = async (input) => {
    await new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => {
        aborted = true;
        abortedReady.resolve();
        reject(new InteractiveCanceledError());
      };
      input.signal?.addEventListener('abort', onAbort, { once: true });
    });
    return null;
  };

  const abort = new AbortController();
  const first = fetch(completeUrl, { signal: abort.signal }).catch((error: unknown) => error);
  await waitFor(() => detailInputs.length === 1, 5000);
  abort.abort();
  await first;
  await abortedReady.promise;
  assert.equal(aborted, true);
  await sleep(100);

  detailHandler = async (input) => ({ turns: expectedTurns.get(input.sessionId) ?? [], branches: [] });
  const second = await fetch(completeUrl, { signal: AbortSignal.timeout(5000) });
  assert.equal(second.status, 200);
  const body = (await second.json()) as { metadataComplete: boolean; turns?: TurnInfo[] };
  assert.equal(body.metadataComplete, true);
  assert.equal(body.turns?.length, 2);
  assert.equal(detailInputs.length, 2);
});

test('metadata above the 1 MiB single-version cache limit is returned but not persisted', async () => {
  detailInputs.length = 0;
  const tailRes = await fetch(`${base}/sessions/${OVERSIZED}?tail=1&acceptMetadataPartial=1`, {
    signal: AbortSignal.timeout(5000),
  });
  const { metaVersion } = (await tailRes.json()) as { metaVersion: string };
  const completeUrl = `${base}/sessions/${OVERSIZED}?metadata=complete&version=${encodeURIComponent(metaVersion)}`;

  await readModel.__flushReadModelPersistForTests();
  const rowsBefore = readModel.readModelStoreDiagnostics().stats?.tailMetaStoredRows ?? 0;
  detailHandler = async () => ({
    turns: Array.from({ length: 80 }, (_, i) => ({
      id: `big-${i}-${'z'.repeat(20000)}`,
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z',
      source: 'span',
    })) as unknown as TurnInfo[],
    branches: [],
  });
  const res = await fetch(completeUrl, { signal: AbortSignal.timeout(10_000) });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    metadataComplete: boolean;
    metadataUncached?: boolean;
    turns?: TurnInfo[];
    tasksComplete?: boolean;
    tasks?: unknown[];
    summary?: { id?: string };
    stateOrder?: { epoch?: string; ms?: number; seq?: number };
  };
  assert.equal(body.metadataComplete, true);
  assert.equal(body.metadataUncached, true);
  assert.equal(body.turns?.length, 80);
  assert.equal(body.tasksComplete, true, 'uncached complete metadata is still authoritative');
  assert.deepEqual(body.tasks, []);
  assert.equal(body.summary?.id, OVERSIZED);
  assert.equal(typeof body.stateOrder?.ms, 'number');
  await readModel.__flushReadModelPersistForTests();
  assert.equal(readModel.readModelStoreDiagnostics().stats?.tailMetaStoredRows ?? 0, rowsBefore);
});

test('T12: HTTP tail=1 honours and clamps limit/maxBytes, and falls back to the generic route on oversize', async () => {
  const fetchTail = async (query: string) => {
    const response = await fetch(`${base}/sessions/${MAIN}?${query}`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    return (await response.json()) as {
      metaVersion: string;
      contentOrder?: { epoch?: string };
      items?: unknown[];
      updatedItemsComplete?: boolean;
      hasMoreBefore?: boolean;
      before?: unknown;
      summary?: { id?: string };
      metadataComplete?: boolean;
    };
  };
  const full = await fetchTail('tail=1&acceptMetadataPartial=1&limit=400&maxBytes=393216');
  const sliced = await fetchTail('tail=1&acceptMetadataPartial=1&limit=3&maxBytes=32768');
  const clamped = await fetchTail('tail=1&acceptMetadataPartial=1&limit=0&maxBytes=1');
  for (const body of [full, sliced, clamped]) {
    assert.equal(typeof body.metaVersion, 'string');
    assert.equal(typeof body.contentOrder?.epoch, 'string');
    assert.equal(typeof body.updatedItemsComplete, 'boolean');
    assert.ok(Array.isArray(body.items));
  }
  assert.ok((sliced.items?.length ?? 0) <= (full.items?.length ?? 0), 'limit=3 returns no more rows than limit=400');
  assert.ok((full.items?.length ?? 0) > (sliced.items?.length ?? 0), 'the requested window slices rows');
  assert.equal(clamped.hasMoreBefore, true, 'clamped maxBytes still returns the newest tail slice');

  detailHandler = async (input) => ({
    turns: expectedTurns.get(input.sessionId) ?? [],
    branches: [],
    summary: model.listedSessionSummary(input.sessionId) ?? undefined,
    items: [],
    hasMoreBefore: false,
    before: null,
  });
  try {
    const response = await fetch(`${base}/sessions/${OVERSIZED_ROW}?tail=1&acceptMetadataPartial=1`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      metaVersion?: string;
      contentOrder?: { epoch?: string };
      stateOrder?: { epoch?: string };
      summary?: { id?: string };
      items?: unknown[];
      metadataComplete?: boolean;
      updatedItemsComplete?: boolean;
    };
    assert.equal(typeof body.metaVersion, 'string', 'fallback is versioned for acceptDetail');
    assert.equal(typeof body.contentOrder?.epoch, 'string');
    assert.equal(typeof body.stateOrder?.epoch, 'string');
    assert.equal(body.summary?.id, OVERSIZED_ROW);
    assert.ok(Array.isArray(body.items));
    assert.equal(body.metadataComplete, true);
    assert.notEqual(body.updatedItemsComplete, true, 'generic fallback defaults updatedItemsComplete to false');
  } finally {
    detailHandler = async (input) => ({ turns: expectedTurns.get(input.sessionId) ?? [], branches: [] });
  }
});

test('T12: HTTP tail=1 falls back to the generic route when the tail lane is busy', async () => {
  readModel.__setTailPassPausedForTests(true);
  const fill = [] as Promise<unknown>[];
  detailHandler = async (input) => ({
    turns: expectedTurns.get(input.sessionId) ?? [],
    branches: [],
    summary: model.listedSessionSummary(input.sessionId) ?? undefined,
    items: [],
    hasMoreBefore: false,
    before: null,
  });
  try {
    assert.ok(readModel.readModelTail(BUSY));
    readModel.clearModelTail(BUSY);
    await readModel.__flushReadModelPersistForTests();
    assert.equal(readModel.readModelTail(BUSY), null);

    const fillFile = path.join(projectsDir, '-tmp-a', 'busy-fill.jsonl');
    const rows: string[] = [];
    let bytes = 0;
    for (let i = 0; bytes < 5 * 1024 * 1024; i += 1) {
      const row = JSON.stringify({
        type: 'user',
        sessionId: 'tail-http-busy-fill',
        cwd: projectPath,
        uuid: `u-${i}`,
        timestamp: '2026-01-01T03:00:00.000Z',
        message: { role: 'user', content: `fill ${i}` },
      });
      rows.push(row);
      bytes += row.length + 1;
    }
    fs.writeFileSync(fillFile, `${rows.join('\n')}\n`);
    for (let i = 0; i < 66; i += 1) {
      fill.push(
        boundedTailInPool({
          file: fillFile,
          sessionId: 'tail-http-busy-fill',
          priority: true,
        }),
      );
    }
    const response = await fetch(`${base}/sessions/${BUSY}?tail=1&acceptMetadataPartial=1`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      metaVersion?: string;
      contentOrder?: { epoch?: string };
      summary?: { id?: string };
      items?: unknown[];
      updatedItemsComplete?: boolean;
    };
    assert.equal(typeof body.metaVersion, 'string');
    assert.equal(typeof body.contentOrder?.epoch, 'string');
    assert.equal(body.summary?.id, BUSY);
    assert.ok(Array.isArray(body.items));
    assert.notEqual(body.updatedItemsComplete, true, 'busy fallback uses the generic detail response');
  } finally {
    cancelTailSession('tail-http-busy-fill');
    await Promise.allSettled(fill);
    readModel.__setTailPassPausedForTests(false);
    detailHandler = async (input) => ({ turns: expectedTurns.get(input.sessionId) ?? [], branches: [] });
  }
});

test('tail=1 summary captures originRunId from session state', async () => {
  const { recordSessionOrigin, clearSessionOrigin } = await import('../state/app-state.js');
  await recordSessionOrigin(MAIN, {
    runId: 'run-tail-capture',
    backend: 'claude-code',
    projectPath,
    titleSeed: 'tail factory',
    startedAt: '2026-01-01T00:00:00.000Z',
  } as never);
  try {
    const response = await fetch(`${base}/sessions/${MAIN}?tail=1&acceptMetadataPartial=1`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { summary?: { id?: string; originRunId?: string } };
    assert.equal(body.summary?.id, MAIN);
    assert.equal(body.summary?.originRunId, 'run-tail-capture');
  } finally {
    await clearSessionOrigin(MAIN);
  }
});
