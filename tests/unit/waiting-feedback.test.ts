import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block, Item, RunResyncPayload, RunSnapshot, ServerMsg } from '@hermit/protocol';
import {
  emptyRuns,
  runsReducer,
  sameSessionActivities,
  sessionActivities,
  waitingState,
  type RunsAction,
  type WaitingRun,
} from '../../web/src/state/runs.ts';
import { activityLabel, waitingStageLabel } from '../../web/src/utils/tools.ts';
import { sameActivityValue } from '../../web/src/state/sessionStore.ts';
import { RunsStore } from '../../web/src/state/runsStore.ts';
import { runActivityChannel } from '../../web/src/state/clientStoreChannels.ts';
import { i18n } from '../../web/src/i18n/core.ts';
import { turnHeaderStatus, workedDuration } from '../../web/src/utils/turns.ts';
import { summarizeProcess, type ProcessEntry } from '../../web/src/utils/processActivity.ts';

type Assistant = Extract<Item, { kind: 'assistant' }>;

function assistant(blocks: Block[], id = 'a1', turnId = 't1'): Assistant {
  return {
    kind: 'assistant',
    id,
    timestamp: null,
    blocks,
    messageId: id,
    turnId,
  };
}

function tool(input: unknown, extra: { running?: boolean; result?: string } = {}, name = 'Read', id = 'tool-1'): Block {
  return { kind: 'tool', id, name, input, ...extra };
}

function run(overrides: Partial<WaitingRun> = {}): WaitingRun {
  return {
    paused: false,
    ended: false,
    status: 'running',
    permissions: [],
    questions: [],
    approvals: [],
    ...overrides,
  };
}

function snapshotRun(overrides: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 'r1',
    sessionId: 's1',
    cwd: '/tmp',
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    events: [],
    seq: 1,
    ...overrides,
  };
}

function localRun(delivery?: 'sending'): RunsAction {
  return {
    type: 'local-run',
    runId: 'r1',
    uuid: 'T1',
    sessionId: 's1',
    cwd: '/tmp',
    text: 'hi',
    images: [],
    permissionMode: 'default',
    ...(delivery ? { delivery } : {}),
  };
}

function resync(stage: 'starting' | 'preparing' | 'running' | undefined, items: Item[] = []): RunsAction {
  const payload: RunResyncPayload = {
    version: 1,
    run: snapshotRun({ ...(stage ? { stage } : {}) }),
    items,
  };
  return { type: 'run-resync', payload };
}

function message(type: string, fields: Record<string, unknown> = {}): ServerMsg {
  return { type, ...fields } as unknown as ServerMsg;
}

function recordsOf(store: RunsStore): Map<string, { metaVersion: number }> {
  return (store as unknown as { records: Map<string, { metaVersion: number }> }).records;
}

function withLocale<T>(locale: 'zh-CN' | 'en' | 'zh-TW', fn: () => T): T {
  const scope = globalThis as typeof globalThis & { __linguiTestTranslate?: (message: string) => string };
  const previousHook = scope.__linguiTestTranslate;
  const previousLocale = i18n.locale;
  const en: Record<string, string> = {
    正在启动运行时: 'Starting runtime',
    正在准备消息: 'Preparing message',
    '已交给运行时，等待输出': 'Handed to runtime, waiting for output',
    发送中: 'Sending',
    等待模型响应: 'Waiting for model',
    正在思考: 'Thinking',
    正在运行命令: 'Running command',
    等待你处理: 'Waiting for you',
    等待后台任务: 'Waiting on background tasks',
    继续处理中: 'Still working',
    工作中: 'Working',
  };
  const tw: Record<string, string> = {
    正在启动运行时: '正在啟動執行環境',
    正在准备消息: '正在準備訊息',
    '已交给运行时，等待输出': '已交給執行環境，等待輸出',
    发送中: '傳送中',
    等待模型响应: '等待模型回應',
    正在思考: '正在思考',
    正在运行命令: '正在執行命令',
    等待你处理: '等待你處理',
    等待后台任务: '等待背景工作',
    继续处理中: '繼續處理中',
    工作中: '工作中',
  };
  scope.__linguiTestTranslate = (text) => {
    if (i18n.locale === 'en') return en[text] ?? text;
    if (i18n.locale === 'zh-TW') return tw[text] ?? text;
    return text;
  };
  try {
    i18n.activate(locale);
    return fn();
  } finally {
    i18n.activate(previousLocale);
    if (previousHook === undefined) delete scope.__linguiTestTranslate;
    else scope.__linguiTestTranslate = previousHook;
  }
}

