import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo } from '@hermit/protocol';
import { settleStaleTasks, writerStartedAt } from './stale-tasks.js';

function task(overrides: Partial<BackgroundTaskInfo> & { taskId: string }): BackgroundTaskInfo {
  return {
    taskType: 'local_bash',
    description: overrides.taskId,
    status: 'running',
    ...overrides,
  };
}

const RUN = '2026-01-01T10:00:00.000Z';

test('a run keeps only the tasks it could have started', () => {
  const owned = task({ taskId: 'new', startedAt: '2026-01-01T10:05:00.000Z' });
  const old = task({ taskId: 'old', startedAt: '2026-01-01T09:00:00.000Z' });
  const settled = settleStaleTasks([owned, old], { alive: true, ownerStartedAt: RUN })!;
  assert.equal(settled[0], owned, 'a task started by this run stays running');
  assert.equal(settled[1].status, 'stopped');
  assert.equal(settled[1].terminalReason, 'stopped');
  assert.ok(settled[1].endedAt);
  assert.equal(old.status, 'running', 'the parser cache is not mutated');
});

test('an external live writer cannot prove it owns a transcript task', () => {
  const running = task({ taskId: 'a', toolUseId: 'tool-1' });
  const settled = settleStaleTasks([running], { alive: true, ownerStartedAt: null })!;
  assert.equal(settled[0].status, 'unknown');
  assert.equal(settled[0].terminalReason, 'unknown');
  assert.equal(settled[0].endedAt, undefined, 'unknown has no end time');
  assert.equal(settled[0].toolUseId, 'tool-1');
  assert.equal(running.status, 'running');
});

test('a dead session settles stale running tasks in a copy', () => {
  const running = task({ taskId: 'a', toolUseId: 'tool-1' });
  const done = task({ taskId: 'b', status: 'completed', endedAt: '2026-01-01T10:00:00.000Z' });
  const tasks = [running, done];
  const settled = settleStaleTasks(tasks, { alive: false, ownerStartedAt: null })!;
  assert.notEqual(settled, tasks);
  assert.equal(settled[0].status, 'stopped');
  assert.equal(settled[0].toolUseId, 'tool-1');
  assert.ok(settled[0].endedAt);
  assert.equal(settled[1], done, 'terminal records are reused, not rewritten');
  // The parser cache's array and record are not mutated.
  assert.equal(running.status, 'running');
  assert.equal(running.endedAt, undefined);
});

test('a task without a start time cannot be attributed to the run', () => {
  const settled = settleStaleTasks([task({ taskId: 'a' })], {
    alive: true,
    ownerStartedAt: RUN,
  })!;
  assert.equal(settled[0].status, 'unknown');
  assert.equal(settled[0].terminalReason, 'unknown');
});

test('an already-ended session leaves no running task', () => {
  const endedAt = '2026-01-01T10:00:00.000Z';
  const settled = settleStaleTasks([task({ taskId: 'a', status: 'running', endedAt })], {
    alive: false,
    ownerStartedAt: null,
  })!;
  assert.equal(settled[0].status, 'stopped');
  assert.equal(settled[0].endedAt, endedAt, 'a known end is not replaced by now');
});

test('a task the current writer resumed stays running despite an old start', () => {
  const resumed = task({
    taskId: 'agent-1',
    taskType: 'local_agent',
    startedAt: '2026-01-01T09:00:00.000Z',
  });
  const settled = settleStaleTasks([resumed], {
    alive: true,
    ownerStartedAt: RUN,
    resumedAt: new Map([['agent-1', '2026-01-01T10:05:00.000Z']]),
  })!;
  assert.equal(settled[0], resumed);
});

test('a resume from an earlier writer does not revive the task', () => {
  const resumed = task({
    taskId: 'agent-1',
    taskType: 'local_agent',
    startedAt: '2026-01-01T08:00:00.000Z',
  });
  const settled = settleStaleTasks([resumed], {
    alive: true,
    ownerStartedAt: RUN,
    resumedAt: new Map([['agent-1', '2026-01-01T09:30:00.000Z']]),
  })!;
  assert.equal(settled[0].status, 'stopped');
});

test('a resume with no usable time leaves the task unknown', () => {
  const resumed = task({
    taskId: 'agent-1',
    taskType: 'local_agent',
    startedAt: '2026-01-01T09:00:00.000Z',
  });
  const settled = settleStaleTasks([resumed], {
    alive: true,
    ownerStartedAt: RUN,
    resumedAt: new Map([['agent-1', 'not-a-time']]),
  })!;
  assert.equal(settled[0].status, 'unknown');
});

test('a non-agent task ignores the resume map', () => {
  const bash = task({ taskId: 'shell-1', startedAt: '2026-01-01T09:00:00.000Z' });
  const settled = settleStaleTasks([bash], {
    alive: true,
    ownerStartedAt: RUN,
    resumedAt: new Map([['shell-1', '2026-01-01T10:05:00.000Z']]),
  })!;
  assert.equal(settled[0].status, 'stopped');
});

test('an unparseable start time cannot attribute the task', () => {
  const odd = task({ taskId: 'a', startedAt: 'not-a-time' });
  const settled = settleStaleTasks([odd], { alive: true, ownerStartedAt: RUN })!;
  assert.equal(settled[0].status, 'unknown');
  assert.equal(settled[0].terminalReason, 'unknown');
});

test('the writer start prefers the run, then a live external process', () => {
  const external = { alive: true, startedAt: Date.parse('2026-01-01T10:00:00.000Z') };
  assert.equal(writerStartedAt('2026-01-01T11:00:00.000Z', external), '2026-01-01T11:00:00.000Z');
  assert.equal(writerStartedAt(null, external), '2026-01-01T10:00:00.000Z');
  assert.equal(writerStartedAt(null, { ...external, alive: false }), null);
  assert.equal(writerStartedAt(null, { alive: true, startedAt: null }), null);
  assert.equal(writerStartedAt(null, { alive: true, startedAt: Number.NaN }), null);
  assert.equal(writerStartedAt(null, null), null);
});

test('no tasks stays undefined, and nothing to settle keeps the array', () => {
  assert.equal(settleStaleTasks(undefined, { alive: false, ownerStartedAt: null }), undefined);
  const tasks = [task({ taskId: 'a', status: 'failed' })];
  assert.equal(settleStaleTasks(tasks, { alive: false, ownerStartedAt: null }), tasks);
});
