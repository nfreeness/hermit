import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import type { ServerMsg } from '@hermit/protocol';

/**
 * A `result` can fail while background tasks still keep the run open. The run
 * pauses on the tasks, and the CLI may never send the wake-up turn that would
 * answer that failure — the guard releases it instead. The error must still
 * reach `turn_end`; before this test it was read only after the pause branch
 * and vanished with the result.
 *
 * The runner reaches the SDK through a bare import, so the whole run is driven
 * with a fake `query` that yields frames. `--experimental-test-module-mocks`
 * (enabled in the server test script) makes the mock possible.
 *
 * Frame markers observed with the installed Claude Code CLI (real probe):
 * - Every user prompt turn's first API request `stream_event`/`message_start`
 *   carries top-level `user_message_uuid` (single) and `user_message_uuids`
 *   (array); its first assistant response carries the same single value; its
 *   `result` carries the single value plus the array. A resume/wake-up first
 *   frame carries no top-level uuid (the wake-up result has no uuid either,
 *   with `origin:{kind:'task-notification'}` and `num_turns:1`).
 * - Repeated `system`/`thinking_tokens` frames carry the single value;
 *   `system`/`init` and `system`/`status` carry the array. Follow-up API
 *   requests within one prompt turn (`message_start`), block/tool frames, the
 *   `user` frame and `result` otherwise carry no marker; only `message_start`,
 *   a deduplicated fallback `assistant` and synthetic `assistant` are used for
 *   slot attribution.
 * - A batched turn's first frame carries the last member as the single value
 *   and every member in the array; its result closes every member slot.
 * - Two consecutive `now` steers merge into one model turn (single value is
 *   the last steer, array lists both, `num_turns:1`); only the final result
 *   settles both.
 * - A paused turn's wake first frame has no marker; a `steer` that arrives
 *   before that wake frame makes the old unmarked wake frame follow the
 *   steered open slot (known boundary). When a steer arrives after the wake
 *   slot exists, the old wake slot stays the unmarked cursor.
 * - A `steer` before the initial prompt's first frame can cause the initial
 *   prompt prompt result to be discarded; the current result drains any
 *   remaining slots. Defensive branches not observed by the probe (multi-slot
 *   alias close, zero-turn saved-notification versus live prompt, empty
 *   `user_message_uuid`, stale result timing under `tasks.size > 0` pauses)
 *   are covered by fake frames built to the same marker contract.
 */

type Frame = Record<string, any>;

/** Captured before any test mocks the timers. */
const realSetImmediate = globalThis.setImmediate;
const realConsoleError = console.error;

let fakeRun: {
  frames: Frame[];
  holdOpen: boolean;
  wake: (() => void) | null;
  getSettings?: () => Promise<unknown>;
  applyFlagSettings?: (settings: Record<string, unknown>) => Promise<void>;
  setModel?: (model: string) => Promise<void>;
  queryOptions?: Record<string, unknown>;
  holdMcp?: boolean;
  initModels?: unknown[];
} = {
  frames: [],
  holdOpen: false,
  wake: null,
};

function fakeStream() {
  const run = fakeRun;
  const init = { type: 'system', subtype: 'init', session_id: 'sess-test-1', cwd: process.cwd() };
  return {
    async *[Symbol.asyncIterator]() {
      let index = -1;
      while (true) {
        if (index < run.frames.length) {
          yield index < 0 ? init : run.frames[index];
          index += 1;
          continue;
        }
        // A paused run is a live CLI process waiting to be woken; only the
        // stream-closing tests let the iterator end. The test can push more
        // frames later, the way the CLI settles a task after a stop request.
        if (!run.holdOpen) return;
        await new Promise<void>((resolve) => {
          run.wake = resolve;
        });
      }
    },
    return: async () => ({ done: true as const, value: undefined }),
    close: () => {},
    interrupt: async () => {},
    stopTask: async () => true,
    setPermissionMode: async () => {},
    setModel: async (model: string) => {
      await run.setModel?.(model);
    },
    applyFlagSettings: async (settings: Record<string, unknown>) => {
      await run.applyFlagSettings?.(settings);
    },
    getContextUsage: async () => ({}),
    mcpServerStatus: () => (run.holdMcp ? new Promise(() => {}) : Promise.resolve([])),
    initializationResult: async () => ({ models: run.initModels ?? [], commands: [], agents: [] }),
    reinitialize: async () => null,
    ...(run.getSettings ? { getSettings: run.getSettings } : {}),
  };
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  // Node 22's type definitions only know `namedExports`; newer Node still
  // honours it (with a deprecation warning) while `exports` is not typed yet.
  namedExports: {
    query: (input: { options?: Record<string, unknown> }) => {
      fakeRun.queryOptions = input?.options;
      return fakeStream();
    },
  },
});

const { startClaudeRun } = await import('./claude-runner.js');

interface RunRecord {
  emitted: Array<Record<string, any>>;
  turnEnd: Promise<Record<string, any>>;
  handle: ReturnType<typeof startClaudeRun>;
}

function run(
  frames: Frame[],
  holdOpen = false,
  getSettings?: () => Promise<unknown>,
  options: {
    holdMcp?: boolean;
    startupTimeoutMs?: number;
    fastMode?: boolean | null;
    ultracode?: boolean | null;
    applyFlagSettings?: (settings: Record<string, unknown>) => Promise<void>;
    setModel?: (model: string) => Promise<void>;
    initModels?: unknown[];
    onCapabilities?: (cwd: string, data: unknown) => unknown;
  } = {},
): RunRecord {
  fakeRun = {
    frames,
    holdOpen,
    wake: null,
    ...(getSettings ? { getSettings } : {}),
    ...(options.applyFlagSettings ? { applyFlagSettings: options.applyFlagSettings } : {}),
    ...(options.setModel ? { setModel: options.setModel } : {}),
    ...(options.holdMcp ? { holdMcp: true } : {}),
    ...(options.initModels ? { initModels: options.initModels } : {}),
  };
  const emitted: Array<Record<string, any>> = [];
  let settle!: (msg: Record<string, any>) => void;
  const turnEnd = new Promise<Record<string, any>>((resolve) => {
    settle = resolve;
  });
  const handle = startClaudeRun({
    runId: 'run-1',
    sessionId: null,
    backend: 'claude-code',
    cwd: process.cwd(),
    text: 'hi',
    prompt: { kind: 'none' },
    turnUuid: 'turn-1',
    permissionMode: 'default',
    images: [],
    ...(options.fastMode !== undefined ? { fastMode: options.fastMode } : {}),
    ...(options.ultracode !== undefined ? { ultracode: options.ultracode } : {}),
    ...(options.startupTimeoutMs !== undefined ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
    emit: (msg: ServerMsg) => {
      emitted.push(msg as unknown as Record<string, any>);
      if (msg.type === 'turn_end') settle(msg as unknown as Record<string, any>);
    },
    onSession: () => {},
    onCapabilities: (cwd: string, data: unknown) => options.onCapabilities?.(cwd, data) as never,
    onContext: () => {},
    onGoal: () => {},
  });
  return { emitted, turnEnd, handle };
}

/** Let the runner consume every queued frame and arm its timers. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => realSetImmediate(resolve));
  await new Promise<void>((resolve) => realSetImmediate(resolve));
}

/** Hand the held-open stream another frame, as the CLI would later. */
function pushFrames(frames: Frame[]): void {
  fakeRun.frames.push(...frames);
  const wake = fakeRun.wake;
  fakeRun.wake = null;
  wake?.();
}

const backgroundTask: Frame = {
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: [{ task_id: 't1', task_type: 'local_bash', description: 'sleep 10' }],
};

function failedResult(result?: string): Frame {
  return {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    num_turns: 1,
    ...(result === undefined ? {} : { result }),
  };
}

test.before(() => {
  // The runner logs every frame to stderr; keep the test output readable.
  console.error = () => {};
});

test.after(() => {
  console.error = realConsoleError;
});

test('a failed turn that pauses on background work reports its error when the CLI goes away', async () => {
  const { emitted, turnEnd } = run([backgroundTask, failedResult('API 连接失败')]);
  const end = await turnEnd;

  assert.ok(
    emitted.some((msg) => msg.type === 'turn_pause'),
    'the turn should pause on the running task',
  );
  assert.equal(end.error, 'API 连接失败');
  assert.ok(!('errorCode' in end), 'a CLI-provided message stays raw');
});

test('a server-worded failure keeps its code through the pause', async () => {
  const { turnEnd } = run([backgroundTask, failedResult()]);
  const end = await turnEnd;

  assert.equal(end.error, '执行失败 (error_during_execution)');
  assert.equal(end.errorCode, 'execution_failed');
  assert.equal(end.detail, 'error_during_execution');
});

test('a wake-up turn that starts supersedes the held failure', async () => {
  const { turnEnd } = run([
    backgroundTask,
    failedResult('旧的失败'),
    // The CLI's zero-content repair row answers the queued notification.
    { type: 'assistant', message: { model: '<synthetic>' } },
  ]);
  const end = await turnEnd;

  // The stream still died before answering the wake turn, but the error is now
  // the close itself — the failure from the paused segment was superseded.
  assert.notEqual(end.error, '旧的失败', 'the newer turn decides the outcome');
  assert.equal(end.errorCode, 'process_ended');
});

test('the wake guard reports the failure no wake-up turn answered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { turnEnd } = run(
    [
      backgroundTask,
      failedResult('压缩前失败'),
      { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
    ],
    true,
  );
  await flush();

  // Nothing wakes the run; the 15-minute leak guard is the only way out.
  t.mock.timers.tick(15 * 60_000 + 1);
  const end = await turnEnd;

  assert.equal(end.error, '压缩前失败');
});