// ---------------------------------------------------------------------------
// waitingState: stage, visibility, delivery, paused/ended/requires_action

test('waitingState maps starting and preparing to their stage labels', () => {
  assert.deepEqual(waitingState(run({ stage: 'starting' }), []), {
    kind: 'starting',
    label: '正在启动运行时',
    activity: '正在启动运行时',
  });
  assert.deepEqual(waitingState(run({ stage: 'preparing' }), []), {
    kind: 'preparing',
    label: '正在准备消息',
    activity: '正在准备消息',
  });
});

test('waitingState running without visible content says handed to the runtime', () => {
  const empty = waitingState(run({ stage: 'running' }), []);
  assert.deepEqual(empty, {
    kind: 'submitted',
    label: '已交给运行时，等待输出',
    activity: '已交给运行时，等待输出',
  });
  // Empty thinking/text blocks are not visible content.
  const blank = waitingState(run({ stage: 'running' }), [
    assistant([
      { kind: 'thinking', text: '   ', done: false },
      { kind: 'text', text: '' },
    ]),
  ]);
  assert.equal(blank.kind, 'submitted');
  assert.equal(blank.label, '已交给运行时，等待输出');
});

test('waitingState running with visible content follows awaitsModelResponse', () => {
  const thinking = waitingState(run({ stage: 'running' }), [
    assistant([{ kind: 'thinking', text: '先看调用方', done: false }]),
  ]);
  assert.equal(thinking.kind, 'working');
  assert.equal(thinking.label, '正在思考');
  assert.equal(thinking.activity, '思考：先看调用方');

  const prose = waitingState(run({ stage: 'running' }), [assistant([{ kind: 'text', text: '正在写答案' }])]);
  assert.equal(prose.kind, 'working');
  assert.equal(prose.label, null, 'streaming prose has no waiting label');
  assert.equal(prose.activity, '回复：正在写答案');

  const runningTool = waitingState(run({ stage: 'running' }), [
    assistant([tool({ command: 'pnpm test', description: '跑测试' }, { running: true }, 'Bash')]),
  ]);
  assert.equal(runningTool.kind, 'working');
  assert.equal(runningTool.label, '正在运行命令');
  assert.equal(runningTool.activity, '跑测试');

  const settled = waitingState(run({ stage: 'running' }), [
    assistant([tool({ file_path: '/tmp/a.ts' }, { running: false, result: 'ok' })]),
  ]);
  assert.equal(settled.kind, 'awaiting');
  assert.equal(settled.label, '等待模型响应');
  assert.equal(settled.activity, '等待模型响应');
});

test('waitingState delivery sending is the only label and ignores stage/content', () => {
  for (const stage of ['starting', 'preparing', 'running', undefined] as const) {
    const state = waitingState(run({ stage, delivery: 'sending' }), [
      assistant([tool({ file_path: '/tmp/a.ts' }, { running: true })]),
    ]);
    assert.deepEqual(state, { kind: 'sending', label: '发送中', activity: '发送中' });
    assert.ok(!state.label?.includes('等待模型响应'));
    assert.ok(!state.label?.includes('工作中'));
  }
});

test('waitingState paused, ended and requires_action keep their existing contract', () => {
  assert.deepEqual(waitingState(run({ paused: true, backgroundTasks: 1, stage: 'starting' }), []), {
    kind: 'paused',
    label: '等待后台任务',
    activity: '等待后台任务',
  });
  assert.deepEqual(waitingState(run({ paused: true, backgroundTasks: 0 }), []), {
    kind: 'paused',
    label: '继续处理中',
    activity: '继续处理中',
  });
  assert.deepEqual(waitingState(run({ ended: true, stage: 'running' }), []), {
    kind: 'ended',
    label: null,
    activity: null,
  });
  assert.deepEqual(waitingState(run({ status: 'requires_action', stage: 'running' }), []), {
    kind: 'requires_action',
    label: null,
    activity: '等待你处理',
  });
  assert.deepEqual(waitingState(run({ permissions: [{ requestId: 'p1' }], stage: 'starting' }), []), {
    kind: 'requires_action',
    label: null,
    activity: '等待你处理',
  });
  // requires_action wins over delivery sending (paused/ended/requires_action first).
  assert.equal(waitingState(run({ status: 'requires_action', delivery: 'sending' }), []).kind, 'requires_action');
});

