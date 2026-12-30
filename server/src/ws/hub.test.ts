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
const { Logger } = await import('../logging/logger.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const promptStore = new PromptStore();
const { hasVisibleViewer, openConnection } = await import('../state/connections.js');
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

function harness(
  options: {
    session?: unknown;
    queueSendNow?: () => unknown;
    sessionBackend?: string | null | (() => string | null);
    ensureSessionMeta?: (id: string) => Promise<void>;
    interactivePool?: unknown;
    log?: InstanceType<typeof Logger>;
  } = {},
) {
  const started: Record<string, unknown>[] = [];
  const interjects: Record<string, unknown>[] = [];
  const runManager = {
    // `live` is a session id a running process owns but no transcript names.
    sessionCwd: (id: string) => (id === 'live' ? projectDir : null),
    sessionBackend: () =>
      typeof options.sessionBackend === 'function' ? options.sessionBackend() : (options.sessionBackend ?? null),
    isRunning: (id: string) => id === 'live',
    isRelocating: () => false,
    ...(options.ensureSessionMeta ? { ensureSessionMeta: options.ensureSessionMeta } : {}),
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
    listedSummary: (id: string) =>
      id === 'live' || id === 'recorded'
        ? { projectPath: projectDir }
        : ((options.session as { summary?: unknown } | undefined)?.summary ?? null),
    listSessions: () => [],
    getSession: () => options.session ?? null,
    knownProjectPaths: () => new Set([projectDir]),
  };
  const hub = new Hub(
    runManager as never,
    transcript as never,
    promptStore,
    undefined,
    options.interactivePool as never,
    { ...(options.log ? { log: options.log } : {}) },
  );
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

async function waitForCondition(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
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

test('a run start awaits the exact metadata refresh on a session projection miss', async () => {
  let resolveMeta: () => void = () => {};
  let calls = 0;
  const { started, deliver } = harness({
    ensureSessionMeta: (id) => {
      calls += 1;
      assert.equal(id, 'live');
      return new Promise<void>((resolve) => {
        resolveMeta = resolve;
      });
    },
  });
  const delivery = deliver({
    type: 'run',
    runId: 'run-meta',
    sessionId: 'live',
    cwd: projectDir,
    text: 'hi',
    permissionMode: 'default',
  });
  await waitForCondition(() => calls === 1, 'metadata refresh start');
  assert.equal(calls, 1);
  assert.equal(started.length, 0);
  resolveMeta();
  await delivery;
  assert.equal(started.length, 1);
  assert.equal(started[0]!.runId, 'run-meta');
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
  const logFile = path.join(stateDir, 'hub-missing-session.jsonl');
  const log = new Logger({ file: logFile, scope: 'ws', console: false, level: 'debug' });
  const { sent, started, deliver } = harness({ log });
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
  // The rejected message never reaches the transcript; the structured log
  // line is the only record of which id was addressed.
  await log.flush();
  const lines = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map(
      (line) => JSON.parse(line) as { msg: string; bindings: Record<string, unknown>; data?: Record<string, unknown> },
    );
  const rejected = lines.filter((line) => line.msg === 'ws_rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.data?.action, 'run');
  assert.equal(rejected[0]?.data?.code, 'session_missing');
  assert.equal(rejected[0]?.bindings.sessionId, 'ghost');
  assert.equal(rejected[0]?.bindings.runId, 'run-ghost');
  assert.equal(rejected[0]?.bindings.deviceId, 'dev-test');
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
    runId: 'run-test',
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

function syncHarness(
  options: {
    sessionForRun?: (runId: string) => string | null;
    liveSnapshots?: (sessionId: string) => unknown[];
    interactivePool?: unknown;
  } = {},
) {
  const clients = new Map<unknown, Record<string, unknown>>();
  const runManager = {
    sessionCwd: () => null,
    sessionBackend: () => null,
    isRunning: () => false,
    isRelocating: () => false,
    isWorking: () => false,
    snapshots: () => [],
    liveSnapshots: options.liveSnapshots ?? (() => []),
    sessionForRun: options.sessionForRun ?? (() => null),
    pendingApprovals: () => [],
    pendingQuestions: () => [],
    allQueues: () => [],
    start: (input: Record<string, unknown>) => ({ ok: true, runId: input.runId }),
    interject: (_input: Record<string, unknown>): Record<string, unknown> => ({ ok: true, itemId: 'item-1' }),
    queueSendNow: async (): Promise<Record<string, unknown>> => ({ ok: true }),
  };
  const transcript = {
    getSession: () => null,
    knownProjectPaths: () => new Set([projectDir]),
  };
  const hub = new Hub(
    runManager as never,
    transcript as never,
    promptStore,
    undefined,
    options.interactivePool as never,
  );
  (hub as unknown as { clients: Map<unknown, unknown> }).clients = clients as never;
  let counter = 0;
  const addClient = () => {
    const { ws, sent } = fakeSocket();
    counter += 1;
    const record = openConnection({
      kind: 'chat',
      deviceId: `dev-sync-${counter}`,
      address: '127.0.0.1',
      local: true,
      userAgent: null,
    });
    clients.set(ws, { lastSeen: Date.now(), record, viewingOnly: false, ownedRuns: new Set() });
    const deliver = (message: unknown) =>
      (hub as unknown as { onMessage: (ws: unknown, message: unknown) => Promise<void> }).onMessage(ws, message);
    return { ws, sent, deliver, record };
  };
  return { hub, addClient, runManager };
}

test('a viewingOnly client receives only its viewed session and global frames', async () => {
  const snapshot = {
    runId: 'run-a',
    sessionId: 'session-a',
    cwd: projectDir,
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    events: [],
    seq: 3,
  };
  const { hub, addClient } = syncHarness({
    sessionForRun: (runId) => (runId === 'run-a' ? 'session-a' : 'session-b'),
    liveSnapshots: (sessionId) => (sessionId === 'session-a' ? [snapshot] : []),
  });
  const oldClient = addClient();
  const viewerA = addClient();
  const viewerB = addClient();
  await oldClient.deliver({ type: 'client_state', visible: true, sessionId: 'session-a' });
  await viewerA.deliver({ type: 'client_state', visible: true, sessionId: 'session-a', viewingOnly: true });
  await viewerA.deliver({ type: 'client_state', visible: true, sessionId: 'session-a', viewingOnly: true });
  await viewerB.deliver({ type: 'client_state', visible: true, sessionId: 'session-b', viewingOnly: true });
  // Opening a session with a live run catches the page up once.
  assert.equal(viewerA.sent.filter((message) => message.type === 'run_snapshot').length, 1);
  assert.equal(
    viewerB.sent.some((message) => message.type === 'run_snapshot'),
    false,
  );

  const delta = {
    type: 'block_delta',
    runId: 'run-a',
    itemId: 'item-1',
    blockId: 'item-1:0',
    channel: 'text',
    text: 'stream',
  };
  hub.broadcast(delta as never);
  assert.equal(
    oldClient.sent.some((message) => message.type === 'block_delta'),
    true,
  );
  assert.equal(
    viewerA.sent.some((message) => message.type === 'block_delta'),
    true,
  );
  assert.equal(
    viewerB.sent.some((message) => message.type === 'block_delta'),
    false,
  );

  hub.broadcast({ type: 'goal_update', sessionId: 'session-b', goal: null });
  assert.equal(
    viewerA.sent.some((message) => message.type === 'goal_update'),
    false,
  );
  assert.equal(
    viewerB.sent.some((message) => message.type === 'goal_update'),
    true,
  );

  hub.broadcast({ type: 'turn_end', runId: 'run-a', sessionId: 'session-a' });
  assert.equal(
    viewerB.sent.some((message) => message.type === 'turn_end'),
    true,
  );
  assert.equal(
    oldClient.sent.some((message) => message.type === 'turn_end'),
    true,
  );

  // Switching to the session with a live run catches the page up once.
  await viewerB.deliver({ type: 'client_state', visible: true, sessionId: 'session-a', viewingOnly: true });
  const snapshots = viewerB.sent.filter((message) => message.type === 'run_snapshot');
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0]!.runs, [snapshot]);
  assert.equal(viewerA.sent.filter((message) => message.type === 'run_snapshot').length, 1);
  // Repeating the same state sends no second snapshot.
  await viewerB.deliver({ type: 'client_state', visible: true, sessionId: 'session-a', viewingOnly: true });
  assert.equal(viewerB.sent.filter((message) => message.type === 'run_snapshot').length, 1);
});

test('a draft run streams to the connection that started it before the session exists', async () => {
  const { hub, addClient, runManager } = syncHarness();
  const creator = addClient();
  const bystander = addClient();
  await creator.deliver({
    type: 'client_state',
    visible: true,
    sessionId: null,
    viewingOnly: true,
    capabilities: ['resync'],
  });
  await bystander.deliver({
    type: 'client_state',
    visible: true,
    sessionId: null,
    viewingOnly: true,
    capabilities: ['resync'],
  });
  runManager.start = (input: Record<string, unknown>) => {
    hub.broadcast({
      type: 'user_item',
      runId: String(input.runId),
      item: {
        kind: 'user',
        id: 'turn-1',
        turnId: 'turn-1',
        text: 'hi',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    } as never);
    return { ok: true, runId: input.runId };
  };
  await creator.deliver({
    type: 'run',
    runId: 'run-draft',
    sessionId: null,
    cwd: projectDir,
    text: 'hi',
    permissionMode: 'default',
  });
  assert.equal(
    creator.sent.some((message) => message.type === 'user_item'),
    true,
  );
  assert.equal(
    bystander.sent.some((message) => message.type === 'user_item'),
    false,
  );
  hub.broadcast({
    type: 'block_delta',
    runId: 'run-draft',
    itemId: 'item-1',
    blockId: 'item-1:0',
    channel: 'text',
    text: 'draft stream',
  } as never);
  assert.equal(
    creator.sent.some((message) => message.type === 'block_delta' && message.text === 'draft stream'),
    true,
  );
  assert.equal(
    bystander.sent.some((message) => message.type === 'block_delta'),
    false,
  );
  const record = (hub as unknown as { clients: Map<unknown, { ownedRuns: Set<string> }> }).clients.get(creator.ws);
  assert.equal(record?.ownedRuns.has('run-draft'), true);
});

test('a rejected interject does not claim another run for the connection', async () => {
  const { hub, addClient, runManager } = syncHarness({
    sessionForRun: (runId) => (runId === 'run-b' ? 'session-b' : null),
  });
  runManager.interject = () => ({ ok: false, error: 'bad steer', code: 'queue_missing' });
  const viewerA = addClient();
  const viewerB = addClient();
  await viewerA.deliver({ type: 'client_state', visible: true, sessionId: 'session-a', viewingOnly: true });
  await viewerB.deliver({ type: 'client_state', visible: true, sessionId: 'session-b', viewingOnly: true });
  await viewerA.deliver({
    type: 'interject',
    clientId: 'client-a',
    sessionId: null,
    cwd: projectDir,
    runId: 'run-b',
    text: 'more',
    permissionMode: 'default',
    mode: 'now',
  });
  const record = (hub as unknown as { clients: Map<unknown, { ownedRuns: Set<string> }> }).clients.get(viewerA.ws);
  assert.equal(record?.ownedRuns.has('run-b'), false);

  hub.broadcast({
    type: 'block_delta',
    runId: 'run-b',
    itemId: 'item-1',
    blockId: 'item-1:0',
    channel: 'text',
    text: 'secret',
  } as never);
  assert.equal(
    viewerA.sent.some((message) => message.type === 'block_delta'),
    false,
  );
  assert.equal(
    viewerB.sent.some((message) => message.type === 'block_delta'),
    true,
  );
});

test('a successful interject claims the run it actually hit, not the requested id', async () => {
  const { hub, addClient, runManager } = syncHarness({
    sessionForRun: (runId) => (runId === 'run-b' ? 'session-b' : 'session-a'),
  });
  runManager.interject = () => ({ ok: true, itemId: 'item-1', runId: 'run-a' });
  const viewerA = addClient();
  const viewerB = addClient();
  await viewerA.deliver({ type: 'client_state', visible: true, sessionId: 'session-a', viewingOnly: true });
  await viewerB.deliver({ type: 'client_state', visible: true, sessionId: 'session-b', viewingOnly: true });
  await viewerA.deliver({
    type: 'interject',
    clientId: 'client-a',
    sessionId: null,
    cwd: projectDir,
    runId: 'run-b',
    text: 'more',
    permissionMode: 'default',
    mode: 'now',
  });
  const record = (hub as unknown as { clients: Map<unknown, { ownedRuns: Set<string> }> }).clients.get(viewerA.ws);
  assert.equal(record?.ownedRuns.has('run-a'), true);
  assert.equal(record?.ownedRuns.has('run-b'), false);
  assert.equal(record?.ownedRuns.size, 1);

  hub.broadcast({
    type: 'block_delta',
    runId: 'run-b',
    itemId: 'item-1',
    blockId: 'item-1:0',
    channel: 'text',
    text: 'other',
  } as never);
  assert.equal(
    viewerA.sent.some((message) => message.type === 'block_delta'),
    false,
  );
  assert.equal(
    viewerB.sent.some((message) => message.type === 'block_delta'),
    true,
  );

  await viewerA.deliver({ type: 'client_state', visible: true, sessionId: 'session-b', viewingOnly: true });
  hub.broadcast({
    type: 'block_delta',
    runId: 'run-a',
    itemId: 'item-1',
    blockId: 'item-1:0',
    channel: 'text',
    text: 'owned',
  } as never);
  assert.equal(
    viewerA.sent.some((message) => message.type === 'block_delta' && message.text === 'owned'),
    true,
  );
});

test('a resync-capable owner trims recoverable background run frames and keeps local_output and globals', async () => {
  const snapshot = {
    runId: 'run-a',
    sessionId: 'session-a',
    cwd: projectDir,
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    events: [],
    seq: 7,
  };
  const { hub, addClient, runManager } = syncHarness({
    sessionForRun: (runId) => (runId === 'run-a' ? 'session-a' : runId === 'run-b' ? 'session-b' : null),
    liveSnapshots: (sessionId) => (sessionId === 'session-a' ? [snapshot] : []),
  });
  runManager.interject = () => ({ ok: true, itemId: 'item-1', runId: 'run-a' });
  const viewer = addClient();
  const legacy = addClient();
  await viewer.deliver({
    type: 'client_state',
    visible: true,
    sessionId: 'session-b',
    viewingOnly: true,
    capabilities: ['resync'],
  });
  await legacy.deliver({ type: 'client_state', visible: true, sessionId: 'session-b', viewingOnly: false });
  // Claim ownership of run-a (its session-a) while the viewer reads session-b.
  await viewer.deliver({
    type: 'interject',
    clientId: 'client-a',
    sessionId: null,
    cwd: projectDir,
    runId: 'run-b',
    text: 'more',
    permissionMode: 'default',
    mode: 'now',
  });
  const record = (hub as unknown as { clients: Map<unknown, { ownedRuns: Set<string> }> }).clients.get(viewer.ws);
  assert.equal(record?.ownedRuns.has('run-a'), true);
  viewer.sent.length = 0;
  legacy.sent.length = 0;

  const recoverable = [
    {
      type: 'user_item',
      runId: 'run-a',
      item: {
        kind: 'user',
        id: 'turn-1',
        turnId: 'turn-1',
        text: 'hi',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    },
    { type: 'assistant_started', runId: 'run-a' },
    { type: 'block_started', runId: 'run-a' },
    {
      type: 'block_delta',
      runId: 'run-a',
      itemId: 'item-1',
      blockId: 'item-1:0',
      channel: 'text',
      text: 'stream',
    },
    { type: 'tool_input', runId: 'run-a' },
    { type: 'tool_result', runId: 'run-a' },
    { type: 'notice', runId: 'run-a' },
    { type: 'background_tasks', runId: 'run-a' },
  ];
  for (const frame of recoverable) hub.broadcast(frame as never);
  assert.deepEqual(
    viewer.sent.map((message) => message.type),
    [],
    'recoverable run frames for the unviewed session are trimmed',
  );
  assert.equal(legacy.sent.length, recoverable.length, 'non-viewingOnly connections keep receiving every frame');

  hub.broadcast({ type: 'local_output', runId: 'run-a', output: 'local note' } as never);
  assert.equal(
    viewer.sent.some((message) => message.type === 'local_output'),
    true,
    'local_output is not restorable from resync and always reaches its owner',
  );
  hub.broadcast({ type: 'turn_end', runId: 'run-a', sessionId: 'session-a' });
  hub.broadcast({
    type: 'permission_request',
    runId: 'run-a',
    requestId: 'r-1',
    toolName: 'Bash',
    toolUseId: null,
    input: {},
  });
  hub.broadcast({ type: 'session_activity', sessionId: 'session-a', activity: { kind: 'waiting', reason: 'model' } });
  assert.equal(viewer.sent.filter((message) => message.type === 'turn_end').length, 1);
  assert.equal(viewer.sent.filter((message) => message.type === 'permission_request').length, 1);
  assert.equal(viewer.sent.filter((message) => message.type === 'session_activity').length, 1);

  // A visibility-only client_state (no capabilities) keeps the negotiated set.
  await viewer.deliver({ type: 'client_state', visible: true, sessionId: 'session-b', viewingOnly: true });
  hub.broadcast({
    type: 'block_delta',
    runId: 'run-a',
    itemId: 'item-1',
    blockId: 'item-1:0',
    channel: 'text',
    text: 'still trimmed',
  } as never);
  assert.equal(
    viewer.sent.some((message) => message.type === 'block_delta'),
    false,
  );

  // Returning to the run's session sends a snapshot and resumes live frames.
  await viewer.deliver({
    type: 'client_state',
    visible: true,
    sessionId: 'session-a',
    viewingOnly: true,
    capabilities: ['resync'],
  });
  const snapshots = viewer.sent.filter((message) => message.type === 'run_snapshot');
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0]!.runs, [snapshot]);
  hub.broadcast({
    type: 'block_delta',
    runId: 'run-a',
    itemId: 'item-1',
    blockId: 'item-1:0',
    channel: 'text',
    text: 'visible again',
  } as never);
  assert.equal(
    viewer.sent.some((message) => message.type === 'block_delta' && message.text === 'visible again'),
    true,
  );

  // run_removed is global, reaches the connection and clears ownership.
  hub.broadcast({ type: 'run_removed', runId: 'run-a', sessionId: 'session-a' });
  assert.equal(
    viewer.sent.some((message) => message.type === 'run_removed'),
    true,
  );
  assert.equal(record?.ownedRuns.has('run-a'), false);
});

test('a draft interject that starts a run streams its first frame to the sender', async () => {
  const { hub, addClient, runManager } = syncHarness();
  const creator = addClient();
  const bystander = addClient();
  await creator.deliver({ type: 'client_state', visible: true, sessionId: null, viewingOnly: true });
  await bystander.deliver({ type: 'client_state', visible: true, sessionId: null, viewingOnly: true });
  let startedRunId = '';
  runManager.interject = (input: Record<string, unknown>) => {
    startedRunId = String(input.newRunId);
    hub.broadcast({
      type: 'user_item',
      runId: startedRunId,
      item: {
        kind: 'user',
        id: 'turn-draft',
        turnId: 'turn-draft',
        text: 'more',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    } as never);
    return { ok: true, itemId: 'item-draft', runId: startedRunId };
  };
  await creator.deliver({
    type: 'interject',
    clientId: 'client-draft',
    sessionId: null,
    cwd: projectDir,
    runId: 'run-old-draft',
    text: 'more',
    permissionMode: 'default',
    mode: 'now',
  });
  assert.notEqual(startedRunId, '');
  assert.equal(
    creator.sent.some((message) => message.type === 'user_item' && message.runId === startedRunId),
    true,
  );
  assert.equal(
    bystander.sent.some((message) => message.type === 'user_item'),
    false,
  );
  const record = (hub as unknown as { clients: Map<unknown, { ownedRuns: Set<string> }> }).clients.get(creator.ws);
  assert.equal(record?.ownedRuns.has(startedRunId), true);
  assert.equal(record?.ownedRuns.has('run-old-draft'), false);
  assert.equal(record?.ownedRuns.size, 1);
});

test('a queued draft interject keeps its reservation when another item starts first', async () => {
  const { hub, addClient, runManager } = syncHarness();
  const creator = addClient();
  await creator.deliver({ type: 'client_state', visible: true, sessionId: null, viewingOnly: true });
  let reserved = '';
  runManager.interject = (input: Record<string, unknown>) => {
    reserved = String(input.newRunId);
    // A queue submission can synchronously dispatch an earlier queued item.
    return { ok: true, itemId: 'item-2', runId: 'run-earlier' };
  };
  await creator.deliver({
    type: 'interject',
    clientId: 'client-draft-queue',
    sessionId: null,
    cwd: projectDir,
    runId: 'run-old-draft',
    text: 'queued',
    permissionMode: 'default',
    mode: 'queue',
  });
  const record = (hub as unknown as { clients: Map<unknown, { ownedRuns: Set<string> }> }).clients.get(creator.ws);
  assert.equal(reserved !== '', true);
  assert.equal(record?.ownedRuns.has(reserved), true);
  assert.equal(record?.ownedRuns.has('run-earlier'), false);
});

test('queue send now claims the run it started for the connection', async () => {
  const { hub, addClient, runManager } = syncHarness();
  const sender = addClient();
  await sender.deliver({ type: 'client_state', visible: true, sessionId: null, viewingOnly: true });
  runManager.queueSendNow = async () => ({ ok: true, runId: 'run-released' });
  await sender.deliver({ type: 'queue_send_now', sessionId: null, runId: 'run-old-draft', itemId: 'item-2' });
  const record = (hub as unknown as { clients: Map<unknown, { ownedRuns: Set<string> }> }).clients.get(sender.ws);
  assert.equal(record?.ownedRuns.has('run-released'), true);
});

test('session activity updates are throttled, deduped, and flush terminal states', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hub, addClient } = syncHarness();
  const client = addClient();
  const frames = () =>
    client.sent.filter((message) => message.type === 'session_activity' && message.sessionId === 'session-a');
  hub.notifySessionActivity('session-a', { kind: 'tool', name: 'Bash', input: { command: 'ls' } });
  assert.equal(frames().length, 1, 'the first activity is sent immediately');

  hub.notifySessionActivity('session-a', { kind: 'reply', text: 'a' });
  hub.notifySessionActivity('session-a', { kind: 'reply', text: 'b' });
  assert.equal(frames().length, 1, 'streamed updates wait for the throttle window');
  t.mock.timers.tick(1_200);
  assert.equal(frames().length, 2);
  assert.deepEqual((frames().at(-1) as { activity: unknown }).activity, { kind: 'reply', text: 'b' });

  hub.notifySessionActivity('session-a', { kind: 'reply', text: 'b' });
  t.mock.timers.tick(1_200);
  assert.equal(frames().length, 2, 'an unchanged activity is dropped');

  hub.notifySessionActivity('session-a', { kind: 'reply', text: 'c' });
  hub.notifySessionActivity('session-a', { kind: 'waiting', reason: 'user' });
  assert.equal(frames().length, 3, 'waiting for the user flushes immediately');
  assert.deepEqual((frames().at(-1) as { activity: unknown }).activity, { kind: 'waiting', reason: 'user' });
  t.mock.timers.tick(1_200);
  assert.equal(frames().length, 3, 'the immediate frame cancels the pending stream');

  hub.notifySessionActivity('session-a', null);
  assert.equal(frames().length, 4);
  assert.equal((frames().at(-1) as { activity: unknown }).activity, null);

  hub.notifySessionActivity('session-a', { kind: 'waiting', reason: 'model' });
  assert.equal(frames().length, 5, 'a new run after the null starts fresh');
  const timers = (hub as unknown as { activityTimers: Map<string, unknown> }).activityTimers;
  hub.close();
  assert.equal(timers.size, 0, 'closing the hub clears pending activity timers');
});

test('a stage change in waiting activity is broadcast and changes the stable key', () => {
  const { hub, addClient } = syncHarness();
  const client = addClient();
  const frames = () =>
    client.sent.filter((message) => message.type === 'session_activity' && message.sessionId === 'session-a');
  hub.notifySessionActivity('session-a', { kind: 'waiting', reason: 'model', stage: 'starting' });
  assert.equal(frames().length, 1);
  hub.notifySessionActivity('session-a', { kind: 'waiting', reason: 'model', stage: 'preparing' });
  assert.equal(frames().length, 2, 'a stage-only change is not deduped');
  assert.deepEqual((frames().at(-1) as { activity: unknown }).activity, {
    kind: 'waiting',
    reason: 'model',
    stage: 'preparing',
  });
  hub.notifySessionActivity('session-a', { kind: 'waiting', reason: 'model', stage: 'preparing' });
  assert.equal(frames().length, 2, 'the same report is dropped');
  const keys = (hub as unknown as { activityStateKeys: Map<string, string> }).activityStateKeys;
  assert.equal(keys.get('session-a'), 'waiting:model:preparing');
  hub.notifySessionActivity('session-a', { kind: 'waiting', reason: 'model' });
  assert.equal(keys.get('session-a'), 'waiting:model');
  hub.close();
});

test('a run whose metadata refresh races an external holder is rejected without claiming the run', async () => {
  const sessionsDir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const registryFile = path.join(sessionsDir, 'live.json');
  let resolveMeta: () => void = () => {};
  let metaStarted = false;
  const { sent, started, deliver, ws, hub } = harness({
    ensureSessionMeta: () => {
      metaStarted = true;
      return new Promise<void>((resolve) => {
        resolveMeta = resolve;
      });
    },
  });
  let guardCalls = 0;
  hub.setControls({
    current: () => null,
    guardSync: () => ({ status: 'clear' }),
    assertWritable: async () => {
      guardCalls += 1;
      if (guardCalls < 2) return { status: 'clear' };
      return {
        status: 'held',
        control: { holder: 'external', phase: 'waiting', revision: 'external:waiting:terminal:1' } as never,
      };
    },
  });
  try {
    const delivery = deliver({
      type: 'run',
      runId: 'run-race-holder',
      sessionId: 'live',
      cwd: projectDir,
      text: 'hi',
      permissionMode: 'default',
    });
    await waitForCondition(() => metaStarted, 'metadata refresh start');
    const now = Date.now();
    fs.writeFileSync(
      registryFile,
      JSON.stringify({
        sessionId: 'live',
        cwd: projectDir,
        pid: process.ppid,
        status: 'waiting',
        entrypoint: 'cli',
        kind: 'interactive',
        waitingFor: 'permission prompt',
        startedAt: now - 60_000,
        updatedAt: now,
        statusUpdatedAt: now,
      }),
    );
    resolveMeta();
    await delivery;
    assert.equal(started.length, 0);
    const error = sent.find((message) => message.type === 'error');
    assert.equal(error?.code, 'session_controlled');
    const clientState = (hub as unknown as { clients: Map<unknown, { ownedRuns?: Set<string> }> }).clients.get(ws);
    assert.equal(clientState?.ownedRuns?.has('run-race-holder') ?? false, false);
  } finally {
    fs.rmSync(registryFile, { force: true });
    const { externalSessionsFresh } = await import('../claude/session-registry.js');
    externalSessionsFresh();
  }
});

test('a connection dropped during the metadata refresh never starts the run', async () => {
  let resolveMeta: () => void = () => {};
  let metaStarted = false;
  const { started, deliver, ws, hub } = harness({
    ensureSessionMeta: () => {
      metaStarted = true;
      return new Promise<void>((resolve) => {
        resolveMeta = resolve;
      });
    },
  });
  const delivery = deliver({
    type: 'run',
    runId: 'run-race-close',
    sessionId: 'live',
    cwd: projectDir,
    text: 'hi',
    permissionMode: 'default',
  });
  await waitForCondition(() => metaStarted, 'metadata refresh start');
  (hub as unknown as { dropClient: (socket: unknown) => void }).dropClient(ws);
  resolveMeta();
  await delivery;
  assert.equal(started.length, 0);
});

test('a backend permission change during metadata refresh is re-validated before start', async () => {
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
    permissionModes: ['default'],
    features: [],
    builtinPrompts: [{ id: 'runtime_default', kind: 'none' }],
    availability: () => ({ available: true }),
  });
  let backend: string | null = 'claude-code';
  let resolveMeta: () => void = () => {};
  let metaStarted = false;
  const { sent, started, deliver, ws, hub } = harness({
    sessionBackend: () => backend,
    ensureSessionMeta: () => {
      metaStarted = true;
      return new Promise<void>((resolve) => {
        resolveMeta = resolve;
      });
    },
  });
  const delivery = deliver({
    type: 'run',
    runId: 'run-race-mode',
    sessionId: 'live',
    cwd: projectDir,
    text: 'hi',
    permissionMode: 'bypassPermissions',
  });
  await waitForCondition(() => metaStarted, 'metadata refresh start');
  backend = 'codex';
  resolveMeta();
  await delivery;
  assert.equal(started.length, 0);
  const error = sent.find((message) => message.type === 'error');
  assert.equal(error?.code, 'permission_mode_unknown');
  const clientState = (hub as unknown as { clients: Map<unknown, { ownedRuns?: Set<string> }> }).clients.get(ws);
  assert.equal(clientState?.ownedRuns?.has('run-race-mode') ?? false, false);
});

test('switching away or closing the last viewer cancels the previous session pool jobs', async () => {
  const canceled: string[] = [];
  const { hub, addClient } = syncHarness({
    interactivePool: { cancelSession: (sessionId: string) => canceled.push(sessionId) },
  });
  const a = addClient();
  const b = addClient();
  await a.deliver({ type: 'client_state', visible: true, sessionId: 'session-a' });
  await b.deliver({ type: 'client_state', visible: true, sessionId: 'session-a' });
  await a.deliver({ type: 'client_state', visible: true, sessionId: 'session-b' });
  assert.deepEqual(canceled, [], 'another viewer still watches session-a');
  (hub as unknown as { dropClient: (socket: unknown) => void }).dropClient(b.ws);
  assert.deepEqual(canceled, ['session-a']);
  await a.deliver({ type: 'client_state', visible: true, sessionId: 'session-c' });
  assert.deepEqual(canceled, ['session-a', 'session-b']);
  (hub as unknown as { dropClient: (socket: unknown) => void }).dropClient(a.ws);
  assert.deepEqual(canceled, ['session-a', 'session-b', 'session-c']);
});

test('a visible unfocused window keeps its live subscription but is not a viewer', async () => {
  const { hub, addClient } = syncHarness({
    sessionForRun: (runId) => (runId === 'run-focus' ? 'focused-session' : null),
  });
  const client = addClient();
  await client.deliver({
    type: 'client_state',
    visible: true,
    sessionId: 'focused-session',
    focused: false,
    viewingOnly: true,
    capabilities: ['resync', 'frame_chunks', 'session_tail', 'view_subscription'],
  });
  assert.equal(hasVisibleViewer('focused-session'), false, 'focus gates reading, not visibility');
  hub.broadcast({
    type: 'block_delta',
    runId: 'run-focus',
    itemId: 'item-1',
    blockId: 'item-1:0',
    channel: 'text',
    text: 'live while unfocused',
  } as never);
  assert.equal(
    client.sent.some((message) => message.type === 'block_delta'),
    true,
    'a visible unfocused window still receives its session stream',
  );

  await client.deliver({
    type: 'client_state',
    visible: true,
    sessionId: 'focused-session',
    focused: true,
    viewingOnly: true,
    capabilities: ['resync', 'frame_chunks', 'session_tail', 'view_subscription'],
  });
  assert.equal(hasVisibleViewer('focused-session'), true);
});

test('a hidden view_subscription connection skips high-frequency globals but keeps decisions and lifecycle frames', async () => {
  const snapshot = {
    runId: 'run-hidden-resume',
    sessionId: 'hidden-session',
    cwd: projectDir,
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    events: [],
    seq: 1,
  };
  const { hub, addClient } = syncHarness({
    sessionForRun: (runId) => (runId === 'run-hidden-resume' ? 'hidden-session' : null),
    liveSnapshots: (sessionId) => (sessionId === 'hidden-session' ? [snapshot] : []),
  });
  const hidden = addClient();
  const legacyHidden = addClient();
  await hidden.deliver({
    type: 'client_state',
    visible: false,
    sessionId: null,
    viewingOnly: true,
    capabilities: ['resync', 'frame_chunks', 'session_tail', 'view_subscription'],
  });
  await legacyHidden.deliver({ type: 'client_state', visible: false, sessionId: null, viewingOnly: true });
  hidden.sent.length = 0;
  legacyHidden.sent.length = 0;

  hub.broadcast({ type: 'sessions_changed', revision: 2, ids: ['hidden-session'] });
  hub.broadcast({
    type: 'session_activity',
    sessionId: 'hidden-session',
    activity: { kind: 'waiting', reason: 'model' },
  });
  hub.broadcast({ type: 'subagents_changed', sessionId: 'hidden-session' });
  const skipped = ['sessions_changed', 'session_activity', 'subagents_changed'];
  assert.deepEqual(
    hidden.sent.map((message) => message.type),
    [],
  );
  assert.deepEqual(
    legacyHidden.sent.map((message) => message.type),
    skipped,
    'clients without the negotiated capability keep the old broadcast behavior',
  );

  hub.broadcast({
    type: 'permission_request',
    runId: 'run-hidden-resume',
    requestId: 'p-1',
    toolName: 'Bash',
    toolUseId: null,
    input: {},
  });
  hub.broadcast({
    type: 'question_request',
    runId: 'run-hidden-resume',
    requestId: 'q-1',
    questions: [],
  } as never);
  hub.broadcast({
    type: 'approval_request',
    runId: 'run-hidden-resume',
    requestId: 'a-1',
    kind: 'plan',
    detail: 'plan',
  } as never);
  hub.broadcast({ type: 'session_attention', sessionId: 'hidden-session', key: 'k', kind: 'done' } as never);
  hub.broadcast({ type: 'turn_end', runId: 'run-hidden-resume', sessionId: 'hidden-session' });
  hub.broadcast({ type: 'run_status', runId: 'run-hidden-resume', status: 'ended' } as never);
  hub.broadcast({ type: 'error', runId: 'run-hidden-resume', code: 'x', message: 'boom' } as never);
  hub.broadcast({ type: 'session_deleted', sessionId: 'hidden-session' } as never);
  const delivered = hidden.sent.map((message) => message.type);
  for (const type of [
    'permission_request',
    'question_request',
    'approval_request',
    'session_attention',
    'turn_end',
    'run_status',
    'error',
    'session_deleted',
  ]) {
    assert.ok(delivered.includes(type), `hidden decisions/lifecycle frames must not be dropped: ${type}`);
  }

  await hidden.deliver({
    type: 'client_state',
    visible: true,
    sessionId: 'hidden-session',
    focused: true,
    viewingOnly: true,
    capabilities: ['resync', 'frame_chunks', 'session_tail', 'view_subscription'],
  });
  const snapshots = hidden.sent.filter((message) => message.type === 'run_snapshot');
  assert.equal(snapshots.length, 1, 'becoming visible catches the live run up from a snapshot');
});
