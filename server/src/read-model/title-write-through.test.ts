import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';

/**
 * Title write-through, parse reconciliation and the Codex overlay. Claude
 * renames append a transcript row; Codex renames live in session_index.jsonl.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-title-write-through-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectPath = path.join(root, 'proj-a');
const configFile = path.join(root, 'config.json');
const codexRoot = path.join(root, 'codex');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.CODEX_HOME = codexRoot;
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
fs.mkdirSync(path.join(root, 'state'), { recursive: true });
fs.mkdirSync(codexRoot, { recursive: true });

const {
  __decideParsedTitleForTests,
  __flushReadModelPersistForTests,
  __reconcileForTests,
  __resetReadModelForTests,
  __setReadModelForTests,
  __setTitleOverrideTtlForTests,
  applySessionTitle,
  attachSessionTitleKey,
  notifySessionsChanged,
  readModelStatus,
  readModelTail,
  shutdownReadModel,
  startReadModel,
} = await import('./index.js');
await import('../claude/backend.js');
await import('../codex/backend.js');
const { getSnapshot, listedSessionSummary, listSessions, resetSnapshot } = await import('./model.js');
const { reloadConfigFromDisk } = await import('../config.js');
const { READ_MODEL_FILE } = await import('./persist.js');
const { READ_MODEL_DB_FILE, loadStoredReadModelSync } = await import('./store.js');
const { codexRead } = await import('../codex/rollout/transcript.js');
const { __resetCodexNamesForTests, codexNamesSnapshot, refreshCodexNames } = await import('../codex/rollout/names.js');
const {
  __titleTtlTimerCountForTests,
  clearAllTitleOverrides,
  getCodexTitleOverride,
  getTranscriptTitleOverride,
  getTranscriptTitleWatermark,
  parseFileKey,
  setCodexTitleOverride,
  setTranscriptTitleOverride,
  setTranscriptTitleWatermark,
} = await import('./title-overrides.js');

let live = false;

function writeConfig(): void {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectVisibility: 'manual',
      hiddenProjects: [],
    }),
  );
  reloadConfigFromDisk();
}

function removeStoreFiles(): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${READ_MODEL_DB_FILE}${suffix}`, { force: true });
  fs.rmSync(READ_MODEL_FILE, { force: true });
}

function freshFiles(): void {
  fs.rmSync(projectsDir, { recursive: true, force: true });
  fs.rmSync(codexRoot, { recursive: true, force: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(codexRoot, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  removeStoreFiles();
  writeConfig();
}

function summaryFor(id: string, title = id): SessionSummary {
  return {
    id,
    backend: 'claude-code',
    projectId: 'p',
    projectPath,
    title,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
    goal: null,
    context: null,
  };
}

function claudeTranscript(id: string, text: string): string {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: text },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-10-31T10:00:05.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function appendCustomTitle(file: string, id: string, title: string): void {
  fs.appendFileSync(file, `${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id })}\n`);
}

function appendToolResult(file: string, id: string): void {
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: 'result-1',
      parentUuid: 'a1',
      timestamp: '2026-10-31T10:00:06.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'read ok' }],
      },
    })}\n`,
  );
}

function codexRollout(id: string, text: string): string {
  const day = path.join(codexRoot, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  const t0 = '2026-01-02T03:04:05.000Z';
  const t1 = '2026-01-02T03:04:06.000Z';
  const t2 = '2026-01-02T03:04:07.000Z';
  const t3 = '2026-01-02T03:04:08.000Z';
  const rows = [
    {
      timestamp: t0,
      type: 'session_meta',
      payload: {
        id,
        cwd: projectPath,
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
        cwd: projectPath,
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
        thread_id: id,
        turn_id: 'turn-1',
        item: { type: 'UserMessage', id: 'item-user', content: [{ type: 'text', text }] },
      },
    },
    {
      timestamp: t3,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: id,
        turn_id: 'turn-1',
        item: { type: 'AgentMessage', id: 'item-agent', text: '好的' },
      },
    },
    {
      timestamp: t3,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: '好的', duration_ms: 10 },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function codexIndexPath(): string {
  return path.join(codexRoot, 'session_index.jsonl');
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitReady(): Promise<void> {
  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
}

async function start(): Promise<string[][]> {
  const notifications: string[][] = [];
  startReadModel({ notifySessionsChanged: (ids) => notifications.push(ids) });
  live = true;
  await waitReady();
  return notifications;
}

async function stop(): Promise<void> {
  if (!live) return;
  live = false;
  await shutdownReadModel();
}

test.afterEach(async () => {
  await stop();
  __setTitleOverrideTtlForTests(null);
  __resetReadModelForTests();
  __resetCodexNamesForTests();
  fs.rmSync(codexIndexPath(), { force: true });
});

test.after(async () => {
  await stop();
  fs.rmSync(root, { recursive: true, force: true });
});

test('parse decisions use numeric keys, the watermark and per-session tokens', () => {
  const id = 'decision-claude';
  const entry = { id, backend: 'claude-code' as const };

  setTranscriptTitleWatermark(id, { key: { mtimeMs: 10, size: 1000 }, title: '旧标题' });
  assert.deepEqual(__decideParsedTitleForTests(entry, '10:900', '更旧'), {
    accept: false,
    advanceWatermark: false,
    reason: 'watermark',
  });
  assert.equal(__decideParsedTitleForTests(entry, '10:1000', '旧标题').accept, true);
  assert.equal(__decideParsedTitleForTests(entry, '10:1000', '旧标题').advanceWatermark, true);

  setTranscriptTitleOverride(id, {
    title: '覆盖标题',
    token: 11,
    baseKey: { mtimeMs: 20, size: 900 },
    writeKey: { mtimeMs: 20, size: 1000 },
    appliedAt: 1,
  });
  // Same mtime, smaller size: string comparison would have called `:900` newer.
  assert.deepEqual(__decideParsedTitleForTests(entry, '20:900', '覆盖标题'), {
    accept: false,
    advanceWatermark: false,
    reason: 'write-key',
  });
  assert.deepEqual(__decideParsedTitleForTests(entry, '19:99999', '覆盖标题'), {
    accept: false,
    advanceWatermark: false,
    reason: 'write-key',
  });
  const accepted = __decideParsedTitleForTests(entry, '20:1000', '外部标题');
  assert.equal(accepted.accept, true);
  assert.equal(accepted.clearOverrideToken, 11);
  assert.equal(accepted.advanceWatermark, true);
  const newerMtime = __decideParsedTitleForTests(entry, '21:1', '外部标题');
  assert.equal(newerMtime.accept, true);
  assert.equal(newerMtime.clearOverrideToken, 11);

  setTranscriptTitleOverride(id, {
    title: '覆盖标题',
    token: 12,
    baseKey: { mtimeMs: 30, size: 900 },
    writeKey: null,
    appliedAt: 1,
  });
  assert.deepEqual(__decideParsedTitleForTests(entry, '30:900', '旧标题'), {
    accept: false,
    advanceWatermark: false,
    reason: 'override',
  });
  assert.deepEqual(__decideParsedTitleForTests(entry, '29:99999', '旧标题'), {
    accept: false,
    advanceWatermark: false,
    reason: 'override',
  });
  const confirmed = __decideParsedTitleForTests(entry, '30:900', '覆盖标题');
  assert.equal(confirmed.accept, true);
  assert.equal(confirmed.clearOverrideToken, 12);
  assert.equal(confirmed.advanceWatermark, true);
  const confirmedNoKey = __decideParsedTitleForTests(entry, null, '覆盖标题');
  assert.equal(confirmedNoKey.accept, true);
  assert.equal(confirmedNoKey.clearOverrideToken, 12);
  assert.equal(confirmedNoKey.advanceWatermark, false);
  assert.equal(__decideParsedTitleForTests(entry, null, '旧标题').accept, false);
  const newerBase = __decideParsedTitleForTests(entry, '30:1000', '旧标题');
  assert.equal(newerBase.accept, true);
  assert.equal(newerBase.clearOverrideToken, 12);
  assert.equal(newerBase.advanceWatermark, true);

  setTranscriptTitleOverride(id, {
    title: '覆盖标题',
    token: 13,
    baseKey: null,
    writeKey: null,
    appliedAt: 1,
  });
  assert.equal(__decideParsedTitleForTests(entry, '99:99', '旧标题').accept, false);
});

test('Codex rollout parses ignore the transcript override but still honour the watermark', () => {
  clearAllTitleOverrides();
  const id = 'decision-codex';
  setTranscriptTitleOverride(id, {
    title: 'Claude 域覆盖',
    token: 1,
    baseKey: { mtimeMs: 1, size: 1 },
    writeKey: null,
    appliedAt: 1,
  });
  const decision = __decideParsedTitleForTests({ id, backend: 'codex' }, '1:1', '运行时标题');
  assert.equal(decision.accept, true);
  assert.equal(decision.clearOverrideToken, undefined);
  assert.equal(getTranscriptTitleOverride(id)?.title, 'Claude 域覆盖');

  clearAllTitleOverrides();
  setTranscriptTitleWatermark(id, { key: { mtimeMs: 5, size: 5 }, title: 'x' });
  const stale = __decideParsedTitleForTests({ id, backend: 'codex' }, '5:4', '旧');
  assert.equal(stale.accept, false);
  assert.equal(stale.reason, 'watermark');
});

test('Claude rename writes through immediately, binds the stat key and converges on parse', async () => {
  freshFiles();
  const id = 'claude-write-through';
  const file = claudeTranscript(id, '原始提示词');
  const notifications = await start();
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)));
  await waitFor(() => readModelTail(id) !== null);
  // Let startup parse/tail broadcasts settle so only the rename is observed.
  await new Promise((resolve) => setTimeout(resolve, 500));
  notifications.length = 0;
  const before = getSnapshot().sessions.get(id)!;
  const baseKey = parseFileKey(before.key);
  assert.ok(baseKey);
  assert.equal(listSessions().find((row) => row.id === id)?.title, before.summary.title);

  const newTitle = '写穿后的新标题';
  appendCustomTitle(file, id, newTitle);
  const info = fs.statSync(file);
  const applied = applySessionTitle(id, newTitle, 'claude-code');
  assert.ok(applied);
  assert.equal(notifications.length, 0, 'the optimistic write-through itself is not a content signal');
  assert.equal(applied.backend, 'claude-code');
  assert.equal(applied.file, file);
  assert.equal(listSessions().find((row) => row.id === id)?.title, newTitle);
  assert.equal(listedSessionSummary(id)?.title, newTitle);
  const tail = readModelTail(id);
  assert.equal(tail?.summary.title, newTitle);
  assert.equal(tail?.tail.summary.title, newTitle);
  const override = getTranscriptTitleOverride(id);
  assert.equal(override?.title, newTitle);
  assert.equal(override?.writeKey, null);
  assert.deepEqual(override?.baseKey, baseKey);
  assert.equal(getSnapshot().sessions.get(id)?.summary.title, newTitle);

  assert.equal(attachSessionTitleKey(id, applied.token, { mtimeMs: info.mtimeMs, size: info.size }), true);
  assert.deepEqual(getTranscriptTitleOverride(id)?.writeKey, { mtimeMs: info.mtimeMs, size: info.size });

  await waitFor(() => getTranscriptTitleOverride(id) === undefined);
  const expectedKey = `${info.mtimeMs}:${info.size}`;
  await waitFor(
    () =>
      getSnapshot().sessions.get(id)?.key === expectedKey && getSnapshot().sessions.get(id)?.summary.title === newTitle,
  );
  assert.deepEqual(getTranscriptTitleWatermark(id), {
    key: { mtimeMs: info.mtimeMs, size: info.size },
    title: newTitle,
  });
  assert.equal(readModelTail(id)?.summary.title, newTitle);
  assert.equal(readModelTail(id)?.tail.summary.title, newTitle);
  // The confirming parse only consumed a metadata row: no notification may
  // name the session as a transcript content change.
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(
    notifications.some((ids) => ids.indexOf(id) >= 0),
    false,
    'rename confirmation must not broadcast a content id',
  );

  await __flushReadModelPersistForTests();
  await stop();
  const loaded = loadStoredReadModelSync();
  assert.ok(loaded);
  const persisted = loaded.sessions.get(id);
  assert.ok(persisted);
  assert.equal(persisted.summary.title, newTitle);
  assert.equal(persisted.key, expectedKey);
});

test('a matching parse confirms a rename even when stat never binds a write key', async () => {
  freshFiles();
  const id = 'claude-match';
  const file = claudeTranscript(id, '匹配前标题');
  await start();
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)));
  const before = getSnapshot().sessions.get(id)!;
  const baseKey = parseFileKey(before.key);
  assert.ok(baseKey);

  const newTitle = '匹配确认标题';
  appendCustomTitle(file, id, newTitle);
  const info = fs.statSync(file);
  const applied = applySessionTitle(id, newTitle, 'claude-code');
  assert.ok(applied);
  assert.equal(getTranscriptTitleOverride(id)?.writeKey, null);

  await waitFor(() => getTranscriptTitleOverride(id) === undefined);
  const expectedKey = `${info.mtimeMs}:${info.size}`;
  await waitFor(() => getSnapshot().sessions.get(id)?.key === expectedKey);
  assert.equal(getSnapshot().sessions.get(id)?.summary.title, newTitle);
  assert.deepEqual(getTranscriptTitleWatermark(id), {
    key: { mtimeMs: info.mtimeMs, size: info.size },
    title: newTitle,
  });
  assert.equal(listSessions().find((row) => row.id === id)?.title, newTitle);
});

test('a non-tail session broadcasts content ids for an appended tool_result row', async () => {
  freshFiles();
  const id = 'claude-no-tail-content';
  // The oversized first prompt makes the tail projection unavailable, leaving
  // this session on the legacy detail/delta path.
  const file = claudeTranscript(id, 'x'.repeat(800_000));
  const notifications = await start();
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)));
  await waitFor(() => getSnapshot().sessions.get(id)?.tail === undefined);
  assert.equal(readModelTail(id), null);
  await new Promise((resolve) => setTimeout(resolve, 500));
  notifications.length = 0;
  const before = getSnapshot().sessions.get(id)!;

  appendToolResult(file, id);
  notifySessionsChanged([id], { reparse: true });
  await waitFor(() => getSnapshot().sessions.get(id)?.key !== before.key);
  await waitFor(() => notifications.some((ids) => ids.includes(id)));
  assert.equal(
    notifications.some((ids) => ids.includes(id)),
    true,
    'new transcript content must name the session even without a tail projection',
  );
});

test('a non-tail session broadcasts only empty ids for a title-only append', async () => {
  freshFiles();
  const id = 'claude-no-tail-title';
  const file = claudeTranscript(id, 'y'.repeat(800_000));
  const notifications = await start();
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)));
  await waitFor(() => getSnapshot().sessions.get(id)?.tail === undefined);
  assert.equal(readModelTail(id), null);
  await new Promise((resolve) => setTimeout(resolve, 500));
  notifications.length = 0;
  const before = getSnapshot().sessions.get(id)!;
  const title = '无 tail 只改标题';
  assert.notEqual(before.summary.title, title);

  appendCustomTitle(file, id, title);
  notifySessionsChanged([id], { reparse: true });
  await waitFor(() => getSnapshot().sessions.get(id)?.summary.title === title);
  await waitFor(() => getSnapshot().sessions.get(id)?.key !== before.key);
  await waitFor(() => notifications.some((ids) => ids.length === 0));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(
    notifications.some((ids) => ids.includes(id)),
    false,
    'a custom-title row is metadata and must not invalidate content windows',
  );
});

test('a tail session broadcasts content ids when a title row arrives with content', async () => {
  freshFiles();
  const id = 'claude-mixed-append';
  const file = claudeTranscript(id, '混合追加');
  const notifications = await start();
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)));
  await waitFor(() => readModelTail(id) !== null);
  await new Promise((resolve) => setTimeout(resolve, 500));
  notifications.length = 0;
  const before = getSnapshot().sessions.get(id)!;
  const title = '混合追加标题';

  fs.appendFileSync(
    file,
    `${[
      {
        type: 'user',
        sessionId: id,
        cwd: projectPath,
        uuid: 'result-mixed',
        parentUuid: 'a1',
        timestamp: '2026-10-31T10:00:06.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'read ok' }] },
      },
      { type: 'custom-title', customTitle: title, sessionId: id },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n')}\n`,
  );
  notifySessionsChanged([id], { reparse: true });
  await waitFor(() => getSnapshot().sessions.get(id)?.key !== before.key);
  await waitFor(() => getSnapshot().sessions.get(id)?.summary.title === title);
  await waitFor(() => notifications.some((ids) => ids.includes(id)));
  assert.equal(
    notifications.some((ids) => ids.includes(id)),
    true,
    'content in a mixed append must still name the session',
  );
});

test('an ignored old parse keeps the override and dirty state, then TTL expiry falls back to the file', async () => {
  freshFiles();
  const id = 'claude-ttl';
  claudeTranscript(id, '文件里的原标题');
  await start();
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)));
  await waitFor(() => readModelTail(id) !== null);
  const originalTitle = getSnapshot().sessions.get(id)!.summary.title;

  __setTitleOverrideTtlForTests(600);
  const overrideTitle = '尚未确认的覆盖标题';
  const applied = applySessionTitle(id, overrideTitle, 'claude-code');
  assert.ok(applied);
  // No file change: the dirty parse reads the old bytes and must be ignored.
  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.equal(getTranscriptTitleOverride(id)?.title, overrideTitle);
  assert.equal(getSnapshot().sessions.get(id)?.summary.title, overrideTitle);
  assert.equal(listSessions().find((row) => row.id === id)?.title, overrideTitle);
  await __flushReadModelPersistForTests();
  const persisted = loadStoredReadModelSync();
  assert.equal(persisted?.sessions.get(id)?.summary.title, overrideTitle, 'ignored parse still persisted the override');

  await waitFor(() => getTranscriptTitleOverride(id) === undefined, 3_000);
  await waitFor(() => getSnapshot().sessions.get(id)?.summary.title === originalTitle, 3_000);
  assert.equal(listSessions().find((row) => row.id === id)?.title, originalTitle);
  assert.equal(readModelTail(id)?.summary.title, originalTitle);
});

test('a stale stat token is dropped and a newer rename timer does not clear the current override', async () => {
  freshFiles();
  const id = 'claude-token';
  const file = claudeTranscript(id, '令牌测试');
  await start();
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)));
  __setTitleOverrideTtlForTests(250);

  const first = applySessionTitle(id, '第一次覆盖', 'claude-code');
  assert.ok(first);
  assert.equal(attachSessionTitleKey(id, first.token + 999, { mtimeMs: 1, size: 1 }), false);
  assert.equal(getTranscriptTitleOverride(id)?.writeKey, null);
  assert.equal(attachSessionTitleKey(id, first.token, 'not-a-key'), false);
  appendCustomTitle(file, id, '第二次覆盖');
  const second = applySessionTitle(id, '第二次覆盖', 'claude-code');
  assert.ok(second);
  assert.notEqual(second.token, first.token);
  assert.equal(attachSessionTitleKey(id, first.token, { mtimeMs: 2, size: 2 }), false);
  assert.equal(getTranscriptTitleOverride(id)?.title, '第二次覆盖');
  assert.equal(getTranscriptTitleOverride(id)?.writeKey, null);

  await new Promise((resolve) => setTimeout(resolve, 150));
  // More than 250ms has passed since the first apply; the second timer is newer.
  assert.equal(getTranscriptTitleOverride(id)?.title, '第二次覆盖');
  await waitFor(() => getTranscriptTitleOverride(id) === undefined, 2_000);
});

test('removing a session or resetting the snapshot clears overrides and watermarks', () => {
  freshFiles();
  const id = 'claude-clear';
  const file = claudeTranscript(id, '清理状态');
  setTranscriptTitleOverride(id, {
    title: '覆盖',
    token: 1,
    baseKey: { mtimeMs: 1, size: 1 },
    writeKey: null,
    appliedAt: 1,
  });
  setTranscriptTitleWatermark(id, { key: { mtimeMs: 1, size: 1 }, title: '覆盖' });
  setCodexTitleOverride(id, {
    title: 'Codex 覆盖',
    token: 2,
    baseKey: null,
    writeKey: null,
    appliedAt: 1,
  });

  resetSnapshot();
  assert.equal(getTranscriptTitleOverride(id), undefined);
  assert.equal(getTranscriptTitleWatermark(id), undefined);
  assert.equal(getCodexTitleOverride(id), undefined);

  __setReadModelForTests([
    {
      id,
      backend: 'claude-code',
      parserVersion: 2,
      file,
      key: '1:1',
      summary: summaryFor(id),
      substantive: true,
    },
  ]);
  setTranscriptTitleOverride(id, {
    title: '覆盖',
    token: 3,
    baseKey: { mtimeMs: 1, size: 1 },
    writeKey: null,
    appliedAt: 1,
  });
  setTranscriptTitleWatermark(id, { key: { mtimeMs: 1, size: 1 }, title: '覆盖' });
  setCodexTitleOverride(id, {
    title: 'Codex 覆盖',
    token: 4,
    baseKey: null,
    writeKey: null,
    appliedAt: 1,
  });
  fs.rmSync(file);
  // removeSession runs from reconcile once the file is gone.
  return (async () => {
    await __reconcileForTests();
    await waitFor(() => !getSnapshot().sessions.has(id));
    assert.equal(getTranscriptTitleOverride(id), undefined);
    assert.equal(getTranscriptTitleWatermark(id), undefined);
    assert.equal(getCodexTitleOverride(id), undefined);
  })();
});

test('Codex read boundary overlays, clears externally, and expires through the TTL', async () => {
  freshFiles();
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  codexRollout(id, 'codex 原始提示词');
  __resetCodexNamesForTests();
  const notifications = await start();
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)));
  await waitFor(() => readModelTail(id) !== null);
  const baseTitle = getSnapshot().sessions.get(id)!.summary.title;
  await refreshCodexNames({ force: true });
  assert.deepEqual(codexNamesSnapshot().key, null);

  const overrideTitle = 'Codex 覆盖标题';
  const applied = applySessionTitle(id, overrideTitle, 'codex');
  assert.ok(applied);
  assert.equal(applied.file, codexIndexPath());
  assert.equal(__titleTtlTimerCountForTests('codex', id), 1);
  // The rollout snapshot itself is never rewritten by the overlay.
  assert.equal(getSnapshot().sessions.get(id)?.summary.title, baseTitle);
  assert.equal(codexRead.transcript.listSessions().find((row) => row.id === id)?.title, overrideTitle);
  assert.equal(codexRead.transcript.getSession(id)?.summary.title, overrideTitle);
  assert.equal(readModelTail(id)?.summary.title, overrideTitle);
  assert.equal(readModelTail(id)?.tail.summary.title, overrideTitle);

  // Write the index the way the runtime does; the first read clears the
  // confirmed override and keeps the title.
  const index = codexIndexPath();
  fs.writeFileSync(index, `${JSON.stringify({ id, thread_name: overrideTitle })}\n`);
  const info = fs.statSync(index);
  assert.equal(attachSessionTitleKey(id, applied.token, { mtimeMs: info.mtimeMs, size: info.size }), true);
  await refreshCodexNames({ force: true });
  assert.equal(readModelTail(id)?.summary.title, overrideTitle);
  assert.equal(getCodexTitleOverride(id), undefined);
  assert.equal(__titleTtlTimerCountForTests('codex', id), 0);
  assert.equal(codexRead.transcript.listSessions().find((row) => row.id === id)?.title, overrideTitle);

  // A later external rename wins over a fresh Hermit override.
  const second = applySessionTitle(id, '第二次覆盖', 'codex');
  assert.ok(second);
  assert.equal(__titleTtlTimerCountForTests('codex', id), 1);
  fs.appendFileSync(index, `${JSON.stringify({ id, thread_name: '外部新标题' })}\n`);
  await refreshCodexNames({ force: true });
  assert.equal(readModelTail(id)?.summary.title, '外部新标题');
  assert.equal(getCodexTitleOverride(id), undefined);
  assert.equal(__titleTtlTimerCountForTests('codex', id), 0);
  assert.equal(codexRead.transcript.listSessions().find((row) => row.id === id)?.title, '外部新标题');

  // Without confirming evidence the TTL clears the override and broadcasts once.
  __setTitleOverrideTtlForTests(120);
  notifications.length = 0;
  const third = applySessionTitle(id, '临时覆盖', 'codex');
  assert.ok(third);
  assert.equal(__titleTtlTimerCountForTests('codex', id), 1);
  assert.equal(readModelTail(id)?.summary.title, '临时覆盖');
  await waitFor(() => getCodexTitleOverride(id) === undefined, 2_000);
  assert.equal(__titleTtlTimerCountForTests('codex', id), 0);
  assert.equal(readModelTail(id)?.summary.title, '外部新标题');
  await waitFor(() => notifications.some((ids) => ids.length === 0), 2_000);
  assert.equal(notifications.filter((ids) => ids.length === 0).length, 1);
});
