import assert from 'node:assert/strict';
import test from 'node:test';
import { BackgroundTaskTracker } from './background-tasks.js';

function levelTask(id: string, extra: Record<string, unknown> = {}) {
  return {
    task_id: id,
    task_type: 'local_bash',
    description: `task ${id}`,
    ...extra,
  };
}

function started(id: string, extra: Record<string, unknown> = {}) {
  return {
    task_id: id,
    task_type: 'local_bash',
    description: `task ${id}`,
    is_backgrounded: true,
    ...extra,
  };
}

function statuses(tracker: BackgroundTaskTracker) {
  return tracker.snapshot().map((task) => [task.taskId, task.status]);
}

test('a command joins the task that the CLI names by tool_use id', () => {
  const before = new BackgroundTaskTracker();
  before.observeCommand('call_1', 'ping -c 380 127.0.0.1');
  before.observeStart(started('t1', { tool_use_id: 'call_1' }));
  assert.equal(before.snapshot()[0]?.command, 'ping -c 380 127.0.0.1');

  const after = new BackgroundTaskTracker();
  after.observeStart(started('t2', { tool_use_id: 'call_2' }));
  assert.equal(after.observeCommand('call_2', 'sleep 240'), true);
  assert.equal(after.snapshot()[0]?.command, 'sleep 240');
});

test('a launch result joins the command before task_started arrives', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('t3')]);
  assert.equal(tracker.observeTaskCommand('t3', 'pnpm dev'), true);
  assert.equal(tracker.snapshot()[0]?.command, 'pnpm dev');
  // The later start frame keeps the command the result taught us.
  tracker.observeStart(started('t3', { tool_use_id: 'call_3' }));
  assert.equal(tracker.snapshot()[0]?.command, 'pnpm dev');
});

test('the level signal replaces the live set but keeps settled history', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('a'), levelTask('b')]);
  assert.deepEqual(statuses(tracker), [
    ['a', 'running'],
    ['b', 'running'],
  ]);

  // A task that disappears between two level frames is settled, not forgotten.
  tracker.replace([levelTask('b')]);
  assert.deepEqual(statuses(tracker), [
    ['b', 'running'],
    ['a', 'stopped'],
  ]);
  assert.equal(tracker.size, 1);
  assert.equal(tracker.liveCount(), 1);
  assert.equal(tracker.runningCount(), 1);

  tracker.replace([]);
  assert.deepEqual(statuses(tracker), [
    ['b', 'stopped'],
    ['a', 'stopped'],
  ]);
  assert.equal(tracker.size, 0);
});

test('ambient tasks keep the run alive without counting as activity or history', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('watch', { task_type: 'monitor', ambient: true }), levelTask('work')]);
  // The panel needs the watcher to be able to name it; its counters skip it.
  assert.deepEqual(
    tracker.snapshot().map((task) => [task.taskId, task.ambient === true]),
    [
      ['watch', true],
      ['work', false],
    ],
  );
  assert.deepEqual(
    tracker.all().map((task) => [task.taskId, task.ambient === true]),
    [
      ['watch', true],
      ['work', false],
    ],
  );
  assert.equal(tracker.runningCount(), 1);
  assert.equal(tracker.liveCount(), 1);
  assert.equal(tracker.size, 2, 'the watcher still owns the process');

  tracker.replace([levelTask('watch', { ambient: true })]);
  assert.equal(tracker.runningCount(), 0);
  assert.equal(tracker.liveCount(), 0);
  assert.equal(tracker.size, 1);
  // The settled watcher is gone, not shown as a finished task.
  assert.deepEqual(
    tracker.snapshot().map((task) => task.taskId),
    ['watch', 'work'],
  );
  assert.equal(tracker.snapshot()[0].status, 'running');
  assert.equal(tracker.snapshot()[1].status, 'stopped');
});

test('a level frame that still lists a settled task does not revive it', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('a')]);
  tracker.observeSettle({
    task_id: 'a',
    status: 'completed',
    summary: 'Background command "pnpm dev" completed (exit code 0)',
  });
  // A stop's bookkeeping frame can still carry the task it just settled.
  tracker.replace([levelTask('a')]);
  const [task] = tracker.snapshot();
  assert.equal(task.status, 'completed');
  assert.equal(task.summary, 'Background command "pnpm dev" completed (exit code 0)');
  assert.equal(task.exitCode, 0);
  // The level still owns the process until the task drops out of it.
  assert.equal(tracker.size, 1);
});

test('a notification without a start rebuilds a background shell', () => {
  const tracker = new BackgroundTaskTracker();
  const settled = tracker.observeSettle({
    task_id: 'b',
    status: 'completed',
    summary: 'Background command "pnpm dev" completed (exit code 0)',
  });
  assert.equal(settled, true);
  assert.equal(tracker.isBackground('b'), true, 'the run must wait for its wake-up');
  assert.equal(tracker.snapshot()[0].status, 'completed');
});