test('a failure that ends the turn as the last task settles still reaches the guard', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { emitted, turnEnd } = run(
    [
      backgroundTask,
      // The notification is queued before the turn's own result arrives, so
      // the run pauses here without ever taking the running-task branch.
      { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
      failedResult('任务结算后失败'),
    ],
    true,
  );
  await flush();

  // The error must not short-circuit the pause: the queued wake-up turn still
  // gets its window, and the guard is what finally reports.
  assert.ok(emitted.some((msg) => msg.type === 'turn_pause'));
  assert.ok(!emitted.some((msg) => msg.type === 'turn_end'));

  t.mock.timers.tick(15 * 60_000 + 1);
  const end = await turnEnd;

  assert.equal(end.error, '任务结算后失败');
});

test('the short settle timer reports the failure when a task disappears without a notification', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { turnEnd } = run(
    [
      backgroundTask,
      failedResult('任务被丢弃前的失败'),
      // The level signal drops the task and no notification will wake it.
      { type: 'system', subtype: 'background_tasks_changed', tasks: [] },
    ],
    true,
  );
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await turnEnd;

  assert.equal(end.error, '任务被丢弃前的失败');
});

test('a paused run resumes on the first model frame, not on the task notification', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
  await flush();

  assert.ok(record.emitted.some((msg) => msg.type === 'turn_pause'));
  assert.ok(!record.emitted.some((msg) => msg.type === 'assistant_started'));

  // The background task settles and queues a wake-up turn; the CLI has not
  // produced a model frame yet (preparing/retrying), so the run stays paused.
  pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'assistant_started'));
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));

  // The first model stream frame resumes the turn under the same UI turn.
  pushFrames([{ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-wake' } } }]);
  await flush();
  const started = record.emitted.find((msg) => msg.type === 'assistant_started');
  assert.ok(started);
  assert.equal(started.turnId, 'turn-1', 'the wake-up continues the same UI turn');

  // Time after the first frame (including retries before the result) stays in
  // the open activity segment; the runner leaves the clock to the manager.
  pushFrames([successResult({ duration_ms: 11_000, num_turns: 1 })]);
  await flush();
  const end = await record.turnEnd;
  assert.ok(record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('durationMs' in end), 'a turn that waited on background work reports no native duration');
});

test('a stopped task notification settles the pause instead of owing a wake-up turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { emitted, turnEnd } = run(
    [
      backgroundTask,
      successResult(),
      // A stop produces no wake-up turn in the CLI; waiting for one would
      // strand the run until the 15-minute leak guard.
      { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'stopped' },
    ],
    true,
  );
  await flush();

  assert.ok(emitted.some((msg) => msg.type === 'turn_pause'));
  assert.ok(!emitted.some((msg) => msg.type === 'turn_end'));

  t.mock.timers.tick(3_000 + 1);
  const end = await turnEnd;

  assert.ok(end, 'the short settle timer closes the run');
});

function successResult(extra: Frame = {}): Frame {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 0,
    user_message_uuid: 'turn-1',
    result: '',
    ...extra,
  };
}

test('a result reconciles the applied effort before turn_end', async () => {
  const { emitted, turnEnd } = run([successResult({ num_turns: 1 })], false, async () => ({
    applied: { effort: 'high' },
  }));
  const end = await turnEnd;

  const endIndex = emitted.findIndex((msg) => msg.type === 'turn_end');
  const effortIndex = emitted.findIndex((msg) => msg.type === 'effort_update');
  assert.ok(effortIndex >= 0 && effortIndex < endIndex, 'effort_update is published before turn_end');
  assert.equal(emitted[effortIndex]?.effort, 'high');
  assert.ok(end);
});

test('a result also reports observed fast mode and Ultracode before turn_end', async () => {
  const { emitted, turnEnd } = run([successResult({ num_turns: 1 })], false, async () => ({
    effective: { fastMode: true },
    applied: { effort: 'high', ultracode: true, ultracodeAvailable: true },
  }));
  const end = await turnEnd;

  const endIndex = emitted.findIndex((msg) => msg.type === 'turn_end');
  const update = emitted.find((msg) => msg.type === 'effort_update');
  assert.ok(update);
  assert.ok(emitted.indexOf(update) < endIndex);
  assert.equal(update.fastMode, true);
  assert.equal(update.ultracode, true);
  assert.equal(update.ultracodeAvailable, true);
  assert.ok(end);
});

test('fast mode and Ultracode changes reach applyFlagSettings and publish the applied values', async () => {
  const appliedCalls: Array<Record<string, unknown>> = [];
  const state = {
    effective: { fastMode: false as boolean | undefined },
    applied: { effort: 'high', ultracode: false, ultracodeAvailable: true } as Record<string, unknown>,
  };
  const { emitted, handle } = run([], true, async () => state, {
    applyFlagSettings: async (settings) => {
      appliedCalls.push(settings);
      if (typeof settings.fastMode === 'boolean') state.effective.fastMode = settings.fastMode;
      if (typeof settings.ultracode === 'boolean') state.applied.ultracode = settings.ultracode;
    },
  });
  await flush();

  assert.equal(await handle.setFastMode?.(true), true);
  assert.deepEqual(appliedCalls.at(-1), { fastMode: true });
  let update = emitted.filter((msg) => msg.type === 'effort_update').at(-1);
  assert.equal(update?.fastMode, true);

  assert.equal(await handle.setUltracode?.(true), true);
  assert.deepEqual(appliedCalls.at(-1), { ultracode: true });
  update = emitted.filter((msg) => msg.type === 'effort_update').at(-1);
  assert.equal(update?.ultracode, true);

  // null clears Hermit's override at the flag layer; the runtime decides.
  await handle.setFastMode?.(null);
  assert.deepEqual(appliedCalls.at(-1), { fastMode: null });
  await handle.setUltracode?.(null);
  assert.deepEqual(appliedCalls.at(-1), { ultracode: null });
});

test('start options carry concrete fast mode and Ultracode choices into the query settings', async () => {
  run([], true, undefined, { fastMode: true, ultracode: false });
  await flush();
  const settings = fakeRun.queryOptions?.settings as Record<string, unknown> | undefined;
  assert.equal(settings?.fastMode, true);
  assert.equal(settings?.ultracode, false);
});

test('switching model re-applies remembered fast mode and Ultracode choices', async () => {
  const appliedCalls: Array<Record<string, unknown>> = [];
  const models: string[] = [];
  const { handle } = run([], true, async () => ({ effective: { fastMode: false }, applied: {} }), {
    fastMode: true,
    ultracode: true,
    setModel: async (model) => {
      models.push(model);
    },
    applyFlagSettings: async (settings) => {
      appliedCalls.push(settings);
    },
  });
  await flush();

  await handle.setModel?.('other-model');
  assert.deepEqual(models, ['other-model']);
  assert.deepEqual(appliedCalls, [{ fastMode: true }, { ultracode: true }]);
});

