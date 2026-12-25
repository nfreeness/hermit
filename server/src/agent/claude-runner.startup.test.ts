import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import type { RunStage, ServerMsg } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-claude-startup-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;

type Frame = Record<string, any>;

interface LogLine {
  level: string;
  bindings: Record<string, any>;
  msg: string;
  data?: Record<string, any>;
}

const logs: LogLine[] = [];

function fakeLogger(bindings: Record<string, any> = {}, scope?: string): Record<string, any> {
  const base = { ...bindings, ...(scope ? { module: scope } : {}) };
  const push = (level: string) => (msg: string, data?: Record<string, any>) => {
    logs.push({ level, bindings: base, msg, data });
  };
  return {
    child(extra: Record<string, any> = {}, nextScope?: string) {
      return fakeLogger({ ...base, ...extra }, nextScope ?? scope);
    },
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug'),
    logLevel: push('info'),
    logAlways: push('info'),
    log(level: string, msg: string, data?: Record<string, any>) {
      logs.push({ level, bindings: base, msg, data });
    },
  };
}

mock.module('../logging/index.js', {
  namedExports: {
    createLogger: (bindings: Record<string, any>, scope?: string) => fakeLogger(bindings, scope),
  },
});

interface SpawnObserver {
  onSpawn?: (info: { pid: number; stderrTail: () => string }) => void;
  onExit?: (info: { pid: number; code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void;
}

interface Scenario {
  runId: string;
  turnUuid: string;
  sessionId: string | null;
  handle: ReturnType<typeof startClaudeRun>;
  stages: RunStage[];
  sessions: string[];
  emitted: Array<Record<string, any>>;
  turnEnds: Array<Record<string, any>>;
  turnEndWaiters: Array<(message: Record<string, any>) => void>;
  prompt: any;
  releaseCalls: number;
  promptDelivered: boolean;
  ignoreClose: boolean;
  initialFrames: Frame[];
  queryError?: Error;
  mcpHandler: (call: number) => Promise<Array<{ status?: string }>>;
  mcpCalls: number;
  spawnObserver?: SpawnObserver;
  spawned: boolean;
  spawnAborted: boolean;
  abortSignal?: AbortSignal;
  streamCloseCalls: number;
  pushFrame(frame: Frame): void;
  endStream(): void;
  failStream(error: Error): void;
  triggerExit(code?: number, signal?: NodeJS.Signals | null, stderrTail?: string): void;
  waitForTurnEnd(timeoutMs?: number): Promise<Record<string, any>>;
  waitForStage(stage: RunStage, timeoutMs?: number): Promise<void>;
  waitFor(predicate: () => boolean, label: string, timeoutMs?: number): Promise<void>;
  cleanup(): void;
}

interface LaunchInput {
  runId?: string;
  turnUuid?: string;
  sessionId?: string | null;
  text?: string;
  initialFrames?: Frame[];
  ignoreClose?: boolean;
  queryError?: Error;
  mcpHandler?: (call: number) => Promise<Array<{ status?: string }>>;
  startupTimeoutMs?: number;
  mcpStatusTimeoutMs?: number;
  mcpTotalTimeoutMs?: number;
}

let runCounter = 0;
let launching: Scenario | null = null;
/** Set by the fake spawner so the test can simulate process exit. */
let launchingObserver: SpawnObserver | null = null;

mock.module('../process/claude-spawn.js', {
  namedExports: {
    createClaudeSpawner: (_meta: unknown, observer: SpawnObserver) => {
      launchingObserver = observer;
      return (spawnOptions: { signal?: AbortSignal }) => {
        const sc = launching;
        if (!sc) throw new Error('no launching scenario');
        sc.spawned = true;
        const onAbort = () => {
          sc.spawnAborted = true;
        };
        if (spawnOptions.signal?.aborted) onAbort();
        else spawnOptions.signal?.addEventListener('abort', onAbort, { once: true });
        return { fakeProcess: true } as never;
      };
    },
  },
});

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: (args: { prompt: any; options: Record<string, any> }) => {
      const sc = launching;
      if (!sc) throw new Error('no launching scenario');
      if (sc.queryError) throw sc.queryError;
      sc.prompt = args.prompt;
      sc.abortSignal = args.options.abortController.signal;

      // The SDK invokes the injected spawner when it opens the transport.
      args.options.spawnClaudeCodeProcess({
        command: 'fake-claude',
        args: [],
        cwd: args.options.cwd,
        env: {},
        signal: args.options.abortController.signal,
      });

      // Observe whether the held first prompt is ever handed over.
      const originalRelease = args.prompt.release.bind(args.prompt);
      args.prompt.release = () => {
        if (!args.prompt.closed) sc.releaseCalls += 1;
        originalRelease();
      };
      const iterator = args.prompt[Symbol.asyncIterator]();
      void iterator.next().then((result: { done?: boolean }) => {
        if (!result.done) sc.promptDelivered = true;
      });

      return createFakeStream(sc);
    },
  },
});