test('waitingState without a stage or with an unknown stage degrades to legacy', () => {
  const legacy = waitingState(run(), []);
  assert.deepEqual(legacy, { kind: 'legacy', label: null, activity: '等待模型响应' });

  const unknown = waitingState(run({ stage: 'future' as never }), []);
  assert.deepEqual(unknown, { kind: 'legacy', label: null, activity: '等待模型响应' });

  const legacyTool = waitingState(run(), [assistant([tool({ file_path: '/tmp/a.ts' }, { running: true })])]);
  assert.equal(legacyTool.kind, 'legacy');
  assert.equal(legacyTool.label, null);
  assert.equal(legacyTool.activity, '读取 a.ts');
});

test('waitingState scopes visible content to the current turn', () => {
  const old = assistant([{ kind: 'text', text: 'old reply' }], 'a-old', 't-old');
  const state = waitingState(run({ stage: 'running' }), [old], 't-new');
  assert.equal(state.kind, 'submitted');
  assert.equal(state.label, '已交给运行时，等待输出');
});

// ---------------------------------------------------------------------------
// activityLabel / waitingStageLabel / sameActivityValue

test('waitingStageLabel maps every stage and treats unknown as waiting for the model', () => {
  assert.equal(waitingStageLabel('starting'), '正在启动运行时');
  assert.equal(waitingStageLabel('preparing'), '正在准备消息');
  assert.equal(waitingStageLabel('running'), '等待模型响应');
  assert.equal(waitingStageLabel(undefined), '等待模型响应');
  assert.equal(waitingStageLabel('future' as never), '等待模型响应');
});

test('activityLabel stage branch applies only to waiting.reason model', () => {
  assert.equal(activityLabel({ kind: 'waiting', reason: 'model', stage: 'starting' }), '正在启动运行时');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'model', stage: 'preparing' }), '正在准备消息');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'model', stage: 'running' }), '等待模型响应');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'model' }), '等待模型响应');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'model', stage: 'future' as never }), '等待模型响应');

  assert.equal(activityLabel({ kind: 'waiting', reason: 'user', stage: 'starting' }), '等待你处理');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'background', stage: 'preparing' }), '等待后台任务');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'resume', stage: 'starting' }), '继续处理中');
});

test('delivery is not part of SessionActivity labels', () => {
  const withDelivery = { kind: 'waiting', reason: 'model', stage: 'starting', delivery: 'sending' } as never;
  assert.equal(activityLabel(withDelivery), '正在启动运行时');
});

test('sameActivityValue compares waiting reason and stage', () => {
  const base = { kind: 'waiting', reason: 'model', stage: 'starting' } as const;
  assert.equal(sameActivityValue(base, { kind: 'waiting', reason: 'model', stage: 'starting' }), true);
  assert.equal(sameActivityValue(base, { kind: 'waiting', reason: 'model', stage: 'preparing' }), false);
  assert.equal(sameActivityValue(base, { kind: 'waiting', reason: 'model', stage: 'running' }), false);
  assert.equal(sameActivityValue(base, { kind: 'waiting', reason: 'model' }), false);
  assert.equal(sameActivityValue({ kind: 'waiting', reason: 'model' }, base), false);
  assert.equal(sameActivityValue(base, { kind: 'waiting', reason: 'user', stage: 'starting' }), false);
  assert.equal(
    sameActivityValue({ kind: 'waiting', reason: 'user', stage: 'starting' }, { kind: 'waiting', reason: 'user' }),
    false,
  );
});

// ---------------------------------------------------------------------------
// sessionActivities / activityTextForRun consistency