test('a slow effort read does not hold turn_end and its late answer is ignored', async () => {
  let resolveSettings!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolveSettings = resolve;
  });
  const started = Date.now();
  const { emitted, turnEnd } = run([successResult({ num_turns: 1, duration_ms: 1_200 })], false, () => pending);
  const end = await turnEnd;
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 2_000, `turn_end waited only for the effort read budget (${elapsed}ms)`);
  assert.equal(end.durationMs, 1_200);
  resolveSettings({ applied: { effort: 'high' } });
  await flush();
  await flush();
  assert.ok(
    !emitted.some((msg) => msg.type === 'effort_update'),
    'a late effort answer must not reach a run that already ended',
  );
});

test('a late effort read after a paused run settles does not publish', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let resolveSettings!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolveSettings = resolve;
  });
  const { emitted, turnEnd } = run(
    [
      backgroundTask,
      successResult({ num_turns: 1 }),
      { type: 'system', subtype: 'background_tasks_changed', tasks: [] },
    ],
    true,
    () => pending,
  );
  await flush();
  t.mock.timers.tick(3_000 + 1);
  const end = await turnEnd;

  assert.ok(end, 'the short settle timer closes the paused run');
  resolveSettings({ applied: { effort: 'high' } });
  await flush();
  await flush();
  assert.ok(
    !emitted.some((msg) => msg.type === 'effort_update'),
    'a late effort answer must not reach a paused run that already settled',
  );
});

test('a late effort read after a startup timeout does not publish', async () => {
  let resolveSettings!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolveSettings = resolve;
  });
  const { emitted, turnEnd, handle } = run([], true, () => pending, {
    holdMcp: true,
    startupTimeoutMs: 20,
  });
  const setEffort = handle.setEffort;
  assert.ok(setEffort);
  const effort = setEffort('high');
  const end = await turnEnd;

  assert.equal(end.errorCode, 'runtime_start_timeout');
  resolveSettings({ applied: { effort: 'high' } });
  await effort;
  await flush();
  await flush();
  assert.ok(
    !emitted.some((msg) => msg.type === 'effort_update'),
    'a late effort answer must not reach a run that already timed out',
  );
});

test('a late effort read after an abort before the first prompt does not publish', async () => {
  let resolveSettings!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    resolveSettings = resolve;
  });
  const { emitted, turnEnd, handle } = run([], true, () => pending, { holdMcp: true });
  const setEffort = handle.setEffort;
  assert.ok(setEffort);
  const effort = setEffort('high');
  handle.abort();
  const end = await turnEnd;

  assert.equal(end.aborted, true);
  resolveSettings({ applied: { effort: 'high' } });
  await effort;
  await flush();
  await flush();
  assert.ok(
    !emitted.some((msg) => msg.type === 'effort_update'),
    'a late effort answer must not reach a run that was aborted before its first prompt',
  );
});

test('a local command turn is complete without a model round-trip', async () => {
  // `/compact`, `/cost`, `/goal clear` are executed by the CLI itself. Zero
  // turns is their normal shape, not a cut request.
  const { turnEnd } = run([successResult({ local_command: 'compact' })]);
  const end = await turnEnd;

  assert.ok(!('error' in end), 'a local command has no reply to wait for');
  assert.ok(!('errorCode' in end));
});

test('a prompt turn with no model round-trip is still reported as cut', async () => {
  const { turnEnd } = run([successResult()]);
  const end = await turnEnd;

  assert.equal(end.errorCode, 'turn_no_reply');
});

test('a failed compact reports the CLI error instead of a missing reply', async () => {
  const { turnEnd } = run([
    // The status frame can arrive before init and the result; the runner must
    // hold it until the result decides the turn.
    { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: '模型不可用' },
    successResult({ local_command: 'compact' }),
  ]);
  const end = await turnEnd;

  assert.equal(end.errorCode, 'compact_failed');
  assert.equal(end.error, '压缩上下文失败');
  assert.equal(end.detail, '模型不可用');
});

test('a successful compact ends without an error', async () => {
  const { turnEnd } = run([
    { type: 'system', subtype: 'status', status: null, compact_result: 'success' },
    successResult({ local_command: 'compact' }),
  ]);
  const end = await turnEnd;

  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
});

test('a failed compact while paused still reports compact_failed', async (t) => {
  // A compact sent into a paused run finishes while its background tasks keep
  // the run open. The result takes the pause branch, so the outcome has to be
  // held there and reported by the same guard that releases the run.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { turnEnd } = run(
    [
      { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: '模型不可用' },
      backgroundTask,
      successResult({ local_command: 'compact' }),
      { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
    ],
    true,
  );
  await flush();

  t.mock.timers.tick(15 * 60_000 + 1);
  const end = await turnEnd;

  assert.equal(end.errorCode, 'compact_failed');
  assert.equal(end.error, '压缩上下文失败');
  assert.equal(end.detail, '模型不可用');
});

test('a later successful compact clears the earlier failure', async (t) => {
  // Two compacts can land in one paused run: the first fails, the second
  // succeeds. The run must report the latest outcome, not a stale failure; the
  // only error left is the wake-up turn that never came.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { turnEnd } = run(
    [
      { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: '模型不可用' },
      backgroundTask,
      successResult({ local_command: 'compact' }),
      { type: 'system', subtype: 'status', status: null, compact_result: 'success' },
      successResult({ local_command: 'compact' }),
      { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
    ],
    true,
  );
  await flush();

  t.mock.timers.tick(15 * 60_000 + 1);
  const end = await turnEnd;

  assert.equal(end.errorCode, 'wake_timeout');
  assert.notEqual(end.error, '压缩上下文失败');
});

test('a failed compact survives the wake-up turn it preceded', async () => {
  // The settled task wakes the CLI for a normal turn. That turn supersedes a
  // paused model failure, but not the failure of the user's own compact.
  const { turnEnd } = run([
    { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: '模型不可用' },
    backgroundTask,
    successResult({ local_command: 'compact' }),
    { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
    { type: 'assistant', message: { model: '<synthetic>' } },
    successResult({ user_message_uuid: 'wake-1', num_turns: 1 }),
  ]);
  const end = await turnEnd;

  assert.equal(end.errorCode, 'compact_failed');
  assert.equal(end.error, '压缩上下文失败');
  assert.equal(end.detail, '模型不可用');
});

// A monitor the CLI started: the call, its start, and the settlement frames
// the CLI emits when the watch expires. `tool_use_id` ties the settlement back
// to the `Monitor` call.
const monitorCall: Frame = {
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: 'tu-mon',
        name: 'Monitor',
        input: { description: 'watch', timeout_ms: 8000, command: 'sleep 100' },
      },
    ],
  },
};
const monitorStart: Frame = {
  type: 'system',
  subtype: 'task_started',
  task_id: 'm1',
  tool_use_id: 'tu-mon',
  task_type: 'local_bash',
  description: 'watch',
};
const monitorKilled: Frame = {
  type: 'system',
  subtype: 'task_updated',
  task_id: 'm1',
  patch: { status: 'killed' },
};
const monitorExpired: Frame = {
  type: 'system',
  subtype: 'task_notification',
  task_id: 'm1',
  tool_use_id: 'tu-mon',
  status: 'stopped',
  summary: 'Monitor "watch"',
};
const tasksCleared: Frame = { type: 'system', subtype: 'background_tasks_changed', tasks: [] };

const wakeTurnStarted: Frame = {
  type: 'stream_event',
  event: { type: 'message_start', message: { id: 'wake-1' } },
};

