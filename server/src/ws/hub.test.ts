import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

/**
 * The hub resolves a message's session id against the transcript first. The
 * CLI announces a new session at init but writes the jsonl at prompt delivery,
 * so a client that adopted the id immediately can name a session the read layer
 * cannot resolve yet. The live run still owns that id and its directory; the
 * hub must accept the message instead of answering `session_missing`.
 *
 * `hub.ts` pulls in `config.ts`, which resolves state paths at import time, so
 * the state dir has to be set before the module graph loads.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-session-'));
const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-project-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = path.join(stateDir, 'claude');

const { Hub } = await import('./hub.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const promptStore = new PromptStore();
const { openConnection } = await import('../state/connections.js');
const { registerHarness } = await import('../agent/registry.js');

/**
 * 生产环境由 `index.ts` 注册真实 harness；这里只测 hub 的分发，用一份最小
 * 的 Claude Code 声明让「侧问能力」有事实可查。
 */
registerHarness({
  backend: 'claude-code',
  features: ['sideQuestion'],
  builtinPrompts: [{ id: 'claude_code', kind: 'preset' }],
  availability: () => ({ available: true }),
  startRun: () => {
    throw new Error('this test does not run a harness');
  },
  transcript: {} as never,
  scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
  rootReadable: () => true,
  hasSession: () => false,
  transcriptFile: () => null,
} as never);

test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

/** A socket that records what the hub sends; the hub only needs these fields. */
function fakeSocket() {
  const sent: Record<string, unknown>[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send: (payload: string) => sent.push(JSON.parse(payload) as Record<string, unknown>),
  };
  return { ws, sent };
}

function harness(options: { session?: unknown; queueSendNow?: () => unknown; sessionBackend?: string | null } = {}) {
  const started: Record<string, unknown>[] = [];
  const interjects: Record<string, unknown>[] = [];
  const runManager = {
    // `live` is a session id a running process owns but no transcript names.
    sessionCwd: (id: string) => (id === 'live' ? projectDir : null),
    sessionBackend: () => options.sessionBackend ?? null,
    isRunning: (id: string) => id === 'live',
    start: (input: Record<string, unknown>) => {
      started.push(input);
      return { ok: true, runId: input.runId };
    },
    interject: (input: Record<string, unknown>) => {
      interjects.push(input);
      return { ok: true, itemId: 'item-1' };
    },
    queueSendNow: options.queueSendNow ?? (() => ({ ok: true })),
  };
  const transcript = {
    getSession: () => options.session ?? null,
    knownProjectPaths: () => new Set([projectDir]),
  };
  const hub = new Hub(runManager as never, transcript as never, promptStore);
  const { ws, sent } = fakeSocket();
  const record = openConnection({
    kind: 'chat',
    deviceId: 'dev-test',
    address: '127.0.0.1',
    local: true,
    userAgent: null,
  });
  (hub as unknown as { clients: Map<unknown, unknown> }).clients.set(ws, {
    lastSeen: Date.now(),
    record,
  });
  const deliver = (message: unknown) =>
    (hub as unknown as { onMessage: (ws: unknown, message: unknown) => Promise<void> }).onMessage(ws, message);
  return { hub, ws, sent, started, interjects, deliver };
}

test('a run for a live session without a readable transcript is accepted', async () => {
  const { sent, started, deliver } = harness();
  await deliver({
    type: 'run',
    runId: 'run-live',
    sessionId: 'live',
    cwd: projectDir,
    text: 'hi',
    permissionMode: 'default',
  });
  assert.equal(started.length, 1);
  assert.equal(started[0]!.cwd, projectDir);
  assert.equal(started[0]!.sessionId, 'live');
  assert.equal(
    sent.some((message) => message.type === 'error'),
    false,
  );
});

test('a mode the session backend does not offer is refused', async () => {
  // A plan turn has no meaning on a runtime without plan mode; the composer
  // cannot offer it, and a stale client that sends it anyway must be told.
  const { registerHarness } = await import('../agent/registry.js');
  registerHarness({
    backend: 'codex',
    readModel: {
      transcript: 'rollout',
      history: 'native',
      title: { source: 'first-user-message' },
      externalSessions: false,
      resume: 'adapter',
    },
    startRun: () => {
      throw new Error('must not start');
    },
    transcript: {} as never,
    scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
    rootReadable: () => true,
    hasSession: () => false,
    transcriptFile: () => null,
    permissionModes: ['default', 'acceptEdits'],
    features: [],
    builtinPrompts: [{ id: 'runtime_default', kind: 'none' }],
    availability: () => ({ available: true }),
  });
  const { sent, started, deliver } = harness({ sessionBackend: 'codex' });
  await deliver({
    type: 'run',
    runId: 'run-plan',
    sessionId: 'live',
    cwd: projectDir,
    text: 'hi',
    permissionMode: 'plan',
  });
  assert.equal(started.length, 0);
  const error = sent.find((message) => message.type === 'error');
  assert.equal(error?.code, 'permission_mode_unknown');
});