const { startClaudeRun, CLAUDE_STARTUP_TIMEOUT_MS, CLAUDE_MCP_TOTAL_TIMEOUT_MS, CLAUDE_MCP_STATUS_TIMEOUT_MS } =
  await import('./claude-runner.js');

function createFakeStream(sc: Scenario): Record<string, any> {
  const queue = [...sc.initialFrames];
  let ended = false;
  let pendingError: Error | null = null;
  let wake: (() => void) | null = null;
  const wakeUp = () => {
    const current = wake;
    wake = null;
    current?.();
  };
  const terminate = (error?: Error) => {
    if (ended) return;
    pendingError = error ?? null;
    ended = true;
    wakeUp();
  };
  sc.pushFrame = (frame) => {
    if (ended) return;
    queue.push(frame);
    wakeUp();
  };
  sc.endStream = () => terminate();
  sc.failStream = (error) => terminate(error);
  sc.cleanup = () => terminate();
  const iterator = {
    async next() {
      for (;;) {
        if (ended) {
          if (pendingError) {
            const error = pendingError;
            pendingError = null;
            throw error;
          }
          return { value: undefined, done: true };
        }
        if (queue.length > 0) return { value: queue.shift(), done: false };
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
    async return() {
      terminate();
      return { value: undefined, done: true };
    },
  };
  return {
    [Symbol.asyncIterator]: () => iterator,
    return: () => iterator.return(),
    close() {
      sc.streamCloseCalls += 1;
      if (!sc.ignoreClose) terminate();
    },
    interrupt: async () => {},
    stopTask: async () => true,
    setPermissionMode: async () => {},
    setModel: async () => {},
    applyFlagSettings: async () => {},
    getContextUsage: async () => ({}),
    mcpServerStatus: () => {
      sc.mcpCalls += 1;
      return sc.mcpHandler(sc.mcpCalls);
    },
    initializationResult: async () => ({ models: [], commands: [], agents: [] }),
    reinitialize: async () => null,
  };
}

function launch(input: LaunchInput = {}): Scenario {
  const runId = input.runId ?? `run-startup-${++runCounter}`;
  const turnUuid = input.turnUuid ?? `turn-${runId}`;
  const sc: Scenario = {
    runId,
    turnUuid,
    sessionId: input.sessionId ?? null,
    handle: undefined as never,
    stages: [],
    sessions: [],
    emitted: [],
    turnEnds: [],
    turnEndWaiters: [],
    prompt: undefined,
    releaseCalls: 0,
    promptDelivered: false,
    ignoreClose: input.ignoreClose ?? false,
    initialFrames: input.initialFrames ?? [],
    queryError: input.queryError,
    mcpHandler: input.mcpHandler ?? (async () => []),
    mcpCalls: 0,
    spawnObserver: undefined,
    spawned: false,
    spawnAborted: false,
    abortSignal: undefined,
    streamCloseCalls: 0,
    pushFrame: () => {},
    endStream: () => {},
    failStream: () => {},
    triggerExit(code = 1, signal = null, stderrTail = '') {
      this.spawnObserver?.onExit?.({ pid: 4242, code, signal, stderrTail });
    },
    waitForTurnEnd(timeoutMs = 2000) {
      if (this.turnEnds.length > 0) return Promise.resolve(this.turnEnds[0]!);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`turn_end timeout (stages=${this.stages.join(',')})`)),
          timeoutMs,
        );
        this.turnEndWaiters.push((message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    },
    async waitForStage(stage, timeoutMs = 2000) {
      await this.waitFor(() => this.stages.includes(stage), `stage ${stage}`, timeoutMs);
    },
    async waitFor(predicate, label, timeoutMs = 2000) {
      const started = Date.now();
      while (!predicate()) {
        if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    cleanup() {},
  };
  launching = sc;
  launchingObserver = null;
  try {
    sc.handle = startClaudeRun({
      runId,
      sessionId: sc.sessionId,
      backend: 'claude-code',
      cwd: process.cwd(),
      text: input.text ?? 'SECRET_PROMPT_BODY',
      prompt: { kind: 'none' },
      turnUuid,
      permissionMode: 'default',
      images: [],
      ...(input.startupTimeoutMs !== undefined ? { startupTimeoutMs: input.startupTimeoutMs } : {}),
      ...(input.mcpStatusTimeoutMs !== undefined ? { mcpStatusTimeoutMs: input.mcpStatusTimeoutMs } : {}),
      ...(input.mcpTotalTimeoutMs !== undefined ? { mcpTotalTimeoutMs: input.mcpTotalTimeoutMs } : {}),
      emit: (message: ServerMsg) => {
        const record = message as unknown as Record<string, any>;
        sc.emitted.push(record);
        if (message.type === 'turn_end') {
          sc.turnEnds.push(record);
          for (const waiter of sc.turnEndWaiters.splice(0)) waiter(record);
        }
      },
      onSession: (sessionId: string) => sc.sessions.push(sessionId),
      onStage: (stage) => sc.stages.push(stage),
      onCapabilities: () => {},
      onContext: () => {},
      onGoal: () => {},
    });
    sc.spawnObserver = launchingObserver ?? undefined;
  } finally {
    launching = null;
    launchingObserver = null;
  }
  return sc;
}

function initFrame(sessionId = 'sess-init'): Frame {
  return { type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd() };
}

function successResult(turnUuid: string): Frame {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    user_message_uuid: turnUuid,
    user_message_uuids: [turnUuid],
  };
}

const neverMcp = () => new Promise<Array<{ status?: string }>>(() => {});

function logsFor(sc: Scenario, msg?: string): LogLine[] {
  return logs.filter((line) => line.bindings.runId === sc.runId && (msg === undefined || line.msg === msg));
}

async function settle(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// 1. The deadline covers spawn -> preparing/MCP wait -> release. Before init
// arrives the run is already preparing, so timeout reports prepare_timeout.
test('startup timeout before init reports prepare_timeout and ignores a late init', async () => {
  const sc = launch({
    sessionId: 'sess-prepare-timeout',
    startupTimeoutMs: 40,
    mcpStatusTimeoutMs: 5000,
    mcpTotalTimeoutMs: 5000,
    mcpHandler: neverMcp,
    text: 'SECRET_PROMPT_BODY',
  });
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'runtime_start_timeout');
  assert.equal(end.detail, 'prepare_timeout');
  assert.equal(typeof end.error, 'string');
  assert.ok((end.error as string).length > 0);
  assert.equal(end.aborted, undefined);
  assert.ok(!(end.error as string).includes('prepare_timeout'), 'detail must not become user text');
  assert.ok(!(end.error as string).includes('init_timeout'), 'detail must not become user text');
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  assert.equal(sc.spawned, true);
  assert.equal(sc.spawnAborted, true);
  assert.ok(sc.streamCloseCalls >= 1);
  assert.equal(sc.abortSignal?.aborted, true);

  await settle(30);
  assert.equal(sc.turnEnds.length, 1);

  const timeoutLogs = logsFor(sc, 'startup_timeout');
  assert.equal(timeoutLogs.length, 1);
  const timeoutLog = timeoutLogs[0]!;
  assert.equal(timeoutLog.bindings.sessionId, 'sess-prepare-timeout');
  assert.equal(timeoutLog.bindings.backend, 'claude-code');
  assert.equal(timeoutLog.data?.stage, 'preparing');
  assert.equal(timeoutLog.data?.reason, 'prepare_timeout');
  assert.equal(typeof timeoutLog.data?.elapsedMs, 'number');
  assert.ok('exit' in (timeoutLog.data ?? {}));

  const turnEndLogs = logsFor(sc, 'turn_end');
  assert.equal(turnEndLogs.length, 1);
  assert.equal(turnEndLogs[0]!.data?.errorCode, 'runtime_start_timeout');
  assert.ok(!JSON.stringify(logs).includes('SECRET_PROMPT_BODY'), 'logs must not include the prompt text');

  // Real CLI init only arrives after the first prompt; one arriving after the
  // terminal must not register a session or change state.
  const emittedBefore = sc.emitted.length;
  sc.pushFrame(initFrame('late-init'));
  sc.pushFrame(successResult(sc.turnUuid));
  await settle(30);
  assert.equal(sc.emitted.length, emittedBefore, 'late init must not broadcast');
  assert.deepEqual(sc.sessions, []);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  assert.equal(sc.turnEnds.length, 1);
  sc.endStream();
});

// 1/2. Deadline while a single MCP status request is pending reports prepare_timeout.
test('startup timeout while MCP status is pending reports prepare_timeout without releasing', async () => {
  const sc = launch({
    sessionId: 'sess-mcp-hung',
    startupTimeoutMs: 80,
    mcpStatusTimeoutMs: 5000,
    mcpTotalTimeoutMs: 5000,
    mcpHandler: neverMcp,
  });
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'runtime_start_timeout');
  assert.equal(end.detail, 'prepare_timeout');
  assert.equal(end.aborted, undefined);
  assert.equal(typeof end.error, 'string');
  assert.ok((end.error as string).length > 0);
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  assert.equal(sc.spawnAborted, true);
  assert.equal(sc.mcpCalls, 1);
  assert.equal(logsFor(sc, 'mcp_status_timeout').length, 0);

  await settle(30);
  assert.equal(sc.turnEnds.length, 1);
  const timeoutLogs = logsFor(sc, 'startup_timeout');
  assert.equal(timeoutLogs.length, 1);
  assert.equal(timeoutLogs[0]!.data?.stage, 'preparing');
  assert.equal(timeoutLogs[0]!.data?.reason, 'prepare_timeout');
  assert.equal(logsFor(sc, 'turn_end')[0]!.data?.errorCode, 'runtime_start_timeout');
  sc.endStream();
});

// 1/5. A deadline reached while still starting (before preparing) reports init_timeout.
test('startup timeout in starting reports init_timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sc = launch({
    startupTimeoutMs: 25,
    mcpHandler: neverMcp,
  });
  // Fired before the bootstrap continuation reports preparing.
  t.mock.timers.tick(25);
  t.mock.timers.reset();
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'runtime_start_timeout');
  assert.equal(end.detail, 'init_timeout');
  assert.equal(end.aborted, undefined);
  assert.equal(typeof end.error, 'string');
  assert.ok((end.error as string).length > 0);
  assert.ok(!(end.error as string).includes('init_timeout'), 'detail must not become user text');
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting']);
  assert.equal(sc.spawnAborted, true);
  const timeoutLog = logsFor(sc, 'startup_timeout')[0];
  assert.equal(timeoutLog?.data?.stage, 'starting');
  assert.equal(timeoutLog?.data?.reason, 'init_timeout');
  await settle(20);
  assert.equal(sc.turnEnds.length, 1);
  sc.endStream();
});