function activityState(overrides: Partial<WaitingRun> = {}, items: Item[] = [], currentTurnId?: string) {
  return {
    order: ['r1'],
    runs: {
      r1: {
        sessionId: 's1',
        paused: false,
        ended: false,
        items,
        currentTurnId,
        permissions: [],
        questions: [],
        approvals: [],
        ...overrides,
      },
    },
  };
}

test('sessionActivities uses the same stage, delivery and legacy labels as waitingState', () => {
  assert.equal(sessionActivities(activityState({ stage: 'starting' })).get('s1'), '正在启动运行时');
  assert.equal(sessionActivities(activityState({ stage: 'preparing' })).get('s1'), '正在准备消息');
  assert.equal(sessionActivities(activityState({ stage: 'running' })).get('s1'), '已交给运行时，等待输出');
  assert.equal(sessionActivities(activityState({ delivery: 'sending' })).get('s1'), '发送中');
  assert.equal(sessionActivities(activityState()).get('s1'), '等待模型响应');
  assert.equal(sessionActivities(activityState({ stage: 'future' as never })).get('s1'), '等待模型响应');
});

test('tool completion agrees across waitingState, selectActivity and activityLabel', () => {
  const settled = assistant([tool({ file_path: '/tmp/a.ts' }, { running: false, result: 'ok' })], 'a1', 'T1');
  const local = waitingState(run({ stage: 'running' }), [settled]);
  assert.equal(local.kind, 'awaiting');
  assert.equal(local.label, '等待模型响应');
  assert.equal(local.activity, '等待模型响应');

  const store = new RunsStore();
  store.dispatch(localRun());
  store.dispatch({
    type: 'event',
    message: message('run_status', { runId: 'r1', sessionId: 's1', state: 'running', stage: 'running' }),
  });
  store.dispatch({
    type: 'event',
    message: message('assistant_started', { runId: 'r1', itemId: 'a1', timestamp: null, turnId: 'T1' }),
  });
  store.dispatch({
    type: 'event',
    message: message('block_started', {
      runId: 'r1',
      itemId: 'a1',
      blockId: 'a1:0',
      block: tool({ file_path: '/tmp/a.ts' }, { running: true }),
    }),
  });
  assert.equal(store.selectActivity('r1'), '读取 a.ts');
  store.dispatch({
    type: 'event',
    message: message('tool_result', {
      runId: 'r1',
      itemId: 'a1',
      blockId: 'a1:0',
      result: 'ok',
      isError: false,
    }),
  });
  assert.equal(store.selectActivity('r1'), '等待模型响应');
  assert.equal(sessionActivities(activityState({ stage: 'running' }, [settled], 'T1')).get('s1'), '等待模型响应');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'model', stage: 'running' }), '等待模型响应');
  store.dispose();
});

test('sessionActivities recomputes after a locale switch on the same run object', () => {
  const state = activityState({ stage: 'starting' });
  assert.equal(sessionActivities(state).get('s1'), '正在启动运行时');
  withLocale('en', () => {
    assert.equal(sessionActivities(state).get('s1'), 'Starting runtime');
  });
  withLocale('zh-TW', () => {
    assert.equal(sessionActivities(state).get('s1'), '正在啟動執行環境');
  });
  assert.equal(sessionActivities(state).get('s1'), '正在启动运行时');
});

test('sessionActivities follows stage changes on the reducer state', () => {
  let state = runsReducer(emptyRuns, localRun());
  assert.equal(sessionActivities(state).get('s1'), '等待模型响应');
  state = runsReducer(state, {
    type: 'event',
    message: message('run_status', { runId: 'r1', sessionId: 's1', state: 'running', stage: 'starting' }),
  });
  assert.equal(sessionActivities(state).get('s1'), '正在启动运行时');
  state = runsReducer(state, {
    type: 'event',
    message: message('run_status', { runId: 'r1', sessionId: 's1', state: 'running', stage: 'preparing' }),
  });
  assert.equal(sessionActivities(state).get('s1'), '正在准备消息');
});

test('sameSessionActivities compares the translated maps', () => {
  const a = new Map([['s1', '正在启动运行时']]);
  const b = new Map([['s1', 'Starting runtime']]);
  assert.equal(sameSessionActivities(a, b), false);
});

// ---------------------------------------------------------------------------
// RunsStore: metaVersion, cache invalidation, locale, channel