test('a run for an id nothing owns still reports the session missing', async () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: unknown) => warnings.push(String(message));
  try {
    const { sent, started, deliver } = harness();
    await deliver({
      type: 'run',
      runId: 'run-ghost',
      sessionId: 'ghost',
      cwd: projectDir,
      text: 'hi',
      permissionMode: 'default',
    });
    assert.equal(started.length, 0);
    const error = sent.find((message) => message.type === 'error');
    assert.equal(error?.code, 'session_missing');
    assert.equal(error?.runId, 'run-ghost');
    // The rejected message never reaches the transcript; the log line is the
    // only record of which id was addressed.
    assert.ok(warnings.some((line) => line.includes('kind=run') && line.includes('ghost')));
  } finally {
    console.warn = original;
  }
});

test('an interject is steered into the live run, not rejected as missing', async () => {
  const { sent, interjects, deliver } = harness();
  await deliver({
    type: 'interject',
    clientId: 'client-1',
    sessionId: 'live',
    cwd: projectDir,
    text: 'more',
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.equal(interjects.length, 1);
  assert.equal(interjects[0]!.sessionId, 'live');
  assert.equal(interjects[0]!.cwd, projectDir);
  const ack = sent.find((message) => message.type === 'queue_ack');
  assert.equal(ack?.error, undefined);
});

test('a run and interject for a record-only session use the recorded directory', async () => {
  const { recordSessionOrigin } = await import('../state/app-state.js');
  await recordSessionOrigin('recorded', {
    backend: 'claude-code',
    projectPath: projectDir,
    titleSeed: '第一条消息',
    startedAt: '2026-01-02T00:00:00.000Z',
  });
  const { sent, started, interjects, deliver } = harness();
  // The client's cwd is ignored: the session belongs to the directory Hermit
  // recorded when the run adopted it.
  await deliver({
    type: 'run',
    runId: 'run-recorded',
    sessionId: 'recorded',
    cwd: os.tmpdir(),
    text: 'hi',
    permissionMode: 'default',
  });
  assert.equal(started.length, 1);
  assert.equal(started[0]!.sessionId, 'recorded');
  assert.equal(started[0]!.cwd, projectDir);
  await deliver({
    type: 'interject',
    clientId: 'client-recorded',
    sessionId: 'recorded',
    cwd: os.tmpdir(),
    text: 'more',
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.equal(interjects.length, 1);
  assert.equal(interjects[0]!.sessionId, 'recorded');
  assert.equal(interjects[0]!.cwd, projectDir);
  assert.equal(
    sent.some((message) => message.type === 'error'),
    false,
  );
});

test('a side question whose prompt binding is unreadable ends with side_done', async () => {
  const sessionId = 'session-side-corrupt';
  const file = path.join(promptStore.bindingsDir, `${sessionId}.json`);
  fs.writeFileSync(file, '{broken');
  try {
    const { sent, deliver } = harness({ session: { summary: { projectPath: projectDir } } });
    await deliver({
      type: 'side_question',
      requestId: 'side-1',
      sessionId,
      cwd: projectDir,
      text: 'why?',
    });
    const done = sent.find((message) => message.type === 'side_done');
    assert.equal(done?.requestId, 'side-1');
    assert.equal(done?.code, 'system_prompt_binding_corrupt');
    assert.equal(typeof done?.error, 'string');
    assert.equal(
      sent.some((message) => message.type === 'error'),
      false,
    );
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('a side question on a runtime without the capability ends with a stable code', async () => {
  // 侧问通过 Claude SDK 的临时 resume 实现；别的运行时不声明就不能走到驱动。
  const { registerHarness } = await import('../agent/registry.js');
  registerHarness({
    backend: 'codex',
    readModel: {
      transcript: 'rollout',
      history: 'native',
      title: { source: 'first-user-message' },
      externalSessions: false,
      resume: 'adapter',
    },
    features: [],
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
  });
  const { sent, deliver } = harness({
    session: { summary: { projectPath: projectDir } },
    sessionBackend: 'codex',
  });
  await deliver({
    type: 'side_question',
    requestId: 'side-codex',
    sessionId: 'session-codex',
    cwd: projectDir,
    text: 'why?',
  });
  const done = sent.find((message) => message.type === 'side_done');
  assert.equal(done?.requestId, 'side-codex');
  assert.equal(done?.code, 'side_question_unsupported');
  assert.equal(
    sent.some((message) => message.type === 'side_started'),
    false,
  );
});

test('queue_send_now forwards the failure detail', async () => {
  const { sent, deliver } = harness({
    queueSendNow: () => ({ ok: false, error: '损坏的绑定', code: 'system_prompt_binding_corrupt' }),
  });
  await deliver({ type: 'queue_send_now', sessionId: 'live', runId: null, itemId: 'item-1' });
  const error = sent.find((message) => message.type === 'error');
  assert.equal(error?.code, 'system_prompt_binding_corrupt');
  assert.equal(error?.detail, '损坏的绑定');
  // The client can offer the session-scoped repair action from this frame.
  assert.equal(error?.sessionId, 'live');
});