test('an ambient watcher settled by an update leaves no row', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('watch', { ambient: true })]);
  // The SDK sends task_updated before the task leaves the level; the
  // notification may be lost, and the watcher still must not linger.
  assert.equal(tracker.observeUpdate({ task_id: 'watch', patch: { status: 'completed' } }), true);
  assert.deepEqual(tracker.snapshot(), []);
  assert.equal(tracker.size, 0);
});

test('finalizeAll leaves no ambient record behind', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('watch', { ambient: true })]);
  // The watcher must disappear from the panel even though it never counted.
  assert.equal(tracker.finalizeAll('stopped'), true);
  assert.deepEqual(tracker.snapshot(), []);
  assert.equal(tracker.size, 0);
});

test('task metadata survives and unknown fields are dropped', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([
    levelTask('agent', {
      task_type: 'local_agent',
      subagent_type: 'general-purpose',
      description: '  找 bug  ',
      parent_task_id: 'parent',
      unexpected: { nested: true },
    }),
  ]);
  const [task] = tracker.snapshot();
  assert.equal(task.taskId, 'agent');
  assert.equal(task.taskType, 'local_agent');
  assert.equal(task.description, '找 bug');
  assert.equal(task.subagentType, 'general-purpose');
  assert.equal(task.parentTaskId, 'parent');
  assert.equal(task.status, 'running');
  assert.equal('unexpected' in task, false);
});

test('a missing task id is not a task', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([{ description: 'no id' }, levelTask('ok')]);
  assert.deepEqual(
    tracker.snapshot().map((task) => task.taskId),
    ['ok'],
  );
  assert.equal(tracker.observeStart({ description: 'no id' }), false);
});

test('edges are observed even after the level signal is authoritative', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('shell')]);
  assert.equal(
    tracker.observeStart(
      started('shell', {
        tool_use_id: 'tool-1',
        run_id: 'r1',
        description: 'sleep 10',
      }),
    ),
    true,
  );
  const [task] = tracker.snapshot();
  assert.equal(task.toolUseId, 'tool-1');
  assert.equal(task.runId, 'r1');
  assert.equal(task.description, 'sleep 10');

  assert.equal(tracker.levelAware, true);
  // A level frame does not repeat edge metadata and must not drop it.
  tracker.replace([levelTask('shell')]);
  assert.equal(tracker.snapshot()[0].toolUseId, 'tool-1');
});

test('a notification settles a task and keeps it as history', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('shell')]);
  tracker.observeStart(started('shell', { tool_use_id: 'tool-1', run_id: 'r1' }));
  assert.equal(
    tracker.observeSettle({
      task_id: 'shell',
      run_id: 'r1',
      status: 'completed',
      summary: 'Background command "sleep 1" completed (exit code 0)',
      usage: { duration_ms: 1234, total_tokens: 5, tool_uses: 3 },
    }),
    true,
  );
  const [task] = tracker.snapshot();
  assert.equal(task.status, 'completed');
  assert.equal(task.exitCode, 0);
  assert.equal(task.durationMs, 1234);
  assert.equal(task.tokens, 5);
  assert.equal(task.toolUses, 3);
  assert.ok(task.endedAt);
  assert.equal(tracker.size, 0);
  assert.equal(tracker.runningCount(), 0);
  assert.equal(tracker.liveCount(), 0);
});

test('failed and killed notifications map to terminal states', () => {
  const tracker = new BackgroundTaskTracker();
  const byId = (id: string) => tracker.snapshot().find((task) => task.taskId === id);

  tracker.observeStart(started('a'));
  tracker.observeSettle({
    task_id: 'a',
    status: 'failed',
    summary: 'Background command "x" failed with exit code 143',
    error: 'boom',
  });
  assert.equal(byId('a')?.status, 'failed');
  assert.equal(byId('a')?.exitCode, 143);
  assert.equal(byId('a')?.error, 'boom');

  tracker.observeStart(started('b'));
  tracker.observeSettle({ task_id: 'b', status: 'killed' });
  assert.equal(byId('b')?.status, 'stopped');

  tracker.observeStart(started('c'));
  tracker.observeSettle({ task_id: 'c', status: 'completed', reason: 'worker_restart' });
  assert.equal(byId('c')?.status, 'stopped');
});

test('a notification without a start only rebuilds identifiable background work', () => {
  const tracker = new BackgroundTaskTracker();
  // Foreground agents must not leak into the background-task history.
  assert.equal(
    tracker.observeSettle({
      task_id: 'agent',
      status: 'completed',
      summary: 'Agent "找 bug" completed',
    }),
    false,
  );
  assert.equal(
    tracker.observeSettle({
      task_id: 'shell',
      status: 'completed',
      summary: 'Background command "make" completed (exit code 0)',
      tool_use_id: 'tool-9',
    }),
    true,
  );
  const [task] = tracker.snapshot();
  assert.equal(task.taskId, 'shell');
  assert.equal(task.taskType, 'local_bash');
  assert.equal(task.status, 'completed');
  assert.equal(task.toolUseId, 'tool-9');
});

