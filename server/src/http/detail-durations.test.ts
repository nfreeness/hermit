import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { SessionDetail, SessionDetailDelta, TurnInfo } from '@hermit/protocol';
import { InteractivePool } from '../transcript/interactive-pool.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-detail-durations-api-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_TOKEN = 'detail-durations-token';
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { recordTurnDuration } = await import('../state/turn-durations.js');
const { projectIdFor } = await import('../claude/project-id.js');
const { registerHarness, setRecordedBackendSource } = await import('../agent/registry.js');
const promptStore = new PromptStore();

const files = new Map<string, string>();
const sessions = new Map<string, Record<string, unknown>>();

const runManager = {
  isWorking: () => false,
  isRunning: () => false,
  sessionActivity: () => null,
  taskSnapshot: () => null,
  runStartedAt: () => null,
  refreshTasks: async () => null,
};

function deps(pool?: unknown) {
  return {
    runManager,
    transcript: {
      listSessions: () => [...sessions.values()],
      listedSummary: (id: string) => sessions.get(id) ?? null,
      getSession: () => {
        throw new Error('main-thread parse must not run on the worker detail path');
      },
      hasSession: (id: string) => files.has(id) || sessions.has(id),
      transcriptFile: (id: string) => files.get(id) ?? null,
      sessionsForProject: () => [],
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

function summary(id: string, projectPath: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId: projectIdFor(projectPath),
    projectPath,
    backend: 'claude-code',
    title: 'Durations Session',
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

function row(sessionId: string, cwd: string, value: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId,
    cwd,
    isSidechain: false,
    isMeta: false,
    ...value,
  });
}

/**
 * Two-turn transcript: the first turn has a native `turn_duration` row (2s),
 * the second has only a row span (5s). Records written later must replace both
 * on every detail shape without touching the file.
 */
function writeTranscript(id: string): string {
  const file = path.join(root, `${id}.jsonl`);
  fs.writeFileSync(
    file,
    `${[
      row(id, '/repo/durations', {
        type: 'user',
        uuid: 'turn-1',
        promptId: 'turn-1',
        parentUuid: 'root',
        timestamp: '2026-01-01T10:00:00.000Z',
        message: { role: 'user', content: 'first' },
      }),
      row(id, '/repo/durations', {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'turn-1',
        timestamp: '2026-01-01T10:00:01.000Z',
        message: { id: 'msg_1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'one' }] },
      }),
      row(id, '/repo/durations', {
        type: 'system',
        subtype: 'turn_duration',
        uuid: 'd1',
        parentUuid: 'a1',
        timestamp: '2026-01-01T10:00:02.000Z',
        durationMs: 2_000,
        messageCount: 2,
      }),
      row(id, '/repo/durations', {
        type: 'user',
        uuid: 'turn-2',
        promptId: 'turn-2',
        parentUuid: 'd1',
        timestamp: '2026-01-01T10:01:00.000Z',
        message: { role: 'user', content: 'second' },
      }),
      row(id, '/repo/durations', {
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'turn-2',
        timestamp: '2026-01-01T10:01:05.000Z',
        message: { id: 'msg_2', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'two' }] },
      }),
    ].join('\n')}\n`,
  );
  return file;
}

function turnOf(body: { turns?: TurnInfo[] }, id: string): TurnInfo {
  const turn = body.turns?.find((value) => value.id === id);
  assert.ok(turn, `missing turn ${id}`);
  return turn;
}

const pool = new InteractivePool({ workerCount: 2, idleMs: 1000 });

test.after(async () => {
  await pool.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('detail reads overlay recorded durations across full stream, paged and delta responses', async () => {
  const id = 'detail-durations';
  const file = writeTranscript(id);
  files.set(id, file);
  sessions.set(id, summary(id, '/repo/durations'));
  const app = await startApp(pool);
  try {
    // Without records the parser fallback stays: native over span.
    const plain = await rawGet(`${app.base}/sessions/${id}`, { 'Accept-Encoding': 'identity' });
    assert.equal(plain.status, 200);
    const plainBody = JSON.parse(plain.body.toString('utf8')) as SessionDetail;
    assert.equal(turnOf(plainBody, 'turn-1').durationMs, 2_000);
    assert.equal(turnOf(plainBody, 'turn-1').source, 'native');
    assert.equal(turnOf(plainBody, 'turn-2').durationMs, undefined, 'a span turn has no stored duration');
    assert.equal(turnOf(plainBody, 'turn-2').source, 'span');
    const plainEtag = String(plain.headers.etag);

    recordTurnDuration(id, 'turn-1', 35_000);
    recordTurnDuration(id, 'turn-2', 28_000);

    // The transcript is untouched, yet the pre-record ETag no longer revalidates.
    const full = await rawGet(`${app.base}/sessions/${id}`, {
      'Accept-Encoding': 'identity',
      'If-None-Match': plainEtag,
    });
    assert.equal(full.status, 200);
    assert.notEqual(full.headers.etag, plainEtag);
    const fullBody = JSON.parse(full.body.toString('utf8')) as SessionDetail;
    assert.equal(turnOf(fullBody, 'turn-1').durationMs, 35_000);
    assert.equal(turnOf(fullBody, 'turn-1').source, 'native', 'source enum stays as parsed');
    assert.equal(turnOf(fullBody, 'turn-2').durationMs, 28_000);
    assert.equal(turnOf(fullBody, 'turn-2').source, 'span');

    const etag = String(full.headers.etag);
    const notModified = await rawGet(`${app.base}/sessions/${id}`, {
      'Accept-Encoding': 'identity',
      'If-None-Match': etag,
    });
    assert.equal(notModified.status, 304, 'worker ETag matches the pre-parse fingerprint with the same record');
    assert.equal(notModified.body.length, 0);

    const paged = await fetch(`${app.base}/sessions/${id}?limit=10`);
    assert.equal(paged.status, 200);
    const pagedBody = (await paged.json()) as SessionDetail;
    assert.equal(turnOf(pagedBody, 'turn-1').durationMs, 35_000);
    assert.equal(turnOf(pagedBody, 'turn-2').durationMs, 28_000);

    const cursor = fullBody.items[0]?.id;
    assert.ok(cursor);
    const deltaRes = await fetch(`${app.base}/sessions/${id}?after=${encodeURIComponent(cursor)}`);
    assert.equal(deltaRes.status, 200);
    const deltaBody = (await deltaRes.json()) as SessionDetailDelta;
    assert.equal(turnOf(deltaBody, 'turn-1').durationMs, 35_000);
    assert.equal(turnOf(deltaBody, 'turn-2').durationMs, 28_000);

    // Updating a record alone moves the ETag again and returns the new value.
    recordTurnDuration(id, 'turn-1', 36_000);
    const changed = await rawGet(`${app.base}/sessions/${id}`, {
      'Accept-Encoding': 'identity',
      'If-None-Match': etag,
    });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, etag);
    assert.equal(turnOf(JSON.parse(changed.body.toString('utf8')) as SessionDetail, 'turn-1').durationMs, 36_000);
  } finally {
    await app.close();
  }
});

test('a Codex turn without a record keeps its native duration through the detail pipeline', async () => {
  const id = 'detail-codex-native';
  const file = path.join(root, `${id}.jsonl`);
  const t0 = '2026-01-02T03:04:05.000Z';
  const t1 = '2026-01-02T03:04:06.000Z';
  const t2 = '2026-01-02T03:04:07.000Z';
  const t3 = '2026-01-02T03:04:13.000Z';
  const lines = [
    {
      timestamp: t0,
      type: 'session_meta',
      payload: {
        id,
        cwd: '/work/app',
        timestamp: t0,
        cli_version: '0.172.0',
        originator: 'cli',
        model_provider: 'provider',
        base_instructions: { text: 'be helpful' },
      },
    },
    {
      timestamp: t1,
      type: 'turn_context',
      payload: {
        turn_id: 'turn-1',
        cwd: '/work/app',
        model: 'gpt-test',
        approval_policy: 'on-request',
        sandbox_policy: { mode: 'workspace-write' },
        collaboration_mode: { settings: { reasoning_effort: 'medium' } },
      },
    },
    {
      timestamp: t1,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1', started_at: 1767323046, model_context_window: 200_000 },
    },
    {
      timestamp: t2,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: 'thread-1',
        turn_id: 'turn-1',
        item: { type: 'UserMessage', id: 'item-user', content: [{ type: 'text', text: '修复登录 bug' }] },
      },
    },
    {
      timestamp: t2,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: 'thread-1',
        turn_id: 'turn-1',
        item: { type: 'AgentMessage', id: 'item-agent', text: '好的，我先看一下。' },
      },
    },
    {
      timestamp: t3,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done', duration_ms: 1234 },
    },
  ];
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  files.set(id, file);
  sessions.set(id, summary(id, '/work/app', { backend: 'codex' }));
  registerHarness({
    backend: 'codex',
    goalControl: 'non-native',
    features: [],
    permissionModes: ['default', 'plan'],
    builtinPrompts: [{ id: 'runtime_default', kind: 'none' }],
    availability: () => ({ available: true }),
    startRun: () => {
      throw new Error('must not start');
    },
    transcript: {} as never,
    scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
    rootReadable: () => true,
    hasSession: () => false,
    transcriptFile: () => null,
  } as never);
  setRecordedBackendSource((sessionId) => (sessionId === id ? 'codex' : 'claude-code'));
  const app = await startApp(pool);
  try {
    const res = await fetch(`${app.base}/sessions/${id}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as SessionDetail;
    const codexTurn = body.turns?.[0];
    assert.ok(codexTurn);
    assert.equal(codexTurn.durationMs, 1234, 'native runtime duration passes through without an overlay');
  } finally {
    await app.close();
  }
});
