import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import type { Logger as LoggerType } from '../logging/logger.js';

/**
 * A queued message is released into a fresh CLI process, so the mode it starts
 * under is decided once, at dispatch. The bug this covers: a queue item typed
 * under `default` (or restored from disk without a mode) used to drag the whole
 * conversation back to `default` even though the user had switched to
 * `bypassPermissions` while it waited.
 *
 * `run-manager.ts` pulls in `config.ts`, which resolves state paths at import
 * time, so the state dir has to be set before the module graph loads.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-mode-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
// Keep the test off a developer's or a previous suite's real config; otherwise
// an ambient HERMIT_CONFIG_FILE can point the prompt store at a user prompt.
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { resolveReleaseBoolean, resolveReleaseEffort, resolveReleaseMode, RunManager } = await import(
  './run-manager.js'
);
const { Logger } = await import('../logging/logger.js');
const { readGoalIncremental } = await import('../claude/parser.js');
const { startTurnClock } = await import('./turn-clock.js');
const { PromptStore } = await import('./system-prompts.js');
const { getSessionState, recordSessionOrigin, setSessionModeState } = await import('../state/app-state.js');
const { readTurnDurations, flushTurnDurations, loadTurnDurations } = await import('../state/turn-durations.js');
const { createTurnEndRefreshWindow, fileSignature, markTurnEndBaseline } = await import(
  '../claude/turn-end-refresh.js'
);
const { QUEUE_FILE, STATE_FILE, withFileLock } = await import('../config.js');
const { saveAttachmentBuffer } = await import('../state/attachments.js');
const { registerHarness } = await import('./registry.js');
const { getCapabilities, setCapabilities } = await import('./capabilities.js');
const promptStore = new PromptStore();

/* --------------------- 运行边界按后端能力拒绝 --------------------- */

/*
 * 真实的 harness 由 `index.ts` 注册；这个文件只测运行管理器，所以用假的
 * 能力声明把两个后端放进注册表。注册必须发生在声明任何 test() 之前：
 * 上面的顶层 await 会让出事件循环，测试运行器可能在模块求值结束前就开始
 * 跑已注册的用例，提示词默认值那时还查不到内置项。
 */
const ALL_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'] as const;

function declareHarness(
  backend: 'claude-code' | 'codex',
  features: string[],
  permissionModes: readonly string[],
  goalControl?: 'native',
  presetSessionId?: boolean,
): void {
  registerHarness({
    backend,
    features,
    ...(goalControl ? { goalControl } : {}),
    ...(presetSessionId ? { presetSessionId } : {}),
    builtinPrompts: [{ id: backend === 'codex' ? 'runtime_default' : 'claude_code', kind: 'none' }],
    availability: () => ({ available: true }),
    startRun: () => {
      throw new Error('this test does not run a harness');
    },
    transcript: {} as never,
    scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
    rootReadable: () => true,
    hasSession: () => false,
    transcriptFile: () => null,
    permissionModes,
  } as never);
}

declareHarness('claude-code', ['editResend', 'compact', 'goal'], ALL_MODES, undefined, true);
// 这里只声明本文件用到的最小能力集；真实的 codex 还声明了 fork、goal 等。
declareHarness('codex', ['fork', 'compact'], ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk']);

/** These tests drive the manager directly; no harness ever starts a run. */
const noHarness = (() => {
  throw new Error('this test does not start runs');
}) as never;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('the mode the conversation is on now wins over the queued snapshot', () => {
  assert.equal(resolveReleaseMode('bypassPermissions', 'default', null), 'bypassPermissions');
});

test('the queued value is used when nothing newer is known', () => {
  assert.equal(resolveReleaseMode(undefined, 'acceptEdits', null), 'acceptEdits');
});

test('a queue restored without a mode falls back to the transcript', () => {
  assert.equal(resolveReleaseMode(undefined, undefined, 'bypassPermissions'), 'bypassPermissions');
});

test('an unknown recorded value never leaks through as a mode', () => {
  assert.equal(resolveReleaseMode(undefined, undefined, 'not-a-mode'), 'default');
});

test('with nothing to go on the CLI default applies', () => {
  assert.equal(resolveReleaseMode(undefined, undefined, null), 'default');
});

test('a queued effort runs with the value captured when it was queued', () => {
  assert.equal(resolveReleaseEffort('low', 'high', 'medium'), 'high');
  // An explicit "no override" is a captured value, not a missing one.
  assert.equal(resolveReleaseEffort('high', null, 'high'), null);
});

test('a restored queue without effort falls back to the session values', () => {
  assert.equal(resolveReleaseEffort('low', undefined, 'medium'), 'low');
  assert.equal(resolveReleaseEffort(undefined, undefined, 'medium'), 'medium');
  assert.equal(resolveReleaseEffort(undefined, undefined, null), null);
});

test('a queued boolean option keeps an explicit captured value and falls back to session memory', () => {
  assert.equal(resolveReleaseBoolean(false, true, false), true);
  assert.equal(resolveReleaseBoolean(true, null, true), null);
  assert.equal(resolveReleaseBoolean(true, undefined, false), true);
  assert.equal(resolveReleaseBoolean(undefined, undefined, false), false);
  assert.equal(resolveReleaseBoolean(undefined, undefined, undefined), null);
});

/**
 * The run manager is the seam between "the user pressed Stop" and the CLI's
 * process controls. A soft stop must interrupt the turn, because a hard abort
 * closes the process and takes its background tasks down with it; only the
 * callers that really mean "end this run" (queue replacement, session delete,
 * shutdown) may use the hard path.
 */
function seededRun(options: { onSessionChanged?: (ids: string[]) => void } = {}) {
  const calls: string[] = [];
  const broadcasts: Array<Record<string, unknown>> = [];
  const handle = {
    runId: 'run-1',
    sessionId: 'session-1',
    abort: () => calls.push('abort'),
    interrupt: () => calls.push('interrupt'),
    steer: () => 'new-turn',
    // The default fixture stands in for Claude Code: a `now` steer cuts the
    // running request and the CLI records it as a new prompt turn.
    steerOpensTurn: true,
    workedTime: 'hermit' as const,
    tasks: {
      snapshot: () => [],
      refresh: async () => [],
      output: async () => null,
      runningCount: () => 0,
      liveCount: () => 0,
      stop: async (taskId: string) => {
        calls.push(`stop:${taskId}`);
        return taskId === 'live' ? ('stopped' as const) : ('gone' as const);
      },
    },
  };
  const manager = new RunManager(
    {
      broadcast: (message: Record<string, unknown>) => broadcasts.push(message),
      notifySessionsChanged: () => {},
      onSessionChanged: options.onSessionChanged ?? (() => {}),
    } as never,
    noHarness,
    promptStore,
  );
  const entry = {
    handle,
    runId: 'run-1',
    sessionId: 'session-1',
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    turnUuid: 'turn-1',
    clock: startTurnClock(Date.now()),
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  // The maps are private, but the test's job is the routing contract, and a
  // real run would spawn a CLI process.
  (manager as unknown as { runs: Map<string, unknown> }).runs.set('run-1', entry);
  (manager as unknown as { runBySession: Map<string, string> }).runBySession.set('session-1', 'run-1');
  return { manager, calls, broadcasts, entry };
}

test('Stop interrupts the turn instead of killing the run', () => {
  const { manager, calls } = seededRun();
  assert.equal(manager.abort('run-1'), true);
  assert.deepEqual(calls, ['interrupt']);
});

test('a hard stop is what closes the process', () => {
  const { manager, calls } = seededRun();
  assert.equal(manager.abort('run-1', { hard: true }), true);
  assert.deepEqual(calls, ['abort']);
});

test('turnState reports live working/waiting phases and the settled ended value', () => {
  const { manager, entry } = seededRun();
  // seededRun builds the minimal run entry the manager routes to; the clock
  // and task fields read by turnState are added here as on a live run.
  const active = entry as unknown as {
    paused: boolean;
    endedAt?: string;
    durationMs?: number;
    aborted?: boolean;
    permissions: Map<string, unknown>;
    handle: { tasks: { liveCount: () => number } };
  };
  assert.equal(manager.turnState('missing'), null);
  const working = manager.turnState('session-1');
  assert.ok(working);
  assert.equal(working.turnId, 'turn-1');
  assert.equal(working.phase, 'working');
  assert.equal(working.backgroundRunning, false);
  assert.ok(working.workedMs >= 0);

  active.paused = true;
  active.handle.tasks.liveCount = () => 2;
  const waitingBackground = manager.turnState('session-1');
  assert.equal(waitingBackground?.phase, 'waiting');
  assert.equal(waitingBackground?.backgroundRunning, true);
  assert.equal(waitingBackground?.backgroundComplete, undefined);

  active.handle.tasks.liveCount = () => 0;
  const waitingComplete = manager.turnState('session-1');
  assert.equal(waitingComplete?.phase, 'waiting');
  assert.equal(waitingComplete?.backgroundRunning, false);
  assert.equal(waitingComplete?.backgroundComplete, true);

  active.paused = false;
  active.permissions.set('permission-1', {} as never);
  assert.equal(manager.turnState('session-1')?.phase, 'waiting');

  const endedAt = Date.now() + 5_000;
  active.endedAt = new Date(endedAt).toISOString();
  active.durationMs = 42;
  const completed = manager.turnState('session-1');
  assert.deepEqual(completed, {
    turnId: 'turn-1',
    phase: 'completed',
    workedMs: 42,
    updatedAt: endedAt,
  });

  active.aborted = true;
  assert.equal(manager.turnState('session-1')?.phase, 'failed');
});

test('start refuses a session a side question is resuming', () => {
  const broadcasts: Array<Record<string, unknown>> = [];
  const manager = new RunManager(
    {
      broadcast: (message: Record<string, unknown>) => broadcasts.push(message),
      onSessionChanged: () => {},
      isSessionBusy: () => true,
    } as never,
    noHarness,
    promptStore,
  );
  const result = manager.start({
    runId: 'run-side-busy',
    sessionId: 'session-1',
    cwd: stateDir,
    text: 'hello',
    permissionMode: 'default',
    images: [],
  });
  assert.deepEqual(result, {
    ok: false,
    error: '当前会话有侧边提问正在进行，请稍候',
    code: 'session_side_question_busy',
  });
});

test('a relocation lock refuses new runs until the session is released', () => {
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
    } as never,
    noHarness,
    promptStore,
  );
  assert.equal(manager.beginRelocation('session-relocate'), true);
  assert.equal(manager.beginRelocation('session-relocate'), false);
  assert.equal(manager.isRelocating('session-relocate'), true);
  const result = manager.start({
    runId: 'run-relocate-busy',
    sessionId: 'session-relocate',
    cwd: stateDir,
    text: 'hello',
    permissionMode: 'default',
    images: [],
  });
  assert.deepEqual(result, {
    ok: false,
    error: '会话正在移动，请稍后再试',
    code: 'session_relocating',
  });
  manager.endRelocation('session-relocate');
  assert.equal(manager.isRelocating('session-relocate'), false);
  assert.equal(manager.beginRelocation('session-relocate'), true);
  manager.endRelocation('session-relocate');
});

test('dispatch leaves a queued message for the side-question writer', () => {
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
      isSessionBusy: () => true,
    } as never,
    noHarness,
    promptStore,
  );
  const queue = {
    sessionId: 'session-1',
    items: [{ id: 'q1', text: 'hello', imageIds: [], cwd: stateDir, permissionMode: 'default' }],
    paused: false,
  };
  (manager as unknown as { queues: Map<string, unknown> }).queues.set('s:session-1', queue);
  (manager as unknown as { dispatchNext: (sessionId: string) => void }).dispatchNext('session-1');
  // Not shifted, and not paused: the side writer finishing flushes it.
  assert.equal(queue.items.length, 1);
  assert.equal(queue.paused, false);
});

test('a finished run contributes no pending cards to a reconnect', () => {
  const { manager, entry } = seededRun();
  entry.approvals.set('approval-1', { id: 'approval-1' });
  entry.questions.set('question-1', { requestId: 'question-1' });
  (entry as { endedAt?: string }).endedAt = new Date().toISOString();
  assert.deepEqual(manager.pendingApprovals(), []);
  assert.deepEqual(manager.pendingQuestions(), []);
});

test('deleting a session hard-stops its run', () => {
  const { manager, calls } = seededRun();
  assert.equal(manager.abortSession('session-1'), true);
  assert.deepEqual(calls, ['abort']);
});

test('a harness without a task source reports the stop as unsupported', async () => {
  const { manager, entry } = seededRun();
  delete (entry.handle as { tasks?: unknown }).tasks;
  assert.equal(await manager.stopTask('run-1', 'live'), 'unsupported');
});

test('stop_task reaches the live task and refuses a settled one', async () => {
  const { manager, calls } = seededRun();
  assert.equal(await manager.stopTask('run-1', 'live'), 'stopped');
  assert.equal(await manager.stopTask('run-1', 'gone'), 'gone');
  assert.deepEqual(calls, ['stop:live', 'stop:gone']);
});

test('a snapshot carries a goal the manager knows and omits one it never learned', () => {
  const { manager } = seededRun();
  assert.equal(Object.hasOwn(manager.snapshots()[0]!, 'goal'), false);
  const goals = (manager as unknown as { sessionGoals: Map<string, unknown> }).sessionGoals;
  goals.set('session-1', { condition: '全量测试通过', active: true, setAt: 1 });
  assert.deepEqual(manager.snapshots()[0]!.goal, { condition: '全量测试通过', active: true, setAt: 1 });
  // A known clear is explicit: the client must not fall back to the transcript.
  goals.set('session-1', null);
  assert.equal(Object.hasOwn(manager.snapshots()[0]!, 'goal'), true);
  assert.equal(manager.snapshots()[0]!.goal, null);
});

test('a snapshot keeps live tasks of an ended run while the runtime still owns them', () => {
  const { manager, entry } = seededRun();
  const task = {
    taskId: 'term-1',
    taskType: 'local_bash' as const,
    description: 'sleep 100',
    command: 'sleep 100',
    status: 'running' as const,
    startedAt: new Date().toISOString(),
  };
  const ended = entry as { status?: string; tasks?: unknown[]; endedAt?: string };
  ended.status = 'idle';
  ended.tasks = [task];
  ended.endedAt = new Date().toISOString();
  const liveCount = entry.handle.tasks!.liveCount;
  entry.handle.tasks!.liveCount = () => 1;
  assert.equal(manager.snapshots()[0]?.tasks?.[0]?.status, 'running');
  // Once the runtime lets go, a leftover running record is settled.
  entry.handle.tasks!.liveCount = () => 0;
  assert.equal(manager.snapshots()[0]?.tasks?.[0]?.status, 'stopped');
  entry.handle.tasks!.liveCount = liveCount;
});

test('a run paused on background work owns its session but is not working', () => {
  const { manager } = seededRun();
  const entry = (manager as unknown as { runs: Map<string, { paused: boolean }> }).runs.get('run-1')!;
  entry.paused = true;
  // The run must still block a second run and be force-stopped on delete…
  assert.equal(manager.isRunning('session-1'), true);
  // …but the session list must not show it as working, like the CLI prompt.
  assert.equal(manager.isWorking('session-1'), false);
});

test('a run waiting for its wake-up turn keeps the process but not a drain', () => {
  const { manager } = seededRun();
  const entry = (
    manager as unknown as { runs: Map<string, { paused: boolean; handle: { tasks: { liveCount: () => number } } }> }
  ).runs.get('run-1')!;
  entry.paused = true;
  // The wake-up turn may be mid-compaction: quitting now loses it, so the
  // desktop shell must still see an open run…
  assert.equal(manager.openRunCount(), 1);
  // …while the dev supervisor may drain: the notification stays queued.
  assert.equal(manager.drainableRunCount(), 0);
  assert.equal(manager.activeTaskCount(), 0);

  // A pause that still owns live work is drainable: exiting would kill it.
  entry.handle.tasks.liveCount = () => 1;
  assert.equal(manager.drainableRunCount(), 1);
  assert.equal(manager.activeTaskCount(), 1);
});

test('an ended run counts nowhere', () => {
  const { manager } = seededRun();
  const entry = (manager as unknown as { runs: Map<string, { endedAt?: string }> }).runs.get('run-1')!;
  entry.endedAt = new Date().toISOString();
  assert.equal(manager.openRunCount(), 0);
  assert.equal(manager.drainableRunCount(), 0);
  assert.equal(manager.activeTaskCount(), 0);
});

test('a live run reports its directory while the transcript is not readable', () => {
  const { manager } = seededRun();
  // The hub accepts a message for an id the read layer cannot resolve yet, as
  // long as a live run owns it; that run's launch directory is authoritative.
  assert.equal(manager.sessionCwd('session-1'), stateDir);
  assert.equal(manager.sessionCwd('never-started'), null);
  const entry = (manager as unknown as { runs: Map<string, { endedAt?: string }> }).runs.get('run-1')!;
  entry.endedAt = new Date().toISOString();
  assert.equal(manager.sessionCwd('session-1'), null);
});

/**
 * Revocation is per key, not per socket: a run can outlive the connection that
 * started it (a queued message is released later), so the run itself has to
 * remember which key owns it.
 */
function seedRuns(manager: InstanceType<typeof RunManager>) {
  const calls: string[] = [];
  const runs = (manager as unknown as { runs: Map<string, unknown> }).runs;
  const add = (runId: string, deviceId: string | null) => {
    runs.set(runId, {
      handle: {
        abort: () => calls.push(`abort:${runId}`),
        interrupt: () => calls.push(`interrupt:${runId}`),
      },
      runId,
      sessionId: null,
      cwd: stateDir,
      startedAt: new Date().toISOString(),
      deviceId,
      turnUuid: runId,
      status: 'running',
      paused: false,
      events: [],
      seq: 0,
      approvals: new Map(),
      questions: new Map(),
      permissions: new Map(),
    });
  };
  add('a', 'dev_a');
  add('b', 'dev_b');
  add('c', 'dev_a');
  return calls;
}

test('revoking a key aborts only the runs that key started', () => {
  const manager = new RunManager({ broadcast: () => {}, onSessionChanged: () => {} } as never, noHarness, promptStore);
  const calls = seedRuns(manager);
  assert.equal(manager.abortDevice('dev_a'), 2);
  assert.deepEqual(calls, ['abort:a', 'abort:c']);
});

test('revoking a key drops what it queued, and the broadcast hides attribution', () => {
  const broadcasts: { state: { items: Record<string, unknown>[] } }[] = [];
  const manager = new RunManager(
    {
      broadcast: (message: { state: { items: Record<string, unknown>[] } }) => broadcasts.push(message),
      onSessionChanged: () => {},
    } as never,
    noHarness,
    promptStore,
  );
  const queues = (
    manager as unknown as {
      queues: Map<string, { sessionId: string | null; items: unknown[]; paused: boolean }>;
    }
  ).queues;
  const item = (id: string, deviceId: string | null) => ({
    id,
    sessionId: 's1',
    cwd: stateDir,
    text: id,
    imageIds: [],
    permissionMode: 'default',
    createdAt: new Date().toISOString(),
    deviceId,
  });
  queues.set('s:s1', {
    sessionId: 's1',
    items: [item('m1', 'dev_a'), item('m2', 'dev_b')],
    paused: false,
  });

  assert.equal(manager.dropQueuedByDevice('dev_a'), 1);
  assert.deepEqual(
    (queues.get('s:s1')!.items as { id: string }[]).map((entry) => entry.id),
    ['m2'],
  );
  assert.equal('deviceId' in broadcasts[0]!.state.items[0]!, false);
});