// 2. Deadline is cleared when the prompt is handed over.
test('a delivered run is not killed by the startup deadline during a long turn', async () => {
  const sc = launch({
    startupTimeoutMs: 40,
    mcpHandler: async () => [],
  });
  await sc.waitForStage('running');
  assert.equal(sc.releaseCalls, 1);
  assert.equal(sc.promptDelivered, true);

  // Real handshake: init arrives only after the prompt was handed over.
  sc.pushFrame(initFrame('sess-after-prompt'));
  await settle(20);
  assert.equal(
    sc.emitted.some((message) => message.type === 'session_started'),
    true,
  );
  assert.equal(
    sc.emitted.some((message) => message.type === 'session_init'),
    true,
  );
  assert.deepEqual(sc.sessions, ['sess-after-prompt']);

  await settle(80);
  assert.equal(sc.turnEnds.length, 0);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
  assert.equal(sc.spawnAborted, false);

  sc.pushFrame(successResult(sc.turnUuid));
  const end = await sc.waitForTurnEnd();
  assert.equal(end.error, undefined);
  assert.equal(end.errorCode, undefined);
  assert.equal(sc.releaseCalls, 1);
  await settle(30);
  assert.equal(sc.turnEnds.length, 1);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
});

// 2/3. Deadline converges even when SDK stream close does not end the stream.
test('deadline ends the run without waiting for the SDK stream and ignores late frames', async () => {
  const sc = launch({
    sessionId: 'sess-ignore-close',
    startupTimeoutMs: 40,
    mcpStatusTimeoutMs: 500,
    mcpTotalTimeoutMs: 1000,
    mcpHandler: neverMcp,
    ignoreClose: true,
  });
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'runtime_start_timeout');
  assert.equal(end.detail, 'prepare_timeout');
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.equal(sc.spawnAborted, true);
  assert.ok(sc.streamCloseCalls >= 1);
  assert.equal(sc.abortSignal?.aborted, true);

  const emittedBefore = sc.emitted.length;
  const stagesBefore = [...sc.stages];
  assert.deepEqual(stagesBefore, ['starting', 'preparing']);
  sc.pushFrame(initFrame('late-session'));
  sc.pushFrame(successResult(sc.turnUuid));
  await settle(30);
  assert.equal(sc.emitted.length, emittedBefore, 'late frames must not broadcast');
  assert.deepEqual(sc.sessions, []);
  assert.deepEqual(sc.stages, stagesBefore, 'late frames must not report stages');
  assert.equal(sc.turnEnds.length, 1);
  assert.equal(logsFor(sc, 'startup_timeout').length, 1);
  assert.equal(logsFor(sc, 'turn_end').length, 1);

  sc.endStream();
  await settle(20);
  assert.equal(sc.turnEnds.length, 1);
  assert.equal(sc.releaseCalls, 0);
});

