import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import {
  InteractiveCanceledError,
  InteractiveJobError,
  InteractivePool,
  InteractivePoolUnavailableError,
} from '../transcript/interactive-pool.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-detail-worker-api-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_TOKEN = '{{SECRET_i7kq4m2z}}';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { recordSessionOrigin } = await import('../state/app-state.js');
const { recordTaskInventory } = await import('../state/task-inventory.js');
const { projectIdFor } = await import('../claude/project-id.js');
const { registerHarness, setRecordedBackendSource } = await import('../agent/registry.js');
const promptStore = new PromptStore();

const sessions = new Map<string, Record<string, unknown>>();
const files = new Map<string, string>();
let getSessionCalls = 0;
let refreshTasksCalls = 0;

const runManager = {
  isWorking: () => false,
  isRunning: () => false,
  sessionActivity: () => null,
  taskSnapshot: () => null,
  runStartedAt: () => null,
  refreshTasks: async () => {
    refreshTasksCalls += 1;
    return null;
  },
};

function deps(pool?: unknown) {
  return {
    runManager,
    transcript: {
      listSessions: () => [...sessions.values()],
      listedSummary: (id: string) => sessions.get(id) ?? null,
      getSession: () => {
        getSessionCalls += 1;
        throw new Error('main-thread parse must not run on worker detail path');
      },
      hasSession: (id: string) => files.has(id) || sessions.has(id),
      transcriptFile: (id: string) => files.get(id) ?? null,
      sessionsForProject: (projectPath: string) => [...sessions.values()].filter((s) => s.projectPath === projectPath),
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
    ...(pool ? { interactivePool: pool } : {}),
  };
}

async function startApp(pool?: unknown): Promise<{ base: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter(deps(pool) as unknown as Parameters<typeof apiRouter>[0]));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return {
    base,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeTranscript(id: string): string {
  const file = path.join(root, `${id}.jsonl`);
  const rows = [
    { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hello worker' } },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'worker reply' }] },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function summary(id: string, projectPath: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId: projectIdFor(projectPath),
    projectPath,
    backend: 'claude-code',
    title: 'Worker Session',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 200,
    ...overrides,
  };
}

const pool = new InteractivePool({ workerCount: 2, idleMs: 1000 });

test.after(async () => {
  await pool.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('GET /sessions/:id runs the worker pipeline without main-thread parse, snapshot merge, or refreshTasks', async () => {
  const id = 'worker-detail';
  const file = writeTranscript(id);
  files.set(id, file);
  sessions.set(id, summary(id, '/repo/a'));
  recordTaskInventory(id, [
    {
      taskId: 'task-1',
      status: 'running',
      description: 'delegate',
      taskType: 'local_agent',
      startedAt: '2026-01-01T00:00:00.000Z',
    },
  ]);
  const app = await startApp(pool);
  try {
    getSessionCalls = 0;
    refreshTasksCalls = 0;
    const res = await fetch(`${app.base}/sessions/${id}?limit=10`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      summary: Record<string, unknown>;
      items: { id: string }[];
      tasks?: { taskId: string; status: string }[];
      tasksStale?: boolean;
    };
    assert.equal(body.summary.id, id);
    assert.ok(body.items.length >= 2);
    assert.ok(body.tasks?.some((task) => task.taskId === 'task-1' && task.status === 'unknown'));
    assert.equal(body.tasksStale, true);
    assert.equal(getSessionCalls, 0);
    assert.equal(refreshTasksCalls, 0);

    const delta = await fetch(`${app.base}/sessions/${id}?after=missing`);
    assert.equal(delta.status, 200);
    const reset = (await delta.json()) as { reset?: boolean; after?: string | null; branches?: unknown[] };
    assert.equal(reset.reset, true);
    assert.equal(reset.after, null);
    assert.deepEqual(reset.branches, []);
    assert.equal(getSessionCalls, 0);
  } finally {
    await app.close();
  }
});

test('origin session not listed by the projection keeps origin summary and unified response shell', async () => {
  const id = 'origin-only';
  await recordSessionOrigin(id, {
    backend: 'claude-code',
    projectPath: '/repo/origin',
    titleSeed: 'origin seed',
    startedAt: '2026-01-02T00:00:00.000Z',
    runId: 'run-test',
  });
  const app = await startApp(pool);
  try {
    getSessionCalls = 0;
    const res = await fetch(`${app.base}/sessions/${id}?after=gone`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      summary: Record<string, unknown>;
      items: unknown[];
      reset?: boolean;
      branches?: unknown[];
    };
    assert.equal(body.summary.id, id);
    assert.equal(body.reset, true);
    assert.deepEqual(body.items, []);
    assert.deepEqual(body.branches, []);
    const page = await fetch(`${app.base}/sessions/${id}?limit=5`);
    assert.equal(page.status, 200);
    const paged = (await page.json()) as { items: unknown[]; branches?: unknown[]; hasMoreBefore?: boolean };
    assert.deepEqual(paged.items, []);
    assert.deepEqual(paged.branches, []);
    assert.equal(paged.hasMoreBefore, false);
    assert.equal(getSessionCalls, 0);
  } finally {
    await app.close();
  }
});

test('pool unavailable returns retryable 503 and never falls back to main-thread parsing', async () => {
  const id = 'pool-down';
  const file = writeTranscript(id);
  files.set(id, file);
  sessions.set(id, summary(id, '/repo/b'));
  const failing = {
    detail: async () => {
      throw new InteractivePoolUnavailableError();
    },
    detailStream: async () => {
      throw new InteractivePoolUnavailableError();
    },
  };
  const app = await startApp(failing);
  try {
    getSessionCalls = 0;
    const res = await fetch(`${app.base}/sessions/${id}`);
    assert.equal(res.status, 503);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, 'transcript_pool_unavailable');
    assert.equal(getSessionCalls, 0);
  } finally {
    await app.close();
  }
});

test('GET /sessions/:id/goal keeps non-native semantics without parsing or touching the worker pool', async () => {
  const id = 'goal-session';
  const file = writeTranscript(id);
  files.set(id, file);
  sessions.set(id, summary(id, '/repo/goal'));
  let detailCalls = 0;
  const counted = {
    detail: async () => {
      detailCalls += 1;
      throw new Error('goal must not enter the interactive detail pipeline');
    },
    detailStream: async () => {
      detailCalls += 1;
      throw new Error('goal must not enter the interactive detail pipeline');
    },
  };
  const app = await startApp(counted);
  try {
    getSessionCalls = 0;
    detailCalls = 0;
    const res = await fetch(`${app.base}/sessions/${id}/goal`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { goal: null, native: false });
    assert.equal(getSessionCalls, 0);
    assert.equal(detailCalls, 0);
    const missing = await fetch(`${app.base}/sessions/unknown-goal/goal`);
    assert.equal(missing.status, 404);
  } finally {
    await app.close();
  }
});

test('GET /sessions/:id/goal uses the native RPC for Codex and keeps Claude non-native', async () => {
  let calls = 0;
  let failure: Error | null = null;
  const nativeGoal = {
    text: 'ship the release',
    active: true,
    paused: false,
    iterations: 2,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  registerHarness({
    backend: 'codex',
    goalControl: 'native',
    features: [],
    permissionModes: ['default', 'plan'],
    builtinPrompts: [{ id: 'runtime_default', kind: 'none' }],
    availability: () => ({ available: true }),
    startRun: () => {
      throw new Error('must not start');
    },
    transcript: {} as never,
    readGoal: async (sessionId: string) => {
      calls += 1;
      if (failure) throw failure;
      assert.equal(sessionId, 'goal-codex');
      return nativeGoal;
    },
    scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
    rootReadable: () => true,
    hasSession: () => false,
    transcriptFile: () => null,
  } as never);
  setRecordedBackendSource((sessionId) => (sessionId === 'goal-codex' ? 'codex' : 'claude-code'));

  const app = await startApp({
    detail: async () => {
      throw new Error('goal must not use the detail pipeline');
    },
    detailStream: async () => {
      throw new Error('goal must not use the detail pipeline');
    },
  });
  try {
    await recordSessionOrigin('goal-codex', {
      backend: 'codex',
      projectPath: '/repo/goal-codex',
      titleSeed: 'goal',
      startedAt: '2026-01-02T00:00:00.000Z',
      runId: 'run-test',
    });
    const native = await fetch(`${app.base}/sessions/goal-codex/goal`);
    assert.equal(native.status, 200);
    assert.deepEqual(await native.json(), { goal: nativeGoal, native: true });
    assert.equal(calls, 1);

    failure = new Error('native rpc failed');
    const failed = await fetch(`${app.base}/sessions/goal-codex/goal`);
    assert.equal(failed.status, 502);
    assert.equal(((await failed.json()) as { code?: string }).code, 'internal_error');
    assert.equal(calls, 2);
    failure = null;

    // Claude keeps its transcript/shared goal semantics: no native RPC read.
    sessions.set('goal-claude', summary('goal-claude', '/repo/goal-claude'));
    const claude = await fetch(`${app.base}/sessions/goal-claude/goal`);
    assert.equal(claude.status, 200);
    assert.deepEqual(await claude.json(), { goal: null, native: false });
    assert.equal(calls, 2);
  } finally {
    await app.close();
  }
});

function rawGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

test('legacy full GET streams JSON with weak ETag, gzip and pre-parse 304 revalidation', async () => {
  const id = 'stream-legacy';
  const file = path.join(root, `${id}.jsonl`);
  const rows = [];
  for (let i = 0; i < 20; i += 1) {
    rows.push({
      type: 'user',
      uuid: `u${i}`,
      timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: `question ${i} ${'q'.repeat(100)}` },
    });
    rows.push({
      type: 'assistant',
      uuid: `a${i}`,
      parentUuid: `u${i}`,
      timestamp: '2026-01-01T00:00:01Z',
      message: { role: 'assistant', content: [{ type: 'text', text: `reply ${i} ${'r'.repeat(100)}` }] },
    });
  }
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  files.set(id, file);
  sessions.set(id, summary(id, '/repo/stream'));
  const app = await startApp(pool);
  try {
    const plain = await rawGet(`${app.base}/sessions/${id}`, { 'Accept-Encoding': 'identity' });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    const expectedEtag = String(plain.headers.etag);
    assert.match(expectedEtag, /^W\/"[A-Za-z0-9_-]+"$/);
    const body = JSON.parse(plain.body.toString('utf8')) as { summary: { id: string }; items: unknown[] };
    assert.equal(body.summary.id, id);
    assert.ok(body.items.length > 0);

    const compressed = await rawGet(`${app.base}/sessions/${id}`, { 'Accept-Encoding': 'gzip' });
    assert.equal(compressed.status, 200);
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    assert.equal(compressed.headers.etag, expectedEtag);
    assert.equal(gunzipSync(compressed.body).toString('utf8'), plain.body.toString('utf8'));

    const streamsBefore = pool.statsSnapshot().streamCount;
    const notModified = await rawGet(`${app.base}/sessions/${id}`, {
      'Accept-Encoding': 'identity',
      'If-None-Match': expectedEtag,
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.etag, expectedEtag);
    assert.equal(notModified.body.length, 0);
    assert.equal(pool.statsSnapshot().streamCount, streamsBefore, '304 must not dispatch a worker stream');

    fs.appendFileSync(
      file,
      `${JSON.stringify({
        type: 'user',
        uuid: 'u-extra',
        parentUuid: rows.at(-1)?.uuid,
        timestamp: '2026-01-01T00:00:02Z',
        message: { role: 'user', content: 'question extra' },
      })}\n`,
    );
    const changed = await rawGet(`${app.base}/sessions/${id}`, { 'Accept-Encoding': 'identity' });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, expectedEtag);
  } finally {
    await app.close();
  }
});

test('a transcript_changed stream retry recomputes its ETag and returns the worker stream ETag', async () => {
  const id = 'stream-retry-etag';
  const file = writeTranscript(id);
  files.set(id, file);
  sessions.set(id, summary(id, '/repo/retry'));
  const attempts: Array<{ etag?: string }> = [];
  const fakePool = {
    detail: async () => {
      throw new Error('unexpected detail call');
    },
    detailStream: async (
      input: { etag?: string },
      handlers: {
        onMeta: (meta: { etag: string; bytes: number; chars: number }) => Promise<{ gzip: boolean } | null>;
        onChunk: (chunk: Buffer) => Promise<void>;
      },
    ) => {
      attempts.push({ etag: input.etag });
      if (attempts.length === 1) {
        fs.appendFileSync(
          file,
          `${JSON.stringify({
            type: 'user',
            uuid: 'u-retry',
            timestamp: '2026-01-01T00:00:02Z',
            message: { role: 'user', content: 'changed before retry' },
          })}\n`,
        );
        throw new InteractiveJobError('transcript_changed', 'transcript changed');
      }
      const decision = await handlers.onMeta({ etag: 'W/"worker-fresh-etag"', bytes: 11, chars: 11 });
      assert.deepEqual(decision, { gzip: false });
      await handlers.onChunk(Buffer.from('{"ok":true}'));
    },
  };
  const app = await startApp(fakePool);
  try {
    const res = await rawGet(`${app.base}/sessions/${id}`, { 'Accept-Encoding': 'identity' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.etag, 'W/"worker-fresh-etag"');
    assert.equal(res.body.toString('utf8'), '{"ok":true}');
    assert.equal(attempts.length, 2);
    assert.ok(attempts[0]!.etag);
    assert.ok(attempts[1]!.etag);
    assert.notEqual(attempts[1]!.etag, attempts[0]!.etag, 'retry must recompute the pre-parse ETag');

    // The retry ETag matches the current file fingerprint, so the pre-parse
    // 304 fast path still skips dispatching another worker stream.
    const streamsBefore = attempts.length;
    const notModified = await rawGet(`${app.base}/sessions/${id}`, {
      'Accept-Encoding': 'identity',
      'If-None-Match': attempts[1]!.etag!,
    });
    assert.equal(notModified.status, 304);
    assert.equal(attempts.length, streamsBefore);
  } finally {
    await app.close();
  }
});

test('detail stream race never pairs an old body with a newer ETag and keeps 304/200 revalidation', async () => {
  const id = 'stream-snapshot-race';
  const file = path.join(root, `${id}.jsonl`);
  const row = (uuid: string, text: string) =>
    `${JSON.stringify({
      type: 'user',
      uuid,
      timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: text },
    })}\n`;
  fs.writeFileSync(file, row('u1', 'initial body'));
  files.set(id, file);
  sessions.set(id, summary(id, '/repo/stream-race'));
  const { handleInteractiveMessage, __setDetailBuildHookForTests } = await import('../transcript/interactive-core.js');
  let workerJobs = 0;
  let injected = false;
  let hookAttempts = 0;
  __setDetailBuildHookForTests((message, attempt) => {
    if (message.sessionId !== id) return;
    hookAttempts += 1;
    if (attempt === 0 && !injected) {
      injected = true;
      fs.appendFileSync(file, row('u2', 'RACE_IN_RESPONSE_BODY'));
    }
  });
  const nextId = 900;
  let jobId = nextId;
  const workerPool = {
    detail: async () => {
      throw new Error('unexpected detail call');
    },
    detailStream: async (
      input: Record<string, unknown>,
      handlers: {
        onMeta: (meta: { etag: string; bytes: number; chars: number }) => Promise<{ gzip: boolean } | null>;
        onChunk: (chunk: Buffer) => Promise<void>;
      },
    ) => {
      workerJobs += 1;
      const job = jobId++;
      await new Promise<void>((resolve, reject) => {
        let finished = false;
        const post = (reply: any): void => {
          if (reply.type === 'stream_meta') {
            void handlers
              .onMeta(reply)
              .then((decision) => {
                if (!decision) {
                  void handleInteractiveMessage({ type: 'cancel', id: job }, post);
                  if (!finished) {
                    finished = true;
                    resolve();
                  }
                  return;
                }
                void handleInteractiveMessage({ type: 'stream_begin', id: job, gzip: decision.gzip }, post);
              })
              .catch(reject);
          } else if (reply.type === 'stream_chunk') {
            void handlers
              .onChunk(Buffer.from(reply.data))
              .then(() => handleInteractiveMessage({ type: 'stream_ack', id: job }, post))
              .catch(reject);
          } else if (reply.type === 'result') {
            if (finished) return;
            finished = true;
            if (reply.ok) resolve();
            else if (reply.code === 'transcript_changed') {
              reject(new InteractiveJobError('transcript_changed', reply.error));
            } else if (reply.code === 'canceled') reject(new InteractiveCanceledError());
            else reject(new InteractiveJobError(reply.code ?? 'error', reply.error));
          }
        };
        void handleInteractiveMessage(
          {
            type: 'run',
            id: job,
            kind: 'detailStream',
            sessionId: input.sessionId,
            file: input.file,
            backend: input.backend,
            query: input.query,
            snapshot: input.snapshot,
            emptyBase: input.emptyBase,
            includeSubagents: input.includeSubagents,
          } as any,
          post,
        ).catch(reject);
      });
    },
  };
  const app = await startApp(workerPool);
  try {
    const first = await rawGet(`${app.base}/sessions/${id}`, { 'Accept-Encoding': 'identity' });
    assert.equal(first.status, 200);
    assert.equal(hookAttempts, 2, 'the racing build must retry before returning');
    assert.match(first.body.toString('utf8'), /RACE_IN_RESPONSE_BODY/);
    const etag = String(first.headers.etag);
    assert.match(etag, /^W\/"[A-Za-z0-9_-]+"$/);
    const jobsAfterFirst = workerJobs;
    assert.equal(jobsAfterFirst, 1);

    const notModified = await rawGet(`${app.base}/sessions/${id}`, {
      'Accept-Encoding': 'identity',
      'If-None-Match': etag,
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.etag, etag);
    assert.equal(notModified.body.length, 0);
    assert.equal(workerJobs, jobsAfterFirst, '304 must not dispatch another worker job');

    fs.appendFileSync(file, row('u3', 'AFTER_REVALIDATION_MARKER'));
    const changed = await rawGet(`${app.base}/sessions/${id}`, {
      'Accept-Encoding': 'identity',
      'If-None-Match': etag,
    });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, etag);
    assert.match(changed.body.toString('utf8'), /AFTER_REVALIDATION_MARKER/);
    assert.equal(workerJobs, jobsAfterFirst + 1);
  } finally {
    __setDetailBuildHookForTests(null);
    await app.close();
  }
});

test('a disconnected client cancels the worker stream', async () => {
  const id = 'stream-cancel';
  const file = writeTranscript(id);
  files.set(id, file);
  sessions.set(id, summary(id, '/repo/cancel'));
  let aborted = false;
  let streamStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    streamStarted = resolve;
  });
  const fakePool = {
    detail: async () => {
      throw new Error('unexpected detail call');
    },
    detailStream: async (
      input: { signal?: AbortSignal },
      handlers: {
        onMeta: (meta: { etag: string; bytes: number; chars: number }) => Promise<{ gzip: boolean } | null>;
        onChunk: (chunk: Buffer) => Promise<void>;
      },
    ) => {
      await handlers.onMeta({ etag: 'W/"cancel"', bytes: 100, chars: 100 });
      await handlers.onChunk(Buffer.from('{"summary":'));
      streamStarted();
      await new Promise<void>((_resolve, reject) => {
        input.signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new InteractiveCanceledError());
          },
          { once: true },
        );
      });
    },
  };
  const app = await startApp(fakePool);
  try {
    const controller = new AbortController();
    const response = await fetch(`${app.base}/sessions/${id}`, { signal: controller.signal });
    await started;
    assert.equal(response.status, 200);
    controller.abort();
    await assert.rejects(response.text());
    const deadline = Date.now() + 2000;
    while (!aborted && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(aborted, true);
  } finally {
    await app.close();
  }
});
