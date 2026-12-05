import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo } from '@hermit/protocol';
import { mergeTasks, runningTaskCount, settleRunningTasks } from '../../web/src/utils/tasks.ts';

function task(overrides: Partial<BackgroundTaskInfo> & { taskId: string }): BackgroundTaskInfo {
  return {
    taskType: 'local_bash',
    description: overrides.taskId,
    status: 'running',
    ...overrides,
  };
}

test('mergeTasks returns whichever side has data', () => {
  const live = [task({ taskId: 'a' })];
  const transcript = [task({ taskId: 'b', status: 'completed' })];
  assert.deepEqual(mergeTasks(live, undefined), live);
  assert.deepEqual(mergeTasks(undefined, transcript), transcript);
  assert.deepEqual(mergeTasks([], []), []);
});

test('a task that exists in both is one row with the known metadata', () => {
  const merged = mergeTasks(
    [task({ taskId: 'a', toolUseId: 'tool-1', runId: 'r1' })],
    [
      task({
        taskId: 'a',
        runId: 'r1',
        description: 'from transcript',
        status: 'completed',
        summary: '完成',
      }),
    ],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].taskId, 'a');
  assert.equal(merged[0].toolUseId, 'tool-1');
  // Same run: the transcript's terminal state is the settled one.
  assert.equal(merged[0].status, 'completed');
  assert.equal(merged[0].summary, '完成');
  assert.equal(merged[0].description, 'from transcript');
});

test('a live running record outranks a transcript row with no run id', () => {
  // The same agent can be resumed again inside one run. Its live task keeps
  // the original start time, so the transcript's later end belongs to the
  // previous run; without a transcript run id, only the live set can say the
  // task is running now.
  const merged = mergeTasks(
    [task({ taskId: 'a', runId: 'r2', startedAt: '2026-01-01T10:10:00.000Z' })],
    [
      task({
        taskId: 'a',
        status: 'completed',
        summary: '上一轮已完成',
        startedAt: '2026-01-01T10:00:00.000Z',
        endedAt: '2026-01-01T10:12:00.000Z',
      }),
    ],
  );
  assert.equal(merged[0]?.status, 'running');
  assert.equal(merged[0]?.runId, 'r2');
  assert.equal(merged[0]?.summary, undefined);
});

test('an explicit stop receipt outranks a live shell record that missed it', () => {
  // A local_bash task has no run id. Once the transcript records its stop
  // (the model used TaskStop, and the level frame never followed), the row
  // must not keep saying "running" in the panel.
  const merged = mergeTasks(
    [task({ taskId: 'a', startedAt: '2026-01-01T10:00:00.000Z' })],
    [
      task({
        taskId: 'a',
        status: 'stopped',
        startedAt: '2026-01-01T10:00:00.000Z',
        endedAt: '2026-01-01T10:05:00.000Z',
      }),
    ],
  );
  assert.equal(merged[0]?.status, 'stopped');
  assert.equal(merged[0]?.endedAt, '2026-01-01T10:05:00.000Z');
});

test('a stale terminal transcript row does not end a resumed run', () => {
  const merged = mergeTasks(
    [
      task({
        taskId: 'a',
        runId: 'r2',
        startedAt: '2026-01-01T10:10:00.000Z',
      }),
    ],
    [
      task({
        taskId: 'a',
        runId: 'r1',
        status: 'completed',
        summary: '旧 run 已完成',
        exitCode: 0,
        startedAt: '2026-01-01T10:00:00.000Z',
        endedAt: '2026-01-01T10:01:00.000Z',
      }),
    ],
  );
  assert.equal(merged[0].status, 'running');
  assert.equal(merged[0].runId, 'r2');
  assert.equal(merged[0].summary, undefined);
  assert.equal(merged[0].exitCode, undefined);
});

test('startedAt after the transcript end also marks a new run', () => {
  const merged = mergeTasks(
    [task({ taskId: 'a', startedAt: '2026-01-01T10:10:00.000Z' })],
    [
      task({
        taskId: 'a',
        status: 'stopped',
        startedAt: '2026-01-01T10:00:00.000Z',
        endedAt: '2026-01-01T10:01:00.000Z',
        error: '旧错误',
      }),
    ],
  );
  assert.equal(merged[0].status, 'running');
  assert.equal(merged[0].error, undefined);
});

test('the live terminal state wins over a stale running transcript', () => {
  const merged = mergeTasks(
    [task({ taskId: 'a', status: 'failed', error: 'boom' })],
    [task({ taskId: 'a', startedAt: '2026-01-01T10:00:00.000Z' })],
  );
  assert.equal(merged[0].status, 'failed');
  assert.equal(merged[0].error, 'boom');
});

test('two terminal records keep the later end', () => {
  const merged = mergeTasks(
    [
      task({
        taskId: 'a',
        status: 'failed',
        endedAt: '2026-01-01T10:05:00.000Z',
        error: 'later',
      }),
    ],
    [
      task({
        taskId: 'a',
        status: 'completed',
        endedAt: '2026-01-01T10:01:00.000Z',
        summary: 'earlier',
      }),
    ],
  );
  assert.equal(merged[0].status, 'failed');
  assert.equal(merged[0].error, 'later');
});

test('running tasks sort first and settled tasks newest first', () => {
  const merged = mergeTasks(
    [
      task({ taskId: 'live', startedAt: '2026-01-01T10:00:00.000Z' }),
      task({
        taskId: 'old',
        status: 'completed',
        endedAt: '2026-01-01T10:01:00.000Z',
      }),
    ],
    [
      task({
        taskId: 'new',
        status: 'failed',
        endedAt: '2026-01-01T10:05:00.000Z',
      }),
    ],
  );
  assert.deepEqual(
    merged.map((entry) => entry.taskId),
    ['live', 'new', 'old'],
  );
});

test('runningTaskCount ignores ambient and settled tasks', () => {
  assert.equal(
    runningTaskCount([
      task({ taskId: 'a' }),
      task({ taskId: 'b', ambient: true }),
      task({ taskId: 'c', status: 'completed' }),
    ]),
    1,
  );
  assert.equal(runningTaskCount(undefined), 0);
});

test('settleRunningTasks closes only what was still running', () => {
  const endedAt = '2026-01-01T12:00:00.000Z';
  const settled = settleRunningTasks(
    [
      task({ taskId: 'a' }),
      task({ taskId: 'b', status: 'completed', endedAt: '2026-01-01T10:00:00.000Z' }),
      task({ taskId: 'c', status: 'running', endedAt: '2026-01-01T09:00:00.000Z' }),
    ],
    endedAt,
  );
  assert.equal(settled[0].status, 'stopped');
  assert.equal(settled[0].endedAt, endedAt);
  assert.equal(settled[1].status, 'completed');
  assert.equal(settled[1].endedAt, '2026-01-01T10:00:00.000Z');
  assert.equal(settled[2].status, 'stopped');
  assert.equal(settled[2].endedAt, '2026-01-01T09:00:00.000Z');
});