// 3. A late init after a stopped terminal must not add stage, session or broadcast.
test('late init after a stopped run is ignored', async () => {
  const sc = launch({
    startupTimeoutMs: 200,
    mcpStatusTimeoutMs: 500,
    mcpTotalTimeoutMs: 1000,
    mcpHandler: neverMcp,
  });
  await sc.waitForStage('preparing');
  sc.handle.interrupt();
  const end = await sc.waitForTurnEnd();
  assert.equal(end.aborted, true);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  const emittedBefore = sc.emitted.length;
  sc.pushFrame(initFrame('late-after-stop'));
  await settle(30);
  assert.equal(sc.emitted.length, emittedBefore);
  assert.deepEqual(sc.sessions, []);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  assert.equal(sc.turnEnds.length, 1);
  sc.endStream();
});

// 4. Normal startup path still reports starting -> preparing -> running.
test('normal startup reports starting, preparing and running with one prompt release', async () => {
  let calls = 0;
  const sc = launch({
    startupTimeoutMs: 500,
    mcpHandler: async () => {
      calls += 1;
      return calls === 1 ? [{ status: 'pending' }] : [];
    },
  });
  await sc.waitForStage('running');
  assert.deepEqual(sc.stages, ['starting', 'preparing', 'running']);
  assert.equal(sc.releaseCalls, 1);
  assert.equal(sc.promptDelivered, true);
  assert.ok(sc.mcpCalls >= 2);
  assert.equal(logsFor(sc, 'mcp_status_timeout').length, 0);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);

  // Real handshake: system init arrives only after the first prompt.
  sc.pushFrame(initFrame('sess-normal'));
  await settle(20);
  assert.equal(
    sc.emitted.some((message) => message.type === 'session_started'),
    true,
  );
  assert.equal(
    sc.emitted.some((message) => message.type === 'session_init'),
    true,
  );
  assert.deepEqual(sc.sessions, ['sess-normal']);

  sc.pushFrame(successResult(sc.turnUuid));
  const end = await sc.waitForTurnEnd();
  assert.equal(end.error, undefined);
  assert.equal(sc.releaseCalls, 1);
  assert.deepEqual(sc.stages, ['starting', 'preparing', 'running']);
});