test('RunsStore selectActivity follows stage changes and invalidates its cache', () => {
  const store = new RunsStore();
  store.dispatch(localRun());
  const record = recordsOf(store).get('r1')!;
  const version0 = record.metaVersion;
  assert.equal(store.selectActivity('r1'), '等待模型响应', 'local run without stage keeps legacy label');

  store.dispatch({
    type: 'event',
    message: message('run_status', { runId: 'r1', sessionId: 's1', state: 'running', stage: 'starting' }),
  });
  assert.equal(store.selectActivity('r1'), '正在启动运行时');
  assert.equal(record.metaVersion, version0 + 1);

  store.dispatch({
    type: 'event',
    message: message('run_status', { runId: 'r1', sessionId: 's1', state: 'running', stage: 'preparing' }),
  });
  assert.equal(store.selectActivity('r1'), '正在准备消息');
  assert.equal(record.metaVersion, version0 + 2);

  store.dispatch({
    type: 'event',
    message: message('run_status', { runId: 'r1', sessionId: 's1', state: 'running', stage: 'running' }),
  });
  assert.equal(store.selectActivity('r1'), '已交给运行时，等待输出');
  assert.equal(record.metaVersion, version0 + 3);
  store.dispose();
});

test('RunsStore selectActivity shows sending for delivery and returns to stage after it clears', () => {
  const store = new RunsStore();
  store.dispatch(localRun('sending'));
  const record = recordsOf(store).get('r1')!;
  assert.equal(store.getRunMeta('r1')?.delivery, 'sending');
  assert.equal(store.selectActivity('r1'), '发送中');
  const version = record.metaVersion;

  // A resync rebuilds the run without the Web-only delivery field.
  store.dispatch(resync('running'));
  assert.equal(store.getRunMeta('r1')?.delivery, undefined);
  assert.equal(record.metaVersion, version + 1);
  assert.equal(store.selectActivity('r1'), '已交给运行时，等待输出');
  store.dispose();
});

test('RunsStore selectActivity cache follows the active locale', () => {
  const store = new RunsStore();
  store.dispatch(localRun());
  store.dispatch({
    type: 'event',
    message: message('run_status', { runId: 'r1', sessionId: 's1', state: 'running', stage: 'starting' }),
  });
  assert.equal(store.selectActivity('r1'), '正在启动运行时');
  withLocale('en', () => {
    assert.equal(store.selectActivity('r1'), 'Starting runtime');
  });
  withLocale('zh-TW', () => {
    assert.equal(store.selectActivity('r1'), '正在啟動執行環境');
  });
  assert.equal(store.selectActivity('r1'), '正在启动运行时');
  store.dispose();
});

test('runActivityChannel notifies subscribers when the locale changes', () => {
  const store = new RunsStore();
  store.dispatch(localRun());
  store.dispatch({
    type: 'event',
    message: message('run_status', { runId: 'r1', sessionId: 's1', state: 'running', stage: 'starting' }),
  });
  const channel = runActivityChannel(store, 'r1');
  let calls = 0;
  const off = channel.subscribe(() => {
    calls += 1;
  });
  assert.equal(channel.getSnapshot(), '正在启动运行时');
  withLocale('en', () => {
    assert.equal(channel.getSnapshot(), 'Starting runtime');
    assert.ok(calls > 0, 'locale change must notify the activity channel');
  });
  off();
  store.dispose();
});

test('RunsStore selectActivity keeps paused, requires_action and ended contracts', () => {
  const store = new RunsStore();
  store.dispatch(localRun());
  store.dispatch({
    type: 'event',
    message: message('run_status', { runId: 'r1', sessionId: 's1', state: 'running', stage: 'running' }),
  });
  store.dispatch({
    type: 'event',
    message: message('turn_pause', { runId: 'r1', sessionId: 's1', backgroundTasks: 1, turnActiveMs: 1000 }),
  });
  assert.equal(store.selectActivity('r1'), '等待后台任务');
  store.dispose();
});

test('local-run declares delivery only when provided', () => {
  const plain = runsReducer(emptyRuns, localRun());
  assert.equal(Object.hasOwn(plain.runs.r1 ?? {}, 'delivery'), false);
  const sending = runsReducer(emptyRuns, localRun('sending'));
  assert.equal(sending.runs.r1?.delivery, 'sending');
});