test('revoking a key stops its run without pausing the shared queue', () => {
  const manager = new RunManager({ broadcast: () => {}, onSessionChanged: () => {} } as never, noHarness, promptStore);
  const runs = (manager as unknown as { runs: Map<string, unknown> }).runs;
  runs.set('r1', {
    handle: { abort: () => {}, interrupt: () => {} },
    runId: 'r1',
    sessionId: 's1',
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    deviceId: 'dev_a',
    turnUuid: 't1',
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  });
  const queues = (
    manager as unknown as {
      queues: Map<string, { sessionId: string | null; items: unknown[]; paused: boolean }>;
    }
  ).queues;
  // Another device's message is waiting behind the run.
  queues.set('s:s1', {
    sessionId: 's1',
    items: [{ id: 'm-other', sessionId: 's1', deviceId: 'dev_b' }],
    paused: false,
  });

  assert.equal(manager.abortDevice('dev_a'), 1);
  // A plain Stop pauses the queue; revoking one device must not stall the
  // messages another device queued.
  assert.equal(queues.get('s:s1')!.paused, false);
});

test('a turn is started through the injected harness', () => {
  const seen: { runId: string; text: string; turnUuid: string }[] = [];
  const manager = new RunManager(
    { broadcast: () => {}, onSessionChanged: () => {} } as never,
    ((options: { runId: string; text: string; turnUuid: string }) => {
      seen.push({ runId: options.runId, text: options.text, turnUuid: options.turnUuid });
      return {
        runId: options.runId,
        sessionId: null,
        abort: () => {},
        interrupt: () => {},
        stopTask: async () => false,
        taskOutput: async () => null,
        steer: () => null,
        setPermissionMode: async () => {},
        setModel: async () => {},
        getContextUsage: async () => null,
        reinitialize: async () => null,
        answerPermission: () => false,
        answerQuestion: () => false,
        rejectQuestion: () => false,
        answerApproval: () => false,
        backgroundTaskCount: () => 0,
      };
    }) as never,
    promptStore,
  );

  const result = manager.start({
    runId: 'run-injected',
    sessionId: null,
    cwd: stateDir,
    text: 'hello',
    permissionMode: 'default',
    images: [],
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.runId, 'run-injected');
  assert.equal(seen[0]!.text, 'hello');
  assert.ok(seen[0]!.turnUuid);
  const runs = (manager as unknown as { runs: Map<string, unknown> }).runs;
  assert.ok(runs.has('run-injected'));
});

test('a new session offers its opening prompt for a title exactly once', () => {
  const titles: Array<Record<string, unknown>> = [];
  let emit: ((message: unknown) => void) | null = null;
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
      resolveBackend: () => 'codex',
      onSessionFirstTurn: (info: Record<string, unknown>) => titles.push(info),
    } as never,
    ((options: { runId: string; emit: (message: unknown) => void }) => {
      emit = options.emit;
      return {
        runId: options.runId,
        sessionId: null,
        abort: () => {},
        interrupt: () => {},
        stopTask: async () => false,
        taskOutput: async () => null,
        steer: () => null,
        setPermissionMode: async () => {},
        setModel: async () => {},
        getContextUsage: async () => null,
        reinitialize: async () => null,
        answerPermission: () => false,
        answerQuestion: () => false,
        rejectQuestion: () => false,
        answerApproval: () => false,
        backgroundTaskCount: () => 0,
      };
    }) as never,
    promptStore,
  );

  const result = manager.start({
    runId: 'run-title',
    sessionId: null,
    backend: 'codex',
    cwd: stateDir,
    text: '修复登录失败的问题',
    permissionMode: 'default',
    model: 'session-model',
    images: [],
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  emit!({ type: 'session_started', runId: 'run-title', sessionId: 'session-title' });
  emit!({ type: 'assistant_started', runId: 'run-title', itemId: 'item-1' });
  emit!({ type: 'assistant_started', runId: 'run-title', itemId: 'item-2' });
  emit!({ type: 'turn_end', runId: 'run-title', sessionId: 'session-title' });
  assert.deepEqual(titles, [
    {
      sessionId: 'session-title',
      backend: 'codex',
      cwd: stateDir,
      text: '修复登录失败的问题',
      model: 'session-model',
    },
  ]);
});

test('an existing session never asks for a generated title', () => {
  const titles: unknown[] = [];
  let emit: ((message: unknown) => void) | null = null;
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
      resolveBackend: () => 'codex',
      onSessionFirstTurn: (info: unknown) => titles.push(info),
    } as never,
    ((options: { runId: string; emit: (message: unknown) => void }) => {
      emit = options.emit;
      return {
        runId: options.runId,
        sessionId: 'existing-session',
        abort: () => {},
        interrupt: () => {},
        stopTask: async () => false,
        taskOutput: async () => null,
        steer: () => null,
        setPermissionMode: async () => {},
        setModel: async () => {},
        getContextUsage: async () => null,
        reinitialize: async () => null,
        answerPermission: () => false,
        answerQuestion: () => false,
        rejectQuestion: () => false,
        answerApproval: () => false,
        backgroundTaskCount: () => 0,
      };
    }) as never,
    promptStore,
  );

  manager.start({
    runId: 'run-existing-title',
    sessionId: 'existing-session',
    backend: 'codex',
    cwd: stateDir,
    text: '继续刚才的工作',
    permissionMode: 'default',
    images: [],
  });
  emit!({ type: 'assistant_started', runId: 'run-existing-title', itemId: 'item-1' });
  emit!({ type: 'turn_end', runId: 'run-existing-title', sessionId: 'existing-session' });
  assert.deepEqual(titles, []);
});

test('a clean turn without an assistant event still offers the title', () => {
  const titles: unknown[] = [];
  let emit: ((message: unknown) => void) | null = null;
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
      resolveBackend: () => 'codex',
      onSessionFirstTurn: (info: unknown) => titles.push(info),
    } as never,
    ((options: { runId: string; emit: (message: unknown) => void }) => {
      emit = options.emit;
      return {
        runId: options.runId,
        sessionId: null,
        abort: () => {},
        interrupt: () => {},
        stopTask: async () => false,
        taskOutput: async () => null,
        steer: () => null,
        setPermissionMode: async () => {},
        setModel: async () => {},
        getContextUsage: async () => null,
        reinitialize: async () => null,
        answerPermission: () => false,
        answerQuestion: () => false,
        rejectQuestion: () => false,
        answerApproval: () => false,
        backgroundTaskCount: () => 0,
      };
    }) as never,
    promptStore,
  );

  manager.start({
    runId: 'run-title-turn-end',
    sessionId: null,
    backend: 'codex',
    cwd: stateDir,
    text: '发布新版本',
    permissionMode: 'default',
    images: [],
  });
  emit!({ type: 'session_started', runId: 'run-title-turn-end', sessionId: 'session-title-end' });
  emit!({ type: 'turn_end', runId: 'run-title-turn-end', sessionId: 'session-title-end' });
  assert.equal(titles.length, 1);
});

test('turn_end reports the session and whether it was aborted', () => {
  const ends: { sessionId: string; aborted: boolean }[] = [];
  const order: string[] = [];
  let emit: ((message: unknown) => void) | null = null;
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => order.push('changed'),
      onTurnEnd: (sessionId: string, info: { aborted: boolean }) => {
        order.push('end');
        ends.push({ sessionId, aborted: info.aborted });
      },
    } as never,
    ((options: { runId: string; emit: (message: unknown) => void }) => {
      emit = options.emit;
      return {
        runId: options.runId,
        sessionId: 'session-turn-end',
        abort: () => {},
        interrupt: () => {},
        stopTask: async () => false,
        taskOutput: async () => null,
        steer: () => null,
        setPermissionMode: async () => {},
        setModel: async () => {},
        getContextUsage: async () => null,
        reinitialize: async () => null,
        answerPermission: () => false,
        answerQuestion: () => false,
        rejectQuestion: () => false,
        answerApproval: () => false,
        backgroundTaskCount: () => 0,
      };
    }) as never,
    promptStore,
  );

  manager.start({
    runId: 'run-turn-end',
    sessionId: 'session-turn-end',
    cwd: stateDir,
    text: 'hello',
    permissionMode: 'default',
    images: [],
  });

  emit!({
    type: 'turn_end',
    runId: 'run-turn-end',
    sessionId: 'session-turn-end',
    aborted: true,
  });
  assert.deepEqual(ends, [{ sessionId: 'session-turn-end', aborted: true }]);
  // The unread mark must be written before the session list is refreshed, or
  // the client fetches the list without it and never sees the dot.
  assert.deepEqual(order, ['end', 'changed']);
});

test('liveAgentIds reports only the running agents of the current task snapshot', () => {
  let emit: ((message: unknown) => void) | null = null;
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
    } as never,
    ((options: { runId: string; emit: (message: unknown) => void }) => {
      emit = options.emit;
      return {
        runId: options.runId,
        sessionId: 'session-tasks',
        abort: () => {},
        interrupt: () => {},
        stopTask: async () => false,
        taskOutput: async () => null,
        steer: () => null,
        setPermissionMode: async () => {},
        setModel: async () => {},
        getContextUsage: async () => null,
        reinitialize: async () => null,
        answerPermission: () => false,
        answerQuestion: () => false,
        rejectQuestion: () => false,
        answerApproval: () => false,
        backgroundTaskCount: () => 0,
      };
    }) as never,
    promptStore,
  );

  manager.start({
    runId: 'run-tasks',
    sessionId: 'session-tasks',
    cwd: stateDir,
    text: 'hello',
    permissionMode: 'default',
    images: [],
  });

  emit!({
    type: 'background_tasks',
    runId: 'run-tasks',
    sessionId: 'session-tasks',
    tasks: [
      { taskId: 'agent', taskType: 'local_agent', description: '审查', status: 'running' },
      { taskId: 'ambient', taskType: 'local_agent', description: '监视', status: 'running', ambient: true },
      { taskId: 'shell', taskType: 'local_bash', description: 'bg', status: 'running' },
      { taskId: 'done', taskType: 'local_agent', description: '完成', status: 'completed' },
    ],
  });
  // A subagent list read must not call a watcher or a shell a running agent.
  assert.deepEqual([...manager.liveAgentIds('session-tasks')], ['agent']);

  emit!({
    type: 'turn_end',
    runId: 'run-tasks',
    sessionId: 'session-tasks',
  });
  // The process is gone, so nothing it owned can still be live.
  assert.deepEqual([...manager.liveAgentIds('session-tasks')], []);
});

/**
 * Edit-and-resend holds the session after `turn_end` until the CLI exits and
 * the new branch is readable. Everything below drives that gate through a fake
 * harness: the process never really starts, but its exit is reported the way
 * the runner reports it.
 */