// 5/7. A hung first probe times out; the retry within the total budget
// succeeds before the prompt is handed over and logs mcp_ready.
test('a hung first MCP probe is retried within the total budget and succeeds before release', async () => {
  let lateResolve!: (value: Array<{ status?: string }>) => void;
  const firstPending = new Promise<Array<{ status?: string }>>((resolve) => {
    lateResolve = resolve;
  });
  let calls = 0;
  let releaseCallsAtSecond: number | null = null;
  const sc = launch({
    sessionId: 'sess-mcp-retry',
    startupTimeoutMs: 500,
    mcpStatusTimeoutMs: 30,
    mcpTotalTimeoutMs: 400,
    mcpHandler: () => {
      calls += 1;
      if (calls === 1) return firstPending;
      releaseCallsAtSecond = sc.releaseCalls;
      return Promise.resolve([]);
    },
  });
  await sc.waitForStage('running');
  assert.equal(releaseCallsAtSecond, 0, 'prompt must stay held until the retry succeeds');
  assert.equal(sc.mcpCalls, 2);
  assert.deepEqual(sc.stages, ['starting', 'preparing', 'running']);
  assert.equal(sc.releaseCalls, 1);
  assert.equal(sc.promptDelivered, true);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);

  const statusLogs = logsFor(sc, 'mcp_status_timeout');
  assert.equal(statusLogs.length, 1);
  const statusLog = statusLogs[0]!;
  assert.equal(statusLog.bindings.backend, 'claude-code');
  assert.equal(statusLog.data?.stage, 'preparing');
  assert.equal(statusLog.data?.reason, 'status_timeout');
  assert.equal(statusLog.data?.timeoutMs, 30);
  assert.equal(typeof statusLog.data?.elapsedMs, 'number');
  assert.ok('exit' in (statusLog.data ?? {}));

  const readyLogs = logsFor(sc, 'mcp_ready');
  assert.equal(readyLogs.length, 1);
  assert.equal(typeof readyLogs[0]!.data?.waitedMs, 'number');
  assert.ok(!JSON.stringify(logsFor(sc)).includes('SECRET_PROMPT_BODY'), 'MCP logs must not include prompt text');

  const emittedBefore = sc.emitted.length;
  lateResolve([{ status: 'pending' }]);
  await settle(30);
  assert.equal(sc.emitted.length, emittedBefore);
  assert.equal(sc.mcpCalls, 2);
  assert.equal(sc.releaseCalls, 1);
  assert.deepEqual(sc.stages, ['starting', 'preparing', 'running']);
  assert.equal(sc.turnEnds.length, 0);

  sc.pushFrame(successResult(sc.turnUuid));
  const end = await sc.waitForTurnEnd();
  assert.equal(end.error, undefined);
});

// 5/7. A first probe resolving past its single timeout is abandoned; the retry
// succeeds and the late value does not affect state.
test('a first MCP probe slower than its single timeout is retried and its late result is ignored', async () => {
  let calls = 0;
  const sc = launch({
    sessionId: 'sess-mcp-slow-first',
    startupTimeoutMs: 500,
    mcpStatusTimeoutMs: 30,
    mcpTotalTimeoutMs: 400,
    mcpHandler: () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Array<{ status?: string }>>((resolve) => {
          setTimeout(() => resolve([{ status: 'pending' }]), 70);
        });
      }
      return Promise.resolve([]);
    },
  });
  await sc.waitForStage('running');
  assert.equal(sc.mcpCalls, 2);
  assert.equal(sc.releaseCalls, 1);
  assert.equal(sc.promptDelivered, true);
  assert.equal(logsFor(sc, 'mcp_status_timeout').length, 1);
  assert.equal(logsFor(sc, 'mcp_ready').length, 1);
  assert.deepEqual(sc.stages, ['starting', 'preparing', 'running']);

  const emittedBefore = sc.emitted.length;
  await settle(80);
  assert.equal(sc.emitted.length, emittedBefore);
  assert.equal(sc.mcpCalls, 2);
  assert.equal(sc.releaseCalls, 1);
  assert.deepEqual(sc.stages, ['starting', 'preparing', 'running']);
  assert.equal(sc.turnEnds.length, 0);

  sc.pushFrame(successResult(sc.turnUuid));
  const end = await sc.waitForTurnEnd();
  assert.equal(end.error, undefined);
});