test('a monitor that expires owes the wake-up turn the CLI is about to start', async (t) => {
  // The CLI settles an expired monitor as `stopped` and then opens the turn
  // that reports it. When the same notification makes the last task leave,
  // the 3-second settle used to close the process while that request was in
  // flight, and the goal lost its only wake source.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { emitted, turnEnd } = run(
    [monitorCall, monitorStart, successResult(), monitorKilled, monitorExpired, tasksCleared],
    true,
  );
  await flush();

  t.mock.timers.tick(3_000 + 1);
  assert.ok(
    !emitted.some((msg) => msg.type === 'turn_end'),
    'the settle must upgrade to the wake guard, not close the run',
  );

  // The CLI never sends that turn: the guard is what finally reports it.
  t.mock.timers.tick(15 * 60_000);
  const end = await turnEnd;
  assert.equal(end.errorCode, 'wake_timeout');
});

test('the wake-up turn a monitor expiry opened releases the run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { emitted, turnEnd } = run([monitorCall, monitorStart, successResult(), monitorKilled, monitorExpired], true);
  await flush();

  pushFrames([tasksCleared, wakeTurnStarted, successResult({ user_message_uuid: 'wake-1', num_turns: 1 })]);
  const end = await turnEnd;

  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
  assert.ok(!emitted.some((msg) => msg.type === 'turn_end' && msg.errorCode === 'wake_timeout'));
});

test('a monitor that expires after an interrupt still owes its wake-up turn', async (t) => {
  // An interrupt cuts the running turn, not the monitor the CLI still owns.
  // The expiry notification arrives while the run is paused by the cut, and
  // the CLI opens the expiry turn afterwards; a 3-second settle would close
  // the process before that turn produces its first frame.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = run([monitorCall, monitorStart], true);
  await flush();

  record.handle.interrupt();
  pushFrames([
    // The CLI answers the cut with this turn's result; the monitor lives on.
    successResult(),
    monitorKilled,
    monitorExpired,
    tasksCleared,
  ]);
  await flush();

  t.mock.timers.tick(3_000 + 1);
  assert.ok(
    !record.emitted.some((msg) => msg.type === 'turn_end'),
    'the expiry still owes a turn even though the turn before it was cut',
  );

  pushFrames([wakeTurnStarted, successResult({ user_message_uuid: 'wake-1', num_turns: 1 })]);
  const end = await record.turnEnd;

  assert.ok(!('errorCode' in end));
});

test('a wake-up the CLI never starts after an interrupt reports a timeout', async (t) => {
  // The guard expiring is a separate failure from the interrupted stretch: the
  // stop owns only the turn it cut, so the timeout must stay visible instead
  // of being suppressed as another aborted turn.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = run([monitorCall, monitorStart], true);
  await flush();

  record.handle.interrupt();
  pushFrames([successResult(), monitorKilled, monitorExpired, tasksCleared]);
  await flush();

  t.mock.timers.tick(3_000 + 1);
  assert.ok(
    !record.emitted.some((msg) => msg.type === 'turn_end'),
    'the expiry still owes a turn even though the turn before it was cut',
  );

  // The CLI never starts that turn; the guard is what finally reports it.
  t.mock.timers.tick(15 * 60_000);
  const end = await record.turnEnd;

  assert.equal(end.errorCode, 'wake_timeout');
  assert.ok(!('aborted' in end), 'the timeout must not be hidden behind the earlier stop');
});

test('a monitor the model stops itself does not owe a wake-up turn', async (t) => {
  // The settlement can arrive before the TaskStop receipt, so the requested
  // stop has to be read from the call. Waiting for a turn would hold the run
  // for 15 minutes and report a wake-up that was never going to come.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const taskStopCall: Frame = {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu-stop', name: 'TaskStop', input: { task_id: 'm1' } }],
    },
  };
  const { emitted, turnEnd } = run(
    [
      monitorCall,
      monitorStart,
      successResult(),
      taskStopCall,
      monitorKilled,
      monitorExpired,
      tasksCleared,
      // The model's own turn goes on after the stop and ends it.
      successResult({ user_message_uuid: 'turn-2', num_turns: 1 }),
    ],
    true,
  );
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await turnEnd;

  assert.ok(emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a streamed TaskStop is recognised before its receipt', async (t) => {
  // The runner streams deltas and skips the consolidated assistant frame, so
  // the target has to be read when the streamed input closes. Otherwise the
  // expiry rule would treat the model's own stop as a CLI expiry and hold the
  // run for 15 minutes.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const stopFrames: Frame[] = [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-stop' } } },
    {
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'tu-stop', name: 'TaskStop' },
      },
    },
    {
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"task_id":"m1"}' },
      },
    },
    { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
  ];
  const { emitted, turnEnd } = run(
    [
      monitorCall,
      monitorStart,
      successResult(),
      ...stopFrames,
      monitorKilled,
      monitorExpired,
      tasksCleared,
      successResult({ user_message_uuid: 'turn-2', num_turns: 1 }),
    ],
    true,
  );
  await flush();

  t.mock.timers.tick(15 * 60_000 + 1);
  const end = await turnEnd;

  assert.ok(emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end), 'no wake-up turn was owed');
});

test('a monitor the panel stops does not owe a wake-up turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = run([monitorCall, monitorStart], true);
  await flush();

  await record.handle.tasks?.stop('m1');
  pushFrames([successResult(), monitorKilled, monitorExpired, tasksCleared]);
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await record.turnEnd;

  assert.ok(record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a resumed CLI that settles a saved notification without a turn owes nothing', async () => {
  // The CLI answers a notification restored from disk with a zero-turn result
  // and no model round-trip. The saved completion still registered a debt, so
  // that result has to clear it; the user's own turn decides the outcome.
  const { turnEnd } = run([
    {
      type: 'system',
      subtype: 'task_notification',
      task_id: 'saved',
      status: 'completed',
      summary: 'Background command "sleep 100"',
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 0,
      duration_api_ms: 0,
      origin: { kind: 'task-notification' },
    },
    successResult({ user_message_uuid: 'wake-1', num_turns: 1 }),
  ]);
  const end = await turnEnd;

  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
});

// A background command the CLI terminates at its time limit: the CLI marks it
// `killed` in a `task_updated` patch, then settles it with a notification
// whose status is `stopped` — `task_notification` has no `killed` status.
const bashCall: Frame = {
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'sleep 100', run_in_background: true } },
    ],
  },
};
const bashStart: Frame = {
  type: 'system',
  subtype: 'task_started',
  task_id: 'b1',
  tool_use_id: 'tu-bash',
  task_type: 'local_bash',
  run_id: 'run-1',
  description: 'sleep 100',
};
const bashKilledPatch: Frame = {
  type: 'system',
  subtype: 'task_updated',
  task_id: 'b1',
  run_id: 'run-1',
  patch: { status: 'killed' },
};
const bashStopped: Frame = {
  type: 'system',
  subtype: 'task_notification',
  task_id: 'b1',
  tool_use_id: 'tu-bash',
  run_id: 'run-1',
  status: 'stopped',
  summary: 'Background command "sleep 100"',
};

function taskStopReceipt(isError: boolean): Frame {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tu-stop',
          is_error: isError,
          content: isError ? 'Task m1 not found' : 'Stopped task m1',
        },
      ],
    },
  };
}

const monitorStopCall: Frame = {
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'tu-stop', name: 'TaskStop', input: { task_id: 'm1' } }],
  },
};

test('a background command the CLI kills owes its wake-up turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { emitted, turnEnd } = run(
    [bashCall, bashStart, successResult(), bashKilledPatch, bashStopped, tasksCleared],
    true,
  );
  await flush();

  t.mock.timers.tick(3_000 + 1);
  assert.ok(
    !emitted.some((msg) => msg.type === 'turn_end'),
    'the kill must upgrade to the wake guard, not close the run',
  );

  pushFrames([wakeTurnStarted, successResult({ user_message_uuid: 'wake-1', num_turns: 1 })]);
  const end = await turnEnd;

  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
});