function editGateFixture(options: {
  verify?: (sessionId: string, turnUuid: string) => boolean | Promise<boolean>;
  onTurnEnd?: (sessionId: string, info: { aborted?: boolean; turnId?: string }) => void;
}) {
  const broadcasts: { type: string; [key: string]: unknown }[] = [];
  const changes: string[][] = [];
  const ends: { sessionId: string; aborted?: boolean; turnId?: string }[] = [];
  let emit: ((message: unknown) => void) | null = null;
  let processExit: (() => void) | null = null;
  const verifyCalls: { sessionId: string; turnUuid: string }[] = [];
  const forceCloses: string[] = [];

  const handle = {
    runId: 'run-edit',
    sessionId: 'session-edit',
    // After turn_end the real handle's abort is a no-op; only forceClose
    // reaps the process.
    abort: () => {},
    forceClose: () => {
      forceCloses.push('run-edit');
      processExit?.();
    },
    interrupt: () => {},
    stopTask: async () => false,
    taskOutput: async () => null,
    steer: () => null,
    setPermissionMode: async () => {},
    setModel: async () => {},
    getContextUsage: async () => null,
    reinitialize: async () => null,
    answerPermission: () => false,
    answerQuestion: () => false,
    rejectQuestion: () => false,
    answerApproval: () => false,
    backgroundTaskCount: () => 0,
  };

  const manager = new RunManager(
    {
      broadcast: (message: { type: string }) => broadcasts.push(message),
      onSessionChanged: (ids: string[]) => changes.push(ids),
      onTurnEnd: (sessionId: string, info: { aborted?: boolean; turnId?: string }) => {
        ends.push({ sessionId, ...info });
        options.onTurnEnd?.(sessionId, info);
      },
      verifyEditCheckpoint: (sessionId: string, turnUuid: string) => {
        verifyCalls.push({ sessionId, turnUuid });
        return options.verify ? options.verify(sessionId, turnUuid) : true;
      },
    } as never,
    ((opts: { emit: (message: unknown) => void; onProcessExit?: () => void }) => {
      emit = opts.emit;
      processExit = opts.onProcessExit ?? null;
      return handle;
    }) as never,
    promptStore,
  );

  manager.start({
    runId: 'run-edit',
    sessionId: 'session-edit',
    cwd: stateDir,
    text: 'edited',
    permissionMode: 'default',
    images: [],
    resumeSessionAt: 'parent-row',
    editFrom: 'old-row',
  });

  return {
    manager,
    broadcasts,
    changes,
    ends,
    verifyCalls,
    forceCloses,
    turnEnd: (aborted = false) => emit!({ type: 'turn_end', runId: 'run-edit', sessionId: 'session-edit', aborted }),
    exit: () => processExit?.(),
    gateCount: () => (manager as unknown as { editGates: Map<string, unknown> }).editGates.size,
    hasRun: (runId: string) => (manager as unknown as { runs: Map<string, unknown> }).runs.has(runId),
    sessionRunId: (sessionId: string) =>
      (manager as unknown as { runBySession: Map<string, string> }).runBySession.get(sessionId),
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('an edit run holds the session until the process exit confirms the branch', async () => {
  const fixture = editGateFixture({ verify: () => true });
  fixture.turnEnd();
  // turn_end alone no longer releases the session.
  assert.equal(fixture.ends.length, 0);
  assert.equal(fixture.sessionRunId('session-edit'), 'run-edit');
  assert.equal(fixture.manager.isRunning('session-edit'), true);
  const blocked = fixture.manager.start({
    runId: 'run-next',
    sessionId: 'session-edit',
    cwd: stateDir,
    text: 'next',
    permissionMode: 'default',
    images: [],
  });
  assert.deepEqual(blocked, {
    ok: false,
    error: '正在确认编辑结果，请稍候',
    code: 'edit_confirming',
  });
  assert.equal(fixture.verifyCalls.length, 0);

  fixture.exit();
  await flush();
  assert.equal(fixture.verifyCalls.length, 1);
  assert.equal(fixture.verifyCalls[0]!.sessionId, 'session-edit');
  assert.ok(fixture.verifyCalls[0]!.turnUuid);
  assert.equal(fixture.gateCount(), 0);
  assert.equal(fixture.sessionRunId('session-edit'), undefined);
  assert.equal(fixture.manager.isRunning('session-edit'), false);
  assert.equal(fixture.ends.length, 1);
  assert.equal(fixture.ends[0]!.sessionId, 'session-edit');
  assert.equal(fixture.ends[0]!.aborted, false);
  assert.ok(fixture.ends[0]!.turnId);
  // The run lingers for snapshots; the anchor travels with it.
  const snapshot = fixture.manager
    .snapshots()
    .find((entry) => entry.runId === 'run-edit' && entry.editFrom === 'old-row');
  assert.ok(snapshot);
  assert.equal(snapshot.editFrom, 'old-row');
});

test('a process that exits before turn_end still releases the gate', async () => {
  const fixture = editGateFixture({ verify: () => true });
  fixture.exit();
  fixture.turnEnd();
  await flush();
  assert.equal(fixture.gateCount(), 0);
  assert.equal(fixture.sessionRunId('session-edit'), undefined);
  assert.equal(fixture.ends.length, 1);
  assert.equal(fixture.ends[0]!.sessionId, 'session-edit');
  assert.equal(fixture.ends[0]!.aborted, false);
  assert.ok(fixture.ends[0]!.turnId);
});

test('a confirmed edit gate registers the turn-end window only when it finishes', async () => {
  const file = path.join(stateDir, 'edit-gate-window.jsonl');
  fs.writeFileSync(file, 'first\n');
  const window = createTurnEndRefreshWindow();
  let snapshotLookups = 0;
  const fixture = editGateFixture({
    verify: () => true,
    onTurnEnd: (sessionId) => {
      markTurnEndBaseline(
        window,
        sessionId,
        () => {
          snapshotLookups += 1;
          return file;
        },
        () => {
          throw new Error('the snapshot path is available');
        },
        1_000,
      );
    },
  });
  fixture.turnEnd();
  // beginEditGate still owns the turn: no onTurnEnd, so no window baseline.
  assert.deepEqual(fixture.ends, []);
  assert.equal(window.size(), 0);
  assert.equal(snapshotLookups, 0);
  fs.appendFileSync(file, 'written-while-gate-is-open\n');
  assert.equal(window.takeChanged('session-edit', fileSignature(file), { running: false, now: 1_100 }), false);

  fixture.exit();
  await flush();
  // finishEditGate(..., true) calls onTurnEnd and registers the baseline taken
  // at confirmation, so only writes after that baseline trigger catch-up.
  assert.equal(fixture.ends.length, 1);
  assert.equal(window.size(), 1);
  assert.equal(snapshotLookups, 1);
  assert.equal(window.takeChanged('session-edit', fileSignature(file), { running: false, now: 1_200 }), false);
  fs.appendFileSync(file, 'late-after-gate-confirmed\n');
  assert.equal(window.takeChanged('session-edit', fileSignature(file), { running: false, now: 1_300 }), true);
});

test('an unconfirmed edit that lands releases the gate without registering the window', async () => {
  const file = path.join(stateDir, 'edit-gate-failed.jsonl');
  fs.writeFileSync(file, 'first\n');
  const window = createTurnEndRefreshWindow();
  let verifyCalls = 0;
  const fixture = editGateFixture({
    verify: () => {
      verifyCalls += 1;
      return verifyCalls >= 5;
    },
    onTurnEnd: (sessionId) => {
      markTurnEndBaseline(
        window,
        sessionId,
        () => file,
        () => null,
        1_000,
      );
    },
  });
  fixture.turnEnd();
  fixture.exit();
  // Three bounded retries, then the fail path reads the branch once more and
  // sees it landed: finishEditGate(..., false) releases without onTurnEnd.
  await new Promise<void>((resolve) => setTimeout(resolve, 1900));
  await flush();
  assert.equal(verifyCalls, 5);
  assert.equal(fixture.gateCount(), 0);
  assert.equal(fixture.sessionRunId('session-edit'), undefined);
  assert.deepEqual(fixture.ends, []);
  assert.equal(window.size(), 0);
  fs.appendFileSync(file, 'written-after-failed-confirmation\n');
  assert.equal(window.takeChanged('session-edit', fileSignature(file), { running: false, now: 1_100 }), false);
});

test('an unconfirmed branch retries, then rolls back and restores the old branch', async () => {
  const file = path.join(stateDir, 'edit-gate-rollback.jsonl');
  fs.writeFileSync(file, 'first\n');
  const window = createTurnEndRefreshWindow();
  const fixture = editGateFixture({
    verify: () => false,
    onTurnEnd: (sessionId) => {
      markTurnEndBaseline(
        window,
        sessionId,
        () => file,
        () => null,
        1_000,
      );
    },
  });
  fixture.turnEnd();
  fixture.exit();
  // Three bounded retries after the first read (200 + 500 + 1000 ms), then
  // the hard fail path re-reads once more before giving up.
  await new Promise<void>((resolve) => setTimeout(resolve, 1900));
  await flush();
  assert.equal(fixture.verifyCalls.length, 5);
  assert.ok(
    fixture.broadcasts.some(
      (message) =>
        message.type === 'error' &&
        message.code === 'edit_confirm_failed' &&
        message.rejected === true &&
        message.runId === 'run-edit',
    ),
  );
  assert.ok(fixture.broadcasts.some((message) => message.type === 'run_removed' && message.runId === 'run-edit'));
  // The failed run must not come back through a reconnect snapshot.
  assert.equal(fixture.hasRun('run-edit'), false);
  assert.equal(
    fixture.manager.snapshots().some((snapshot) => snapshot.runId === 'run-edit'),
    false,
  );
  assert.equal(fixture.gateCount(), 0);
  assert.equal(fixture.sessionRunId('session-edit'), undefined);
  // A rejection is not an unread turn, and rollback leaves no catch-up window.
  assert.deepEqual(fixture.ends, []);
  assert.equal(window.size(), 0);
});

test('an aborted edit rolls back immediately without an unread dot', async () => {
  const file = path.join(stateDir, 'edit-gate-aborted.jsonl');
  fs.writeFileSync(file, 'first\n');
  const window = createTurnEndRefreshWindow();
  const aborted = editGateFixture({
    verify: () => false,
    onTurnEnd: (sessionId) => {
      markTurnEndBaseline(
        window,
        sessionId,
        () => file,
        () => null,
        1_000,
      );
    },
  });
  aborted.turnEnd(true);
  await flush();
  assert.equal(
    aborted.broadcasts.some((message) => message.type === 'error' && message.code === 'edit_confirm_failed'),
    true,
  );
  assert.equal(aborted.hasRun('run-edit'), false);
  assert.equal(aborted.gateCount(), 0);
  assert.deepEqual(aborted.ends, []);
  assert.equal(window.size(), 0);
  // The gate reaped the process itself; abort is a no-op after turn_end.
  assert.deepEqual(aborted.forceCloses, ['run-edit']);
});

test('an aborted edit whose branch landed keeps the new prompt without an unread dot', async () => {
  const file = path.join(stateDir, 'edit-gate-aborted-landed.jsonl');
  fs.writeFileSync(file, 'first\n');
  const window = createTurnEndRefreshWindow();
  const fixture = editGateFixture({
    verify: () => true,
    onTurnEnd: (sessionId) => {
      markTurnEndBaseline(
        window,
        sessionId,
        () => file,
        () => null,
        1_000,
      );
    },
  });
  fixture.turnEnd(true);
  await flush();
  assert.equal(fixture.gateCount(), 0);
  assert.equal(fixture.sessionRunId('session-edit'), undefined);
  assert.deepEqual(fixture.ends, []);
  assert.equal(window.size(), 0);
  assert.equal(
    fixture.broadcasts.some((message) => message.type === 'error'),
    false,
  );
});

test('the edit run broadcasts its anchor and its prompt in the snapshot', () => {
  const fixture = editGateFixture({ verify: () => true });
  const statuses = fixture.broadcasts.filter(
    (message): message is { type: 'run_status'; editFrom?: string } => message.type === 'run_status',
  );
  assert.ok(statuses.length > 0);
  assert.ok(statuses.every((status) => status.editFrom === 'old-row'));
  const snapshot = fixture.manager.snapshots().find((entry) => entry.runId === 'run-edit');
  const seeded = fixture.broadcasts.find(
    (message): message is { type: 'user_item'; item: { id: string } } => message.type === 'user_item',
  );
  assert.ok(seeded);
  assert.deepEqual(
    snapshot?.seedItems?.map((item) => item.id),
    [seeded.item.id],
  );
});

test('a queued send-now stays queued while the edit gate owns the session', async () => {
  const fixture = editGateFixture({ verify: () => true });
  fixture.turnEnd();
  const queues = (
    fixture.manager as unknown as {
      queues: Map<string, { sessionId: string; items: unknown[]; paused: boolean }>;
    }
  ).queues;
  queues.set('s:session-edit', {
    sessionId: 'session-edit',
    items: [{ id: 'q1', sessionId: 'session-edit', text: 'queued' }],
    paused: true,
  });
  assert.deepEqual(await fixture.manager.queueSendNow('session-edit', null), {
    ok: false,
    error: '正在确认编辑结果，请稍候',
    code: 'edit_confirming',
  });
  assert.equal(queues.get('s:session-edit')?.items.length, 1);
});

test('a now-interject during the gate is refused instead of resuming the old branch', async () => {
  const fixture = editGateFixture({ verify: () => true });
  fixture.turnEnd();
  const result = await fixture.manager.interject({
    sessionId: 'session-edit',
    cwd: stateDir,
    text: 'interject',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.deepEqual(result, {
    ok: false,
    error: '正在确认编辑结果，请稍候',
    code: 'edit_confirming',
  });
});

test('a message after a paused turn opens a new turn with its own clock', async () => {
  const { manager, broadcasts, entry } = seededRun();
  entry.clock = startTurnClock(Date.now() - 5_000);
  const previous = entry.clock.turnStartedAt;
  entry.paused = true;

  const result = await manager.interject({
    clientId: 'msg-1',
    sessionId: 'session-1',
    cwd: stateDir,
    text: 'next',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });

  assert.equal(result.ok, true);
  assert.equal(entry.turnUuid, 'new-turn');
  assert.notEqual(entry.clock.turnStartedAt, previous, 'the new turn starts now');
  const userItem = broadcasts.find((message) => message.type === 'user_item');
  assert.ok(userItem);
  assert.equal((userItem.item as { turnId?: string }).turnId, 'new-turn');
  assert.equal(userItem?.turnStartedAt, entry.clock.turnStartedAt);
  assert.equal(userItem?.turnActiveMs, 0);
});

test('a Claude now steer cuts the working turn into a new turn with its own clock', async () => {
  const { manager, broadcasts, entry } = seededRun();
  entry.clock = startTurnClock(Date.now() - 5_000);
  const previous = entry.clock.turnStartedAt;

  const result = await manager.interject({
    clientId: 'msg-2',
    sessionId: 'session-1',
    cwd: stateDir,
    text: 'also check the tests',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });

  assert.equal(result.ok, true);
  assert.equal(entry.turnUuid, 'new-turn', 'the CLI records a new prompt turn');
  assert.notEqual(entry.clock.turnStartedAt, previous, 'the new turn starts now');
  const userItem = broadcasts.find((message) => message.type === 'user_item');
  assert.ok(userItem);
  assert.equal((userItem.item as { turnId?: string }).turnId, 'new-turn');
  assert.equal(userItem?.turnStartedAt, entry.clock.turnStartedAt);
  assert.equal(userItem?.turnActiveMs, 0, 'the new turn does not inherit the previous segment');
});

test('a Codex steer while the turn is working keeps its turn and clock', async () => {
  const { manager, broadcasts, entry } = codexActive();
  entry.handle.steerOpensTurn = false;
  entry.clock = startTurnClock(Date.now() - 5_000);
  const previous = entry.clock.turnStartedAt;

  const result = await manager.interject({
    clientId: 'msg-2',
    sessionId: 'session-1',
    cwd: stateDir,
    text: 'also check the tests',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });

  assert.equal(result.ok, true);
  assert.equal(entry.turnUuid, 'turn-1', 'turn/steer folds into the running turn');
  assert.equal(entry.clock.turnStartedAt, previous);
  const userItem = broadcasts.find((message) => message.type === 'user_item');
  assert.ok(userItem);
  assert.equal((userItem.item as { turnId?: string }).turnId, 'turn-1');
  // The segment is still open, so the value sent with the message must include
  // it; the bank alone would make the client restart its clock at zero.
  assert.ok((userItem?.turnActiveMs as number) >= 5_000, 'a folded steer carries the open segment, not the empty bank');
});

test('a pause banks the turn clock and turn_end reports the banked activity', () => {
  const { manager, entry } = seededRun();
  const track = (manager as unknown as { track: (entry: unknown, message: unknown) => void }).track.bind(manager);
  entry.clock = startTurnClock(Date.now() - 5_000);

  const pause = { type: 'turn_pause', runId: 'run-1', sessionId: 'session-1', backgroundTasks: 1 };
  track(entry, pause);
  assert.ok((pause as { turnActiveMs?: number }).turnActiveMs! >= 5_000, 'the pause banks the segment');
  assert.equal(entry.clock.activeSince, null);
  assert.equal(entry.paused, true);

  // The wake-up turn continues the same UI turn: its id does not move, and the
  // event carries the bank so the client's frozen clock starts again.
  const wake = { type: 'assistant_started', runId: 'run-1', itemId: 'item-1', timestamp: null };
  track(entry, wake);
  assert.equal((wake as { turnId?: string }).turnId, 'turn-1');
  assert.equal(
    (wake as { turnActiveMs?: number }).turnActiveMs,
    (pause as { turnActiveMs?: number }).turnActiveMs,
    'the wake-up tells the client how much activity is already banked',
  );
  assert.notEqual(entry.clock.activeSince, null);

  // A second activity segment, then the turn ends without a native duration
  // (the CLI sends none after a background wait).
  entry.clock.activeSince = Date.now() - 2_000;
  const end = { type: 'turn_end', runId: 'run-1' };
  track(entry, end);
  assert.ok((end as { durationMs?: number }).durationMs! >= 7_000, 'waiting time is not activity');
  assert.equal((entry as { durationMs?: number }).durationMs, (end as { durationMs?: number }).durationMs);
});

test('turn_end records Hermit worked time before a reader is notified', () => {
  const sessionId = 'record-end-session';
  const seen: Array<number | undefined> = [];
  const { manager, entry } = seededRun({
    onSessionChanged: (ids) => {
      if (!ids.includes(sessionId)) return;
      seen.push(readTurnDurations(sessionId)['turn-1']);
    },
  });
  const track = (manager as unknown as { track: (entry: unknown, message: unknown) => void }).track.bind(manager);
  entry.sessionId = sessionId;
  entry.turnUuid = 'turn-1';
  entry.clock = startTurnClock(Date.now() - 5_000);

  const end = { type: 'turn_end', runId: 'run-1' };
  track(entry, end);

  const durationMs = (end as { durationMs?: number }).durationMs;
  assert.ok(durationMs !== undefined && durationMs >= 5_000);
  assert.deepEqual(seen, [durationMs], 'the record is already stored when onSessionChanged fires');
  assert.equal(readTurnDurations(sessionId)['turn-1'], durationMs);
});

test('turn_end uses Hermit activity time over a runner-provided duration for Hermit-clock runtimes', () => {
  const sessionId = 'record-hermit-duration-session';
  const { manager, entry } = seededRun();
  const track = (manager as unknown as { track: (entry: unknown, message: unknown) => void }).track.bind(manager);
  entry.sessionId = sessionId;
  entry.turnUuid = 'turn-hermit';
  entry.clock = startTurnClock(Date.now() - 5_000);

  const end = { type: 'turn_end', runId: 'run-1', durationMs: 1_234 };
  track(entry, end);

  const durationMs = (end as { durationMs?: number }).durationMs;
  assert.ok(durationMs !== undefined && durationMs >= 5_000, 'the live clock, not the native duration, decides');
  assert.equal(readTurnDurations(sessionId)['turn-hermit'], durationMs);
});

test('a now steer records the old turn before starting the new clock', async () => {
  const sessionId = 'record-steer-session';
  const { manager, entry } = seededRun();
  entry.sessionId = sessionId;
  entry.turnUuid = 'turn-old';
  entry.clock = startTurnClock(Date.now() - 5_000);

  const result = await manager.interject({
    clientId: 'msg-record-1',
    sessionId: 'session-1',
    cwd: stateDir,
    text: 'next',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });

  assert.equal(result.ok, true);
  assert.equal(entry.turnUuid, 'new-turn');
  const recorded = readTurnDurations(sessionId);
  assert.ok((recorded['turn-old'] ?? 0) >= 5_000, 'the cut turn keeps its settled worked time');
  assert.equal(recorded['new-turn'], undefined, 'the new turn is not recorded until it settles');
});

test('a message into a paused run records the paused turn at its frozen value', async () => {
  const sessionId = 'record-paused-steer-session';
  const { manager, entry } = seededRun();
  entry.sessionId = sessionId;
  entry.turnUuid = 'turn-paused';
  entry.paused = true;
  entry.clock = { turnStartedAt: new Date(Date.now() - 10_000).toISOString(), activeMs: 4_000, activeSince: null };

  const result = await manager.interject({
    clientId: 'msg-record-2',
    sessionId: 'session-1',
    cwd: stateDir,
    text: 'next',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });

  assert.equal(result.ok, true);
  assert.equal(readTurnDurations(sessionId)['turn-paused'], 4_000);
  assert.equal(entry.turnUuid, 'new-turn');
  assert.equal(entry.clock.activeMs, 0);
});

test('an automatic native goal turn records the old turn before moving the clock', () => {
  declareHarness('claude-code', ['editResend', 'compact', 'goal'], ALL_MODES, 'native', true);
  try {
    const { manager, entry, goals } = goalFixture();
    const sessionId = 'record-goal-session';
    entry.sessionId = sessionId;
    goals.set(sessionId, { condition: '目标', active: true });
    entry.turnUuid = 'turn-goal-1';
    (entry as unknown as { runtimeTurnId?: string }).runtimeTurnId = 'turn-goal-1';
    entry.clock = startTurnClock(Date.now() - 4_000);
    const track = (manager as unknown as { track: (entry: unknown, message: unknown) => void }).track.bind(manager);

    const started = {
      type: 'assistant_started',
      runId: 'run-1',
      itemId: 'item-goal-2',
      timestamp: null,
      turnId: 'turn-goal-2',
    };
    track(entry, started);

    assert.equal(entry.turnUuid, 'turn-goal-2');
    assert.equal((started as { turnActiveMs?: number }).turnActiveMs, 0, 'the new turn starts from zero');
    const recorded = readTurnDurations(sessionId);
    assert.ok((recorded['turn-goal-1'] ?? 0) >= 4_000, 'the previous automatic turn is recorded');
    assert.equal(recorded['turn-goal-2'], undefined);
  } finally {
    declareHarness('claude-code', ['editResend', 'compact', 'goal'], ALL_MODES, undefined, true);
  }
});

test('a wake-up does not resume the clock until the first model frame arrives', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sessionId = 'record-wake-session';
  const { manager, entry } = seededRun();
  entry.sessionId = sessionId;
  entry.turnUuid = 'turn-wake';
  entry.clock = startTurnClock(Date.now());
  const track = (manager as unknown as { track: (entry: unknown, message: unknown) => void }).track.bind(manager);

  t.mock.timers.tick(5_000);
  const pause = { type: 'turn_pause', runId: 'run-1', sessionId: 'session-1', backgroundTasks: 1 };
  track(entry, pause);
  assert.equal((pause as { turnActiveMs?: number }).turnActiveMs, 5_000);

  // Wake-up was queued (task notification, CLI preparing/retrying); no model
  // frame yet, so this stretch is not working time.
  t.mock.timers.tick(10_000);
  const wake = { type: 'assistant_started', runId: 'run-1', itemId: 'item-wake', timestamp: null };
  track(entry, wake);
  assert.equal((wake as { turnActiveMs?: number }).turnActiveMs, 5_000, 'the frozen bank does not grow while waiting');

  // Once the first frame is in, the segment stays open through retries until
  // the turn pauses again or ends.
  t.mock.timers.tick(3_000);
  const end = { type: 'turn_end', runId: 'run-1' };
  track(entry, end);
  assert.equal((end as { durationMs?: number }).durationMs, 8_000);
  assert.equal(readTurnDurations(sessionId)['turn-wake'], 8_000);
});

test('a native-time runtime keeps its own duration and writes no Hermit record', () => {
  const sessionId = 'record-codex-session';
  const { manager, entry } = codexActive();
  (entry as unknown as { sessionId: string }).sessionId = sessionId;
  entry.turnUuid = 'turn-codex';
  entry.clock = startTurnClock(Date.now() - 5_000);
  const track = (manager as unknown as { track: (entry: unknown, message: unknown) => void }).track.bind(manager);

  const end = { type: 'turn_end', runId: 'run-1', durationMs: 2_345 };
  track(entry, end);

  assert.equal((end as { durationMs?: number }).durationMs, 2_345, 'the runtime duration is not replaced');
  assert.deepEqual(readTurnDurations(sessionId), {});
});

test('a failed duration write does not escape turn_end', async () => {
  const file = path.join(stateDir, 'turn-durations.json');
  const backup = fs.existsSync(file) ? fs.readFileSync(file) : null;
  fs.rmSync(file, { recursive: true, force: true });
  fs.mkdirSync(file);
  try {
    await loadTurnDurations();
    const sessionId = 'record-readonly-session';
    const { manager, entry } = seededRun();
    entry.sessionId = sessionId;
    entry.turnUuid = 'turn-readonly';
    entry.clock = startTurnClock(Date.now() - 2_000);
    const track = (manager as unknown as { track: (entry: unknown, message: unknown) => void }).track.bind(manager);
    const end = { type: 'turn_end', runId: 'run-1' };
    assert.doesNotThrow(() => track(entry, end));
    assert.ok((end as { durationMs?: number }).durationMs! >= 2_000);
    await flushTurnDurations();
    assert.deepEqual(readTurnDurations(sessionId), {});
  } finally {
    fs.rmSync(file, { recursive: true, force: true });
    if (backup) fs.writeFileSync(file, backup);
    await loadTurnDurations();
  }
});

test('prototype-named session and turn ids do not interrupt turn_end', () => {
  for (const key of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    const { manager, entry } = seededRun();
    entry.sessionId = key;
    entry.turnUuid = key;
    entry.clock = startTurnClock(Date.now() - 2_000);
    const track = (manager as unknown as { track: (entry: unknown, message: unknown) => void }).track.bind(manager);
    const end = { type: 'turn_end', runId: 'run-1' };
    assert.doesNotThrow(() => track(entry, end), `turn_end with prototype key ${key}`);
    assert.ok((end as { durationMs?: number }).durationMs! >= 2_000, `duration for key ${key}`);
    assert.deepEqual(readTurnDurations(key), {});
  }
});

type StartInput = Parameters<InstanceType<typeof RunManager>['start']>[0];

function boundaryManager(
  backend: 'claude-code' | 'codex',
  options: {
    log?: LoggerType;
    readSessionFastMode?: (sessionId: string) => boolean | null | undefined;
    readSessionUltracode?: (sessionId: string) => boolean | null | undefined;
  } = {},
) {
  const starts: Record<string, unknown>[] = [];
  const broadcasts: Record<string, unknown>[] = [];
  const optionCalls: Array<{ name: string; value: unknown }> = [];
  const callbackCalls: Array<{ sessionId: string; value: Record<string, unknown> }> = [];
  const startRun = ((options: Record<string, unknown>) => {
    starts.push(options);
    return {
      runId: options.runId,
      sessionId: options.sessionId,
      abort: () => {},
      interrupt: () => {},
      steer: () => null,
      setPermissionMode: async () => {},
      setModel: async () => {},
      setEffort: async () => true,
      setFastMode: async (fastMode: boolean | null) => {
        optionCalls.push({ name: 'fastMode', value: fastMode });
        return typeof fastMode === 'boolean' ? fastMode : false;
      },
      setUltracode: async (ultracode: boolean | null) => {
        optionCalls.push({ name: 'ultracode', value: ultracode });
        return typeof ultracode === 'boolean' ? ultracode : false;
      },
      answerApproval: () => true,
      stopTask: async () => false,
      backgroundTaskCount: () => 0,
    };
  }) as never;
  const manager = new RunManager(
    {
      broadcast: (message: Record<string, unknown>) => broadcasts.push(message),
      notifySessionsChanged: () => {},
      onSessionChanged: () => {},
      resolveBackend: (_sessionId: string | null, requested?: string) => requested ?? backend,
      ...(options.readSessionFastMode ? { readSessionFastMode: options.readSessionFastMode } : {}),
      ...(options.readSessionUltracode ? { readSessionUltracode: options.readSessionUltracode } : {}),
      onOptionsChanged: (sessionId: string, value: Record<string, unknown>) => callbackCalls.push({ sessionId, value }),
    } as never,
    startRun,
    promptStore,
    undefined,
    { ...(options.log ? { log: options.log } : {}) },
  );
  return { manager, starts, broadcasts, optionCalls, callbackCalls };
}

function runInput(overrides: Partial<StartInput> = {}): StartInput {
  return {
    runId: `run-${Math.random().toString(16).slice(2)}`,
    sessionId: null,
    cwd: stateDir,
    text: 'hi',
    permissionMode: 'default',
    images: [],
    ...overrides,
  };
}

function assertRejected(result: ReturnType<InstanceType<typeof RunManager>['start']>, code: string): void {
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, code);
}

test('Codex 拒绝编辑重发，并在启动前就返回稳定错误码', () => {
  const { manager, starts } = boundaryManager('codex');
  const result = manager.start(
    runInput({ sessionId: 'codex-edit', resumeSessionAt: 'row-parent', editFrom: 'row-user' }),
  );
  assertRejected(result, 'edit_resend_unsupported');
  assert.equal(starts.length, 0);
});

test('Codex 的压缩命令进入运行，不再按能力拒绝', () => {
  for (const text of ['/compact', '/compact 保留公开接口']) {
    const { manager, starts } = boundaryManager('codex');
    assert.equal(manager.start(runInput({ text })).ok, true);
    assert.equal(starts.length, 1);
  }
});

test('没有声明 compact 的后端在启动前拒绝 /compact', () => {
  // 两个已发布的运行时都声明了 compact；这条用例用一个只声明 fork 的注册
  // 证明运行边界读的是声明，而不是运行时名字。结束后恢复共享注册。
  declareHarness('codex', ['fork'], ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk']);
  try {
    const { manager, starts } = boundaryManager('codex');
    for (const text of ['/compact', '/compact 保留公开接口']) {
      assertRejected(manager.start(runInput({ text })), 'compact_unsupported');
    }
    assert.equal(starts.length, 0);
    // 提到命令的普通消息不是命令本身，仍应进入运行。
    assert.equal(manager.start(runInput({ text: '解释一下 /compact 是什么' })).ok, true);
    assert.equal(starts.length, 1);
  } finally {
    declareHarness('codex', ['fork', 'compact'], ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk']);
  }
});

test('Codex 拒绝目标命令', () => {
  const { manager, starts } = boundaryManager('codex');
  for (const text of ['/goal', '/goal clear', '/goal 测试全绿']) {
    assertRejected(manager.start(runInput({ text })), 'goal_unsupported');
  }
  assert.equal(starts.length, 0);
});

test('a Codex goal condition is echoed as the prompt that starts it', () => {
  const modes = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk'];
  declareHarness('codex', ['fork', 'compact', 'goal'], modes, 'native');
  try {
    const { manager, starts, broadcasts } = boundaryManager('codex');
    const result = manager.start(runInput({ sessionId: 'codex-goal', text: '/goal 测试全绿' }));
    assert.equal(result.ok, true);
    assert.equal(starts.length, 1);
    // The condition is what the user sent; it reads like any other prompt and
    // gives the empty session its first row instead of the start page.
    const echoed = broadcasts.find((message) => message.type === 'user_item');
    assert.ok(echoed);
    assert.equal((echoed.item as { text: string }).text, '/goal 测试全绿');
    // The runtime consumes the condition as a goal control and writes no
    // transcript row, so the echo is live-only.
    assert.equal((echoed.item as { local?: true }).local, true);
    const snapshot = manager
      .snapshots()
      .find((entry) => entry.seedItems?.some((item) => item.kind === 'user' && item.text === '/goal 测试全绿'));
    assert.equal((snapshot?.seedItems?.[0] as { local?: true } | undefined)?.local, true);

    // A plain prompt and a native `/compact` differ: the former lands in the
    // transcript, the latter goes through the runtime's compaction RPC.
    const plain = manager.start(runInput({ sessionId: 'codex-goal-2', text: '普通消息' }));
    assert.equal(plain.ok, true);
    const plainEcho = [...broadcasts]
      .reverse()
      .find((message) => message.type === 'user_item' && (message.item as { text: string }).text === '普通消息');
    assert.ok(plainEcho);
    assert.equal((plainEcho.item as { local?: true }).local, undefined);
    const compact = manager.start(runInput({ sessionId: 'codex-goal-3', text: '/compact 保留接口' }));
    assert.equal(compact.ok, true);
    const compactEcho = [...broadcasts]
      .reverse()
      .find(
        (message) => message.type === 'user_item' && (message.item as { text: string }).text === '/compact 保留接口',
      );
    assert.ok(compactEcho);
    assert.equal((compactEcho.item as { local?: true }).local, true);
  } finally {
    declareHarness('codex', ['fork', 'compact'], modes);
  }
});

test('a Codex /compact echo is live-only only for the exact command boundary', () => {
  const modes = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk'];
  declareHarness('codex', ['fork', 'compact', 'goal'], modes, 'native');
  try {
    const { manager, broadcasts } = boundaryManager('codex');
    const liveOnly = ['/compact', '/compact 保留接口', '/compact\n保留接口', '  /compact  ', '\n/compact\n'];
    const plain = [
      '/compact继续',
      '/compact。',
      '/compact,',
      '/compact!',
      '/compact(',
      '/compact/foo',
      '/compaction',
      '/compact-x',
    ];
    let index = 0;
    for (const text of [...liveOnly, ...plain]) {
      const result = manager.start(runInput({ sessionId: `codex-compact-${index++}`, text }));
      assert.equal(result.ok, true);
      const echo = [...broadcasts]
        .reverse()
        .find((message) => message.type === 'user_item' && (message.item as { text: string }).text === text);
      assert.ok(echo, `expected an echo for ${JSON.stringify(text)}`);
      const expected = liveOnly.includes(text) ? true : undefined;
      assert.equal((echo.item as { local?: true }).local, expected, JSON.stringify(text));
    }
  } finally {
    declareHarness('codex', ['fork', 'compact'], modes);
  }
});

test('a Claude goal condition is a persisted prompt, not a live-only echo', () => {
  const { manager, broadcasts } = boundaryManager('claude-code');
  const result = manager.start(runInput({ sessionId: 'claude-goal', text: '/goal 测试全绿' }));
  assert.equal(result.ok, true);
  const echoed = broadcasts.find((message) => message.type === 'user_item');
  assert.ok(echoed);
  assert.equal((echoed.item as { text: string }).text, '/goal 测试全绿');
  assert.equal((echoed.item as { local?: true }).local, undefined);
});

test('a Codex goal control is delivered without a bubble', async () => {
  const modes = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk'];
  declareHarness('codex', ['fork', 'compact', 'goal'], modes, 'native');
  try {
    const { manager, broadcasts, entry } = codexActive();
    entry.paused = true;
    const resumed = await manager.interject({
      sessionId: 'session-1',
      cwd: stateDir,
      text: '/goal resume',
      images: [],
      permissionMode: 'default',
      mode: 'now',
    });
    assert.equal(resumed.ok, true);
    assert.equal(
      broadcasts.some((message) => message.type === 'user_item'),
      false,
    );
  } finally {
    declareHarness('codex', ['fork', 'compact'], modes);
  }
});

test('目标命令带图片在启动前被拒绝', () => {
  const { manager, starts } = boundaryManager('claude-code');
  const image = { id: 'img-1', url: '/uploads/img-1.png', mediaType: 'image/png' as const, byteLength: 68 };
  assertRejected(manager.start(runInput({ text: '/goal 测试全绿', images: [image] })), 'goal_attachments_unsupported');
  assert.equal(starts.length, 0);
  // The same condition without an image still reaches the runtime.
  assert.equal(manager.start(runInput({ text: '/goal 测试全绿' })).ok, true);
  assert.equal(starts.length, 1);
});

test('目标命令带会话引用在启动前被拒绝', () => {
  const { manager, starts } = boundaryManager('claude-code');
  const mention = '@[旧会话](hermit-session:c2Vzc2lvbi0x)';
  assertRejected(
    manager.start(runInput({ text: `/goal 参考 ${mention} 的做法` })),
    'goal_session_reference_unsupported',
  );
  assert.equal(starts.length, 0);
});

test('Codex 拒绝没有声明的权限模式', () => {
  const { manager, starts } = boundaryManager('codex');
  assertRejected(manager.start(runInput({ permissionMode: 'auto' })), 'permission_mode_unknown');
  assert.equal(starts.length, 0);
});

test('Codex 的普通回合仍然放行', () => {
  const { manager, starts } = boundaryManager('codex');
  assert.equal(manager.start(runInput({ text: '解释一下 /compact 是什么' })).ok, true);
  assert.equal(starts.length, 1);
  assert.equal(starts[0]!.backend, 'codex');
});

test('Claude 的编辑重发、压缩与目标仍然放行', () => {
  const { manager, starts } = boundaryManager('claude-code');
  assert.equal(
    manager.start(runInput({ sessionId: 'claude-edit', resumeSessionAt: 'row-parent', editFrom: 'row-user' })).ok,
    true,
  );
  assert.equal(manager.start(runInput({ text: '/compact' })).ok, true);
  assert.equal(manager.start(runInput({ text: '/goal 测试全绿' })).ok, true);
  assert.equal(starts.length, 3);
});

test('a draft remembers its creation selection when the session id arrives', () => {
  const created: { sessionId: string; selection: unknown }[] = [];
  let options: Record<string, unknown> = {};
  const startRun = ((input: Record<string, unknown>) => {
    options = input;
    return {
      runId: input.runId,
      sessionId: input.sessionId,
      abort: () => {},
      interrupt: () => {},
      steer: () => null,
      setPermissionMode: async () => {},
      setModel: async () => {},
      setEffort: async () => true,
      answerApproval: () => true,
      stopTask: async () => false,
      backgroundTaskCount: () => 0,
    };
  }) as never;
  const manager = new RunManager(
    {
      broadcast: () => {},
      notifySessionsChanged: () => {},
      onSessionChanged: () => {},
      resolveBackend: (_sessionId: string | null, requested?: string) => requested ?? 'claude-code',
      onSessionCreated: (sessionId: string, selection: unknown) => created.push({ sessionId, selection }),
    } as never,
    startRun,
    promptStore,
  );

  assert.equal(manager.start(runInput({ backend: 'codex', model: 'gpt-5', effort: 'custom-high' })).ok, true);
  const onSession = options.onSession as (sessionId: string) => void;
  onSession('session-new');
  assert.deepEqual(created, [
    {
      sessionId: 'session-new',
      selection: {
        backend: 'codex',
        model: 'gpt-5',
        effort: 'custom-high',
        fastMode: null,
        ultracode: null,
      },
    },
  ]);
  // The same id again, or `/clear` moving to another id, is not a creation.
  onSession('session-new');
  onSession('session-cleared');
  assert.equal(created.length, 1);
});

test('a run records each adopted session id with the opening prompt', () => {
  const adopted: {
    sessionId: string;
    origin: { backend: string; cwd: string; titleSeed: string; startedAt: string; runId: string };
  }[] = [];
  const released: string[] = [];
  let options: Record<string, unknown> = {};
  const startRun = ((input: Record<string, unknown>) => {
    options = input;
    return {
      runId: input.runId,
      sessionId: input.sessionId,
      abort: () => {},
      interrupt: () => {},
      steer: () => null,
      setPermissionMode: async () => {},
      setModel: async () => {},
      setEffort: async () => true,
      answerApproval: () => true,
      stopTask: async () => false,
      backgroundTaskCount: () => 0,
    };
  }) as never;
  const manager = new RunManager(
    {
      broadcast: () => {},
      notifySessionsChanged: () => {},
      onSessionChanged: () => {},
      resolveBackend: (_sessionId: string | null, requested?: string) => requested ?? 'claude-code',
      onSessionAdopted: (sessionId: string, origin: (typeof adopted)[number]['origin']) =>
        adopted.push({ sessionId, origin }),
      onSessionReleased: (sessionId: string) => released.push(sessionId),
    } as never,
    startRun,
    promptStore,
  );

  assert.equal(manager.start(runInput({ runId: 'run-draft', text: '修一下 /compact 的标题' })).ok, true);
  const onSession = options.onSession as (sessionId: string) => void;
  onSession('session-new');
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0]!.sessionId, 'session-new');
  assert.equal(adopted[0]!.origin.runId, 'run-draft');
  assert.equal(adopted[0]!.origin.backend, 'claude-code');
  assert.equal(adopted[0]!.origin.cwd, stateDir);
  assert.equal(adopted[0]!.origin.titleSeed, '修一下 /compact 的标题');
  assert.ok(Date.parse(adopted[0]!.origin.startedAt) > 0);

  // The same id announced again does not rewrite the record.
  onSession('session-new');
  assert.equal(adopted.length, 1);

  // `/clear` moving the run to a new id records the new id without carrying
  // the control command over as its title.
  onSession('session-cleared');
  assert.equal(adopted.length, 2);
  assert.equal(adopted[1]!.sessionId, 'session-cleared');
  assert.equal(adopted[1]!.origin.titleSeed, '');
  assert.equal(adopted[1]!.origin.cwd, stateDir);
  assert.deepEqual(released, ['session-new']);
});

test('a stale origin record restarts a fresh Claude session under the same id', async () => {
  const sessionId = 'stale-claude-session';
  await recordSessionOrigin(sessionId, {
    backend: 'claude-code',
    projectPath: stateDir,
    titleSeed: '旧提示词',
    startedAt: '2026-01-02T00:00:00.000Z',
    runId: 'run-test',
  });
  const starts: Record<string, unknown>[] = [];
  const released: string[] = [];
  const adopted: { sessionId: string; origin: Record<string, unknown> }[] = [];
  let options: Record<string, unknown> = {};
  const startRun = ((input: Record<string, unknown>) => {
    options = input;
    starts.push(input);
    return {
      runId: input.runId,
      sessionId: input.sessionId,
      abort: () => {},
      interrupt: () => {},
      steer: () => null,
      setPermissionMode: async () => {},
      setModel: async () => {},
      setEffort: async () => true,
      answerApproval: () => true,
      stopTask: async () => false,
      backgroundTaskCount: () => 0,
    };
  }) as never;
  const manager = new RunManager(
    {
      broadcast: () => {},
      notifySessionsChanged: () => {},
      onSessionChanged: () => {},
      resolveBackend: (_sessionId: string | null, requested?: string) => requested ?? 'claude-code',
      hasRuntimeSession: () => false,
      onSessionReleased: (id: string) => released.push(id),
      onSessionAdopted: (id: string, origin: Record<string, unknown>) => adopted.push({ sessionId: id, origin }),
    } as never,
    startRun,
    promptStore,
  );

  const result = manager.start(runInput({ sessionId, text: '新的提示词' }));
  assert.equal(result.ok, true);
  assert.equal(starts.length, 1);
  assert.equal(starts[0]!.freshSession, true);
  assert.equal(released.length, 0);

  // The SDK keeps the preset id; announcing the same id still refreshes the
  // record because the conversation is a new one.
  const onSession = options.onSession as (id: string) => void;
  onSession(sessionId);
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0]!.origin.titleSeed, '新的提示词');
  assert.equal(adopted[0]!.origin.runId, starts[0]!.runId);
  assert.equal(adopted[0]!.origin.replaceTitle, true);
});