// 5/7. When every probe hangs, retries stop at the total budget, each timed-out
// attempt is logged, and the prompt is released at the budget.
test('when every MCP probe hangs the run releases at the total budget and logs each attempt', async () => {
  const sc = launch({
    sessionId: 'sess-mcp-all-hang',
    startupTimeoutMs: 1000,
    mcpStatusTimeoutMs: 40,
    mcpTotalTimeoutMs: 150,
    text: 'SECRET_PROMPT_BODY',
    mcpHandler: neverMcp,
  });
  const started = Date.now();
  await sc.waitForStage('running', 1000);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 120, `must keep retrying until near the total budget, took ${elapsed}ms`);
  assert.ok(elapsed < 400, `must not wait far past the total budget, took ${elapsed}ms`);
  assert.ok(sc.mcpCalls >= 2, 'must retry after a timed-out attempt');
  assert.equal(sc.releaseCalls, 1);
  assert.equal(sc.promptDelivered, true);
  assert.deepEqual(sc.stages, ['starting', 'preparing', 'running']);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);

  const statusLogs = logsFor(sc, 'mcp_status_timeout');
  assert.equal(statusLogs.length, sc.mcpCalls, 'one timeout log per timed-out attempt');
  const timeoutSum = statusLogs.reduce((sum, line) => sum + Number(line.data?.timeoutMs ?? 0), 0);
  assert.ok(timeoutSum <= 150, `attempt timeouts must stay within the total budget (sum ${timeoutSum}ms)`);
  for (const line of statusLogs) {
    assert.equal(line.data?.stage, 'preparing');
    assert.equal(line.data?.reason, 'status_timeout');
    assert.ok(Number(line.data?.timeoutMs) > 0);
    assert.equal(typeof line.data?.elapsedMs, 'number');
    assert.ok('exit' in (line.data ?? {}));
  }
  assert.equal(logsFor(sc, 'mcp_wait_timeout').length, 1);
  assert.equal(logsFor(sc, 'mcp_ready').length, 0);
  assert.ok(!JSON.stringify(logsFor(sc)).includes('SECRET_PROMPT_BODY'), 'MCP logs must not include prompt text');

  sc.pushFrame(successResult(sc.turnUuid));
  const end = await sc.waitForTurnEnd();
  assert.equal(end.error, undefined);
});

// 7. A late rejection from an abandoned MCP probe is consumed; the retry still succeeds.
test('a late MCP status rejection after a timed-out attempt is swallowed', async () => {
  let rejectFirst!: (error: Error) => void;
  const first = new Promise<Array<{ status?: string }>>((_, reject) => {
    rejectFirst = reject;
  });
  let calls = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const sc = launch({
      startupTimeoutMs: 500,
      mcpStatusTimeoutMs: 30,
      mcpTotalTimeoutMs: 400,
      mcpHandler: () => {
        calls += 1;
        return calls === 1 ? first : Promise.resolve([]);
      },
    });
    await sc.waitFor(() => logsFor(sc, 'mcp_status_timeout').length >= 1, 'first MCP timeout');
    rejectFirst(new Error('late mcp status failure'));
    await settle(30);
    await sc.waitForStage('running');
    assert.equal(unhandled.length, 0);
    assert.equal(sc.mcpCalls, 2);
    assert.equal(sc.releaseCalls, 1);
    assert.equal(logsFor(sc, 'mcp_ready').length, 1);
    assert.deepEqual(sc.stages, ['starting', 'preparing', 'running']);
    assert.equal(sc.turnEnds.length, 0);
    sc.pushFrame(successResult(sc.turnUuid));
    const end = await sc.waitForTurnEnd();
    assert.equal(end.error, undefined);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// 5. The single status timeout is truncated by the remaining total budget.
test('the MCP status timeout is capped by the remaining total budget', async () => {
  const sc = launch({
    startupTimeoutMs: 1000,
    mcpStatusTimeoutMs: 500,
    mcpTotalTimeoutMs: 60,
    mcpHandler: () => new Promise(() => {}),
  });
  const started = Date.now();
  await sc.waitForStage('running', 1000);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 400, `startup should honor the truncated budget, took ${elapsed}ms`);
  assert.equal(sc.releaseCalls, 1);
  const statusLog = logsFor(sc, 'mcp_status_timeout')[0];
  assert.ok(statusLog);
  assert.ok(Number(statusLog.data?.timeoutMs) <= 60, 'per-call timeout must be truncated to remaining budget');
  assert.equal(sc.mcpCalls, 1);
  assert.equal(logsFor(sc, 'mcp_wait_timeout').length, 1);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
});

// 5. Pending servers stay within the total MCP budget and fall back to release.
test('the MCP loop stops at the total budget and then releases the prompt', async () => {
  const sc = launch({
    startupTimeoutMs: 1000,
    mcpStatusTimeoutMs: 500,
    mcpTotalTimeoutMs: 80,
    mcpHandler: async () => [{ status: 'pending' }],
  });
  const started = Date.now();
  await sc.waitForStage('running', 1000);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 400, `MCP wait should honor the total budget, took ${elapsed}ms`);
  assert.equal(logsFor(sc, 'mcp_wait_timeout').length, 1);
  assert.equal(logsFor(sc, 'mcp_status_timeout').length, 0);
  assert.equal(sc.releaseCalls, 1);
});

