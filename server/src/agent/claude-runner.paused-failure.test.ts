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
 */

type Frame = Record<string, any>;

/** Captured before any test mocks the timers. */
const realSetImmediate = globalThis.setImmediate;
const realConsoleError = console.error;

let fakeRun: { frames: Frame[]; holdOpen: boolean } = { frames: [], holdOpen: false };

function fakeStream() {
  const run = fakeRun;
  return {
    async *[Symbol.asyncIterator]() {
      for (const frame of run.frames) yield frame;
      // A paused run is a live CLI process waiting to be woken; only the
      // stream-closing tests let the iterator end.
      if (run.holdOpen) await new Promise<void>(() => {});
    },
    return: async () => ({ done: true as const, value: undefined }),
    close: () => {},
    interrupt: async () => {},
    stopTask: async () => true,
    setPermissionMode: async () => {},
    setModel: async () => {},
    applyFlagSettings: async () => {},
    getContextUsage: async () => ({}),
    reinitialize: async () => null,
  };
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  // Node 22's type definitions only know `namedExports`; newer Node still
  // honours it (with a deprecation warning) while `exports` is not typed yet.
  namedExports: { query: () => fakeStream() },
});

const { startClaudeRun } = await import('./claude-runner.js');

interface RunRecord {
  emitted: Array<Record<string, any>>;
  turnEnd: Promise<Record<string, any>>;
}

function run(frames: Frame[], holdOpen = false): RunRecord {
  fakeRun = { frames, holdOpen };
  const emitted: Array<Record<string, any>> = [];
  let settle!: (msg: Record<string, any>) => void;
  const turnEnd = new Promise<Record<string, any>>((resolve) => {
    settle = resolve;
  });
  startClaudeRun({
    runId: 'run-1',
    sessionId: null,
    cwd: process.cwd(),
    text: 'hi',
    prompt: { kind: 'none' },
    turnUuid: 'turn-1',
    permissionMode: 'default',
    images: [],
    emit: (msg: ServerMsg) => {
      emitted.push(msg as unknown as Record<string, any>);
      if (msg.type === 'turn_end') settle(msg as unknown as Record<string, any>);
    },
    onSession: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  return { emitted, turnEnd };
}

/** Let the runner consume every queued frame and arm its timers. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => realSetImmediate(resolve));
  await new Promise<void>((resolve) => realSetImmediate(resolve));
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
  // succeeds. The run must report the latest outcome, not a stale failure.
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

  assert.ok(!('error' in end));
  assert.ok(!('errorCode' in end));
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