test('a stale origin record on a runtime without preset ids is released and refused', async () => {
  const sessionId = 'stale-codex-session';
  await recordSessionOrigin(sessionId, {
    backend: 'codex',
    projectPath: stateDir,
    titleSeed: '旧提示词',
    startedAt: '2026-01-02T00:00:00.000Z',
    runId: 'run-test',
  });
  const starts: Record<string, unknown>[] = [];
  const released: string[] = [];
  const startRun = ((input: Record<string, unknown>) => {
    starts.push(input);
    return {};
  }) as never;
  const manager = new RunManager(
    {
      broadcast: () => {},
      notifySessionsChanged: () => {},
      onSessionChanged: () => {},
      resolveBackend: (_sessionId: string | null, requested?: string) => requested ?? 'codex',
      hasRuntimeSession: () => false,
      onSessionReleased: (id: string) => released.push(id),
    } as never,
    startRun,
    promptStore,
  );

  const result = manager.start(runInput({ sessionId, backend: 'codex' }));
  assertRejected(result, 'session_missing');
  assert.equal(starts.length, 0);
  assert.deepEqual(released, [sessionId]);
});

test('a stale origin record with a real runtime session is resumed normally', async () => {
  const sessionId = 'live-claude-session';
  await recordSessionOrigin(sessionId, {
    backend: 'claude-code',
    projectPath: stateDir,
    titleSeed: '旧提示词',
    startedAt: '2026-01-02T00:00:00.000Z',
    runId: 'run-test',
  });
  const starts: Record<string, unknown>[] = [];
  const released: string[] = [];
  const startRun = ((input: Record<string, unknown>) => {
    starts.push(input);
    return {
      runId: input.runId,
      sessionId: input.sessionId,
      abort: () => {},
      interrupt: () => {},
      steer: () => null,
      setPermissionMode: async () => {},
      setModel: async () => {},
      setEffort: async () => true,
      answerApproval: () => true,
      stopTask: async () => false,
      backgroundTaskCount: () => 0,
    };
  }) as never;
  const manager = new RunManager(
    {
      broadcast: () => {},
      notifySessionsChanged: () => {},
      onSessionChanged: () => {},
      resolveBackend: (_sessionId: string | null, requested?: string) => requested ?? 'claude-code',
      hasRuntimeSession: () => true,
      onSessionReleased: (id: string) => released.push(id),
    } as never,
    startRun,
    promptStore,
  );

  assert.equal(manager.start(runInput({ sessionId })).ok, true);
  assert.equal(starts[0]!.freshSession, undefined);
  assert.deepEqual(released, []);
});

