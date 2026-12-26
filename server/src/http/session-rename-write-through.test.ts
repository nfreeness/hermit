import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import express from 'express';
import type { SessionSummary } from '@hermit/protocol';

/**
 * Rename write-through over the real read model and HTTP router: a native
 * Codex rename is visible to the sidebar list, incremental changes, tail and
 * pool detail as soon as the PATCH answers, pool detail carries the display
 * title through the worker input and ETag, and the per-session queue serializes
 * concurrent renames.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-rename-write-through-'));
const rawProjectPath = path.join(root, 'proj-a');
fs.mkdirSync(rawProjectPath, { recursive: true });
// The runtime SDK canonicalizes the project path when locating transcripts.
const projectPath = fs.realpathSync(rawProjectPath);
const configFile = path.join(root, 'config.json');
const stateDir = path.join(root, 'state');
const dataDir = path.join(root, 'data');
const codexRoot = path.join(root, 'codex');
const claudeConfigDir = path.join(root, 'claude');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
process.env.CODEX_HOME = codexRoot;
process.env.HERMIT_TOKEN = '{{SECRET_4q9x7w2m}}';
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(codexRoot, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const readModel = await import('../read-model/index.js');
await import('../claude/backend.js');
await import('../codex/backend.js');
const model = await import('../read-model/model.js');
const { transcripts, setRecordedBackendSource } = await import('../agent/registry.js');
const { getSessionState } = await import('../state/app-state.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { detailEtagFromSnapshot } = await import('../transcript/detail-etag.js');
const { getCodexTitleOverride, getTranscriptTitleOverride } = await import('../read-model/title-overrides.js');
const { __resetCodexNamesForTests } = await import('../codex/rollout/names.js');
const { apiRouter } = await import('./api.js');

setRecordedBackendSource((sessionId) => {
  const recorded = getSessionState(sessionId).backend;
  if (recorded) return recorded;
  return model.getSnapshot().sessions.get(sessionId)?.backend ?? null;
});

function codexIndexPath(): string {
  return path.join(codexRoot, 'session_index.jsonl');
}

function writeCodexSession(id: string, prompt: string): string {
  const day = path.join(codexRoot, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  const rows = [
    {
      timestamp: '2026-01-02T03:04:05.000Z',
      type: 'session_meta',
      payload: {
        id,
        cwd: projectPath,
        timestamp: '2026-01-02T03:04:05.000Z',
        cli_version: '0.172.0',
        originator: 'cli',
        model_provider: 'provider',
        base_instructions: { text: 'be helpful' },
      },
    },
    {
      timestamp: '2026-01-02T03:04:06.000Z',
      type: 'turn_context',
      payload: {
        turn_id: 'turn-1',
        cwd: projectPath,
        model: 'gpt-test',
        approval_policy: 'on-request',
        sandbox_policy: { mode: 'workspace-write' },
        collaboration_mode: { settings: { reasoning_effort: 'medium' } },
      },
    },
    {
      timestamp: '2026-01-02T03:04:06.000Z',
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1', started_at: 1767323046, model_context_window: 200_000 },
    },
    {
      timestamp: '2026-01-02T03:04:07.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: id,
        turn_id: 'turn-1',
        item: { type: 'UserMessage', id: 'item-user', content: [{ type: 'text', text: prompt }] },
      },
    },
    {
      timestamp: '2026-01-02T03:04:08.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: id,
        turn_id: 'turn-1',
        item: { type: 'AgentMessage', id: 'item-agent', text: '好的' },
      },
    },
    {
      timestamp: '2026-01-02T03:04:08.000Z',
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: '好的', duration_ms: 10 },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function writeClaudeSession(id: string, prompt: string): string {
  const encoded = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
  const dir = path.join(claudeConfigDir, 'projects', encoded);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: prompt },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-10-31T10:00:05.000Z',
      message: { id: 'msg_1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '好的' }] },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

const MAIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const QUEUE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GUARD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FAIL = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const META = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CLAUDE = '11111111-1111-4111-8111-111111111111';
const CLAUDE_FAILOVER = '22222222-2222-4222-8222-222222222222';
for (const id of [MAIN, QUEUE, GUARD, FAIL, META]) {
  writeCodexSession(id, `原始提示词-${id.slice(0, 4)}`);
}
const claudeFile = writeClaudeSession(CLAUDE, 'Claude 原始标题');
writeClaudeSession(CLAUDE_FAILOVER, 'Claude 原始回退标题');

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type CodexRequest = { method: string; params: Record<string, unknown>; cwd: string };
const codexCalls: CodexRequest[] = [];
let gate: { sessionId: string; promise: Promise<void> } | null = null;
const failingSessions = new Set<string>();

async function codexRequest(request: CodexRequest): Promise<unknown> {
  codexCalls.push(request);
  const threadId = String(request.params.threadId ?? '');
  if (gate && gate.sessionId === threadId) await gate.promise;
  if (failingSessions.has(threadId)) throw new Error('native rename failed');
  if (request.method === 'thread/name/set') {
    const name = String(request.params.name ?? '');
    fs.mkdirSync(codexRoot, { recursive: true });
    fs.appendFileSync(codexIndexPath(), `${JSON.stringify({ id: threadId, thread_name: name })}\n`);
  }
  return {};
}

type PoolInput = {
  sessionId: string;
  file: string | null;
  backend?: string | null;
  snapshot?: unknown;
  query?: unknown;
  displayTitle?: string;
  etag?: string;
  emptyBase?: unknown;
  includeSubagents?: boolean;
  turnDurations?: unknown;
  versionInputs?: unknown;
  signal?: AbortSignal;
};
type StreamHandlers = {
  onMeta: (meta: { etag: string; bytes?: number; chars?: number }) => Promise<{ gzip: boolean } | null>;
  onChunk: (chunk: Buffer | string) => Promise<void> | void;
};

const streamInputs: PoolInput[] = [];
const detailInputs: PoolInput[] = [];
const baseTitles = new Map<string, string>([
  [MAIN, `原始提示词-${MAIN.slice(0, 4)}`],
  [QUEUE, `原始提示词-${QUEUE.slice(0, 4)}`],
  [GUARD, `原始提示词-${GUARD.slice(0, 4)}`],
  [FAIL, `原始提示词-${FAIL.slice(0, 4)}`],
  [META, `原始提示词-${META.slice(0, 4)}`],
  [CLAUDE, 'Claude 原始标题'],
  [CLAUDE_FAILOVER, 'Claude 原始回退标题'],
]);
const sessionBackends = new Map<string, 'codex' | 'claude-code'>([
  [MAIN, 'codex'],
  [QUEUE, 'codex'],
  [GUARD, 'codex'],
  [FAIL, 'codex'],
  [META, 'codex'],
  [CLAUDE, 'claude-code'],
  [CLAUDE_FAILOVER, 'claude-code'],
]);

function poolSummary(id: string, title: string): SessionSummary {
  const codex = sessionBackends.get(id) === 'codex';
  return {
    id,
    backend: codex ? 'codex' : 'claude-code',
    projectId: 'p',
    projectPath,
    title,
    createdAt: codex ? '2026-01-02T03:04:05.000Z' : '2026-10-31T10:00:00.000Z',
    updatedAt: codex ? '2026-01-02T03:04:08.000Z' : '2026-10-31T10:00:05.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
  };
}

const fakePool = {
  meta: async (input: { sessionId: string }) => ({
    summary: poolSummary(input.sessionId, baseTitles.get(input.sessionId) ?? input.sessionId),
  }),
  detail: async (input: PoolInput) => {
    detailInputs.push(input);
    const title = input.displayTitle ?? baseTitles.get(input.sessionId) ?? input.sessionId;
    return { summary: poolSummary(input.sessionId, title), items: [], turns: [], branches: [], tasks: [] };
  },
  detailStream: async (input: PoolInput, handlers: StreamHandlers) => {
    streamInputs.push(input);
    const title = input.displayTitle ?? baseTitles.get(input.sessionId) ?? input.sessionId;
    const body = JSON.stringify({
      summary: poolSummary(input.sessionId, title),
      items: [],
      turns: [],
      branches: [],
      tasks: [],
    });
    const etag =
      input.etag ??
      detailEtagFromSnapshot(
        {
          sessionId: input.sessionId,
          file: input.file,
          backend: input.backend ?? null,
          ...(input.includeSubagents === true ? { includeSubagents: true } : {}),
          displayTitle: input.displayTitle,
        },
        { fileVersion: '', subagentsVersion: '' },
      );
    const opened = await handlers.onMeta({ etag });
    if (!opened) return;
    const chunk = opened.gzip ? gzipSync(body) : Buffer.from(body);
    await handlers.onChunk(chunk);
  },
  cancelSession: () => {},
};

const notifications: { ids: string[]; options?: { reparse?: boolean } }[] = [];
type Guard = { status: 'clear' } | { status: 'held'; control: unknown } | { status: 'unknown'; reason: string };
const guardState: { current: Guard } = { current: { status: 'clear' } };

const runManager = {
  isWorking: () => false,
  isRunning: () => false,
  sessionActivity: () => null,
  taskSnapshot: () => null,
  runStartedAt: () => null,
  refreshTasks: async () => null,
};

const prompts = new PromptStore();
const deps = {
  runManager,
  transcript: transcripts,
  prompts,
  broadcast: () => {},
  notifySessionsChanged: (ids: string[], options?: { reparse?: boolean }) => {
    notifications.push({ ids, ...(options ? { options } : {}) });
    readModel.notifySessionsChanged(ids, options);
  },
  sessionsRevision: () => 1,
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
  interactivePool: fakePool,
  controls: {
    assertWritable: async () => guardState.current,
    current: () => null,
    refreshOccupancy: async () => guardState.current,
  },
  sessionActionDeps: { codexRequest },
};

const app = express();
app.use(express.json());
app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function request(
  method: string,
  pathname: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'Accept-Encoding': 'identity',
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: response.status, headers: response.headers, body: parsed };
}

async function listTitle(id: string): Promise<string | undefined> {
  const result = await request('GET', '/sessions');
  assert.equal(result.status, 200);
  const rows = result.body as SessionSummary[];
  return rows.find((row) => row.id === id)?.title;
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

async function changesTitle(id: string): Promise<string | undefined> {
  const result = await request('POST', '/sessions/changes', { ids: [id] });
  assert.equal(result.status, 200);
  const body = result.body as { sessions?: SessionSummary[] };
  return body.sessions?.find((row) => row.id === id)?.title;
}

test.before(async () => {
  readModel.startReadModel({ notifySessionsChanged: (ids) => notifications.push({ ids }) });
  await waitFor(() => {
    const status = readModel.readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
  for (const id of [MAIN, QUEUE, GUARD, FAIL, META, CLAUDE, CLAUDE_FAILOVER]) {
    await waitFor(() => Boolean(model.getSnapshot().sessions.get(id)));
    await waitFor(() => Boolean(readModel.readModelTail(id)));
  }
});

test.after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await readModel.shutdownReadModel();
  __resetCodexNamesForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

test('Codex PATCH writes through to list, changes, tail, metadata and pool detail', async () => {
  const before = model.getSnapshot().sessions.get(MAIN)!;
  assert.equal(before.summary.title, baseTitles.get(MAIN));
  notifications.length = 0;
  codexCalls.length = 0;
  detailInputs.length = 0;

  const title = '  新标题 Codex  ';
  const patched = await request('PATCH', `/sessions/${MAIN}`, { title });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body, {
    ok: true,
    sessionId: MAIN,
    projectPath,
    title: '新标题 Codex',
  });
  assert.equal(codexCalls[0]?.method, 'thread/name/set');
  assert.equal(codexCalls[0]?.params.name, '新标题 Codex');
  // The metadata broadcast is issued with reparse disabled, not as a generic
  // transcript change that would wait for the debounce.
  assert.ok(
    notifications.some((entry) => entry.ids.includes(MAIN) && entry.options?.reparse === false),
    'rename broadcasts metadata only',
  );

  const override = getCodexTitleOverride(MAIN);
  assert.equal(override?.title, '新标题 Codex');
  const stat = fs.statSync(codexIndexPath());
  assert.deepEqual(override?.writeKey, { mtimeMs: stat.mtimeMs, size: stat.size });
  // The rollout base snapshot is not rewritten by the overlay.
  assert.equal(model.getSnapshot().sessions.get(MAIN)?.summary.title, baseTitles.get(MAIN));

  assert.equal(await listTitle(MAIN), '新标题 Codex');
  assert.equal(await changesTitle(MAIN), '新标题 Codex');
  const tail = readModel.readModelTail(MAIN);
  assert.equal(tail?.summary.title, '新标题 Codex');
  assert.equal(tail?.tail.summary.title, '新标题 Codex');
  assert.equal(getCodexTitleOverride(MAIN), undefined, 'a matching name confirms and clears the override');

  const metadata = await request(
    'GET',
    `/sessions/${MAIN}?metadata=complete&version=${encodeURIComponent(tail!.metaVersion)}`,
  );
  assert.equal(metadata.status, 200);
  const metadataBody = metadata.body as { summary?: { title?: string } };
  assert.equal(metadataBody.summary?.title, '新标题 Codex');
  const metadataInput = detailInputs.at(-1);
  assert.equal(metadataInput?.sessionId, MAIN);
  assert.equal(metadataInput?.displayTitle, '新标题 Codex');
});

test('pool full detail stream carries displayTitle through gzip and ETag revalidation', async () => {
  const bTitle = '流式新标题 B';
  const patchedB = await request('PATCH', `/sessions/${MAIN}`, { title: bTitle });
  assert.equal(patchedB.status, 200);
  streamInputs.length = 0;

  const plain = await rawGet(`${base}/sessions/${MAIN}`, { 'Accept-Encoding': 'identity' });
  assert.equal(plain.status, 200);
  assert.equal(streamInputs.at(-1)?.displayTitle, bTitle);
  const plainBody = JSON.parse(plain.body.toString('utf8')) as { summary?: { title?: string } };
  assert.equal(plainBody.summary?.title, bTitle);
  const etagB = String(plain.headers.etag);
  assert.ok(etagB);
  assert.equal(plain.headers['content-encoding'], undefined);

  const same = await rawGet(`${base}/sessions/${MAIN}`, {
    'Accept-Encoding': 'identity',
    'If-None-Match': etagB,
  });
  assert.equal(same.status, 304);
  assert.equal(same.body.length, 0);

  const gzip = await rawGet(`${base}/sessions/${MAIN}`, { 'Accept-Encoding': 'gzip' });
  assert.equal(gzip.status, 200);
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  assert.ok(gzip.body.length > 0);

  const cTitle = '流式新标题 C';
  const patchedC = await request('PATCH', `/sessions/${MAIN}`, { title: cTitle });
  assert.equal(patchedC.status, 200);
  const changed = await rawGet(`${base}/sessions/${MAIN}`, {
    'Accept-Encoding': 'identity',
    'If-None-Match': etagB,
  });
  assert.equal(changed.status, 200);
  const etagC = String(changed.headers.etag);
  assert.ok(etagC);
  assert.notEqual(etagC, etagB);
  assert.equal(streamInputs.at(-1)?.displayTitle, cTitle);
  assert.equal((JSON.parse(changed.body.toString('utf8')) as { summary?: { title?: string } }).summary?.title, cTitle);

  const fresh = await rawGet(`${base}/sessions/${MAIN}`, {
    'Accept-Encoding': 'identity',
    'If-None-Match': etagC,
  });
  assert.equal(fresh.status, 304);
});

test('rapid renames are serialized per session and converge on the last title', async () => {
  const bTitle = '排队标题 B';
  const cTitle = '排队标题 C';
  const pending = deferred<void>();
  gate = { sessionId: QUEUE, promise: pending.promise };
  codexCalls.length = 0;

  const first = request('PATCH', `/sessions/${QUEUE}`, { title: bTitle });
  const second = request('PATCH', `/sessions/${QUEUE}`, { title: cTitle });
  await waitFor(() => codexCalls.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(codexCalls.length, 1, 'the second rename waits for the first one');
  pending.resolve();
  gate = null;
  const [firstResponse, secondResponse] = await Promise.all([first, second]);
  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  assert.deepEqual(
    codexCalls.map((call) => call.params.name),
    [bTitle, cTitle],
  );
  assert.equal(await listTitle(QUEUE), cTitle);
  assert.equal(await changesTitle(QUEUE), cTitle);
  assert.equal(readModel.readModelTail(QUEUE)?.summary.title, cTitle);
  const detail = await request('GET', `/sessions/${QUEUE}`);
  assert.equal(detail.status, 200);
  assert.equal((detail.body as { summary?: { title?: string } }).summary?.title, cTitle);
});

test('guard rejection and native failure leave the projection and override unchanged', async () => {
  guardState.current = {
    status: 'held',
    control: { holder: 'background', phase: 'running', action: 'stop', revision: 'r1' },
  };
  const rejected = await request('PATCH', `/sessions/${GUARD}`, { title: '被拦截的标题' });
  assert.equal(rejected.status, 409);
  assert.equal((rejected.body as { code?: string }).code, 'session_controlled');
  assert.equal(
    codexCalls.some((call) => call.params.threadId === GUARD),
    false,
  );
  assert.equal(await listTitle(GUARD), baseTitles.get(GUARD));
  guardState.current = { status: 'clear' };

  failingSessions.add(FAIL);
  const failed = await request('PATCH', `/sessions/${FAIL}`, { title: '失败标题' });
  failingSessions.delete(FAIL);
  assert.equal(failed.status, 400);
  assert.equal((failed.body as { code?: string }).code, 'session_rename_failed');
  assert.equal(await listTitle(FAIL), baseTitles.get(FAIL));
  assert.equal(readModel.readModelTail(FAIL)?.summary.title, baseTitles.get(FAIL));
  assert.equal(getCodexTitleOverride(FAIL), undefined);

  const missing = await request('PATCH', `/sessions/${FAIL}`, { title: '   ' });
  assert.equal(missing.status, 400);
  assert.equal((missing.body as { code?: string }).code, 'session_title_required');
});

test('Claude PATCH returns the bounded title, writes through, and converges on parse', async () => {
  assert.equal(await listTitle(CLAUDE), 'Claude 原始标题');
  const long = '长'.repeat(240);
  const patched = await request('PATCH', `/sessions/${CLAUDE}`, { title: `   ${long}   ` });
  assert.equal(patched.status, 200);
  const body = patched.body as { ok?: boolean; title?: string; sessionId?: string; projectPath?: string };
  const expected = '长'.repeat(200);
  assert.equal(body.ok, true);
  assert.equal(body.sessionId, CLAUDE);
  assert.equal(body.projectPath, projectPath);
  assert.equal(body.title, expected);

  // Immediately after the response, every read path already carries the
  // written title instead of waiting for the dirty parse.
  assert.equal(await listTitle(CLAUDE), expected);
  assert.equal(await changesTitle(CLAUDE), expected);
  const tail = readModel.readModelTail(CLAUDE);
  assert.equal(tail?.summary.title, expected);
  assert.equal(tail?.tail.summary.title, expected);
  assert.equal(model.getSnapshot().sessions.get(CLAUDE)?.summary.title, expected);
  assert.ok(getTranscriptTitleOverride(CLAUDE), 'the override holds until a parse confirms the file');

  const lastLine = fs.readFileSync(claudeFile, 'utf8').trim().split('\n').at(-1);
  assert.equal(JSON.parse(lastLine!).customTitle, expected);

  await waitFor(() => getTranscriptTitleOverride(CLAUDE) === undefined, 5_000);
  await waitFor(
    () =>
      model.getSnapshot().sessions.get(CLAUDE)?.summary.title === expected &&
      readModel.readModelTail(CLAUDE)?.summary.title === expected,
  );
  assert.equal(await listTitle(CLAUDE), expected);
  assert.equal(await changesTitle(CLAUDE), expected);
});

test('a read-model miss still answers 200 and the dirty parse converges on the written title', async () => {
  assert.ok(model.getSnapshot().sessions.get(CLAUDE_FAILOVER));
  // Simulate a projection maintenance gap: the native rename succeeds but
  // applySessionTitle has no row to write through. The route falls back to a
  // reparse request and still answers with the written title.
  model.getSnapshot().sessions.delete(CLAUDE_FAILOVER);
  assert.equal(readModel.readModelTail(CLAUDE_FAILOVER), null);
  notifications.length = 0;

  const title = '维护失败后标题';
  const patched = await request('PATCH', `/sessions/${CLAUDE_FAILOVER}`, { title });
  assert.equal(patched.status, 200);
  assert.equal((patched.body as { title?: string }).title, title);
  assert.equal(getTranscriptTitleOverride(CLAUDE_FAILOVER), undefined);
  assert.ok(
    notifications.some((entry) => entry.ids.includes(CLAUDE_FAILOVER) && entry.options === undefined),
    'the fallback asks for a reparse instead of a metadata-only broadcast',
  );

  await waitFor(() => Boolean(model.getSnapshot().sessions.get(CLAUDE_FAILOVER)), 5_000);
  await waitFor(
    () =>
      model.getSnapshot().sessions.get(CLAUDE_FAILOVER)?.summary.title === title &&
      readModel.readModelTail(CLAUDE_FAILOVER)?.summary.title === title,
    5_000,
  );
  assert.equal(await listTitle(CLAUDE_FAILOVER), title);
  assert.equal(await changesTitle(CLAUDE_FAILOVER), title);
});

test('metadata complete pool detail resolves displayTitle from the write-through overlay', async () => {
  const title = '元数据标题 M';
  const patched = await request('PATCH', `/sessions/${META}`, { title });
  assert.equal(patched.status, 200);
  detailInputs.length = 0;
  const tail = readModel.readModelTail(META);
  assert.ok(tail);
  const metadata = await request(
    'GET',
    `/sessions/${META}?metadata=complete&version=${encodeURIComponent(tail.metaVersion)}`,
  );
  assert.equal(metadata.status, 200);
  assert.equal(detailInputs.at(-1)?.displayTitle, title);
  assert.equal((metadata.body as { summary?: { title?: string } }).summary?.title, title);
});
