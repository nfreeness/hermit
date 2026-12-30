import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

/**
 * WebSocket identity, control actions and rejections over a real socket with
 * a real ticket handshake. The hub receives an injected file logger, so each
 * assertion reads the structured lines exactly as diagnostics queries see
 * them.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-logging-'));
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-logging-cwd-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');
process.env.HERMIT_TOKEN = 'hub-logging-owner-token';

const { Hub } = await import('./hub.js');
const { RunManager } = await import('../agent/run-manager.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { registerHarness } = await import('../agent/registry.js');
const { startTurnClock } = await import('../agent/turn-clock.js');
const { Logger } = await import('../logging/logger.js');
const { addDevice, LEGACY_DEVICE_ID } = await import('../state/devices.js');
const { issueWsTicket } = await import('../state/ws-tickets.js');
const { attachIdentity, checkUpgrade } = await import('../http/auth.js');

registerHarness({
  backend: 'claude-code',
  features: [],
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

const paired = await addDevice('hub logging test');
assert.ok(paired);
const deviceId = paired.device.id;

test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(workDir, { recursive: true, force: true });
});

type Line = {
  msg: string;
  level: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
};

interface TestClient {
  ws: WebSocket;
  messages: Record<string, unknown>[];
  cursor: number;
  waitFor: (
    predicate: (message: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  send: (message: unknown) => void;
  close: () => Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let logCounter = 0;

interface HubContext {
  hub: InstanceType<typeof Hub>;
  port: number;
  logFile: string;
  lines: () => Line[];
  waitForLine: (predicate: (line: Line) => boolean, timeoutMs?: number) => Promise<Line>;
  waitForLines: (predicate: (lines: Line[]) => boolean, timeoutMs?: number) => Promise<Line[]>;
  connect: (client?: { clientId?: string; app?: string; appVersion?: string }, legacy?: boolean) => Promise<TestClient>;
  closeHub: () => void;
}

async function withHub(fn: (ctx: HubContext) => Promise<void>): Promise<void> {
  logCounter += 1;
  const logFile = path.join(stateDir, `hub-logging-${logCounter}.jsonl`);
  const log = new Logger({ file: logFile, level: 'debug', scope: 'ws', console: false });
  const promptStore = new PromptStore();

  // A real manager carries the abort path, so `run_abort` comes from the
  // production logger; the rest of the hub surface answers through a small
  // wrapper with deterministic outcomes.
  const realManager = new RunManager(
    { broadcast: () => {}, notifySessionsChanged: () => {}, onSessionChanged: () => {} } as never,
    (() => {
      throw new Error('this test does not run a harness');
    }) as never,
    promptStore,
    undefined,
    { log },
  );
  const interrupted: string[] = [];
  const runEntry = {
    handle: {
      runId: 'run-live',
      sessionId: 'session-live',
      abort: () => interrupted.push('abort'),
      interrupt: () => interrupted.push('interrupt'),
      steer: () => 'new-turn',
      tasks: {
        snapshot: () => [],
        refresh: async () => [],
        output: async () => null,
        runningCount: () => 0,
        liveCount: () => 0,
        stop: async () => 'gone' as const,
      },
    },
    runId: 'run-live',
    sessionId: 'session-live',
    backend: 'claude-code',
    cwd: workDir,
    startedAt: new Date().toISOString(),
    deviceId: deviceId,
    turnUuid: 'turn-live',
    clock: startTurnClock(Date.now()),
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  (realManager as unknown as { runs: Map<string, unknown> }).runs.set('run-live', runEntry);
  (realManager as unknown as { runBySession: Map<string, string> }).runBySession.set('session-live', 'run-live');

  const runManager = {
    pendingGoalSessionIds: () => [],
    snapshots: () => [],
    pendingApprovals: () => [],
    pendingQuestions: () => [],
    allQueues: () => [],
    sessionCwd: () => null,
    sessionBackend: () => null,
    runBackend: () => null,
    sessionForRun: () => null,
    isRunning: () => false,
    isRelocating: () => false,
    cancelRunResync: () => {},
    liveSnapshots: () => [],
    abort: (runId: string, options: unknown) => realManager.abort(runId, options as never),
    start: (input: { runId: string; sessionId: string | null }) => {
      if (input.sessionId === 'busy-session') {
        return { ok: false, error: '这个会话正在运行，先停止或等它结束', code: 'session_busy' };
      }
      return { ok: true, runId: input.runId };
    },
    interject: () => ({ ok: false, error: '这个会话正在运行，先停止或等它结束', code: 'session_busy' }),
    queueSendNow: async () => ({ ok: true }),
    setSessionMode: async (sessionId: string) =>
      sessionId === 'session-ok' ? { ok: true } : { ok: false, error: '会话不存在', code: 'session_missing' },
    setPermissionMode: async () => ({ ok: true }),
    answerPermission: () => false,
    answerQuestion: () => false,
    rejectQuestion: () => false,
    answerApproval: async () => ({ ok: false, error: '这个确认请求已失效', code: 'approval_expired' }),
    abortDevice: () => 0,
    dropQueuedByDevice: () => 0,
  };

  const transcript = {
    listedSummary: (id: string) => (id === 'busy-session' ? { projectPath: workDir } : null),
    listSessions: () => [],
    getSession: () => null,
    knownProjectPaths: () => new Set([workDir]),
  };

  const hub = new Hub(runManager as never, transcript as never, promptStore, undefined, undefined, { log });
  const server: Server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    void checkUpgrade(req).then((access) => {
      if (socket.destroyed) return;
      if (!access.ok) {
        socket.write(`HTTP/1.1 ${access.status} ${access.reason ?? 'Unauthorized'}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      attachIdentity(req, access.identity);
      hub.handleUpgrade(req, socket, head);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const sockets = new Set<WebSocket>();
  const lines = (): Line[] => {
    if (!fs.existsSync(logFile)) return [];
    return fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Line);
  };
  const waitForLines = async (predicate: (lines: Line[]) => boolean, timeoutMs = 4000): Promise<Line[]> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = lines();
      if (predicate(current)) return current;
      await delay(15);
    }
    throw new Error(`timed out waiting for log lines; got ${JSON.stringify(lines().slice(-8))}`);
  };
  const waitForLine = async (predicate: (line: Line) => boolean, timeoutMs = 4000): Promise<Line> => {
    const found = await waitForLines((current) => current.some(predicate), timeoutMs);
    return found.filter(predicate).at(-1)!;
  };

  const connect = async (
    client?: { clientId?: string; app?: string; appVersion?: string },
    legacy = false,
  ): Promise<TestClient> => {
    const ticket = issueWsTicket({
      deviceId: legacy ? LEGACY_DEVICE_ID : deviceId,
      legacy,
      ...(client ? { client: client as never } : {}),
    });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticket)}`);
    sockets.add(ws);
    const messages: Record<string, unknown>[] = [];
    const testClient: TestClient = {
      ws,
      messages,
      cursor: 0,
      waitFor: async (predicate, timeoutMs = 4000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          for (let index = testClient.cursor; index < messages.length; index += 1) {
            const message = messages[index]!;
            if (predicate(message)) {
              testClient.cursor = index + 1;
              return message;
            }
          }
          await delay(10);
        }
        throw new Error(`timed out waiting for message; got ${JSON.stringify(messages.slice(-5))}`);
      },
      send: (message) => ws.send(JSON.stringify(message)),
      close: () =>
        new Promise((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) {
            resolve();
            return;
          }
          ws.once('close', () => resolve());
          ws.close();
        }),
    };
    ws.on('message', (raw) => {
      try {
        messages.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    });
    ws.on('error', () => {});
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (error) => reject(error));
    });
    return testClient;
  };

  let hubClosed = false;
  const closeHub = () => {
    if (hubClosed) return;
    hubClosed = true;
    hub.close();
  };

  try {
    await fn({ hub, port, logFile, lines, waitForLine, waitForLines, connect, closeHub });
  } finally {
    for (const ws of sockets) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    closeHub();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('ws_connected, hello and ws_action share the ticket client identity', { timeout: 15_000 }, async () => {
  await withHub(async ({ connect, waitForLine, lines }) => {
    const client = await connect({ clientId: 'tab-identity', app: 'desktop', appVersion: '1.2.3' });
    const hello = await client.waitFor((message) => message.type === 'hello');
    assert.equal(typeof hello.connectionId, 'string');
    const connectionId = hello.connectionId as string;

    const connected = await waitForLine((line) => line.msg === 'ws_connected');
    assert.equal(connected.level, 'info');
    assert.equal(connected.bindings.connectionId, connectionId);
    assert.equal(connected.bindings.deviceId, deviceId);
    assert.equal(connected.bindings.clientId, 'tab-identity');
    assert.equal(connected.bindings.app, 'desktop');
    assert.equal(connected.bindings.appVersion, '1.2.3');
    assert.equal(connected.bindings.module, 'ws');
    assert.deepEqual(connected.data, {
      kind: 'chat',
      local: true,
      address: '127.0.0.1',
      userAgent: connected.data?.userAgent,
    });

    client.send({ type: 'set_permission_mode', runId: 'run-live', permissionMode: 'plan' });
    const action = await waitForLine((line) => line.msg === 'ws_action');
    assert.equal(action.level, 'info');
    assert.equal(action.data?.action, 'set_permission_mode');
    assert.equal(action.data?.runId, 'run-live');
    assert.equal(action.data?.permissionMode, 'plan');
    assert.equal(action.bindings.runId, 'run-live');
    assert.equal(action.bindings.connectionId, connectionId);
    assert.equal(action.bindings.clientId, 'tab-identity');

    client.send({ type: 'set_session_mode', sessionId: 'session-ok', permissionMode: 'default' });
    const sessionAction = await waitForLine(
      (line) => line.msg === 'ws_action' && line.data?.action === 'set_session_mode',
    );
    assert.equal(sessionAction.data?.sessionId, 'session-ok');
    assert.equal(sessionAction.data?.permissionMode, 'default');
    assert.equal(sessionAction.bindings.sessionId, 'session-ok');
    assert.equal(lines().filter((line) => line.msg === 'ws_action').length >= 2, true);

    await client.close();
  });
});

test('abort logs ws_action and the manager logs run_abort with the actor', { timeout: 15_000 }, async () => {
  await withHub(async ({ connect, waitForLine, lines }) => {
    const client = await connect({ clientId: 'tab-abort', app: 'web' });
    const hello = await client.waitFor((message) => message.type === 'hello');
    const connectionId = hello.connectionId as string;

    client.send({ type: 'abort', runId: 'run-live', hard: false });
    const action = await waitForLine((line) => line.msg === 'ws_action' && line.data?.action === 'abort');
    assert.equal(action.data?.runId, 'run-live');
    assert.equal(action.data?.hard, false);
    assert.equal(action.bindings.connectionId, connectionId);
    assert.equal(action.bindings.clientId, 'tab-abort');
    assert.equal(action.bindings.runId, 'run-live');

    const abortLine = await waitForLine((line) => line.msg === 'run_abort');
    assert.equal(abortLine.level, 'warn');
    assert.equal(abortLine.data?.reason, 'client');
    assert.equal(abortLine.data?.hard, false);
    assert.deepEqual(abortLine.data?.actor, {
      connectionId,
      deviceId,
      clientId: 'tab-abort',
      app: 'web',
    });
    assert.equal(abortLine.bindings.connectionId, connectionId);
    assert.equal(abortLine.bindings.clientId, 'tab-abort');
    assert.equal(abortLine.bindings.runId, 'run-live');
    assert.equal(abortLine.bindings.module, 'run');

    client.send({ type: 'abort', runId: 'run-missing', hard: true });
    const error = await client.waitFor((message) => message.type === 'error');
    assert.equal(error.code, 'run_not_active');
    const rejected = await waitForLine((line) => line.msg === 'ws_rejected' && line.data?.action === 'abort');
    assert.equal(rejected.level, 'warn');
    assert.equal(rejected.data?.code, 'run_not_active');
    assert.equal(rejected.bindings.runId, 'run-missing');
    assert.equal(rejected.bindings.connectionId, connectionId);
    assert.equal(rejected.bindings.clientId, 'tab-abort');
    assert.equal(lines().filter((line) => line.msg === 'run_abort').length, 1);
    await client.close();
  });
});

test('run and interject rejections from the manager log ws_rejected with identity', { timeout: 15_000 }, async () => {
  await withHub(async ({ connect, waitForLine }) => {
    const client = await connect({ clientId: 'tab-busy', app: 'web' });
    await client.waitFor((message) => message.type === 'hello');

    client.send({
      type: 'run',
      runId: 'run-busy',
      sessionId: 'busy-session',
      cwd: workDir,
      text: 'secret-run-text',
      permissionMode: 'default',
      images: [],
    });
    const runError = await client.waitFor((message) => message.type === 'error');
    assert.equal(runError.code, 'session_busy');
    const runRejected = await waitForLine((line) => line.msg === 'ws_rejected' && line.data?.action === 'run');
    assert.equal(runRejected.data?.code, 'session_busy');
    assert.equal(runRejected.bindings.runId, 'run-busy');
    assert.equal(runRejected.bindings.sessionId, 'busy-session');
    assert.equal(runRejected.bindings.clientId, 'tab-busy');
    assert.equal(runRejected.bindings.deviceId, deviceId);

    client.send({
      type: 'interject',
      clientId: 'item-busy',
      sessionId: 'busy-session',
      cwd: workDir,
      text: 'secret-interject-text',
      images: [],
      permissionMode: 'default',
      mode: 'now',
    });
    const ack = await client.waitFor((message) => message.type === 'queue_ack');
    assert.equal(ack.code, 'session_busy');
    const interjectRejected = await waitForLine(
      (line) => line.msg === 'ws_rejected' && line.data?.action === 'interject',
    );
    assert.equal(interjectRejected.data?.code, 'session_busy');
    assert.equal(interjectRejected.data?.itemId, 'item-busy');
    assert.equal(interjectRejected.data?.sessionId, 'busy-session');
    assert.equal(interjectRejected.bindings.sessionId, 'busy-session');
    assert.equal(interjectRejected.bindings.clientId, 'tab-busy');
    await client.close();
  });
});

test('session_missing writes exactly one ws_rejected per request', { timeout: 15_000 }, async () => {
  await withHub(async ({ hub, connect, waitForLine, waitForLines, lines }) => {
    const client = await connect({ clientId: 'tab-missing', app: 'web' });
    await client.waitFor((message) => message.type === 'hello');

    const expectSingle = async (
      action: string,
      trigger: () => Promise<void>,
      expected: { sessionId?: string; runId?: string; requestId?: string },
    ) => {
      await trigger();
      const rejected = await waitForLine(
        (line) => line.msg === 'ws_rejected' && line.data?.action === action && line.data?.code === 'session_missing',
      );
      assert.equal(rejected.level, 'warn');
      if (expected.sessionId) {
        assert.equal(rejected.bindings.sessionId, expected.sessionId);
        assert.equal(rejected.data?.sessionId, expected.sessionId);
      }
      if (expected.runId) {
        assert.equal(rejected.bindings.runId, expected.runId);
        assert.equal(rejected.data?.runId, expected.runId);
      }
      if (expected.requestId) {
        assert.equal(rejected.bindings.requestId, expected.requestId);
        assert.equal(rejected.data?.requestId, expected.requestId);
      }
      const matching = lines().filter(
        (line) => line.msg === 'ws_rejected' && line.data?.action === action && line.data?.code === 'session_missing',
      );
      assert.equal(matching.length, 1, `${action} must log session_missing once`);
    };

    await expectSingle(
      'run',
      async () => {
        client.send({
          type: 'run',
          runId: 'run-ghost',
          sessionId: 'ghost',
          cwd: workDir,
          text: 'secret-ghost-run',
          permissionMode: 'default',
          images: [],
        });
        const error = await client.waitFor((message) => message.type === 'error' && message.code === 'session_missing');
        assert.equal(error.runId, 'run-ghost');
      },
      { sessionId: 'ghost', runId: 'run-ghost' },
    );

    await expectSingle(
      'interject',
      async () => {
        client.send({
          type: 'interject',
          clientId: 'item-ghost',
          sessionId: 'ghost',
          cwd: workDir,
          text: 'secret-ghost-interject',
          images: [],
          permissionMode: 'default',
          mode: 'queue',
        });
        const ack = await client.waitFor(
          (message) => message.type === 'queue_ack' && message.code === 'session_missing',
        );
        assert.equal(ack.clientId, 'item-ghost');
      },
      { sessionId: 'ghost' },
    );

    await expectSingle(
      'side_question',
      async () => {
        client.send({
          type: 'side_question',
          requestId: 'side-ghost',
          sessionId: 'ghost',
          cwd: workDir,
          text: 'secret-side-question',
        });
        const error = await client.waitFor((message) => message.type === 'error' && message.code === 'session_missing');
        assert.equal(error.requestId, 'side-ghost');
      },
      { sessionId: 'ghost', requestId: 'side-ghost' },
    );

    await expectSingle(
      'set_session_mode',
      async () => {
        client.send({ type: 'set_session_mode', sessionId: 'ghost-mode', permissionMode: 'default' });
        const error = await client.waitFor((message) => message.type === 'error' && message.code === 'session_missing');
        assert.equal(error.sessionId, 'ghost-mode');
      },
      { sessionId: 'ghost-mode' },
    );

    // The wire parser rejects an empty id before the hub, but the hub's own
    // missing-session branch is still a single log point with no sessionId.
    const beforeMissingMode = lines().filter(
      (line) =>
        line.msg === 'ws_rejected' &&
        line.data?.action === 'set_session_mode' &&
        line.data?.code === 'session_missing' &&
        line.bindings.sessionId === undefined,
    ).length;
    const direct = hub as unknown as {
      onMessage: (ws: unknown, message: unknown) => Promise<void>;
      clients: Map<unknown, unknown>;
    };
    const serverWs = [...direct.clients.keys()].at(-1);
    assert.ok(serverWs);
    await direct.onMessage(serverWs, { type: 'set_session_mode', permissionMode: 'default' });
    await direct.onMessage(serverWs, { type: 'set_session_mode', sessionId: '', permissionMode: 'default' });
    await waitForLines(
      (current) =>
        current.filter(
          (line) =>
            line.msg === 'ws_rejected' &&
            line.data?.action === 'set_session_mode' &&
            line.data?.code === 'session_missing' &&
            line.bindings.sessionId === undefined,
        ).length ===
        beforeMissingMode + 2,
    );
    const missingModeLines = lines().filter(
      (line) =>
        line.msg === 'ws_rejected' &&
        line.data?.action === 'set_session_mode' &&
        line.data?.code === 'session_missing' &&
        line.bindings.sessionId === undefined,
    );
    assert.equal(missingModeLines.length, beforeMissingMode + 2);
    for (const line of missingModeLines.slice(-2)) {
      assert.equal(line.data?.sessionId, undefined);
      assert.equal(line.bindings.sessionId, undefined);
    }

    // Answers never reach the log file, even on a rejected submission.
    client.send({
      type: 'question_answer',
      requestId: 'question-expired',
      answers: { question: 'secret-answer-value' },
      annotations: { question: { preview: 'secret-preview-value' } },
    });
    const expired = await waitForLine((line) => line.msg === 'ws_rejected' && line.data?.action === 'question_answer');
    assert.equal(expired.data?.code, 'question_expired');
    assert.equal(expired.bindings.requestId, 'question-expired');
    assert.equal(expired.data?.requestId, 'question-expired');
  });
});

test('sensitive text and answers never reach the log file', { timeout: 15_000 }, async () => {
  await withHub(async ({ connect, waitForLine, logFile }) => {
    const client = await connect({ clientId: 'tab-secret', app: 'web' });
    await client.waitFor((message) => message.type === 'hello');
    const secrets = [
      'secret-run-text',
      'secret-interject-text',
      'secret-side-question',
      'secret-answer-value',
      'secret-preview-value',
    ];
    client.send({
      type: 'run',
      runId: 'run-secret',
      sessionId: 'ghost',
      cwd: workDir,
      text: secrets[0],
      permissionMode: 'default',
      images: [],
    });
    await waitForLine((line) => line.msg === 'ws_rejected' && line.data?.action === 'run');
    client.send({
      type: 'interject',
      clientId: 'item-secret',
      sessionId: 'ghost',
      cwd: workDir,
      text: secrets[1],
      images: [],
      permissionMode: 'default',
      mode: 'now',
    });
    await waitForLine((line) => line.msg === 'ws_rejected' && line.data?.action === 'interject');
    client.send({
      type: 'side_question',
      requestId: 'side-secret',
      sessionId: 'ghost',
      cwd: workDir,
      text: secrets[2],
    });
    await waitForLine((line) => line.msg === 'ws_rejected' && line.data?.action === 'side_question');
    client.send({
      type: 'question_answer',
      requestId: 'question-secret',
      answers: { question: secrets[3] },
      annotations: { question: { preview: secrets[4] } },
    });
    await waitForLine((line) => line.msg === 'ws_rejected' && line.data?.action === 'question_answer');
    const raw = fs.readFileSync(logFile, 'utf8');
    for (const secret of secrets) {
      assert.equal(raw.includes(secret), false, `${secret} must not be logged`);
    }
    await client.close();
  });
});

test('client_state logs ws_subscription only when the subscription changes; ping/pong logs nothing', {
  timeout: 15_000,
}, async () => {
  await withHub(async ({ connect, waitForLine, lines }) => {
    const client = await connect({ clientId: 'tab-state', app: 'web' });
    await client.waitFor((message) => message.type === 'hello');
    // Log writes are queued asynchronously; wait for the connection line so
    // the baseline does not race it landing on disk.
    await waitForLine((line) => line.msg === 'ws_connected');

    const count = () => lines().length;
    const beforePing = count();
    client.send({ type: 'ping', t: 123 });
    const pong = await client.waitFor((message) => message.type === 'pong');
    assert.equal(pong.t, 123);
    client.send({ type: 'pong', t: 123 });
    await delay(60);
    assert.equal(count(), beforePing, 'ping/pong write no log lines');

    client.send({
      type: 'client_state',
      visible: true,
      viewingOnly: true,
      capabilities: ['resync'],
      sessionId: 'session-a',
    });
    const first = await waitForLine((line) => line.msg === 'ws_subscription');
    assert.equal(first.level, 'debug');
    assert.deepEqual(first.data, {
      visible: true,
      viewingOnly: true,
      sessionId: 'session-a',
      previousSessionId: null,
      capabilities: ['resync'],
    });
    assert.equal(first.bindings.clientId, 'tab-state');

    // Repeating the same state must not add a line.
    client.send({
      type: 'client_state',
      visible: true,
      viewingOnly: true,
      capabilities: ['resync'],
      sessionId: 'session-a',
    });
    await delay(80);
    assert.equal(lines().filter((line) => line.msg === 'ws_subscription').length, 1);

    client.send({
      type: 'client_state',
      visible: false,
      viewingOnly: true,
      capabilities: ['resync'],
      sessionId: 'session-a',
    });
    await waitForLine((line) => line.msg === 'ws_subscription' && line.data?.visible === false);
    const subscriptions = lines().filter((line) => line.msg === 'ws_subscription');
    assert.equal(subscriptions.length, 2);
    assert.equal(subscriptions[1]?.data?.previousSessionId, 'session-a');
    await client.close();
  });
});

test('high-frequency reconnects write at most three lifecycle lines and keep action identity', {
  timeout: 30_000,
}, async () => {
  await withHub(async ({ connect, waitForLine, lines, hub }) => {
    const connectionIds: string[] = [];
    for (let index = 0; index < 100; index += 1) {
      const client = await connect({ clientId: 'tab-flap', app: 'web' });
      const hello = await client.waitFor((message) => message.type === 'hello');
      connectionIds.push(hello.connectionId as string);
      await client.close();
      const deadline = Date.now() + 2000;
      while ((hub as unknown as { clients: Map<unknown, unknown> }).clients.size > 0 && Date.now() < deadline) {
        await delay(5);
      }
    }

    const lifecycle = await waitForLine((line) => line.msg === 'ws_connection_flutter');
    void lifecycle;
    await delay(80);
    const current = lines();
    const connected = current.filter((line) => line.msg === 'ws_connected');
    const closed = current.filter((line) => line.msg === 'ws_closed');
    const flutter = current.filter((line) => line.msg === 'ws_connection_flutter');
    assert.equal(connected.length, 1);
    assert.equal(closed.length, 1);
    assert.equal(flutter.length, 1);
    assert.equal(connected[0]?.bindings.connectionId, connectionIds[0]);
    assert.equal(connected[0]?.bindings.clientId, 'tab-flap');
    assert.equal(closed[0]?.bindings.connectionId, connectionIds[0]);
    assert.equal(flutter[0]?.level, 'warn');
    assert.equal(flutter[0]?.data?.kind, 'chat');
    assert.equal(flutter[0]?.data?.windowMs, 60_000);
    assert.deepEqual(flutter[0]?.data?.suppressed, { connected: 2, closed: 1 });
    assert.equal(flutter[0]?.data?.totalSuppressed, 3);
    assert.equal(flutter[0]?.data?.lastEvent, 'connected');
    assert.equal(flutter[0]?.data?.lastConnectionId, connectionIds[2]);
    assert.equal(flutter[0]?.data?.lastClientId, 'tab-flap');
    assert.equal(flutter[0]?.bindings.connectionId, connectionIds[2]);

    // After the throttle saturated, an explicit rejection still carries the
    // complete identity of the connection that sent it.
    const client = await connect({ clientId: 'tab-flap', app: 'web' });
    const hello = await client.waitFor((message) => message.type === 'hello');
    client.send({ type: 'abort', runId: 'run-absent' });
    await client.waitFor((message) => message.type === 'error');
    const rejected = await waitForLine((line) => line.msg === 'ws_rejected' && line.data?.action === 'abort');
    assert.equal(rejected.bindings.connectionId, hello.connectionId);
    assert.equal(rejected.bindings.clientId, 'tab-flap');
    assert.equal(rejected.bindings.deviceId, deviceId);
    assert.equal(lines().filter((line) => line.msg === 'ws_connected').length, 1);
    await client.close();
  });
});

test('close reasons are recorded for client, timeout, revoked and shutdown', { timeout: 20_000 }, async () => {
  await withHub(async ({ connect, waitForLine, hub, closeHub }) => {
    // Each connection uses its own throttle bucket (legacy tickets key by
    // clientId, the paired-device one by device id) so every lifecycle line
    // is written.
    const client = await connect({ clientId: 'tab-close', app: 'web' }, true);
    const hello = await client.waitFor((message) => message.type === 'hello');
    await client.close();
    const closed = await waitForLine((line) => line.msg === 'ws_closed');
    assert.equal(closed.data?.reason, 'client');
    assert.equal(closed.bindings.connectionId, hello.connectionId);
    assert.equal(typeof closed.data?.durationMs, 'number');
    assert.equal(closed.data?.closeCode, undefined);

    const timed = await connect({ clientId: 'tab-timeout', app: 'web' }, true);
    const timedHello = await timed.waitFor((message) => message.type === 'hello');
    const state = [
      ...(hub as unknown as { clients: Map<unknown, { record: { id: string }; lastSeen: number }> }).clients.values(),
    ].find((entry) => entry.record.id === timedHello.connectionId);
    assert.ok(state);
    state.lastSeen = Date.now() - 120_000;
    (hub as unknown as { tick: () => void }).tick();
    const timedOut = await waitForLine(
      (line) => line.msg === 'ws_closed' && line.bindings.connectionId === timedHello.connectionId,
    );
    assert.equal(timedOut.data?.reason, 'timeout');

    const revoked = await connect({ clientId: 'tab-revoked', app: 'web' });
    const revokedHello = await revoked.waitFor((message) => message.type === 'hello');
    hub.disconnectDevice(deviceId, 4002, 'device revoked');
    const revokedLine = await waitForLine(
      (line) => line.msg === 'ws_closed' && line.bindings.connectionId === revokedHello.connectionId,
    );
    assert.equal(revokedLine.data?.reason, 'revoked');
    assert.equal(revokedLine.data?.closeCode, 4002);
    assert.equal(revokedLine.data?.closeReason, 'device revoked');

    const shutdown = await connect({ clientId: 'tab-shutdown', app: 'web' }, true);
    const shutdownHello = await shutdown.waitFor((message) => message.type === 'hello');
    closeHub();
    const shutdownLine = await waitForLine(
      (line) => line.msg === 'ws_closed' && line.bindings.connectionId === shutdownHello.connectionId,
    );
    assert.equal(shutdownLine.data?.reason, 'shutdown');
    assert.equal(shutdownLine.data?.closeCode, 1001);
    assert.equal(shutdownLine.data?.closeReason, 'server shutdown');
  });
});