test('a native goal seeds its title with the condition, not the command syntax', () => {
  const modes = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk'];
  declareHarness('codex', ['fork', 'compact', 'goal'], modes, 'native');
  try {
    const adopted: { titleSeed: string }[] = [];
    let captured: Record<string, unknown> = {};
    const startRun = ((input: Record<string, unknown>) => {
      captured = input;
      return {
        runId: input.runId,
        sessionId: input.sessionId,
        abort: () => {},
        interrupt: () => {},
        steer: () => null,
        setPermissionMode: async () => {},
        setModel: async () => {},
        setEffort: async () => true,
        answerApproval: () => true,
        stopTask: async () => false,
        backgroundTaskCount: () => 0,
      };
    }) as never;
    const manager = new RunManager(
      {
        broadcast: () => {},
        notifySessionsChanged: () => {},
        onSessionChanged: () => {},
        resolveBackend: (_sessionId: string | null, requested?: string) => requested ?? 'codex',
        onSessionAdopted: (_id: string, origin: { titleSeed: string }) => adopted.push(origin),
      } as never,
      startRun,
      promptStore,
    );

    assert.equal(manager.start(runInput({ backend: 'codex', text: '/goal 测试全绿' })).ok, true);
    const onSession = captured.onSession as (id: string) => void;
    onSession('goal-session-1');
    assert.equal(adopted[0]!.titleSeed, '测试全绿');

    assert.equal(manager.start(runInput({ backend: 'codex', text: '/goal clear' })).ok, true);
    const onClear = captured.onSession as (id: string) => void;
    onClear('goal-session-2');
    assert.equal(adopted[1]!.titleSeed, '');
  } finally {
    declareHarness('codex', ['fork', 'compact'], modes);
  }
});

/* --------------------- 旧状态与新入口的边界 --------------------- */

/**
 * An upgraded session can still carry a mode its runtime dropped. That stored
 * value must not win over the client's current choice, or every send fails
 * before the turn starts. An explicit request for the dropped mode is still an
 * error: the client asked for semantics this runtime cannot run.
 */