test('a kill the panel asked for does not owe a wake-up turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = run([bashCall, bashStart], true);
  await flush();

  await record.handle.tasks?.stop('b1');
  pushFrames([successResult(), bashKilledPatch, bashStopped, tasksCleared]);
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await record.turnEnd;

  assert.ok(record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a kill the model asked for does not owe a wake-up turn', async (t) => {
  // The settlement can arrive before the TaskStop receipt; the call itself
  // says the stop was the model's own.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const stopBashCall: Frame = {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu-stop', name: 'TaskStop', input: { task_id: 'b1' } }],
    },
  };
  const { emitted, turnEnd } = run(
    [
      bashCall,
      bashStart,
      successResult(),
      stopBashCall,
      bashKilledPatch,
      bashStopped,
      tasksCleared,
      successResult({ user_message_uuid: 'turn-2', num_turns: 1 }),
    ],
    true,
  );
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await turnEnd;

  assert.ok(emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a worker_restart kill is a replay, not a wake', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { emitted, turnEnd } = run(
    [
      bashCall,
      bashStart,
      successResult(),
      bashKilledPatch,
      { ...bashStopped, reason: 'worker_restart' },
      tasksCleared,
      successResult({ user_message_uuid: 'turn-2', num_turns: 1 }),
    ],
    true,
  );
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await turnEnd;

  assert.ok(emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a CLI kill after an interrupt still owes its wake-up turn', async (t) => {
  // The interrupt cuts the turn it was in; it does not own a background
  // command the CLI later terminates at its time limit. The settlement path
  // must not use the turn-level stop marker for this.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = run([bashCall, bashStart], true);
  await flush();

  record.handle.interrupt();
  pushFrames([successResult(), bashKilledPatch, bashStopped, tasksCleared]);
  await flush();

  t.mock.timers.tick(3_000 + 1);
  assert.ok(
    !record.emitted.some((msg) => msg.type === 'turn_end'),
    'the kill still owes the wake-up turn the interrupt never owned',
  );

  pushFrames([wakeTurnStarted, successResult({ user_message_uuid: 'wake-1', num_turns: 1 })]);
  const end = await record.turnEnd;

  assert.ok(!('errorCode' in end));
});