// 5. Defaults are constants larger than the MCP budget and can differ per run.
test('startup options are per-run and defaults exceed the MCP budget', async () => {
  assert.ok(CLAUDE_STARTUP_TIMEOUT_MS > CLAUDE_MCP_TOTAL_TIMEOUT_MS);
  assert.ok(CLAUDE_STARTUP_TIMEOUT_MS >= 10_000);
  assert.equal(CLAUDE_MCP_TOTAL_TIMEOUT_MS, 5000);
  assert.ok(CLAUDE_MCP_STATUS_TIMEOUT_MS > 0 && CLAUDE_MCP_STATUS_TIMEOUT_MS < CLAUDE_MCP_TOTAL_TIMEOUT_MS);

  const short = launch({ startupTimeoutMs: 30, mcpHandler: neverMcp });
  const long = launch({ startupTimeoutMs: 400, mcpHandler: neverMcp });
  await long.waitForStage('preparing');
  const shortEnd = await short.waitForTurnEnd();
  assert.equal(shortEnd.errorCode, 'runtime_start_timeout');
  assert.equal(shortEnd.detail, 'prepare_timeout');
  assert.equal(long.turnEnds.length, 0, 'a separate run keeps its own longer deadline');
  assert.deepEqual(long.stages, ['starting', 'preparing']);
  long.endStream();
  const longEnd = await long.waitForTurnEnd();
  assert.equal(longEnd.errorCode, 'process_ended');
  long.cleanup();
});

// 4. Stream ending before init is classified as process_ended, never a timeout.
test('a stream that ends during startup preparation finishes as process_ended without releasing', async () => {
  const sc = launch({
    startupTimeoutMs: 120,
    mcpStatusTimeoutMs: 500,
    mcpTotalTimeoutMs: 1000,
    mcpHandler: neverMcp,
    sessionId: 'sess-stream-end',
  });
  await sc.waitForStage('preparing');
  sc.endStream();
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'process_ended');
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  const exitLogs = logsFor(sc, 'startup_exit_before_ready');
  assert.equal(exitLogs.length, 1);
  assert.equal(exitLogs[0]!.data?.reason, 'stream_closed');
  assert.equal(exitLogs[0]!.data?.stage, 'preparing');
  assert.equal(exitLogs[0]!.bindings.sessionId, 'sess-stream-end');
  assert.equal(typeof exitLogs[0]!.data?.elapsedMs, 'number');
  await settle(150);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
  assert.equal(sc.turnEnds.length, 1);
});

// 4. A stream error before init is reported as the existing stream error.
test('a stream error during startup preparation ends with the stream error and never releases', async () => {
  const sc = launch({
    startupTimeoutMs: 120,
    mcpStatusTimeoutMs: 500,
    mcpTotalTimeoutMs: 1000,
    mcpHandler: neverMcp,
    sessionId: 'sess-stream-error',
  });
  await sc.waitForStage('preparing');
  sc.failStream(new Error('sdk transport failed'));
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'run_crashed');
  assert.equal(end.detail, 'sdk transport failed');
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  const exitLogs = logsFor(sc, 'startup_exit_before_ready');
  assert.equal(exitLogs.length, 1);
  assert.equal(exitLogs[0]!.data?.reason, 'stream_error');
  await settle(150);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
  assert.equal(sc.turnEnds.length, 1);
});

// 4. Process exit before preparation: existing process_ended, no timeout, redacted stderr.
test('a process exit before preparation ends as process_ended, redacts stderr and does not time out', async () => {
  const sc = launch({
    startupTimeoutMs: 120,
    sessionId: 'sess-exit',
  });
  assert.equal(sc.spawned, true);
  sc.triggerExit(1, null, 'sk-secretkey1234567890');
  sc.endStream();
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'process_ended');
  assert.equal(end.aborted, undefined);
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting']);

  const exitLogs = logsFor(sc, 'startup_exit_before_ready');
  assert.equal(exitLogs.length, 1);
  const exitLog = exitLogs[0]!;
  assert.equal(exitLog.data?.reason, 'client_exit');
  assert.equal(exitLog.data?.stage, 'starting');
  assert.equal(exitLog.bindings.sessionId, 'sess-exit');
  assert.equal(exitLog.data?.exit?.code, 1);
  assert.equal(typeof exitLog.data?.elapsedMs, 'number');

  const cliExit = logsFor(sc, 'cli_exit')[0];
  assert.ok(cliExit);
  assert.ok(!JSON.stringify(cliExit).includes('sk-secretkey1234567890'));
  assert.ok(JSON.stringify(cliExit).includes('[redacted]'));

  await settle(150);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
  assert.equal(sc.turnEnds.length, 1);
});

