import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionCardStatus } from '../../web/src/components/sidebar/sessionCard.ts';
import { runRunningInList } from '../../web/src/state/runs.ts';

test('a turn in flight or live background tasks keep the list row running', () => {
  assert.equal(runRunningInList({ ended: false, paused: false, backgroundTasks: 0 }), true);
  assert.equal(runRunningInList({ ended: false, paused: true, backgroundTasks: 1 }), true);
  // A paused run with no live task is only waiting for the CLI to wake it.
  assert.equal(runRunningInList({ ended: false, paused: true, backgroundTasks: 0 }), false);
  assert.equal(runRunningInList({ ended: false, paused: true, backgroundTasks: undefined }), false);
  // A runtime may end the turn while its background terminals keep running;
  // the ended run only inventories them and the list still shows running.
  assert.equal(runRunningInList({ ended: true, paused: false, backgroundTasks: 2 }), true);
  assert.equal(runRunningInList({ ended: true, paused: true, backgroundTasks: 1 }), true);
  assert.equal(runRunningInList({ ended: true, paused: false, backgroundTasks: 0 }), false);
  assert.equal(runRunningInList({ ended: true, paused: true, backgroundTasks: 0 }), false);
});

test('the hover card status names the run and its live background tasks', () => {
  const base = { waiting: false, running: false, queued: false, unread: false, activeTurn: false, backgroundTasks: 0 };
  assert.deepEqual(sessionCardStatus(base), { tone: 'idle', label: '空闲' });
  assert.deepEqual(sessionCardStatus({ ...base, running: true, activeTurn: true }), {
    tone: 'running',
    label: '运行中',
  });
  assert.deepEqual(sessionCardStatus({ ...base, running: true, activeTurn: true, backgroundTasks: 2 }), {
    tone: 'running',
    label: '运行中 · 另有 2 个后台任务',
  });
  assert.deepEqual(sessionCardStatus({ ...base, running: true, backgroundTasks: 2 }), {
    tone: 'running',
    label: '运行中 · 等待 2 个后台任务',
  });
  assert.deepEqual(sessionCardStatus({ ...base, waiting: true, running: true, activeTurn: true }), {
    tone: 'waiting',
    label: '等你处理',
  });
  assert.deepEqual(sessionCardStatus({ ...base, waiting: true, running: true, activeTurn: true, backgroundTasks: 1 }), {
    tone: 'waiting',
    label: '等你处理 · 另有 1 个后台任务',
  });
  assert.deepEqual(sessionCardStatus({ ...base, waiting: true, running: true, backgroundTasks: 3 }), {
    tone: 'waiting',
    label: '等你处理 · 等待 3 个后台任务',
  });
  assert.deepEqual(sessionCardStatus({ ...base, unread: true }), { tone: 'unread', label: '未读' });
  // Waiting outranks a running turn, and a queued row stays without a dot
  // exactly as the row's own status slot does.
  assert.deepEqual(sessionCardStatus({ ...base, waiting: true, running: true, activeTurn: true, unread: true }), {
    tone: 'waiting',
    label: '等你处理',
  });
  assert.deepEqual(sessionCardStatus({ ...base, queued: true, unread: true }), { tone: 'idle', label: '空闲' });
});