test('a resumed run starts clean and older run frames are ignored', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.observeStart(started('agent', { run_id: 'r1' }));
  tracker.observeSettle({
    task_id: 'agent',
    run_id: 'r1',
    status: 'completed',
    summary: 'Agent "x" completed',
  });
  assert.equal(tracker.snapshot()[0].status, 'completed');

  // The same task id resumes with a newer run.
  tracker.observeStart(started('agent', { run_id: 'r2' }));
  const resumed = tracker.snapshot()[0];
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.endedAt, null);

  // Late frames from the old run must not settle the new one.
  assert.equal(
    tracker.observeUpdate({
      task_id: 'agent',
      run_id: 'r1',
      patch: { status: 'completed' },
    }),
    false,
  );
  assert.equal(tracker.observeProgress({ task_id: 'agent', run_id: 'r1', summary: 'old' }), false);
  assert.equal(
    tracker.observeSettle({
      task_id: 'agent',
      run_id: 'r1',
      status: 'completed',
      summary: 'Agent "x" completed',
    }),
    false,
  );
  assert.equal(tracker.snapshot()[0].status, 'running');
});

test('end_time epoch milliseconds become ISO timestamps', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.observeStart(started('a', { run_id: 'r1' }));
  tracker.observeUpdate({
    task_id: 'a',
    run_id: 'r1',
    patch: { status: 'completed', end_time: 1_700_000_000_000 },
  });
  assert.equal(tracker.snapshot()[0].endedAt, new Date(1_700_000_000_000).toISOString());
});

test('progress updates are advisory and survive the level signal', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('a')]);
  tracker.observeStart(started('a', { run_id: 'r1' }));
  assert.equal(
    tracker.observeProgress({
      task_id: 'a',
      run_id: 'r1',
      summary: '正在写测试',
      usage: { total_tokens: 42, tool_uses: 7 },
    }),
    true,
  );
  const [task] = tracker.snapshot();
  assert.equal(task.status, 'running');
  assert.equal(task.progress, '正在写测试');
  assert.equal(task.tokens, 42);
  assert.equal(task.toolUses, 7);
});

test('a foreground task is refused until the SDK promotes it', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.observeStart(started('fg', { is_backgrounded: false }));
  assert.deepEqual(tracker.snapshot(), []);
  assert.equal(tracker.isBackground('fg'), false);

  tracker.observeUpdate({
    task_id: 'fg',
    patch: { is_backgrounded: true, description: 'promoted' },
  });
  const [task] = tracker.snapshot();
  assert.equal(task.taskId, 'fg');
  assert.equal(task.description, 'promoted');
  assert.equal(tracker.isBackground('fg'), true);
});

test('stop marks a running task without ending the process', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('a')]);
  assert.equal(tracker.markStopped('a'), true);
  assert.equal(tracker.snapshot()[0].status, 'stopped');
  // The CLI still owns the process until the level frame drops it.
  assert.equal(tracker.size, 1);
  assert.equal(tracker.liveCount(), 1);
  assert.equal(tracker.runningCount(), 0);
  assert.equal(tracker.markStopped('a'), false, 'already settled');
});

test('markStopped never overrides a natural completion', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.observeStart(started('a'));
  tracker.observeSettle({ task_id: 'a', status: 'completed' });
  assert.equal(tracker.markStopped('a'), false);
  assert.equal(tracker.snapshot()[0].status, 'completed');
});

test('finalizeAll settles every live task when the run closes', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('a'), levelTask('b', { ambient: true })]);
  tracker.observeSettle({ task_id: 'b', status: 'completed' });
  assert.equal(tracker.finalizeAll('stopped'), true);
  assert.deepEqual(statuses(tracker), [['a', 'stopped']]);
  assert.equal(tracker.size, 0);
  assert.equal(tracker.finalizeAll('stopped'), false, 'nothing left to settle');
});

test('history is truncated while running tasks are never dropped', () => {
  const tracker = new BackgroundTaskTracker();
  const running = Array.from({ length: 3 }, (_, index) => levelTask(`run-${index}`));
  tracker.replace(running);
  for (let index = 0; index < 120; index += 1) {
    tracker.observeStart(started(`done-${index}`));
    tracker.observeSettle({ task_id: `done-${index}`, status: 'completed' });
  }
  const tasks = tracker.snapshot();
  assert.equal(tasks.filter((task) => task.status === 'running').length, 3);
  assert.equal(tasks.filter((task) => task.status !== 'running').length, 100);
});

test('stop eligibility follows the live set, ambient included', () => {
  const tracker = new BackgroundTaskTracker();
  tracker.replace([levelTask('watch', { ambient: true })]);
  assert.equal(tracker.has('watch'), true, 'a task id from the CLI is stoppable');
  assert.equal(tracker.has('missing'), false);
});