// 4. Exit while waiting for MCP readiness: no release, no running, no timeout.
test('a process exit during MCP wait ends as process_ended without releasing or entering running', async () => {
  const sc = launch({
    startupTimeoutMs: 120,
    mcpStatusTimeoutMs: 500,
    mcpTotalTimeoutMs: 1000,
    mcpHandler: () => new Promise(() => {}),
  });
  await sc.waitForStage('preparing');
  sc.triggerExit(0, null);
  sc.endStream();
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'process_ended');
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  assert.equal(logsFor(sc, 'startup_exit_before_ready')[0]?.data?.stage, 'preparing');
  assert.equal(logsFor(sc, 'startup_exit_before_ready')[0]?.data?.reason, 'client_exit');

  await settle(150);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
  assert.equal(sc.turnEnds.length, 1);
});

// 4. Exit racing the MCP fallback path before release must not enter running.
test('a process exit racing the MCP fallback prevents releasing and entering running', async () => {
  let sc!: Scenario;
  sc = launch({
    startupTimeoutMs: 500,
    mcpStatusTimeoutMs: 500,
    mcpTotalTimeoutMs: 1000,
    mcpHandler: () =>
      new Promise<Array<{ status?: string }>>((_, reject) => {
        setTimeout(() => reject(new Error('status broken')), 15);
      }).then(undefined, (error) => {
        // The process exits just as the status request settles, before the
        // bootstrap can release the prompt.
        sc.triggerExit(1, null);
        queueMicrotask(() => sc.endStream());
        throw error;
      }),
  });
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'process_ended');
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
  assert.equal(sc.turnEnds.length, 1);
});

// 6. Stop before delivery converges without waiting for the SDK stream.
test('a stop in starting ends aborted once without releasing the prompt', async () => {
  const sc = launch({
    startupTimeoutMs: 200,
    ignoreClose: true,
  });
  sc.handle.interrupt();
  const end = await sc.waitForTurnEnd();
  assert.equal(end.aborted, true);
  assert.equal(end.error, undefined);
  assert.equal(end.errorCode, undefined);
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting']);
  await settle(230);
  assert.equal(sc.turnEnds.length, 1);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
  sc.endStream();
  await settle(10);
  assert.equal(sc.turnEnds.length, 1);
});

// 6. Stop during preparing ends aborted and clears the deadline.
test('a stop in preparing ends aborted once without releasing or reporting running', async () => {
  const sc = launch({
    startupTimeoutMs: 80,
    mcpStatusTimeoutMs: 500,
    mcpTotalTimeoutMs: 1000,
    mcpHandler: () => new Promise(() => {}),
  });
  await sc.waitForStage('preparing');
  sc.handle.interrupt();
  const end = await sc.waitForTurnEnd();
  assert.equal(end.aborted, true);
  assert.equal(end.error, undefined);
  assert.equal(end.errorCode, undefined);
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  await settle(120);
  assert.equal(sc.turnEnds.length, 1);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
  sc.endStream();
});

// 6. Stop after MCP returned but before the prompt is released.
test('a stop between MCP readiness and release keeps the prompt and ends aborted once', async () => {
  let sc!: Scenario;
  sc = launch({
    startupTimeoutMs: 500,
    mcpHandler: async () => {
      sc.handle.interrupt();
      return [];
    },
  });
  const end = await sc.waitForTurnEnd();
  assert.equal(end.aborted, true);
  assert.equal(end.error, undefined);
  assert.equal(end.errorCode, undefined);
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  await settle(20);
  assert.equal(sc.turnEnds.length, 1);
});

// 6. Stop and deadline racing produce exactly one terminal.
test('a stop racing the startup deadline produces only one turn_end', async () => {
  const sc = launch({ startupTimeoutMs: 30, mcpHandler: neverMcp });
  setTimeout(() => {
    try {
      sc.handle.interrupt();
    } catch {
      /* run already ended */
    }
  }, 30);
  const end = await sc.waitForTurnEnd();
  const timeoutWon = end.errorCode === 'runtime_start_timeout';
  assert.ok(timeoutWon || end.aborted === true);
  if (timeoutWon) {
    assert.equal(end.aborted, undefined);
    assert.equal(end.detail, 'prepare_timeout');
  } else {
    assert.equal(end.error, undefined);
    assert.equal(end.errorCode, undefined);
  }
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  await settle(60);
  assert.equal(sc.turnEnds.length, 1);
  assert.deepEqual(sc.stages, ['starting', 'preparing']);
  sc.endStream();
});

// 2. A query failure before stream assignment still converges once.
test('a query failure before the stream is assigned ends once without hanging', async () => {
  const sc = launch({
    startupTimeoutMs: 100,
    queryError: new Error('SDK query threw'),
  });
  const end = await sc.waitForTurnEnd();
  assert.equal(end.errorCode, 'run_crashed');
  assert.equal(sc.releaseCalls, 0);
  assert.equal(sc.promptDelivered, false);
  await settle(140);
  assert.equal(sc.turnEnds.length, 1);
  assert.equal(logsFor(sc, 'startup_timeout').length, 0);
});