test('a stale stored auto on Codex is corrected instead of bricking the session', async () => {
  await setSessionModeState('session-codex-stale', {
    permissionMode: 'auto',
    planBaseMode: null,
    bypassAvailable: false,
  });
  const { manager, starts } = boundaryManager('codex');
  const result = manager.start(
    runInput({ sessionId: 'session-codex-stale', backend: 'codex', permissionMode: 'default' }),
  );
  assert.equal(result.ok, true);
  assert.equal((starts[0] as { permissionMode?: string }).permissionMode, 'default');

  const deadline = Date.now() + 3_000;
  while (getSessionState('session-codex-stale').permissionMode !== 'default' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(getSessionState('session-codex-stale').permissionMode, 'default');
});

test('an explicit unsupported mode is still refused on Codex', () => {
  const { manager, starts } = boundaryManager('codex');
  const result = manager.start(
    runInput({ sessionId: 'session-codex-stale', backend: 'codex', permissionMode: 'auto' }),
  );
  assertRejected(result, 'permission_mode_unknown');
  assert.equal(starts.length, 0);
});

/**
 * The mode file is written under a cross-process lock. A send that arrives
 * while that write is still waiting must launch under the choice the process
 * already accepted, not the old mode the file still holds.
 */
test('a send during an in-flight mode write launches under the accepted mode', async () => {
  const { manager, starts } = boundaryManager('claude-code');
  const sessionId = 'session-mode-in-flight';
  await setSessionModeState(sessionId, {
    permissionMode: 'plan',
    planBaseMode: 'default',
    bypassAvailable: false,
  });

  let release: () => void = () => {};
  const held = withFileLock(
    STATE_FILE,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const changing = manager.setSessionMode(sessionId, 'acceptEdits');
  try {
    // `setSessionMode` accepted the choice before awaiting the write.
    const result = manager.start(runInput({ sessionId, permissionMode: 'default' }));
    assert.equal(result.ok, true);
    assert.equal((starts[0] as { permissionMode?: string }).permissionMode, 'acceptEdits');
  } finally {
    release();
    await held;
    await changing;
  }
  // The run's own fire-and-forget write carries the same mode; wait for it.
  const deadline = Date.now() + 3_000;
  while (getSessionState(sessionId).permissionMode !== 'acceptEdits' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(getSessionState(sessionId).permissionMode, 'acceptEdits');
});

test('the older of two queued mode writes cannot revert the newer choice', async () => {
  const { manager } = boundaryManager('claude-code');
  const sessionId = 'session-mode-write-order';
  await setSessionModeState(sessionId, {
    permissionMode: 'plan',
    planBaseMode: null,
    bypassAvailable: false,
  });

  let release: () => void = () => {};
  const held = withFileLock(
    STATE_FILE,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const older = manager.setSessionMode(sessionId, 'acceptEdits');
  const newer = manager.setSessionMode(sessionId, 'bypassPermissions');
  release();
  await held;
  await older;
  await newer;
  assert.equal(getSessionState(sessionId).permissionMode, 'bypassPermissions');
});

/** Interject and send-now steer text straight into a live turn. */
function codexActive() {
  const fixture = seededRun();
  const entry = (
    fixture.manager as unknown as {
      runs: Map<
        string,
        {
          backend?: string;
          paused: boolean;
          turnUuid: string;
          clock: { turnStartedAt: string; activeMs: number; activeSince: number | null };
          handle: {
            steer: (input: unknown) => string | null | Promise<string | null>;
            steerOpensTurn?: boolean;
            workedTime?: 'hermit' | 'native';
          };
        }
      >;
    }
  ).runs.get('run-1')!;
  entry.backend = 'codex';
  // Codex's turn/steer folds the message into the running turn.
  entry.handle.steerOpensTurn = false;
  // Codex reports its own turn duration; Hermit records nothing for it.
  entry.handle.workedTime = 'native';
  return { ...fixture, entry };
}

test('a Codex interject queues /compact instead of steering it as text', async () => {
  const { manager, entry } = codexActive();
  entry.paused = true;
  // The Codex handle refuses to steer a compact into the open turn; the
  // manager then keeps it in its own queue for the next turn.
  entry.handle.steer = () => null;
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '/compact',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.equal(result.ok, true);
  const queues = (manager as unknown as { queues: Map<string, { items: { text: string }[] }> }).queues;
  assert.deepEqual(
    queues.get('s:session-1')?.items.map((item) => item.text),
    ['/compact'],
  );
});

test('a Codex queued /goal is refused without entering the queue', async () => {
  const { manager } = codexActive();
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '/goal 测试全绿',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.deepEqual(result, { ok: false, error: '这个运行时不支持目标', code: 'goal_unsupported' });
  const queues = (manager as unknown as { queues: Map<string, { items: unknown[] }> }).queues;
  assert.equal(queues.get('s:session-1')?.items.length ?? 0, 0);
});

test('a goal interject with images is refused before it steers or queues', async () => {
  const { manager, entry } = seededRun();
  let steered = 0;
  entry.handle.steer = () => {
    steered += 1;
    return 'new-turn';
  };
  const image = { id: 'img-1', url: '/uploads/img-1.png', mediaType: 'image/png' as const, byteLength: 68 };
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '/goal 测试全绿',
    images: [image],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.deepEqual(result, {
    ok: false,
    error: '目标是完成条件，只接受文字；请先移除图片',
    code: 'goal_attachments_unsupported',
  });
  const queues = (manager as unknown as { queues: Map<string, { items: unknown[] }> }).queues;
  assert.equal(queues.get('s:session-1')?.items.length ?? 0, 0);
  // The refused message never reached the live turn either.
  assert.equal(steered, 0);
});

test('an empty slash goal interject is refused before it steers or creates pending', async () => {
  const { manager, entry } = seededRun();
  let steered = 0;
  entry.handle.steer = () => {
    steered += 1;
    return 'new-turn';
  };
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '/goal   ',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.deepEqual(result, { ok: false, error: '请填写目标条件', code: 'goal_condition_missing' });
  const queues = (manager as unknown as { queues: Map<string, { items: unknown[] }> }).queues;
  assert.equal(queues.get('s:session-1')?.items.length ?? 0, 0);
  assert.equal(steered, 0);
  assert.deepEqual(manager.pendingGoalSessionIds(), []);
});

test('a goal interject with a session reference is refused before it steers', async () => {
  const { manager, entry } = seededRun();
  let steered = 0;
  entry.handle.steer = () => {
    steered += 1;
    return 'new-turn';
  };
  const mention = '@[旧会话](hermit-session:c2Vzc2lvbi0x)';
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: `/goal 参考 ${mention} 的做法`,
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.deepEqual(result, {
    ok: false,
    error: '目标条件不能引用其他会话，请改为文字描述',
    code: 'goal_session_reference_unsupported',
  });
  assert.equal(steered, 0);
});

test('send-now keeps a queued goal with images in the queue', async () => {
  const { manager, entry } = seededRun();
  // The active run carries the backend the queued message will steer into.
  (entry as unknown as { backend?: string }).backend = 'claude-code';
  const queues = (
    manager as unknown as {
      queues: Map<
        string,
        {
          sessionId: string;
          items: { id: string; text: string; sessionId: string; imageIds: string[] }[];
          paused: boolean;
        }
      >;
    }
  ).queues;
  queues.set('s:session-1', {
    sessionId: 'session-1',
    items: [{ id: 'q-goal', sessionId: 'session-1', text: '/goal 测试全绿', imageIds: ['img-1'] }],
    paused: false,
  });
  const result = await manager.queueSendNow('session-1', 'run-1', 'q-goal');
  assert.deepEqual(result, {
    ok: false,
    error: '目标是完成条件，只接受文字；请先移除图片',
    code: 'goal_attachments_unsupported',
  });
  assert.deepEqual(
    queues.get('s:session-1')?.items.map((item) => item.id),
    ['q-goal'],
  );
});

test('send-now keeps a queued Codex /compact when the live turn cannot take it', async () => {
  const { manager, entry } = codexActive();
  entry.handle.steer = () => null;
  const queues = (
    manager as unknown as {
      queues: Map<
        string,
        {
          sessionId: string;
          items: { id: string; text: string; sessionId: string; imageIds: string[] }[];
          paused: boolean;
        }
      >;
    }
  ).queues;
  queues.set('s:session-1', {
    sessionId: 'session-1',
    items: [{ id: 'q-compact', sessionId: 'session-1', text: '/compact', imageIds: [] }],
    paused: false,
  });
  const result = await manager.queueSendNow('session-1', 'run-1', 'q-compact');
  // The message stays queued so the user can send it once the turn ends.
  assert.deepEqual(result, { ok: false, error: '当前运行已结束，请重新发送', code: 'run_not_active' });
  assert.deepEqual(
    queues.get('s:session-1')?.items.map((item) => item.id),
    ['q-compact'],
  );
});

test('a refused steer never shows a bubble; the text stays queued or in place', async () => {
  const { manager, entry, broadcasts } = codexActive();
  // The runtime answers `turn/steer` with an error (the turn ended between
  // the client's decision and the request). The message was never delivered,
  // so it must not be shown as a sent bubble.
  entry.handle.steer = () => Promise.reject(new Error('turn not found'));
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: 'steer me',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.equal(result.ok, true);
  assert.equal(
    broadcasts.some((message) => message.type === 'user_item'),
    false,
  );
  const queues = (manager as unknown as { queues: Map<string, { items: { text: string; [key: string]: unknown }[] }> })
    .queues;
  assert.deepEqual(
    queues.get('s:session-1')?.items.map((item) => item.text),
    ['steer me'],
  );

  // Send-now removes the queue item only after delivery; a refusal must leave
  // it exactly where the user put it.
  queues.get('s:session-1')!.items = [
    {
      id: 'q1',
      sessionId: 'session-1',
      cwd: stateDir,
      text: 'keep me',
      imageIds: [],
      backend: 'codex',
      createdAt: new Date().toISOString(),
    },
  ];
  const sent = await manager.queueSendNow('session-1', 'run-1', 'q1');
  assert.deepEqual(sent, { ok: false, error: '当前运行已结束，请重新发送', code: 'run_not_active' });
  assert.deepEqual(
    queues.get('s:session-1')?.items.map((item) => item.text),
    ['keep me'],
  );
});

test('a steer cancelled while assembling stays in the queue and send-now puts the item back', async () => {
  const { manager, entry } = codexActive();
  entry.handle.steer = () => Promise.resolve(null);
  const mention = '@[旧会话](hermit-session:c2Vzc2lvbi0x)';
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: `参考 ${mention}`,
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.equal(result.ok, true);
  const queues = (manager as unknown as { queues: Map<string, { items: { id: string; text: string }[] }> }).queues;
  const queued = queues.get('s:session-1')!;
  assert.deepEqual(
    queued.items.map((item) => item.text),
    [`参考 ${mention}`],
  );
  const id = queued.items[0]!.id;
  const sent = await manager.queueSendNow('session-1', 'run-1', id);
  assert.deepEqual(sent, { ok: false, error: '当前运行已结束，请重新发送', code: 'run_not_active' });
  assert.deepEqual(
    queued.items.map((item) => item.id),
    [id],
  );
});

test('Claude interject still accepts /compact', async () => {
  const { manager, entry } = seededRun();
  (entry as unknown as { backend?: string }).backend = 'claude-code';
  entry.paused = true;
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '/compact',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.equal(result.ok, true);
});

/* --------------------- 队列释放保留运行时 --------------------- */

/**
 * A draft's first turn can fail before it adopts a session id (for example
 * `thread/start` on an unauthenticated Codex). The messages queued behind it
 * must still run on the runtime that turn used: releasing them with no session
 * id used to fall back to the default runtime and start a Claude Code
 * conversation with different provider and billing.
 */
function queueReleaseFixture() {
  const starts: Record<string, unknown>[] = [];
  const sessionBackends = new Map<string, 'claude-code' | 'codex'>();
  const startRun = ((options: Record<string, unknown>) => {
    starts.push(options);
    return {
      runId: options.runId,
      sessionId: options.sessionId,
      abort: () => {},
      interrupt: () => {},
      steer: () => null,
      setPermissionMode: async () => {},
      setModel: async () => {},
      setEffort: async () => true,
      answerApproval: () => true,
      stopTask: async () => false,
      backgroundTaskCount: () => 0,
    };
  }) as never;
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
      // Mirrors `index.ts`: a session id wins, otherwise the requested runtime
      // is used and the default is only a last resort.
      resolveBackend: (sessionId: string | null, requested?: string) =>
        (sessionId ? sessionBackends.get(sessionId) : undefined) ?? requested ?? 'claude-code',
    } as never,
    startRun,
    promptStore,
  );
  return { manager, starts, sessionBackends };
}

function seedDraftRun(manager: InstanceType<typeof RunManager>, backend: 'claude-code' | 'codex') {
  const entry = {
    handle: { steer: () => null, abort: () => {} },
    runId: 'draft-run',
    sessionId: null,
    backend,
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    turnUuid: 'turn-1',
    clock: startTurnClock(Date.now()),
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  (manager as unknown as { runs: Map<string, unknown> }).runs.set('draft-run', entry);
  return entry;
}

test('an interject starts and reports a preallocated run id for now and queue', async () => {
  const { manager, starts } = queueReleaseFixture();
  const now = await manager.interject({
    clientId: 'prealloc-now',
    sessionId: null,
    newRunId: 'run-new-now',
    cwd: stateDir,
    text: 'hello',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.equal(now.ok, true);
  assert.equal(now.runId, 'run-new-now');
  assert.equal(starts[0]!.runId, 'run-new-now');

  const entry = seedDraftRun(manager, 'claude-code');
  (entry as { endedAt?: string }).endedAt = new Date().toISOString();
  const queued = await manager.interject({
    clientId: 'prealloc-queue',
    sessionId: null,
    runId: 'draft-run',
    newRunId: 'run-new-queue',
    cwd: stateDir,
    text: 'queued',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.equal(queued.ok, true);
  assert.equal(queued.runId, 'run-new-queue');
  assert.equal(starts[1]!.runId, 'run-new-queue');
});

test('an interject for an idle session never steers another session run named by runId', async () => {
  const { manager, starts } = queueReleaseFixture();
  let steered = false;
  const other = {
    handle: {
      steer: () => {
        steered = true;
        return 'bad';
      },
      abort: () => {},
    },
    runId: 'run-other',
    sessionId: 'session-other',
    backend: 'claude-code',
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    turnUuid: 'turn-other',
    clock: startTurnClock(Date.now()),
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  const privateState = manager as unknown as {
    runs: Map<string, unknown>;
    runBySession: Map<string, string>;
  };
  privateState.runs.set('run-other', other);
  privateState.runBySession.set('session-other', 'run-other');

  const result = await manager.interject({
    clientId: 'cross-session',
    sessionId: 'session-a',
    runId: 'run-other',
    cwd: stateDir,
    text: 'hello',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.equal(steered, false);
  assert.equal(result.ok, true);
  assert.notEqual(result.runId, 'run-other');
  assert.equal(starts.length, 1);
  assert.equal(starts[0]!.sessionId, 'session-a');
  assert.equal(starts[0]!.runId, result.runId);
});

test('a draft queue released without a session id keeps the runtime it was queued on', async () => {
  const { manager, starts } = queueReleaseFixture();
  const entry = seedDraftRun(manager, 'codex');

  const queued = await manager.interject({
    clientId: 'queued-on-codex',
    sessionId: null,
    runId: 'draft-run',
    cwd: stateDir,
    text: 'follow up',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.equal(queued.ok, true);
  assert.equal(starts.length, 0, 'the message waits behind the live turn');

  // The first turn fails before `thread/start` yields a session id.
  (entry as { endedAt?: string }).endedAt = new Date().toISOString();
  assert.equal(await manager.queueResume(null, 'draft-run'), true);

  assert.equal(starts.length, 1);
  assert.equal(starts[0]!.sessionId, null);
  assert.equal(starts[0]!.backend, 'codex');
});

test('a released queue item never overrides the session it belongs to', async () => {
  const { manager, starts, sessionBackends } = queueReleaseFixture();
  sessionBackends.set('session-codex', 'codex');
  const queues = (
    manager as unknown as {
      queues: Map<string, { sessionId: string; items: Record<string, unknown>[]; paused: boolean }>;
    }
  ).queues;
  queues.set('s:session-codex', {
    sessionId: 'session-codex',
    items: [
      {
        id: 'q-session',
        sessionId: 'session-codex',
        cwd: stateDir,
        text: 'queued',
        imageIds: [],
        permissionMode: 'default',
        backend: 'claude-code',
        createdAt: new Date().toISOString(),
      },
    ],
    paused: false,
  });

  assert.equal(await manager.queueResume('session-codex', null), true);
  assert.equal(starts.length, 1);
  assert.equal(starts[0]!.backend, 'codex', 'the session backend wins over the queued hint');
});

test('a queued draft keeps its runtime across a queue reload', async () => {
  const { manager } = queueReleaseFixture();
  seedDraftRun(manager, 'codex');
  await manager.interject({
    clientId: 'persisted-draft',
    sessionId: null,
    runId: 'draft-run',
    cwd: stateDir,
    text: 'persist me',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  await new Promise((resolve) => setTimeout(resolve, 400));

  const { QUEUE_FILE } = await import('../config.js');
  const stored = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')) as {
    queues: { items: { id: string; backend?: string }[] }[];
  };
  const item = stored.queues.flatMap((queue) => queue.items).find((entry) => entry.id === 'persisted-draft');
  assert.equal(item?.backend, 'codex');

  const reloaded = new RunManager({ broadcast: () => {}, onSessionChanged: () => {} } as never, noHarness, promptStore);
  const restored = (
    reloaded as unknown as {
      queues: Map<string, { items: { id: string; backend?: string }[] }>;
    }
  ).queues.get('d:draft-run');
  assert.equal(restored?.items.find((entry) => entry.id === 'persisted-draft')?.backend, 'codex');
});

/* --------------------- 旧版 queue.json 的图片补解析 --------------------- */

function legacyImageFixture() {
  const buffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const saved = saveAttachmentBuffer(buffer, 'legacy.jpg');
  assert.ok(saved.image);
  return { image: saved.image, buffer };
}

/** The pre-`resolvedImages` queue format: only `imageIds` was persisted. */
function writeLegacyImageQueue(options: { sessionId: string; itemId: string; imageIds: string[] }): void {
  fs.writeFileSync(
    QUEUE_FILE,
    JSON.stringify({
      queues: [
        {
          sessionId: options.sessionId,
          paused: true,
          items: [
            {
              id: options.itemId,
              sessionId: options.sessionId,
              cwd: stateDir,
              text: 'legacy image message',
              imageIds: options.imageIds,
              permissionMode: 'default',
              createdAt: new Date().toISOString(),
            },
          ],
        },
      ],
    }),
  );
}

function expectResolvedImage(images: unknown, image: { id: string }, buffer: Buffer): void {
  assert.ok(Array.isArray(images));
  assert.equal(images.length, 1);
  const ref = images[0] as { id: string; mediaType: string; byteLength: number };
  assert.equal(ref.id, image.id);
  assert.equal(ref.mediaType, 'image/jpeg');
  assert.equal(ref.byteLength, buffer.length);
}

test('a legacy queue restored from disk resolves its images on resume', async (t) => {
  const { image, buffer } = legacyImageFixture();
  writeLegacyImageQueue({ sessionId: 'legacy-resume', itemId: 'legacy-resume-item', imageIds: [image.id] });
  t.after(() => fs.rmSync(QUEUE_FILE, { force: true }));
  const { manager, starts } = queueReleaseFixture();

  assert.equal(await manager.queueResume('legacy-resume', null), true);
  assert.equal(starts.length, 1);
  expectResolvedImage(starts[0]!.images, image, buffer);
  assert.equal(starts[0]!.sessionId, 'legacy-resume');
  manager.shutdown();
});

test('a legacy queue item sent now without a live run resolves its images', async (t) => {
  const { image, buffer } = legacyImageFixture();
  writeLegacyImageQueue({ sessionId: 'legacy-send', itemId: 'legacy-send-item', imageIds: [image.id] });
  t.after(() => fs.rmSync(QUEUE_FILE, { force: true }));
  const { manager, starts } = queueReleaseFixture();

  assert.equal((await manager.queueSendNow('legacy-send', null, 'legacy-send-item')).ok, true);
  assert.equal(starts.length, 1);
  expectResolvedImage(starts[0]!.images, image, buffer);
  manager.shutdown();
});

test('a legacy queue item with a missing attachment still sends the images it has', async (t) => {
  const { image, buffer } = legacyImageFixture();
  writeLegacyImageQueue({
    sessionId: 'legacy-missing',
    itemId: 'legacy-missing-item',
    imageIds: ['0'.repeat(64), image.id],
  });
  t.after(() => fs.rmSync(QUEUE_FILE, { force: true }));
  const { manager, starts } = queueReleaseFixture();

  assert.equal(await manager.queueResume('legacy-missing', null), true);
  assert.equal(starts.length, 1);
  expectResolvedImage(starts[0]!.images, image, buffer);
  manager.shutdown();
});

test('a legacy queue item sent now into a live run steers with its images', async (t) => {
  const { image, buffer } = legacyImageFixture();
  writeLegacyImageQueue({ sessionId: 'session-1', itemId: 'legacy-steer', imageIds: [image.id] });
  t.after(() => fs.rmSync(QUEUE_FILE, { force: true }));
  const { manager, entry } = codexActive();
  const steered: Array<{ images?: unknown }> = [];
  entry.handle.steer = (input: unknown) => {
    steered.push(input as { images?: unknown });
    return 'new-turn';
  };

  const result = await manager.queueSendNow('session-1', 'run-1', 'legacy-steer');
  assert.equal(result.ok, true);
  assert.equal(steered.length, 1);
  expectResolvedImage(steered[0]!.images, image, buffer);
  manager.shutdown();
});

test('a legacy queue item resolves its images before a synchronous dispatch', async (t) => {
  const { image, buffer } = legacyImageFixture();
  writeLegacyImageQueue({ sessionId: 'legacy-sync', itemId: 'legacy-sync-item', imageIds: [image.id] });
  t.after(() => fs.rmSync(QUEUE_FILE, { force: true }));
  const { manager, starts } = queueReleaseFixture();
  const queues = (manager as unknown as { queues: Map<string, { paused: boolean }> }).queues;
  const queue = queues.get('s:legacy-sync');
  assert.ok(queue);
  queue.paused = false;

  (manager as unknown as { dispatchNext: (sessionId: string) => string | null }).dispatchNext('legacy-sync');
  assert.equal(starts.length, 0, 'attachment resolution runs off the synchronous dispatch path');
  for (let i = 0; i < 100 && starts.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(starts.length, 1);
  expectResolvedImage(starts[0]!.images, image, buffer);
  manager.shutdown();
});

test('queue state broadcasts omit the server-only resolved images', (t) => {
  const broadcasts: Array<Record<string, unknown>> = [];
  const manager = new RunManager(
    { broadcast: (message: Record<string, unknown>) => broadcasts.push(message), onSessionChanged: () => {} } as never,
    noHarness,
    promptStore,
  );
  t.after(() => fs.rmSync(QUEUE_FILE, { force: true }));
  const queue = {
    sessionId: 'wire-session',
    items: [
      {
        id: 'wire-item',
        sessionId: 'wire-session',
        cwd: stateDir,
        text: 'hello',
        imageIds: ['img-wire'],
        resolvedImages: [{ id: 'img-wire', url: '/api/attachments/img-wire', mediaType: 'image/jpeg', byteLength: 4 }],
        permissionMode: 'default',
        createdAt: new Date().toISOString(),
      },
    ],
    paused: true,
  };
  (manager as unknown as { queues: Map<string, unknown> }).queues.set('s:wire-session', queue);

  assert.equal(manager.queueEdit('wire-session', null, 'wire-item', 'edited'), true);
  const state = manager.queueState('wire-session');
  assert.ok(state);
  assert.equal(Object.hasOwn(state.items[0]!, 'resolvedImages'), false);
  assert.deepEqual(state.items[0]!.imageIds, ['img-wire']);
  const frame = broadcasts.find((message) => message.type === 'queue_state') as
    | { state?: { items: Record<string, unknown>[] } }
    | undefined;
  assert.ok(frame?.state);
  assert.equal(Object.hasOwn(frame.state.items[0]!, 'resolvedImages'), false);
  assert.equal(JSON.stringify(frame).includes('resolvedImages'), false);
  manager.shutdown();
});

function activityFixture() {
  const events: Array<{ sessionId: string; activity: unknown }> = [];
  const stateChanges: string[] = [];
  let refreshedTasks: unknown[] | null = null;
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
      onSessionActivity: (sessionId: string, activity: unknown) => events.push({ sessionId, activity }),
      onSessionStateChanged: (sessionId: string) => stateChanges.push(sessionId),
    } as never,
    noHarness,
    promptStore,
  );
  let liveTasks = 0;
  const entry = {
    handle: {
      abort: () => {},
      interrupt: () => {},
      steer: () => null,
      answerPermission: () => true,
      tasks: {
        liveCount: () => liveTasks,
        snapshot: () => [],
        refresh: async () => refreshedTasks,
      },
    },
    runId: 'run-activity',
    sessionId: 'session-activity',
    backend: 'claude-code',
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    turnUuid: 'turn-activity',
    clock: startTurnClock(Date.now()),
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  const runs = (manager as unknown as { runs: Map<string, unknown> }).runs;
  runs.set(entry.runId, entry);
  (manager as unknown as { runBySession: Map<string, string> }).runBySession.set(entry.sessionId, entry.runId);
  const emit = (message: unknown) =>
    (manager as unknown as { emit: (entry: unknown, message: unknown) => void }).emit(entry, message);
  return {
    manager,
    entry,
    events,
    stateChanges,
    emit,
    setLiveTasks: (count: number) => {
      liveTasks = count;
    },
    setRefreshedTasks: (tasks: unknown[] | null) => {
      refreshedTasks = tasks;
    },
  };
}

test('a run publishes its current step, waiting states, and a final clear', () => {
  const fixture = activityFixture();
  assert.deepEqual(fixture.manager.sessionActivity('session-activity'), { kind: 'waiting', reason: 'model' });
  fixture.emit({
    type: 'block_started',
    runId: 'run-activity',
    itemId: 'item-1',
    blockId: 'b1',
    block: { kind: 'tool', id: 'b1', name: 'Read', input: { file_path: '/a' }, running: true },
  });
  assert.deepEqual(fixture.manager.sessionActivity('session-activity'), {
    kind: 'tool',
    name: 'Read',
    input: { file_path: '/a' },
  });
  assert.deepEqual(fixture.events.at(-1), {
    sessionId: 'session-activity',
    activity: { kind: 'tool', name: 'Read', input: { file_path: '/a' } },
  });

  fixture.emit({
    type: 'permission_request',
    runId: 'run-activity',
    requestId: 'p1',
    backend: 'claude-code',
    toolName: 'Bash',
    toolUseId: null,
    input: {},
  });
  assert.deepEqual(fixture.manager.sessionActivity('session-activity'), { kind: 'waiting', reason: 'user' });
  fixture.manager.answerPermission('p1', true, false);
  assert.deepEqual(fixture.manager.sessionActivity('session-activity'), {
    kind: 'tool',
    name: 'Read',
    input: { file_path: '/a' },
  });

  fixture.emit({
    type: 'tool_result',
    runId: 'run-activity',
    itemId: 'item-1',
    blockId: 'b1',
    result: 'ok',
    isError: false,
  });
  assert.deepEqual(fixture.manager.sessionActivity('session-activity'), { kind: 'waiting', reason: 'model' });

  fixture.setLiveTasks(1);
  fixture.emit({ type: 'turn_pause', runId: 'run-activity', sessionId: 'session-activity', backgroundTasks: 1 });
  assert.deepEqual(fixture.manager.sessionActivity('session-activity'), {
    kind: 'waiting',
    reason: 'background',
  });
  fixture.setLiveTasks(0);
  fixture.emit({ type: 'background_tasks', runId: 'run-activity', sessionId: 'session-activity', tasks: [] });
  assert.deepEqual(fixture.manager.sessionActivity('session-activity'), { kind: 'waiting', reason: 'resume' });

  fixture.emit({ type: 'turn_end', runId: 'run-activity', sessionId: 'session-activity' });
  assert.equal(fixture.manager.sessionActivity('session-activity'), null);
  assert.deepEqual(fixture.events.at(-1), { sessionId: 'session-activity', activity: null });
  fixture.manager.shutdown();
});

test('adopting a new session id clears the old session activity and announces the new one', () => {
  const fixture = activityFixture();
  fixture.emit({
    type: 'block_started',
    runId: 'run-activity',
    itemId: 'item-1',
    blockId: 'b1',
    block: { kind: 'tool', id: 'b1', name: 'Read', input: { file_path: '/a' }, running: true },
  });
  fixture.emit({ type: 'session_started', runId: 'run-activity', sessionId: 'session-next' });
  assert.equal(fixture.manager.sessionActivity('session-activity'), null);
  assert.deepEqual(fixture.manager.sessionActivity('session-next'), {
    kind: 'tool',
    name: 'Read',
    input: { file_path: '/a' },
  });
  assert.deepEqual(fixture.events.slice(-2), [
    { sessionId: 'session-activity', activity: null },
    { sessionId: 'session-next', activity: { kind: 'tool', name: 'Read', input: { file_path: '/a' } } },
  ]);
  fixture.manager.shutdown();
});

/* --------------------- slash goal pending and delivery --------------------- */

const activeGoal = { condition: '旧目标', active: true, setAt: 1 };

function goalFixture() {
  const fixture = seededRun();
  (fixture.entry as unknown as { backend?: string }).backend = 'claude-code';
  const callbacks = (
    fixture.manager as unknown as {
      callbacks: {
        readGoalTranscript?: (id: string) => unknown;
        readGoalSummary?: (id: string) => { goal: unknown; version: string } | undefined;
        currentGoalVersion?: (id: string) => string | null | undefined;
      };
    }
  ).callbacks;
  const goals = (fixture.manager as unknown as { sessionGoals: Map<string, unknown> }).sessionGoals;
  const goalState = { snapshot: undefined as unknown as ReturnType<typeof readSnapshot> };
  function readSnapshot() {
    return { goal: activeGoal as unknown, revision: 2, generation: 1, version: 'v1' };
  }
  callbacks.readGoalTranscript = () => goalState.snapshot;
  callbacks.readGoalSummary = () => undefined;
  callbacks.currentGoalVersion = () => undefined;
  goalState.snapshot = readSnapshot();
  goals.set('session-1', activeGoal);
  return { ...fixture, goalState, goals, callbacks };
}

test('start calibration announces an authoritative goal found on its first read as paired frames', () => {
  const id = 'start-calibrate';
  const file = path.join(stateDir, `${id}.jsonl`);
  const cwd = '/private/tmp/hermit-start-calibrate';
  const row = (value: Record<string, unknown>) =>
    `${JSON.stringify({ cwd, isSidechain: false, isMeta: false, ...value })}\n`;
  fs.writeFileSync(
    file,
    row({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } }) +
      row({
        type: 'attachment',
        uuid: 'g1',
        parentUuid: 'u1',
        attachment: { type: 'goal_status', condition: '外部目标', met: false },
      }),
  );
  const snapshot = readGoalIncremental(id, file);
  assert.equal(snapshot?.goal?.condition, '外部目标');
  const { manager, broadcasts, goals, callbacks } = goalFixture();
  callbacks.readGoalTranscript = () => readGoalIncremental(id, file);
  callbacks.readGoalSummary = () => undefined;
  callbacks.currentGoalVersion = () => undefined;
  goals.delete('session-1');
  broadcasts.length = 0;
  const calibrate = manager as unknown as {
    calibrateGoalOnStart: (id: string, backend: string) => void;
  };
  calibrate.calibrateGoalOnStart('session-1', 'claude-code');
  assert.deepEqual(goals.get('session-1'), snapshot?.goal);
  const stateIndex = broadcasts.findIndex((message) => message.type === 'goal_state' && message.hasGoal === true);
  assert.notEqual(stateIndex, -1);
  assert.equal(broadcasts[stateIndex]?.type, 'goal_state');
  assert.equal(broadcasts[stateIndex]?.pending, false);
  assert.deepEqual(broadcasts[stateIndex]?.goal, snapshot?.goal);
  assert.equal(broadcasts[stateIndex + 1]?.type, 'goal_update');
  assert.deepEqual(broadcasts[stateIndex + 1]?.goal, snapshot?.goal);

  // A transcript with no goal (null vs never cached) stays silent.
  const emptyFile = path.join(stateDir, `${id}-empty.jsonl`);
  fs.writeFileSync(emptyFile, row({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'hi' } }));
  callbacks.readGoalTranscript = () => readGoalIncremental(`${id}-empty`, emptyFile);
  goals.delete('session-1');
  broadcasts.length = 0;
  calibrate.calibrateGoalOnStart('session-1', 'claude-code');
  assert.equal(goals.get('session-1'), null);
  assert.equal(broadcasts.length, 0);
});

test('an accepted slash goal edit becomes pending and confirms on a newer matching row', async () => {
  const { manager, entry, broadcasts, goalState } = goalFixture();
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '/goal 新目标',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(manager.pendingGoalSessionIds(), ['session-1']);
  assert.equal(
    broadcasts.some((message) => message.type === 'goal_state' && message.pending === true),
    true,
  );
  assert.deepEqual(manager.snapshots()[0]?.goalPending, true);
  assert.equal(Object.hasOwn(manager.snapshots()[0] ?? {}, 'goal'), false);

  // An unrelated/old live event during pending must not leak frames.
  const before = broadcasts.length;
  (entry as unknown as { handle: { emitGoal?: unknown } }).handle;
  const onGoal = manager as unknown as { runs: Map<string, {}>; callbacks: { broadcast: (m: unknown) => void } };
  onGoal.callbacks.broadcast({ type: 'goal_update', sessionId: 'session-1', goal: activeGoal });
  // Direct callback broadcasts are not the manager's path; use the watcher instead.
  broadcasts.length = before;
  goalState.snapshot = { goal: { condition: '旧目标', active: true }, revision: 3, generation: 1, version: 'v2' };
  manager.refreshGoalsFromWatcher(['session-1']);
  assert.deepEqual(manager.pendingGoalSessionIds(), ['session-1']);
  assert.equal(
    broadcasts.some(
      (message) => message.type === 'goal_update' || (message.type === 'goal_state' && message.hasGoal === true),
    ),
    false,
  );

  goalState.snapshot = { goal: { condition: '新目标', active: true }, revision: 4, generation: 1, version: 'v3' };
  manager.refreshGoalsFromWatcher(['session-1']);
  assert.deepEqual(manager.pendingGoalSessionIds(), []);
  const confirmed = broadcasts.filter(
    (message) => message.type === 'goal_state' && message.hasGoal === true && message.pending === false,
  );
  assert.equal(confirmed.length, 1);
  assert.deepEqual(confirmed[0]?.goal, { condition: '新目标', active: true });
  const states = broadcasts.map((message) => message.type);
  const stateIndex = broadcasts.findIndex((message) => message.type === 'goal_state' && message.hasGoal === true);
  assert.equal(states[stateIndex + 1], 'goal_update');
  assert.deepEqual(broadcasts[stateIndex + 1]?.goal, confirmed[0]?.goal);
});

test('a refused steer does not create pending or announce it', async () => {
  const { manager, entry, broadcasts } = goalFixture();
  entry.handle.steer = (() => null) as unknown as typeof entry.handle.steer;
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '/goal 新目标',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(manager.pendingGoalSessionIds(), []);
  assert.equal(
    broadcasts.some((message) => message.type === 'goal_state'),
    false,
  );
});

test('a native goal command never becomes transcript pending', async () => {
  declareHarness('codex', ['fork', 'compact', 'goal'], ALL_MODES, 'native');
  const { manager, entry, broadcasts } = goalFixture();
  (entry as unknown as { backend?: string }).backend = 'codex';
  const result = await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '/goal clear',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(manager.pendingGoalSessionIds(), []);
  assert.equal(
    broadcasts.some((message) => message.type === 'goal_state' && message.pending === true),
    false,
  );
  assert.deepEqual(manager.viewingGoalFrames('session-1'), []);
});

test('viewing a pending session with an unchanged old goal only reports pending', () => {
  const { manager, goalState, broadcasts } = goalFixture();
  (manager as unknown as { beginPendingGoal: (id: string, dispatch: unknown) => void }).beginPendingGoal('session-1', {
    sessionId: 'session-1',
    backend: 'claude-code',
    command: { kind: 'set', condition: '新目标' },
    baselineRevision: 2,
    generation: 1,
  });
  assert.equal(goalState.snapshot.revision, 2);
  assert.equal(
    broadcasts.some((message) => message.type === 'goal_state' && message.hasGoal === true),
    false,
  );
  const frames = manager.viewingGoalFrames('session-1');
  assert.deepEqual(frames, [{ type: 'goal_state', sessionId: 'session-1', pending: true, hasGoal: false }]);
});

test('viewing without authority reports hasGoal:false even with an old cache', () => {
  const { manager, callbacks } = goalFixture();
  callbacks.readGoalTranscript = () => undefined;
  callbacks.readGoalSummary = () => ({ goal: { condition: '旧摘要', active: true }, version: 'old' });
  callbacks.currentGoalVersion = () => 'new:10';
  assert.deepEqual(manager.viewingGoalFrames('session-1'), [
    { type: 'goal_state', sessionId: 'session-1', pending: false, hasGoal: false },
  ]);
});

test('an active slash goal keeps user input now while paused goals do not', async () => {
  const { manager, entry, goals } = goalFixture();
  const steered: string[] = [];
  const handle = entry.handle as unknown as { steer: (input: { text: string }) => string };
  handle.steer = (input) => {
    steered.push(input.text);
    return 'steer-turn';
  };
  goals.set('session-1', { condition: '旧目标', active: true, setAt: 1 });
  await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '普通消息',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.deepEqual(steered, ['普通消息']);

  goals.set('session-1', { condition: '旧目标', active: true, paused: true, setAt: 1 });
  steered.length = 0;
  await manager.interject({
    sessionId: 'session-1',
    cwd: stateDir,
    text: '暂停时消息',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  assert.deepEqual(steered, []);
  const queues = (manager as unknown as { queues: Map<string, { items: { text: string }[] }> }).queues;
  assert.deepEqual(
    queues.get('s:session-1')?.items.map((item) => item.text),
    ['暂停时消息'],
  );
});

test('pending goal re-anchors its baseline when the cache generation changes', () => {
  const { manager, broadcasts, goalState } = goalFixture();
  (manager as unknown as { beginPendingGoal: (id: string, dispatch: unknown) => void }).beginPendingGoal('session-1', {
    sessionId: 'session-1',
    backend: 'claude-code',
    command: { kind: 'set', condition: '新目标' },
    baselineRevision: 2,
    generation: 1,
  });
  // Rebuilt cache generation: revision restarts at 1, but the baseline resets
  // to 0 so a matching new goal with revision 1 confirms instead of waiting.
  goalState.snapshot = { goal: { condition: '新目标', active: true }, revision: 1, generation: 2, version: 'v2' };
  manager.refreshGoalsFromWatcher(['session-1']);
  assert.deepEqual(manager.pendingGoalSessionIds(), []);
  const stateIndex = broadcasts.findIndex((message) => message.type === 'goal_state' && message.hasGoal === true);
  assert.notEqual(stateIndex, -1);
  assert.equal(broadcasts[stateIndex + 1]?.type, 'goal_update');
  assert.deepEqual(broadcasts[stateIndex + 1]?.goal, { condition: '新目标', active: true });
});

test('a rebuilt generation with an old mismatched goal does not confirm pending', () => {
  const { manager, goalState } = goalFixture();
  (manager as unknown as { beginPendingGoal: (id: string, dispatch: unknown) => void }).beginPendingGoal('session-1', {
    sessionId: 'session-1',
    backend: 'claude-code',
    command: { kind: 'set', condition: '新目标' },
    baselineRevision: 2,
    generation: 1,
  });
  goalState.snapshot = { goal: { condition: '旧目标', active: true }, revision: 1, generation: 2, version: 'v2' };
  manager.refreshGoalsFromWatcher(['session-1']);
  assert.deepEqual(manager.pendingGoalSessionIds(), ['session-1']);
});

test('run-end finalization clears pending with the actual value even when mismatched', () => {
  const { manager, broadcasts, goalState } = goalFixture();
  (manager as unknown as { beginPendingGoal: (id: string, dispatch: unknown) => void }).beginPendingGoal('session-1', {
    sessionId: 'session-1',
    backend: 'claude-code',
    command: { kind: 'set', condition: '新目标' },
    baselineRevision: 2,
    generation: 1,
  });
  goalState.snapshot = { goal: { condition: '实际目标', active: true }, revision: 3, generation: 1, version: 'v2' };
  const finalized = (manager as unknown as { finalizePendingGoal: (id: string) => boolean }).finalizePendingGoal(
    'session-1',
  );
  assert.equal(finalized, true);
  assert.deepEqual(manager.pendingGoalSessionIds(), []);
  const stateIndex = broadcasts.findIndex((message) => message.type === 'goal_state' && message.hasGoal === true);
  assert.notEqual(stateIndex, -1);
  assert.deepEqual(broadcasts[stateIndex]?.goal, { condition: '实际目标', active: true });
  assert.equal(broadcasts[stateIndex + 1]?.type, 'goal_update');
  assert.deepEqual(broadcasts[stateIndex + 1]?.goal, { condition: '实际目标', active: true });
});

test('an old run cleanup leaves the newer run pending alone; its owner still finalizes', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { manager, broadcasts, entry, goalState } = goalFixture();
    const oldEntry = entry as unknown as Record<string, unknown>;
    oldEntry.endedAt = new Date().toISOString();
    const newEntry = {
      ...oldEntry,
      runId: 'run-2',
      endedAt: undefined,
      cleanupTimer: undefined,
      handle: { ...(oldEntry.handle as Record<string, unknown>), runId: 'run-2' },
    };
    (oldEntry.handle as Record<string, unknown>).runId = 'run-1';
    const internals = manager as unknown as {
      runs: Map<string, unknown>;
      runBySession: Map<string, string>;
      beginPendingGoal: (id: string, dispatch: unknown, owner: string) => void;
      scheduleCleanup: (entry: unknown) => void;
    };
    internals.runs.set('run-2', newEntry);
    internals.runBySession.set('session-1', 'run-2');
    // The command has not landed on disk yet: the authoritative value is null.
    goalState.snapshot = { goal: null, revision: 2, generation: 1, version: 'v1' };
    internals.beginPendingGoal(
      'session-1',
      {
        sessionId: 'session-1',
        backend: 'claude-code',
        command: { kind: 'set', condition: '新目标' },
        baselineRevision: 2,
        generation: 1,
      },
      'run-2',
    );
    assert.deepEqual(manager.pendingGoalSessionIds(), ['session-1']);
    broadcasts.length = 0;

    internals.scheduleCleanup(oldEntry);
    mock.timers.tick(30_000);
    assert.deepEqual(manager.pendingGoalSessionIds(), ['session-1']);
    assert.equal(
      broadcasts.some((message) => message.type === 'goal_state' || message.type === 'goal_update'),
      false,
    );

    internals.scheduleCleanup(newEntry);
    mock.timers.tick(30_000);
    assert.deepEqual(manager.pendingGoalSessionIds(), []);
    const stateIndex = broadcasts.findIndex((message) => message.type === 'goal_state' && message.hasGoal === true);
    assert.notEqual(stateIndex, -1);
    assert.equal(broadcasts[stateIndex]?.goal, null);
    assert.equal(broadcasts[stateIndex + 1]?.type, 'goal_update');
    assert.equal(broadcasts[stateIndex + 1]?.goal, null);
  } finally {
    mock.timers.reset();
  }
});

test('pending stays anchored across large unfinished chunks and a budget rebuild until the sentinel', () => {
  const id = 'pending-budget';
  const file = path.join(stateDir, `${id}.jsonl`);
  const cwd = '/private/tmp/hermit-pending-budget';
  const row = (value: Record<string, unknown>) =>
    `${JSON.stringify({ cwd, isSidechain: false, isMeta: false, ...value })}\n`;
  const attachment = (uuid: string, condition: string) =>
    row({
      type: 'attachment',
      uuid,
      parentUuid: 'a1',
      attachment: { type: 'goal_status', condition, met: false },
    });
  fs.writeFileSync(
    file,
    row({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } }) +
      row({
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
      }) +
      attachment('g1', '新目标'),
  );
  const snapshot = readGoalIncremental(id, file);
  assert.ok(snapshot);
  assert.equal(snapshot.goal?.condition, '新目标');
  const { manager, broadcasts, callbacks } = goalFixture();
  callbacks.readGoalTranscript = () => readGoalIncremental(id, file);
  callbacks.readGoalSummary = () => undefined;
  callbacks.currentGoalVersion = () => undefined;
  (
    manager as unknown as {
      beginPendingGoal: (id: string, dispatch: unknown, owner: string) => void;
    }
  ).beginPendingGoal(
    'session-1',
    {
      sessionId: 'session-1',
      backend: 'claude-code',
      command: { kind: 'set', condition: '新目标' },
      baselineRevision: snapshot.revision,
      generation: snapshot.generation,
    },
    'run-1',
  );
  assert.deepEqual(manager.pendingGoalSessionIds(), ['session-1']);
  broadcasts.length = 0;

  // A >4MB unfinished line appended in one write must not rebuild or confirm.
  fs.appendFileSync(file, Buffer.alloc(5 * 1024 * 1024, 0x61));
  manager.refreshGoalsFromWatcher(['session-1']);
  assert.deepEqual(manager.pendingGoalSessionIds(), ['session-1']);
  // Closing the huge line exceeds the complete-data budget; the same-file
  // rebuild keeps the generation, so the old matching goal stays below baseline.
  fs.appendFileSync(file, '\n');
  manager.refreshGoalsFromWatcher(['session-1']);
  assert.deepEqual(manager.pendingGoalSessionIds(), ['session-1']);
  assert.equal(
    broadcasts.some(
      (message) => (message.type === 'goal_state' && message.hasGoal === true) || message.type === 'goal_update',
    ),
    false,
  );

  fs.appendFileSync(file, attachment('g2', '新目标'));
  manager.refreshGoalsFromWatcher(['session-1']);
  assert.deepEqual(manager.pendingGoalSessionIds(), []);
  const stateIndex = broadcasts.findIndex((message) => message.type === 'goal_state' && message.hasGoal === true);
  assert.notEqual(stateIndex, -1);
  assert.equal(broadcasts[stateIndex + 1]?.type, 'goal_update');
});

function seedLiveItem(fixture: ReturnType<typeof activityFixture>): void {
  fixture.emit({
    type: 'user_item',
    runId: 'run-activity',
    item: {
      kind: 'user',
      id: 'live-u1',
      turnId: 'turn-activity',
      text: 'live prompt',
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  });
  fixture.emit({
    type: 'assistant_started',
    runId: 'run-activity',
    itemId: 'live-a1',
    timestamp: '2026-01-01T00:00:01.000Z',
    turnId: 'turn-activity',
  });
  fixture.emit({
    type: 'block_started',
    runId: 'run-activity',
    itemId: 'live-a1',
    blockId: 'live-a1:0',
    block: { kind: 'text', text: 'live reply' },
  });
  assert.deepEqual(fixture.manager.liveRunStats().items, 2);
  assert.equal(fixture.manager.liveRunStats().runs, 1);
  assert.ok(fixture.manager.liveRunStats().bytes > 0);
  assert.ok(fixture.manager.liveRunGap('session-activity', { transcriptVersion: null, itemIds: new Set() }));
  assert.ok(fixture.manager.liveRunMaterialization('session-activity'));
}

test('turn_end releases live materialization and refuses late events', () => {
  const fixture = activityFixture();
  seedLiveItem(fixture);
  fixture.emit({ type: 'turn_end', runId: 'run-activity', sessionId: 'session-activity' });
  assert.deepEqual(fixture.manager.liveRunStats(), { runs: 0, items: 0, bytes: 0 });
  assert.equal(fixture.manager.liveRunGap('session-activity', { transcriptVersion: null, itemIds: new Set() }), null);
  assert.equal(fixture.manager.liveRunMaterialization('session-activity'), null);
  fixture.emit({
    type: 'assistant_started',
    runId: 'run-activity',
    itemId: 'late-a1',
    timestamp: '2026-01-01T00:00:02.000Z',
    turnId: 'turn-activity',
  });
  assert.equal(fixture.manager.liveRunStats().runs, 0);
  fixture.manager.shutdown();
});

test('abort, session delete and shutdown release live materialization immediately', () => {
  const aborted = activityFixture();
  seedLiveItem(aborted);
  assert.equal(aborted.manager.abort('run-activity'), true);
  assert.deepEqual(aborted.manager.liveRunStats(), { runs: 0, items: 0, bytes: 0 });
  assert.equal(aborted.manager.liveRunGap('session-activity', { transcriptVersion: null, itemIds: new Set() }), null);
  assert.equal(aborted.manager.liveRunMaterialization('session-activity'), null);
  aborted.emit({
    type: 'assistant_started',
    runId: 'run-activity',
    itemId: 'after-abort',
    timestamp: '2026-01-01T00:00:02.000Z',
    turnId: 'turn-activity',
  });
  assert.equal(aborted.manager.liveRunStats().runs, 0);
  aborted.manager.shutdown();

  const deleted = activityFixture();
  seedLiveItem(deleted);
  assert.equal(deleted.manager.abortSession('session-activity'), true);
  assert.deepEqual(deleted.manager.liveRunStats(), { runs: 0, items: 0, bytes: 0 });
  assert.equal(deleted.manager.liveRunGap('session-activity', { transcriptVersion: null, itemIds: new Set() }), null);
  assert.equal(deleted.manager.liveRunMaterialization('session-activity'), null);
  deleted.manager.shutdown();

  const released = activityFixture();
  seedLiveItem(released);
  released.manager.releaseLiveRun('session-activity');
  assert.deepEqual(released.manager.liveRunStats(), { runs: 0, items: 0, bytes: 0 });
  assert.equal(released.manager.liveRunMaterialization('session-activity'), null);
  released.manager.shutdown();

  const closed = activityFixture();
  seedLiveItem(closed);
  closed.manager.shutdown();
  assert.deepEqual(closed.manager.liveRunStats(), { runs: 0, items: 0, bytes: 0 });
  assert.equal(closed.manager.liveRunGap('session-activity', { transcriptVersion: null, itemIds: new Set() }), null);
  assert.equal(closed.manager.liveRunMaterialization('session-activity'), null);
});

test('shutdown flushes a debounced queue save so recent edits survive a restart', async () => {
  const { manager } = queueReleaseFixture();
  seedDraftRun(manager, 'codex');
  await manager.interject({
    clientId: 'shutdown-flush',
    sessionId: null,
    runId: 'draft-run',
    cwd: stateDir,
    text: 'queued before shutdown',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  const queue = (manager as unknown as { queues: Map<string, { items: { id: string }[] }> }).queues.get('d:draft-run');
  assert.ok(queue);
  const itemId = 'shutdown-flush';
  assert.ok(queue.items.some((entry) => entry.id === itemId));
  assert.equal(manager.queueEdit(null, 'draft-run', itemId, 'edited inside the debounce window'), true);
  // Shut down immediately: the 150 ms debounce timer has not fired yet.
  manager.shutdown();
  manager.shutdown();

  const { QUEUE_FILE } = await import('../config.js');
  const stored = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')) as {
    queues: { items: { id: string; text: string }[] }[];
  };
  const item = stored.queues.flatMap((entry) => entry.items).find((entry) => entry.id === itemId);
  assert.equal(item?.text, 'edited inside the debounce window');

  const reloaded = new RunManager({ broadcast: () => {}, onSessionChanged: () => {} } as never, noHarness, promptStore);
  const restored = (
    reloaded as unknown as { queues: Map<string, { items: { id: string; text: string }[] }> }
  ).queues.get('d:draft-run');
  assert.equal(restored?.items.find((entry) => entry.id === itemId)?.text, 'edited inside the debounce window');
  reloaded.shutdown();
});

test('shutdown flushes a debounced queue removal', async () => {
  const { manager } = queueReleaseFixture();
  seedDraftRun(manager, 'codex');
  await manager.interject({
    clientId: 'shutdown-remove',
    sessionId: null,
    runId: 'draft-run',
    cwd: stateDir,
    text: 'remove before shutdown',
    images: [],
    permissionMode: 'default',
    mode: 'queue',
  });
  const queue = (manager as unknown as { queues: Map<string, { items: { id: string }[] }> }).queues.get('d:draft-run');
  assert.ok(queue);
  const itemId = 'shutdown-remove';
  assert.ok(queue.items.some((entry) => entry.id === itemId));
  assert.equal(manager.queueRemove(null, 'draft-run', itemId), true);
  manager.shutdown();

  const { QUEUE_FILE } = await import('../config.js');
  const stored = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')) as {
    queues: { items: { id: string }[] }[];
  };
  assert.equal(
    stored.queues.flatMap((entry) => entry.items).some((entry) => entry.id === itemId),
    false,
  );
});

test('run_created carries the originating connection in bindings and data', async () => {
  const file = path.join(stateDir, 'run-origin.jsonl');
  const log = new Logger({ file, console: false, scope: 'run' });
  const { manager } = boundaryManager('claude-code', { log });
  const origin = {
    connectionId: 'conn-origin',
    deviceId: 'dev-origin',
    clientId: 'tab-origin',
    app: 'desktop' as const,
    appVersion: '1.2.3',
  };
  const result = manager.start(runInput({ runId: 'run-origin', sessionId: null, text: 'hi', origin }));
  assert.equal(result.ok, true);
  await log.flush();
  const lines = fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map(
      (line) => JSON.parse(line) as { msg: string; bindings: Record<string, unknown>; data?: Record<string, unknown> },
    );
  const created = lines.find((line) => line.msg === 'run_created');
  assert.ok(created);
  assert.deepEqual(created.data?.origin, origin);
  assert.equal(created.bindings.connectionId, 'conn-origin');
  assert.equal(created.bindings.clientId, 'tab-origin');
  assert.equal(created.bindings.app, 'desktop');
  assert.equal(created.bindings.appVersion, '1.2.3');
  assert.equal(created.bindings.deviceId, 'dev-origin');
  assert.equal(created.bindings.runId, 'run-origin');
  assert.equal(created.bindings.module, 'run');
});

test('run_abort carries the acting connection in bindings and data', async () => {
  const file = path.join(stateDir, 'run-abort-actor.jsonl');
  const log = new Logger({ file, console: false, scope: 'run' });
  const manager = new RunManager(
    { broadcast: () => {}, onSessionChanged: () => {} } as never,
    noHarness,
    promptStore,
    undefined,
    { log },
  );
  const calls: string[] = [];
  const entry = {
    handle: {
      runId: 'run-actor',
      sessionId: 'session-actor',
      abort: () => calls.push('abort'),
      interrupt: () => calls.push('interrupt'),
    },
    runId: 'run-actor',
    sessionId: 'session-actor',
    backend: 'claude-code',
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    deviceId: 'dev-actor',
    turnUuid: 'turn-actor',
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  (manager as unknown as { runs: Map<string, unknown> }).runs.set('run-actor', entry);
  (manager as unknown as { runBySession: Map<string, string> }).runBySession.set('session-actor', 'run-actor');
  const actor = {
    connectionId: 'conn-actor',
    deviceId: 'dev-actor',
    clientId: 'tab-actor',
    app: 'web' as const,
  };
  assert.equal(manager.abort('run-actor', { reason: 'client', actor }), true);
  assert.deepEqual(calls, ['interrupt']);
  await log.flush();
  const lines = fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map(
      (line) => JSON.parse(line) as { msg: string; bindings: Record<string, unknown>; data?: Record<string, unknown> },
    );
  const abort = lines.find((line) => line.msg === 'run_abort');
  assert.ok(abort);
  assert.deepEqual(abort.data?.actor, actor);
  assert.equal(abort.data?.reason, 'client');
  assert.equal(abort.bindings.connectionId, 'conn-actor');
  assert.equal(abort.bindings.clientId, 'tab-actor');
  assert.equal(abort.bindings.deviceId, 'dev-actor');
  assert.equal(abort.bindings.runId, 'run-actor');
  assert.equal(abort.bindings.module, 'run');
});

test('an emitted current assistant frame carries post-track clock fields to events and broadcast', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const { manager, entry, broadcasts } = seededRun();
    entry.handle.steerOpensTurn = true;
    (entry as unknown as { titleSeed?: string }).titleSeed = 'hello';
    const emit = (message: unknown) =>
      (manager as unknown as { emit: (entry: unknown, message: unknown) => void }).emit(entry, message);
    emit({ type: 'turn_pause', runId: 'run-1', sessionId: 'session-1', backgroundTasks: 1 });
    assert.equal(entry.paused, true);
    t.mock.timers.tick(5_000);
    emit({
      type: 'assistant_started',
      runId: 'run-1',
      itemId: 'new-1',
      turnId: 'turn-1',
      timestamp: null,
    });
    const current = broadcasts.at(-1) as Record<string, unknown>;
    assert.equal(current.type, 'assistant_started');
    assert.equal(current.turnId, 'turn-1');
    assert.equal(current.currentTurnId, 'turn-1');
    assert.equal(typeof current.turnActiveMs, 'number');
    assert.equal(entry.events.at(-1), current, 'events and broadcast share the post-track message');
    assert.equal(entry.paused, false);
    assert.equal((entry as unknown as { titleRequested?: boolean }).titleRequested, true);
    const snapshot = manager.snapshots()[0]!;
    assert.equal(snapshot.currentTurnId, 'turn-1');
    const event = snapshot.events.find((item) => item.type === 'assistant_started');
    assert.equal((event as unknown as { turnActiveMs?: number }).turnActiveMs, current.turnActiveMs);
  } finally {
    t.mock.timers.reset();
  }
});

test('late old-turn Claude frames keep their turn id without touching clock, pause or step', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const { manager, entry, broadcasts } = seededRun();
    entry.handle.steerOpensTurn = true;
    (entry as unknown as { titleSeed?: string }).titleSeed = 'hello';
    const emit = (message: unknown) =>
      (manager as unknown as { emit: (entry: unknown, message: unknown) => void }).emit(entry, message);
    emit({ type: 'turn_pause', runId: 'run-1', sessionId: 'session-1', backgroundTasks: 1 });
    t.mock.timers.tick(5_000);
    const pausedActiveMs = entry.clock.activeMs;
    const late = {
      type: 'assistant_started',
      runId: 'run-1',
      itemId: 'old-1',
      turnId: 'turn-old',
      timestamp: null,
      turnActiveMs: 123_456,
    };
    emit(late);
    const broadcast = broadcasts.at(-1) as Record<string, unknown>;
    assert.equal(broadcast.turnId, 'turn-old');
    assert.equal(broadcast.currentTurnId, 'turn-1');
    assert.equal('turnActiveMs' in broadcast, false);
    assert.equal(entry.events.at(-1), broadcast);
    assert.equal(entry.paused, true);
    assert.equal(entry.clock.activeSince, null);
    assert.equal(entry.clock.activeMs, pausedActiveMs);
    assert.equal((entry as unknown as { titleRequested?: boolean }).titleRequested, undefined);

    // An old user_item does not resume the clock either.
    emit({
      type: 'user_item',
      runId: 'run-1',
      item: { kind: 'user', id: 'u-old', turnId: 'turn-old', text: '旧问题', timestamp: null },
    });
    const oldUser = broadcasts.at(-1) as Record<string, unknown>;
    assert.equal(oldUser.currentTurnId, 'turn-1');
    assert.equal((oldUser.item as { turnId: string }).turnId, 'turn-old');
    assert.equal(entry.paused, true);
    assert.equal(entry.clock.activeSince, null);

    // The current assistant frame recovers the clock and clears the pause.
    emit({ type: 'assistant_started', runId: 'run-1', itemId: 'new-1', turnId: 'turn-1', timestamp: null });
    assert.equal(entry.paused, false);
    assert.notEqual(entry.clock.activeSince, null);
    assert.equal((entry as unknown as { titleRequested?: boolean }).titleRequested, true);

    // The current turn's step is published; late old items stay out of it.
    emit({
      type: 'block_started',
      runId: 'run-1',
      itemId: 'new-1',
      blockId: 'b-new',
      block: { kind: 'tool', id: 'b-new', name: 'Read', input: { file_path: '/new' }, running: true },
    });
    emit({ type: 'assistant_started', runId: 'run-1', itemId: 'old-1', turnId: 'turn-old', timestamp: null });
    emit({
      type: 'block_started',
      runId: 'run-1',
      itemId: 'old-1',
      blockId: 'b-old',
      block: { kind: 'tool', id: 'b-old', name: 'Bash', input: { command: 'rm' }, running: true },
    });
    emit({ type: 'tool_result', runId: 'run-1', itemId: 'old-1', blockId: 'b-new', result: 'x', isError: false });
    assert.deepEqual(manager.sessionActivity('session-1'), {
      kind: 'tool',
      name: 'Read',
      input: { file_path: '/new' },
    });

    // A late old user_item does not clear an unpaused current turn or touch it.
    emit({
      type: 'user_item',
      runId: 'run-1',
      item: { kind: 'user', id: 'u-new', turnId: 'turn-1', text: '当前问题', timestamp: null },
    });
    assert.equal(entry.paused, false);
  } finally {
    t.mock.timers.reset();
  }
});

test('a folding runtime assistant frame is normalized to the Hermit turn id before storage', () => {
  const { manager, entry, broadcasts } = codexActive();
  const emit = (message: unknown) =>
    (manager as unknown as { emit: (entry: unknown, message: unknown) => void }).emit(entry, message);
  emit({
    type: 'assistant_started',
    runId: 'run-1',
    itemId: 'codex-item',
    turnId: 'codex-runtime-1',
    timestamp: null,
  });
  const broadcast = broadcasts.at(-1) as Record<string, unknown>;
  assert.equal(broadcast.turnId, 'turn-1');
  assert.equal(broadcast.currentTurnId, 'turn-1');
  assert.equal((entry as unknown as { events: unknown[] }).events.at(-1), broadcast);
  emit({
    type: 'block_started',
    runId: 'run-1',
    itemId: 'codex-item',
    blockId: 'codex-block',
    block: { kind: 'text', text: '折叠回复' },
  });
  assert.deepEqual(manager.sessionActivity('session-1'), {
    kind: 'reply',
    text: '折叠回复',
  });
  const snapshot = manager.snapshots().find((item) => item.runId === 'run-1');
  assert.equal(snapshot?.currentTurnId, 'turn-1');
  const started = snapshot?.events.find((item) => item.type === 'assistant_started') as unknown as Record<
    string,
    unknown
  >;
  assert.equal(started.turnId, 'turn-1');
});

test('a native goal automatic turn advances and a seen late auto turn cannot take over', (t) => {
  declareHarness('claude-code', ['editResend', 'compact', 'goal'], ALL_MODES, 'native', true);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const { manager, entry, broadcasts } = goalFixture();
    entry.handle.steerOpensTurn = false;
    const emit = (message: unknown) =>
      (manager as unknown as { emit: (entry: unknown, message: unknown) => void }).emit(entry, message);
    emit({
      type: 'assistant_started',
      runId: 'run-1',
      itemId: 'auto-item-1',
      turnId: 'auto-1',
      timestamp: null,
    });
    assert.equal(entry.turnUuid, 'auto-1');
    assert.equal((entry as unknown as { runtimeTurnId?: string }).runtimeTurnId, 'auto-1');
    let broadcast = broadcasts.at(-1) as Record<string, unknown>;
    assert.equal(broadcast.turnId, 'auto-1');
    assert.equal(broadcast.currentTurnId, 'auto-1');
    assert.equal(typeof broadcast.turnActiveMs, 'number');
    assert.equal(manager.snapshots()[0]?.currentTurnId, 'auto-1');

    t.mock.timers.tick(1_000);
    emit({
      type: 'assistant_started',
      runId: 'run-1',
      itemId: 'auto-item-2',
      turnId: 'auto-2',
      timestamp: null,
    });
    assert.equal(entry.turnUuid, 'auto-2');
    broadcast = broadcasts.at(-1) as Record<string, unknown>;
    assert.equal(broadcast.turnId, 'auto-2');
    assert.equal(broadcast.currentTurnId, 'auto-2');
    assert.equal(manager.snapshots()[0]?.currentTurnId, 'auto-2');

    // The same current turn frame resumes the clock without restarting the turn.
    const turnStartedAt = entry.clock.turnStartedAt;
    emit({
      type: 'assistant_started',
      runId: 'run-1',
      itemId: 'auto-item-3',
      turnId: 'auto-2',
      timestamp: null,
    });
    assert.equal(entry.clock.turnStartedAt, turnStartedAt);

    // A late frame of an already seen automatic turn stays stale.
    emit({
      type: 'assistant_started',
      runId: 'run-1',
      itemId: 'old-auto',
      turnId: 'auto-1',
      timestamp: null,
    });
    assert.equal(entry.turnUuid, 'auto-2');
    broadcast = broadcasts.at(-1) as Record<string, unknown>;
    assert.equal(broadcast.turnId, 'auto-1');
    assert.equal(broadcast.currentTurnId, 'auto-2');
    assert.equal('turnActiveMs' in broadcast, false);
    assert.equal(manager.snapshots()[0]?.currentTurnId, 'auto-2');
    emit({
      type: 'block_started',
      runId: 'run-1',
      itemId: 'old-auto',
      blockId: 'old-auto-block',
      block: { kind: 'tool', id: 'old-auto-block', name: 'Bash', input: { command: 'ls' }, running: true },
    });
    assert.deepEqual(manager.sessionActivity('session-1'), { kind: 'waiting', reason: 'model' });
  } finally {
    t.mock.timers.reset();
    declareHarness('claude-code', ['editResend', 'compact', 'goal'], ALL_MODES, undefined, true);
  }
});

test('run cleanup clears step ownership on snapshot cleanup, rollback and shutdown', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const fixture = activityFixture();
    fixture.emit({
      type: 'assistant_started',
      runId: 'run-activity',
      itemId: 'item-1',
      turnId: 'turn-activity',
      timestamp: null,
    });
    const state = (fixture.entry as unknown as { activityState: { itemTurns: Map<string, string> } }).activityState;
    assert.equal(state.itemTurns.get('item-1'), 'turn-activity');
    fixture.emit({ type: 'turn_end', runId: 'run-activity', sessionId: 'session-activity' });
    assert.equal(state.itemTurns.size, 1, 'turn_end keeps item ownership for late frames');
    mock.timers.tick(30_000);
    assert.equal(state.itemTurns.size, 0);
    assert.equal((fixture.manager as unknown as { runs: Map<string, unknown> }).runs.has('run-activity'), false);
  } finally {
    mock.timers.reset();
  }

  const rolledBack = activityFixture();
  rolledBack.emit({
    type: 'assistant_started',
    runId: 'run-activity',
    itemId: 'item-rollback',
    turnId: 'turn-activity',
    timestamp: null,
  });
  const rollbackState = (rolledBack.entry as unknown as { activityState: { itemTurns: Map<string, string> } })
    .activityState;
  assert.equal(rollbackState.itemTurns.size, 1);
  (
    rolledBack.manager as unknown as {
      rollbackEditGate: (entry: unknown, gate: unknown, reason: string) => void;
    }
  ).rollbackEditGate(rolledBack.entry, { phase: 'waiting' }, 'failed');
  assert.equal(rollbackState.itemTurns.size, 0);
  assert.equal((rolledBack.manager as unknown as { runs: Map<string, unknown> }).runs.has('run-activity'), false);

  const shutDown = activityFixture();
  shutDown.emit({
    type: 'assistant_started',
    runId: 'run-activity',
    itemId: 'item-shutdown',
    turnId: 'turn-activity',
    timestamp: null,
  });
  const shutdownState = (shutDown.entry as unknown as { activityState: { itemTurns: Map<string, string> } })
    .activityState;
  assert.equal(shutdownState.itemTurns.size, 1);
  shutDown.manager.shutdown();
  assert.equal(shutdownState.itemTurns.size, 0);
});

test('background_tasks and refreshTasks notify state only when display fields change', async () => {
  const fixture = activityFixture();
  const running = {
    taskId: 't1',
    taskType: 'local_bash',
    description: 'run',
    command: 'echo run',
    status: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    progress: 'step 1',
  };
  fixture.emit({ type: 'background_tasks', runId: 'run-activity', sessionId: 'session-activity', tasks: [running] });
  assert.deepEqual(fixture.stateChanges, ['session-activity']);
  fixture.stateChanges.length = 0;

  fixture.emit({
    type: 'background_tasks',
    runId: 'run-activity',
    sessionId: 'session-activity',
    tasks: [{ ...running, progress: 'step 2', tokens: 10, toolUses: 2, durationMs: 500 }],
  });
  assert.deepEqual(fixture.stateChanges, [], 'progress-only update must not trigger a state frame');

  fixture.emit({
    type: 'background_tasks',
    runId: 'run-activity',
    sessionId: 'session-activity',
    tasks: [{ ...running, status: 'completed', endedAt: '2026-01-01T00:01:00.000Z' }],
  });
  assert.deepEqual(fixture.stateChanges, ['session-activity']);
  fixture.stateChanges.length = 0;

  fixture.setRefreshedTasks([{ ...running, status: 'completed', endedAt: '2026-01-01T00:01:00.000Z' }]);
  await fixture.manager.refreshTasks('session-activity');
  assert.deepEqual(fixture.stateChanges, [], 'identical refreshed list stays quiet');

  fixture.setRefreshedTasks([running]);
  await fixture.manager.refreshTasks('session-activity');
  assert.deepEqual(fixture.stateChanges, ['session-activity']);
});

test('start forwards fast mode and Ultracode to the runtime and persists the session choices', () => {
  const { manager, starts, callbackCalls } = boundaryManager('claude-code');
  const result = manager.start(runInput({ runId: 'run-options-1', sessionId: null, fastMode: true, ultracode: false }));
  assert.equal(result.ok, true);
  assert.equal(starts[0]?.fastMode, true);
  assert.equal(starts[0]?.ultracode, false);
  const entry = (manager as unknown as { runs: Map<string, Record<string, unknown>> }).runs.get('run-options-1')!;
  (manager as unknown as { adoptSession: (entry: Record<string, unknown>, id: string) => void }).adoptSession(
    entry,
    'sess-options-1',
  );
  const optionCall = callbackCalls.find((call) => call.sessionId === 'sess-options-1')?.value;
  assert.equal(optionCall?.preferredFastMode, true);
  assert.equal(optionCall?.preferredUltracode, false);
});

test('explicit fast mode and Ultracode choices override session memory on start', () => {
  const { manager, starts } = boundaryManager('claude-code', {
    readSessionFastMode: () => true,
    readSessionUltracode: () => true,
  });
  const result = manager.start(
    runInput({
      runId: 'run-options-2',
      sessionId: 'sess-options-2',
      fastMode: false,
      ultracode: null,
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(starts[0]?.fastMode, false);
  assert.equal(starts[0]?.ultracode, null);

  const fallback = boundaryManager('claude-code', {
    readSessionFastMode: () => true,
    readSessionUltracode: () => false,
  });
  assert.equal(fallback.manager.start(runInput({ runId: 'run-options-2b', sessionId: 'sess-options-2b' })).ok, true);
  assert.equal(fallback.starts[0]?.fastMode, true);
  assert.equal(fallback.starts[0]?.ultracode, false);
});

test('live fast mode and Ultracode changes call the runtime and publish the result', async () => {
  const { manager, optionCalls, broadcasts, callbackCalls } = boundaryManager('claude-code');
  const started = manager.start(
    runInput({ runId: 'run-options-3', sessionId: 'sess-options-3', fastMode: false, ultracode: false }),
  );
  assert.equal(started.ok, true);
  callbackCalls.length = 0;
  broadcasts.length = 0;

  assert.equal(await manager.setFastMode('run-options-3', true), true);
  assert.deepEqual(optionCalls.at(-1), { name: 'fastMode', value: true });
  assert.ok(
    broadcasts.some(
      (message) =>
        message.type === 'effort_update' &&
        message.runId === 'run-options-3' &&
        message.fastMode === true &&
        message.preferredFastMode === true,
    ),
  );
  assert.equal(callbackCalls.at(-1)?.sessionId, 'sess-options-3');
  assert.equal(callbackCalls.at(-1)?.value.preferredFastMode, true);
  assert.equal(callbackCalls.at(-1)?.value.fastMode, true);

  broadcasts.length = 0;
  assert.equal(await manager.setUltracode('run-options-3', true), true);
  assert.deepEqual(optionCalls.at(-1), { name: 'ultracode', value: true });
  assert.ok(
    broadcasts.some(
      (message) =>
        message.type === 'effort_update' &&
        message.runId === 'run-options-3' &&
        message.ultracode === true &&
        message.preferredUltracode === true,
    ),
  );

  // Without a runtime option hook the request is refused like an ended run.
  const plain = boundaryManager('codex');
  plain.manager.start(runInput({ runId: 'run-options-4', backend: 'codex' }));
  (
    plain.manager as unknown as {
      runs: Map<string, { handle: { setFastMode?: unknown } }>;
    }
  ).runs.get('run-options-4')!.handle.setFastMode = undefined;
  assert.equal(await plain.manager.setFastMode('run-options-4', true), false);
});

test('an interjection carries fast mode and Ultracode choices into the active runtime', async () => {
  const { manager, optionCalls } = boundaryManager('claude-code');
  const started = manager.start(runInput({ runId: 'run-options-5', sessionId: 'sess-options-5' }));
  assert.equal(started.ok, true);
  const result = await manager.interject({
    sessionId: 'sess-options-5',
    cwd: stateDir,
    text: 'switch now',
    images: [],
    permissionMode: 'default',
    fastMode: true,
    ultracode: false,
    mode: 'now',
  });
  assert.equal(result.ok, true);
  assert.deepEqual(optionCalls, [
    { name: 'fastMode', value: true },
    { name: 'ultracode', value: false },
  ]);
});

test('refreshCapabilities keeps probed capability fields in cache and broadcast', async () => {
  const { manager, broadcasts } = boundaryManager('claude-code');
  setCapabilities(
    stateDir,
    [{ value: 'm1', displayName: 'M1', supportsFastMode: true, defaultFastMode: true, supportsUltracode: true }],
    [],
    [],
    'claude-code',
  );
  const started = manager.start(runInput({ runId: 'run-refresh', sessionId: 'sess-refresh' }));
  assert.equal(started.ok, true);
  const runs = (manager as unknown as { runs: Map<string, { handle: { reinitialize: unknown } }> }).runs;
  runs.get('run-refresh')!.handle.reinitialize = async () => ({
    models: [{ value: 'm1', displayName: 'M1', supportsFastMode: true }],
    commands: [],
    agents: [],
  });
  broadcasts.length = 0;
  const refreshed = await manager.refreshCapabilities(stateDir, 'run-refresh');
  assert.equal(refreshed?.models[0]?.supportsUltracode, true);
  assert.equal(refreshed?.models[0]?.defaultFastMode, true);
  const update = broadcasts.find((message) => message.type === 'models_update') as
    | { models: Array<{ supportsUltracode?: boolean; defaultFastMode?: boolean }> }
    | undefined;
  assert.equal(update?.models[0]?.supportsUltracode, true);
  assert.equal(update?.models[0]?.defaultFastMode, true);
  assert.equal(getCapabilities(stateDir, 'claude-code').models[0]?.supportsUltracode, true);
  assert.equal(getCapabilities(stateDir, 'claude-code').models[0]?.defaultFastMode, true);
});
