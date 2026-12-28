import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionActivity, SessionControl, SessionSummary } from '@hermit/protocol';

import {
  sessionCardBody,
  sessionCardStatus,
  sessionRowActivity,
} from '../../web/src/components/sidebar/sessionCard.ts';
import { runRunningInList, sessionRunningInList } from '../../web/src/state/runs.ts';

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

test('a session without a local hold follows the unified control running signal', () => {
  const summary = (
    control?: SessionControl,
    extra: Partial<Pick<SessionSummary, 'turnEnded' | 'runningSource'>> = {},
  ) => ({ control, ...extra });
  const background = (phase: 'running' | 'blocked' | 'finished'): SessionControl => ({
    holder: 'background',
    phase,
    action: phase === 'finished' ? 'release' : 'stop',
    revision: 'r1',
  });
  const external = (phase: 'running' | 'waiting' | 'background' | 'idle'): SessionControl => ({
    holder: 'external',
    phase,
    revision: 'r1',
  });
  assert.equal(sessionRunningInList(summary(), []), false);
  assert.equal(sessionRunningInList(summary(background('running')), []), true);
  assert.equal(sessionRunningInList(summary(background('blocked')), []), false);
  assert.equal(sessionRunningInList(summary(background('finished')), []), false);
  assert.equal(sessionRunningInList(summary(external('running')), []), true);
  assert.equal(sessionRunningInList(summary(external('waiting')), []), false);
  assert.equal(sessionRunningInList(summary(external('background')), []), true);
  assert.equal(sessionRunningInList(summary(external('idle')), []), false);
  // A finished external SDK turn can leave process-level busy behind.
  assert.equal(
    sessionRunningInList(summary(external('running'), { turnEnded: true, runningSource: 'external' }), []),
    false,
  );
  assert.equal(
    sessionRunningInList(summary(external('running'), { turnEnded: true, runningSource: 'terminal' }), []),
    true,
  );
});

test('a local hold wins over control, but a kept ended run with no tasks does not hold', () => {
  const summary = (control?: SessionControl) => ({ control });
  const background: SessionControl = {
    holder: 'background',
    phase: 'running',
    action: 'stop',
    revision: 'r1',
  };
  const live = { ended: false, paused: false, backgroundTasks: 0 };
  const paused = { ended: false, paused: true, backgroundTasks: 0 };
  const pausedWithTask = { ended: false, paused: true, backgroundTasks: 1 };
  const endedWithTask = { ended: true, paused: true, backgroundTasks: 2 };
  const keptEnded = { ended: true, paused: false, backgroundTasks: 0 };

  // A live local turn is running regardless of a stale control.
  assert.equal(sessionRunningInList(summary(), [live]), true);
  // A paused run with no live task is idle and ignores a running control.
  assert.equal(sessionRunningInList(summary(background), [paused]), false);
  // Live background tasks keep the run running even while paused or ended.
  assert.equal(sessionRunningInList(summary(), [pausedWithTask]), true);
  assert.equal(sessionRunningInList(summary(), [endedWithTask]), true);
  // A retained ended run without tasks is not a local hold: the control decides.
  assert.equal(sessionRunningInList(summary(background), [keptEnded]), true);
  assert.equal(sessionRunningInList(summary(), [keptEnded]), false);
  assert.equal(sessionRunningInList(summary(), [keptEnded, paused]), false);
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

test('the session list prefers the server activity summary over a stale local step', () => {
  // A hidden or phone window receives no run items; its local run keeps the
  // old "handed over" stage, while the server already reports the real step.
  const server: SessionActivity = { kind: 'tool', name: 'Read', input: { file_path: '/tmp/a/Sidebar.tsx' } };
  assert.equal(
    sessionRowActivity({
      activity: server,
      live: true,
      localActivity: '已交给运行时，等待输出',
      sending: false,
    }),
    '读取 Sidebar.tsx',
  );
  // The local send state is the only local label that outranks the server.
  assert.equal(
    sessionRowActivity({
      activity: { kind: 'reply', text: '旧回复' },
      live: true,
      localActivity: '发送中',
      sending: true,
    }),
    '发送中',
  );
  // Without a server activity (older server or before the first frame) the
  // local derivation still drives the row.
  assert.equal(sessionRowActivity({ live: true, localActivity: '思考：先看调用方' }), '思考：先看调用方');
  // A server activity with no row label falls through to the preview, not a
  // stale local label.
  assert.equal(
    sessionRowActivity({
      activity: { kind: 'tool', name: 'TodoWrite', input: {} },
      live: true,
      localActivity: '已交给运行时，等待输出',
    }),
    null,
  );
  // A closed session ignores a lingering server activity.
  assert.equal(sessionRowActivity({ activity: server, live: false, localActivity: null }), null);
});