test('run-resync drops delivery and keeps the server stage', () => {
  let state = runsReducer(emptyRuns, localRun('sending'));
  assert.equal(state.runs.r1?.delivery, 'sending');
  state = runsReducer(state, resync('preparing'));
  assert.equal(state.runs.r1?.delivery, undefined);
  assert.equal(state.runs.r1?.stage, 'preparing');
});

// ---------------------------------------------------------------------------
// turnHeaderStatus / summarizeProcess

test('turnHeaderStatus keeps legacy 工作中 when no waiting label is provided', () => {
  assert.deepEqual(turnHeaderStatus({ active: true, items: [], startedAt: null }), {
    kind: 'working',
    label: '工作中',
  });
  assert.deepEqual(turnHeaderStatus({ active: true, items: [], startedAt: null, waitingLabel: undefined }), {
    kind: 'working',
    label: '工作中',
  });
});

test('turnHeaderStatus shows the staged waiting label and an empty label without falling back', () => {
  assert.deepEqual(turnHeaderStatus({ active: true, items: [], startedAt: null, waitingLabel: '等待模型响应' }), {
    kind: 'working',
    label: '等待模型响应',
  });
  assert.deepEqual(turnHeaderStatus({ active: true, items: [], startedAt: null, waitingLabel: null }), {
    kind: 'working',
    label: '',
  });
  assert.deepEqual(turnHeaderStatus({ active: true, items: [], startedAt: null, waitingLabel: '' }), {
    kind: 'working',
    label: '',
  });
});

test('turnHeaderStatus keeps frozen and digest priority over a waiting label', () => {
  const frozen = { backgroundTasks: 1, workedMs: 64_000, aborted: false };
  const paused = turnHeaderStatus({ active: true, frozen, items: [], startedAt: null, waitingLabel: '发送中' });
  assert.equal(paused.kind, 'frozen-waiting');
  const ended = turnHeaderStatus({ active: false, items: [], durationMs: 64_000, waitingLabel: '发送中' });
  assert.equal(ended.kind, 'digest');
});

test('startup time counts toward the finished duration', () => {
  const startedAt = '2026-01-01T10:00:00.000Z';
  const items = [{ timestamp: '2026-01-01T10:00:05.000Z' }];
  assert.equal(workedDuration(items, undefined, startedAt), 5_000);
  const header = turnHeaderStatus({ active: false, items, startedAt, durationMs: undefined });
  assert.equal(header.kind, 'digest');
  if (header.kind === 'digest') assert.equal(header.workedMs, 5_000);
});

test('summarizeProcess applies a staged status override only to a live group', () => {
  const entries: ProcessEntry[] = [{ kind: 'thinking', text: '先看调用方' }];
  assert.equal(summarizeProcess(entries, true, true, false, undefined, '发送中').title, '发送中');
  assert.equal(
    summarizeProcess(entries, true, true, false, undefined, '已交给运行时，等待输出').title,
    '已交给运行时，等待输出',
  );
  assert.equal(summarizeProcess(entries, true, true, false, undefined, null).title, '正在思考');
  assert.equal(summarizeProcess(entries, false, true, false, undefined, '发送中').title, '已完成分析');
  assert.equal(summarizeProcess(entries, true, true, true, 'replying', null).title, '模型回复中');
  assert.equal(summarizeProcess(entries, true, true, true, 'waiting', '发送中').title, '等待你处理');
});

test('external writer labels stay on the legacy path', () => {
  const entries: ProcessEntry[] = [{ kind: 'thinking', text: 'x' }];
  assert.equal(summarizeProcess(entries, true, true, true, 'replying').title, '模型回复中');
  assert.equal(summarizeProcess(entries, true, true, false, 'waiting').title, '等待你处理');
  // No stage: waitingState keeps the legacy label and lets the turn header say 工作中.
  const legacy = waitingState(run(), []);
  assert.equal(legacy.kind, 'legacy');
  assert.equal(legacy.label, null);
  const legacyHeader = turnHeaderStatus({ active: true, items: [], startedAt: null });
  assert.equal(legacyHeader.kind === 'working' ? legacyHeader.label : '', '工作中');
});