test('a plain stop after an interrupt does not owe a wake-up turn', async (t) => {
  // Without the CLI's `killed` patch the settlement is the interrupt's own;
  // there is no wake-up turn behind it.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = run([bashCall, bashStart], true);
  await flush();

  record.handle.interrupt();
  pushFrames([successResult(), bashStopped, tasksCleared]);
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await record.turnEnd;

  assert.ok(record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.equal(end.aborted, true);
  assert.ok(!('errorCode' in end));
});

test('a successful TaskStop receipt settles the row before the settlement', async () => {
  // The receipt is the only frame that marks the row stopped this early; the
  // settlement notification has not arrived yet.
  const record = run([monitorCall, monitorStart, successResult(), monitorStopCall, taskStopReceipt(false)], true);
  await flush();

  const afterReceipt = [...record.emitted].reverse().find((msg) => msg.type === 'background_tasks');
  const m1 = afterReceipt?.tasks?.find((task: Record<string, any>) => task.taskId === 'm1');
  assert.equal(m1?.status, 'stopped', 'the receipt must settle the task row');

  pushFrames([monitorExpired, tasksCleared, successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  const end = await record.turnEnd;

  assert.ok(record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a settlement the model asked for owes nothing even before its receipt', async () => {
  // The call parameter already says the stop was the model's own; the receipt
  // arriving later only adds the same bookkeeping.
  const record = run(
    [
      monitorCall,
      monitorStart,
      successResult(),
      monitorStopCall,
      monitorExpired,
      taskStopReceipt(false),
      tasksCleared,
      successResult({ user_message_uuid: 'turn-2', num_turns: 1 }),
    ],
    true,
  );
  await flush();

  const end = await record.turnEnd;

  assert.ok(record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a failed TaskStop receipt leaves the expiry able to wake', async (t) => {
  // The stop did not take, so the task is still the CLI's to settle. Its
  // expiry must still owe the wake-up turn that reports it.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = run(
    [
      monitorCall,
      monitorStart,
      successResult(),
      monitorStopCall,
      taskStopReceipt(true),
      // The turn ends while the monitor is still live, so the run pauses on it.
      successResult({ user_message_uuid: 'turn-2', num_turns: 1 }),
    ],
    true,
  );
  await flush();

  pushFrames([monitorExpired, tasksCleared]);
  await flush();

  t.mock.timers.tick(3_000 + 1);
  assert.ok(
    !record.emitted.some((msg) => msg.type === 'turn_end'),
    'the expiry still owes a turn after the failed stop',
  );

  t.mock.timers.tick(15 * 60_000);
  const end = await record.turnEnd;
  assert.equal(end.errorCode, 'wake_timeout');
});

test('a Monitor settlement without tool_use_id falls back to the rebuilt task type', async (t) => {
  // A task this process never registered is rebuilt from its notification
  // summary, and that summary is the only place its type exists.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const rebuiltMonitor: Frame = {
    type: 'system',
    subtype: 'task_notification',
    task_id: 'm3',
    status: 'stopped',
    summary: 'Monitor "watch"',
  };
  const { emitted, turnEnd } = run([rebuiltMonitor, successResult()], true);
  await flush();

  t.mock.timers.tick(3_000 + 1);
  assert.ok(!emitted.some((msg) => msg.type === 'turn_end'), 'the monitor expiry must still owe its wake-up turn');

  t.mock.timers.tick(15 * 60_000);
  const end = await turnEnd;
  assert.equal(end.errorCode, 'wake_timeout');
});

test('a Bash task settlement without tool_use_id is not read as a Monitor', async (t) => {
  // The summary says "Monitor", but the tracked type is local_bash; the
  // fallback must follow what the CLI registered, not the text.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const bashTypeStart: Frame = {
    type: 'system',
    subtype: 'task_started',
    task_id: 'm4',
    task_type: 'local_bash',
    description: 'watch',
  };
  const stoppedWithoutTool: Frame = {
    type: 'system',
    subtype: 'task_notification',
    task_id: 'm4',
    status: 'stopped',
    summary: 'Monitor "watch"',
  };
  const { emitted, turnEnd } = run([bashTypeStart, successResult(), stoppedWithoutTool, tasksCleared], true);
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await turnEnd;

  assert.ok(emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a kill marker from an older run does not wake the current run', async (t) => {
  // A resumed task keeps its id but gets a new run id; a late patch from the
  // run it replaced must not describe the new run's settlement.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const lateOldPatch: Frame = { ...bashKilledPatch, run_id: 'run-0' };
  const { emitted, turnEnd } = run(
    [bashCall, bashStart, successResult(), lateOldPatch, bashStopped, tasksCleared],
    true,
  );
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await turnEnd;

  assert.ok(emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a kill settlement without run_id wakes nothing', async (t) => {
  // Without the run id there is no safe way to match the mark to this
  // settlement, so the conservative answer is no wake.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { emitted, turnEnd } = run(
    [bashCall, bashStart, successResult(), bashKilledPatch, { ...bashStopped, run_id: undefined }, tasksCleared],
    true,
  );
  await flush();

  t.mock.timers.tick(3_000 + 1);
  const end = await turnEnd;

  assert.ok(emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
});

test('a late stream frame after an interrupt does not turn its error result into a failure', async () => {
  // The CLI can keep emitting model frames after the stop request while it
  // unwinds the cut request. The error result that follows is still the
  // interrupt's, not a failed turn.
  const record = run([{ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1' } } }], true);
  await flush();

  record.handle.interrupt();
  pushFrames([
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-late' } } },
    failedResult('[ede_diagnostic] request interrupted'),
  ]);
  const end = await record.turnEnd;

  assert.equal(end.aborted, true);
  assert.ok(!('error' in end), 'an interrupted turn reports no failure');
  assert.ok(!('errorCode' in end));
});

test('a late assistant frame after an interrupt keeps the aborted attribution', async () => {
  const record = run([{ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1' } } }], true);
  await flush();

  record.handle.interrupt();
  pushFrames([
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: '[ede_diagnostic] model frame' }] },
    },
    failedResult('[ede_diagnostic] request interrupted'),
  ]);
  const end = await record.turnEnd;

  assert.equal(end.aborted, true);
  assert.ok(!('error' in end), 'an interrupted turn reports no failure');
  assert.ok(!('errorCode' in end));
});

test('a steered turn after an interrupt ends normally', async () => {
  const record = run([{ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-1' } } }], true);
  await flush();

  record.handle.interrupt();
  assert.equal(record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' }), 'turn-2');
  pushFrames([
    // The cut turn reports its result first; the steered turn still has to run.
    { ...failedResult('[ede_diagnostic] request interrupted'), user_message_uuid: 'turn-1' },
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-2' } } },
    successResult({ user_message_uuid: 'turn-2', num_turns: 1 }),
  ]);
  const end = await record.turnEnd;

  assert.ok(!('aborted' in end));
  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
});

test('a wake-up turn after an interrupted pause reports its own failure', async () => {
  // The stop belongs to the stretch it cut; once the cut result has been
  // consumed, a later wake-up turn owns its own outcome.
  const record = run([backgroundTask], true);
  await flush();

  record.handle.interrupt();
  pushFrames([
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-late' } } },
    failedResult('[ede_diagnostic] request interrupted'),
  ]);
  await flush();
  const paused = record.emitted.find((msg) => msg.type === 'turn_pause');
  assert.equal(paused?.aborted, true, 'the cut turn pauses as aborted');

  pushFrames([
    { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-wake' } } },
    failedResult('唤醒回合失败'),
  ]);
  const end = await record.turnEnd;

  assert.equal(end.error, '唤醒回合失败');
  assert.ok(!('aborted' in end), 'the earlier stop must not suppress the wake-up failure');
});

test('a frame-less wake-up failure after an interrupted pause is reported immediately', async () => {
  // The wake-up turn can fail (API/network error) before emitting any model
  // frame. The stop that cut the earlier turn must not suppress it and leave
  // the run waiting on the 15-minute guard with the real error hidden.
  const record = run([backgroundTask], true);
  await flush();

  record.handle.interrupt();
  pushFrames([
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-late' } } },
    failedResult('[ede_diagnostic] request interrupted'),
  ]);
  await flush();
  const pauses = record.emitted.filter((msg) => msg.type === 'turn_pause');
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0]?.aborted, true, 'the cut turn pauses as aborted');

  pushFrames([
    { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
    // No model frame before the result: the wake-up turn fails outright.
    failedResult('唤醒回合失败'),
  ]);
  await flush();
  const end = record.emitted.find((msg) => msg.type === 'turn_end');
  assert.ok(end, 'the wake-up failure must be reported without waiting for the wake guard');
  assert.equal(end.error, '唤醒回合失败');
  assert.ok(!('errorCode' in end));
  assert.ok(!('aborted' in end), 'the earlier stop must not suppress the wake-up failure');
  assert.equal(
    record.emitted.filter((msg) => msg.type === 'turn_pause').length,
    1,
    'the wake-up failure must not open another pause',
  );
});

test('a successful wake-up turn after an interrupted pause ends without an error', async () => {
  const record = run([backgroundTask], true);
  await flush();

  record.handle.interrupt();
  pushFrames([
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-late' } } },
    failedResult('[ede_diagnostic] request interrupted'),
  ]);
  await flush();
  assert.ok(record.emitted.some((msg) => msg.type === 'turn_pause' && msg.aborted === true));

  pushFrames([
    { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-wake' } } },
    successResult({ user_message_uuid: 'wake-1', num_turns: 1 }),
  ]);
  const end = await record.turnEnd;

  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
  assert.ok(!('aborted' in end), 'the wake-up turn succeeded; the earlier stop is spent');
});

test('an interrupted turn that pauses still reports a wake-up timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = run([backgroundTask], true);
  await flush();

  record.handle.interrupt();
  pushFrames([
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-late' } } },
    failedResult('[ede_diagnostic] request interrupted'),
  ]);
  await flush();
  assert.ok(record.emitted.some((msg) => msg.type === 'turn_pause' && msg.aborted === true));

  pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
  await flush();

  // The CLI never starts the wake-up turn; the guard reports the timeout
  // instead of hiding it behind the earlier stop.
  t.mock.timers.tick(15 * 60_000 + 1);
  const end = await record.turnEnd;

  assert.equal(end.errorCode, 'wake_timeout');
  assert.ok(!('aborted' in end), 'the timeout must not be hidden behind the earlier stop');
});

test('a level frame does not consume the kill marker', async (t) => {
  // The level stream's ordering against the edges is unspecified, so it must
  // not decide whether a mark still counts; only the settlement does.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { emitted, turnEnd } = run(
    [bashCall, bashStart, successResult(), bashKilledPatch, tasksCleared, bashStopped],
    true,
  );
  await flush();

  t.mock.timers.tick(3_000 + 1);
  assert.ok(
    !emitted.some((msg) => msg.type === 'turn_end'),
    'the settlement must still wake after the level frame dropped the task',
  );

  pushFrames([wakeTurnStarted, successResult({ user_message_uuid: 'wake-1', num_turns: 1 })]);
  const end = await turnEnd;

  assert.ok(!('errorCode' in end));
});

/* ------------------- turn slots, attribution and stale results ------------------- */

function startFrame(id: string, extra: Frame = {}): Frame {
  return { type: 'stream_event', ...extra, event: { type: 'message_start', message: { id } } };
}

function fallbackAssistant(id?: string, extra: Frame = {}): Frame {
  return {
    type: 'assistant',
    ...extra,
    message: {
      ...(id ? { id } : {}),
      role: 'assistant',
      content: [{ type: 'text', text: 'fallback' }],
    },
  };
}

function resultWithoutUuid(extra: Frame = {}): Frame {
  const frame = successResult(extra);
  delete frame.user_message_uuid;
  return frame;
}

function listOnlyResult(list: string[], extra: Frame = {}): Frame {
  const frame = resultWithoutUuid(extra);
  frame.user_message_uuids = list;
  return frame;
}

function within<T>(promise: Promise<T>, ms = 1500): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for turn_end')), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function lastStarted(record: { emitted: Array<Record<string, any>> }): Record<string, any> {
  const started = record.emitted.filter((msg) => msg.type === 'assistant_started');
  const last = started.at(-1);
  assert.ok(last);
  return last;
}

test('a now steer advances the cursor forward and old frames keep their own turn', async () => {
  const record = run([], true);
  await flush();
  pushFrames([startFrame('msg-1')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');
  assert.equal(record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' }), 'turn-2');

  // Before the new turn's first frame, unmarked frames still follow the old slot.
  pushFrames([fallbackAssistant('old-note')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');

  // The new turn's first frame moves the cursor; follow-up unmarked frames use it.
  pushFrames([startFrame('msg-2', { user_message_uuid: 'turn-2' })]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');
  pushFrames([fallbackAssistant('new-note')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  // A late first frame for the old turn reports its own id but cannot pull the
  // cursor back; following unmarked frames stay on the new turn.
  pushFrames([startFrame('msg-old-first', { user_message_uuid: 'turn-1' })]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');
  pushFrames([fallbackAssistant('after-old-first')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  // The old turn's result closes only its own slot and does not end the run.
  pushFrames([{ ...failedResult('旧回合失败'), user_message_uuid: 'turn-1' }]);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
  pushFrames([fallbackAssistant('after-old-result')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  pushFrames([successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
  assert.ok(!('aborted' in end));
});

test('closing the active steering slot shifts the cursor to a newer open slot', async () => {
  const record = run([], true);
  await flush();
  pushFrames([startFrame('msg-1')]);
  await flush();
  record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' });
  pushFrames([successResult({ user_message_uuid: 'turn-1', num_turns: 1 })]);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
  pushFrames([fallbackAssistant('next-after-old-result')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');
  pushFrames([successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
});

test('a paused wake-up frame can be steered while preserving the old wake turn attribution', async () => {
  const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
  await flush();
  assert.ok(record.emitted.some((msg) => msg.type === 'turn_pause'));
  assert.ok(!record.emitted.some((msg) => msg.type === 'assistant_started'));

  // Unmarked wake-up first frame opens an implicit wake slot for this UI turn.
  pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }, wakeTurnStarted]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');
  pushFrames([fallbackAssistant('wake-next')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');

  // A steer registers a new slot but the open wake slot remains the cursor.
  assert.equal(record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' }), 'turn-2');
  pushFrames([fallbackAssistant('wake-after-steer')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');

  pushFrames([startFrame('msg-steer', { user_message_uuid: 'turn-2' })]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');
  pushFrames([fallbackAssistant('steer-next')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  // The wake result closes only the wake slot; the steered slot stays open.
  pushFrames([resultWithoutUuid({ origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 100 })]);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));

  pushFrames([successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
});

test('an interrupted steer-first pause attributes an unmarked wake frame to the steered slot', async () => {
  const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
  await flush();
  pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
  assert.equal(record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' }), 'turn-2');

  // The wake slot was never created; the old unmarked wake frame follows the
  // currently open steered slot (recorded real-probe boundary).
  pushFrames([startFrame('msg-wake-old')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  // A first frame echoing the closed old prompt uuid reports only the old id
  // and neither creates a wake slot nor moves the cursor.
  pushFrames([startFrame('msg-old-echo', { user_message_uuid: 'turn-1' })]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');
  pushFrames([fallbackAssistant('still-steered')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  pushFrames([startFrame('msg-steer-first', { user_message_uuid: 'turn-2' })]);
  await flush();
  pushFrames([successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
});

test('a late saved-notification zero-turn result keeps open slots and the cursor intact', async () => {
  const record = run([], true);
  await flush();
  pushFrames([startFrame('msg-1')]);
  await flush();
  pushFrames([
    resultWithoutUuid({
      subtype: 'success',
      is_error: false,
      num_turns: 0,
      duration_api_ms: 0,
      origin: { kind: 'task-notification' },
    }),
  ]);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
  pushFrames([fallbackAssistant('still-initial')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');

  record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' });
  pushFrames([startFrame('msg-2', { user_message_uuid: 'turn-2' })]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  // The initial prompt has no uuid marker on its result: the oldest open slot
  // settles first, leaving the steered slot open.
  pushFrames([resultWithoutUuid({ num_turns: 1 })]);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
  pushFrames([successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
});

test('a batched turn frame attributes to the last member and the result closes every slot', async () => {
  const record = run([], true);
  await flush();
  record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' });
  pushFrames([
    startFrame('msg-batch', {
      user_message_uuid: 'turn-2',
      user_message_uuids: ['turn-1', 'turn-2'],
    }),
  ]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');
  pushFrames([fallbackAssistant('batch-next')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  // A known list with an unknown single value falls back to the list's end.
  pushFrames([
    startFrame('msg-batch-list', {
      user_message_uuid: 'turn-unknown',
      user_message_uuids: ['turn-1', 'turn-2'],
    }),
  ]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  pushFrames([
    successResult({
      user_message_uuid: 'turn-2',
      user_message_uuids: ['turn-1', 'turn-2'],
      num_turns: 1,
    }),
  ]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
});

test('list-only frame and result markers select the last registered uuid', async () => {
  const record = run([], true);
  await flush();
  record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' });
  pushFrames([startFrame('msg-list', { user_message_uuids: ['turn-1', 'turn-2'] })]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');
  pushFrames([fallbackAssistant('list-next')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');
  pushFrames([listOnlyResult(['turn-1', 'turn-2'], { num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
});

test('a multi-slot alias close registers only unknown uuids and keeps the later slot', async () => {
  const record = run([], true);
  await flush();
  record.handle.steer({ text: 'two', images: [], uuid: 'turn-2' });
  record.handle.steer({ text: 'three', images: [], uuid: 'turn-3' });
  // Closes the early slots (not the current turn-3) and registers alias-x.
  pushFrames([
    successResult({
      user_message_uuid: 'turn-1',
      user_message_uuids: ['turn-1', 'turn-2', 'alias-x'],
      num_turns: 1,
    }),
  ]);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));

  pushFrames([startFrame('msg-alias', { user_message_uuid: 'alias-x' })]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');
  pushFrames([fallbackAssistant('after-alias')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-3');

  pushFrames([successResult({ user_message_uuid: 'turn-3', num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
});

test('a wake result echoing the closed current prompt uuid still ends as the wake outcome', async () => {
  for (const failure of [false, true]) {
    for (const form of ['single', 'list'] as const) {
      const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
      await flush();
      pushFrames([
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 't1',
          status: 'completed',
        },
        wakeTurnStarted,
      ]);
      await flush();
      const echo =
        form === 'single'
          ? { user_message_uuid: 'turn-1' }
          : { user_message_uuid: undefined, user_message_uuids: ['turn-1'] };
      const result = failure
        ? { ...failedResult('唤醒回合失败'), ...echo }
        : successResult({ duration_ms: 11_000, num_turns: 1, ...echo });
      pushFrames([result]);
      const end = await within(record.turnEnd);
      const pauses = record.emitted.filter((msg) => msg.type === 'turn_pause');
      assert.equal(pauses.length, 1, `${failure}/${form}: no second pause`);
      assert.ok(!('errorCode' in end));
      assert.ok(!('aborted' in end));
      if (failure) assert.equal(end.error, '唤醒回合失败');
      else assert.ok(!('error' in end));
    }
  }
});

test('a frame-less wake result echoing the closed current prompt uuid settles immediately', async () => {
  for (const failure of [false, true]) {
    for (const form of ['single', 'list'] as const) {
      const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
      await flush();
      pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
      await flush();
      const echo =
        form === 'single'
          ? { user_message_uuid: 'turn-1' }
          : { user_message_uuid: undefined, user_message_uuids: ['turn-1'] };
      const result = failure
        ? { ...failedResult('唤醒回合失败'), ...echo }
        : successResult({ duration_ms: 11_000, num_turns: 1, ...echo });
      pushFrames([result]);
      const end = await within(record.turnEnd);
      const pauses = record.emitted.filter((msg) => msg.type === 'turn_pause');
      assert.equal(pauses.length, 1, `${failure}/${form}: no second pause`);
      assert.ok(!record.emitted.some((msg) => msg.type === 'assistant_started'));
      assert.ok(!('errorCode' in end));
      assert.ok(!('aborted' in end));
      if (failure) assert.equal(end.error, '唤醒回合失败');
      else assert.ok(!('error' in end));
    }
  }
});

test('a wake first frame echoing the closed current prompt uuid builds or reuses a wake slot', async () => {
  // Single-value message_start form.
  {
    const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
    await flush();
    pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
    pushFrames([startFrame('msg-wake-echo', { user_message_uuid: 'turn-1' })]);
    await flush();
    assert.equal(lastStarted(record).turnId, 'turn-1');
    pushFrames([successResult({ duration_ms: 11_000, num_turns: 1, user_message_uuid: 'turn-1' })]);
    const end = await within(record.turnEnd);
    assert.ok(!('error' in end));
    assert.equal(record.emitted.filter((msg) => msg.type === 'turn_pause').length, 1);
  }
  // List-only form and a fallback assistant frame.
  {
    const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
    await flush();
    pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
    pushFrames([fallbackAssistant(undefined, { user_message_uuids: ['turn-1'] })]);
    await flush();
    assert.equal(lastStarted(record).turnId, 'turn-1');
    pushFrames([listOnlyResult(['turn-1'], { num_turns: 1 })]);
    const end = await within(record.turnEnd);
    assert.ok(!('error' in end));
  }
  // Reusing an existing wake slot: if the second frame created another slot the
  // result would leave the first wake slot open and never end.
  {
    const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
    await flush();
    pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
    pushFrames([wakeTurnStarted]);
    await flush();
    pushFrames([startFrame('msg-wake-echo-2', { user_message_uuid: 'turn-1' })]);
    await flush();
    pushFrames([successResult({ duration_ms: 11_000, num_turns: 1, user_message_uuid: 'turn-1' })]);
    const end = await within(record.turnEnd);
    assert.ok(!('error' in end));
  }
});

test('an earlier closed prompt echo during a wake is stale, while the current wake echo ends', async () => {
  for (const form of ['single', 'list'] as const) {
    const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
    await flush();
    // Steer to turn-2; finish it while the background task still pauses the run.
    record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' });
    pushFrames([backgroundTask, successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
    await flush();
    assert.equal(record.emitted.filter((msg) => msg.type === 'turn_pause').length, 2);
    pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
    pushFrames([wakeTurnStarted]);
    await flush();
    assert.equal(lastStarted(record).turnId, 'turn-2');

    // Old closed turn-1 results must be stale and leave the wake debt alone.
    pushFrames([
      {
        ...successResult({ user_message_uuid: undefined, user_message_uuids: ['turn-1'], num_turns: 1 }),
        ...(form === 'single' ? { user_message_uuid: 'turn-1', user_message_uuids: undefined } : {}),
      },
      {
        ...failedResult('旧回合失败'),
        ...(form === 'single' ? { user_message_uuid: 'turn-1' } : { user_message_uuids: ['turn-1'] }),
      },
    ]);
    await flush();
    assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
    assert.equal(record.emitted.filter((msg) => msg.type === 'turn_pause').length, 2);

    // The current wake result ends cleanly.
    pushFrames([
      form === 'single'
        ? successResult({ user_message_uuid: 'turn-2', num_turns: 1 })
        : listOnlyResult(['turn-2'], { num_turns: 1 }),
    ]);
    const end = await within(record.turnEnd);
    assert.ok(!('error' in end));
    assert.ok(!('errorCode' in end));
  }
});

test('an earlier closed prompt echo on a wake first frame only reports the old turn', async () => {
  const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
  await flush();
  record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' });
  pushFrames([backgroundTask, successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  await flush();
  pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);

  // Echo of the closed turn-1 prompt while the current UI turn is turn-2.
  pushFrames([startFrame('msg-old-echo', { user_message_uuid: 'turn-1' })]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-1');
  pushFrames([fallbackAssistant('still-wake-turn-2')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');

  pushFrames([listOnlyResult(['turn-2'], { num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
});

test('a worker_restart kill settles immediately on the unregistered result without waiting for the settle timer', async () => {
  const record = run(
    [
      bashCall,
      bashStart,
      successResult(),
      bashKilledPatch,
      { ...bashStopped, reason: 'worker_restart' },
      tasksCleared,
      successResult({ user_message_uuid: 'turn-2', num_turns: 1 }),
    ],
    true,
  );
  const end = await within(record.turnEnd);
  assert.ok(record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
  assert.ok(!('error' in end));
});

test('a model-asked kill settles immediately on the unregistered result without waiting for the settle timer', async () => {
  const stopBashCall: Frame = {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu-stop', name: 'TaskStop', input: { task_id: 'b1' } }],
    },
  };
  const record = run(
    [
      bashCall,
      bashStart,
      successResult(),
      stopBashCall,
      bashKilledPatch,
      bashStopped,
      tasksCleared,
      successResult({ user_message_uuid: 'turn-2', num_turns: 1 }),
    ],
    true,
  );
  const end = await within(record.turnEnd);
  assert.ok(record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.ok(!('errorCode' in end));
  assert.ok(!('error' in end));
});

test('an unregistered result while a task still lives is stale, not a paused no-debt settlement', async () => {
  const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
  await flush();
  assert.equal(record.emitted.filter((msg) => msg.type === 'turn_pause').length, 1);
  // The background inventory still owns a live task: this unregistered result
  // must not settle the pause.
  pushFrames([successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.equal(record.emitted.filter((msg) => msg.type === 'turn_pause').length, 1);
  // Once the task settles, the same wake result ends the run.
  pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
  pushFrames([successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
});

test('a duplicate fallback assistant and isolated non-start frames do not create a wake slot', async () => {
  const record = run(
    [startFrame('msg-dup'), backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })],
    true,
  );
  await flush();
  assert.equal(record.emitted.filter((msg) => msg.type === 'turn_pause').length, 1);
  assert.equal(record.emitted.filter((msg) => msg.type === 'assistant_started').length, 1);

  pushFrames([
    // Deduplicated fallback: its message id was already streamed.
    fallbackAssistant('msg-dup'),
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'nope', content: 'x' }] } },
    { type: 'system', subtype: 'init' },
    {
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
    },
  ]);
  await flush();
  assert.equal(record.emitted.filter((msg) => msg.type === 'assistant_started').length, 1);

  // No wake slot was created, so this closed current-prompt result is stale
  // (not a frame-less wake outcome: wake.pending() is false).
  pushFrames([failedResult('迟旧失败')]);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
  assert.equal(record.emitted.filter((msg) => msg.type === 'turn_pause').length, 1);

  pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
  pushFrames([successResult({ duration_ms: 11_000, num_turns: 1, user_message_uuid: 'turn-1' })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
});

test('an old no-uuid result closes the oldest open slot and leaves the current turn to decide', async () => {
  const record = run([], true);
  await flush();
  pushFrames([startFrame('msg-1')]);
  await flush();
  record.handle.steer({ text: 'next', images: [], uuid: 'turn-2' });
  pushFrames([failedResult('旧无uuid失败')]);
  await flush();
  assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
  pushFrames([fallbackAssistant('still-turn-2')]);
  await flush();
  assert.equal(lastStarted(record).turnId, 'turn-2');
  pushFrames([successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
  const end = await within(record.turnEnd);
  assert.ok(!('error' in end));
});

test('no-debt and stale boundaries treat empty finished strings and zero-turn saved notifications consistently', async () => {
  // State: paused with closed slot, no live task, no wake debt.
  {
    const record = run(
      [
        bashCall,
        bashStart,
        successResult(),
        bashKilledPatch,
        { ...bashStopped, reason: 'worker_restart' },
        tasksCleared,
      ],
      true,
    );
    await flush();
    pushFrames([failedResult()]);
    await flush();
    assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
    pushFrames([resultWithoutUuid({ origin: { kind: 'task-notification' }, num_turns: 1 })]);
    await flush();
    assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
    // An empty finished string is not a finished uuid; a saved-notification
    // zero-turn result with cleared slots is stale and must not clear wake.
    pushFrames([
      resultWithoutUuid({
        subtype: 'success',
        is_error: false,
        num_turns: 0,
        duration_api_ms: 0,
        origin: { kind: 'task-notification' },
        user_message_uuid: '',
      }),
    ]);
    await flush();
    assert.ok(!record.emitted.some((msg) => msg.type === 'turn_end'));
    pushFrames([successResult({ user_message_uuid: 'turn-2', num_turns: 1 })]);
    const end = await within(record.turnEnd);
    assert.ok(!('error' in end));
  }

  // State: paused with wake debt and no slots. An empty user_message_uuid is
  // treated as absent, so this frame-less wake result settles and clears wake.
  {
    const record = run([backgroundTask, successResult({ duration_ms: 5_000, num_turns: 1 })], true);
    await flush();
    pushFrames([{ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' }]);
    pushFrames([
      resultWithoutUuid({
        num_turns: 1,
        duration_ms: 11_000,
        user_message_uuid: '',
        origin: { kind: 'task-notification' },
      }),
    ]);
    const end = await within(record.turnEnd);
    assert.ok(!('error' in end));
    assert.equal(record.emitted.filter((msg) => msg.type === 'turn_pause').length, 1);
  }
});

test('a repeated local_command compact result is never stale and still updates pending compact failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const { emitted, turnEnd } = run(
      [
        { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: '模型不可用' },
        backgroundTask,
        successResult({ local_command: 'compact' }),
        { type: 'system', subtype: 'status', status: null, compact_result: 'success' },
        successResult({ local_command: 'compact' }),
        { type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' },
      ],
      true,
    );
    await flush();
    t.mock.timers.tick(15 * 60_000 + 1);
    const end = await turnEnd;
    assert.equal(end.errorCode, 'wake_timeout');
    assert.notEqual(end.error, '压缩上下文失败');
    assert.ok(emitted.some((msg) => msg.type === 'turn_pause'));
  } finally {
    t.mock.timers.reset();
  }
});

test('init models_update broadcasts the merged capabilities returned by the manager', async () => {
  const record = run([], true, undefined, {
    initModels: [{ value: 'm1', displayName: 'M1', supportsFastMode: true }],
    onCapabilities: () => [
      { value: 'm1', displayName: 'M1', supportsFastMode: true, supportsUltracode: true, defaultFastMode: true },
    ],
  });
  await flush();
  await flush();
  const update = record.emitted.find((msg) => msg.type === 'models_update');
  assert.deepEqual(update?.models, [
    { value: 'm1', displayName: 'M1', supportsFastMode: true, supportsUltracode: true, defaultFastMode: true },
  ]);
  record.handle.abort();
});
