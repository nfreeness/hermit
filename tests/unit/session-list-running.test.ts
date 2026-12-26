import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionActivity } from '@hermit/protocol';

import { sessionCardBody, sessionCardStatus } from '../../web/src/components/sidebar/sessionCard.ts';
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

test('the hover card body prefers live activity and falls back to the transcript preview', () => {
  const reply: SessionActivity = { kind: 'reply', text: '正在核对合并脚本。\n\n  稍等 ' };
  assert.deepEqual(sessionCardBody({ preview: '旧回答', activity: reply }), {
    text: '正在核对合并脚本。 稍等',
    live: true,
  });
  const read: SessionActivity = { kind: 'tool', name: 'Read', input: { file_path: 'scripts/merge-to-main.mjs' } };
  assert.deepEqual(sessionCardBody({ preview: '旧回答', activity: read }), {
    text: '读取 merge-to-main.mjs',
    live: false,
  });
  const thinking: SessionActivity = { kind: 'thinking', text: '先看现有链路。' };
  assert.deepEqual(sessionCardBody({ preview: '旧回答', activity: thinking }), {
    text: '思考：先看现有链路。',
    live: false,
  });
  const waitingModel: SessionActivity = { kind: 'waiting', reason: 'model', stage: 'running' };
  assert.deepEqual(sessionCardBody({ preview: '旧回答', activity: waitingModel }), {
    text: '等待模型响应',
    live: false,
  });
  // Background and user waits keep the status line's wording; the body shows
  // the last message instead of repeating it.
  for (const reason of ['background', 'user', 'resume'] as const) {
    assert.deepEqual(sessionCardBody({ preview: '旧回答', activity: { kind: 'waiting', reason } }), {
      text: '旧回答',
      live: false,
    });
  }
  // Tool calls without a displayable label fall back to the preview too.
  assert.deepEqual(sessionCardBody({ preview: '旧回答', activity: { kind: 'tool', name: 'TodoWrite', input: {} } }), {
    text: '旧回答',
    live: false,
  });
  assert.deepEqual(sessionCardBody({ preview: '最后\n回复' }), { text: '最后 回复', live: false });
  assert.equal(sessionCardBody({ preview: '   ', activity: { kind: 'reply', text: '  ' } }), null);
  assert.equal(sessionCardBody({}), null);
});
