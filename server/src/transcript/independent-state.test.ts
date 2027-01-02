import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo, ContentOrder, SessionSummary, SessionTurnState, StateOrder } from '@hermit/protocol';
import {
  buildIndependentStateFrame,
  retryAfterMsFor,
  skipScopeFor,
  stateFrameMessage,
  type TailCapture,
} from './tail-service.js';
import type { TranscriptDynamicSnapshot } from './detail-merge.js';
import { clearAllStateGapsForTests, consumeStateGap, hasStateGap, markStateGap } from './state-gaps.js';

function summary(id: string, extra: Record<string, unknown> = {}): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/repo',
    title: id,
    createdAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 100,
    ...extra,
  } as unknown as SessionSummary;
}

function snapshot(
  overrides: Omit<Partial<TranscriptDynamicSnapshot>, 'run' | 'state'> & {
    state?: Record<string, unknown>;
    run?: Partial<NonNullable<TranscriptDynamicSnapshot['run']>>;
  } = {},
): TranscriptDynamicSnapshot {
  const { state: stateOverride, run: runOverride, ...rest } = overrides;
  const base = {
    state: {},
    external: null,
    run: {
      isWorking: false,
      isRunning: false,
      runStartedAt: null,
      sessionActivity: null,
      taskSnapshot: null,
    },
    promptBinding: null,
    liveActivity: null,
    taskInventory: null,
    projectionListed: true,
    originSummary: null,
    live: false,
    ownerStartedAt: null,
    recordedBackend: 'claude-code' as const,
    control: null,
    backgroundOwned: false,
  };
  return {
    ...base,
    ...rest,
    state: { ...base.state, ...(stateOverride ?? {}) },
    run: { ...base.run, ...(runOverride ?? {}) },
  } as unknown as TranscriptDynamicSnapshot;
}

const stateOrder = (seq: number): StateOrder => ({ epoch: 'E1', ms: 10, seq });
function captured(snap = snapshot(), seq = 1): TailCapture {
  return { snapshot: snap, stateOrder: stateOrder(seq) };
}

function task(id: string, extra: Partial<BackgroundTaskInfo> = {}): BackgroundTaskInfo {
  return {
    taskId: id,
    taskType: 'local_bash',
    description: `task ${id}`,
    command: `echo ${id}`,
    status: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  } as BackgroundTaskInfo;
}

test.afterEach(() => {
  clearAllStateGapsForTests();
});

test('skipScopeFor classifies transient, session and capability skips', () => {
  assert.equal(skipScopeFor('hidden'), 'transient');
  assert.equal(skipScopeFor('budget', 'metadata-partial-required'), 'transient');
  assert.equal(skipScopeFor('timeout'), 'transient');
  assert.equal(skipScopeFor('oversized', 'frame-bytes'), 'session');
  assert.equal(skipScopeFor('incomplete'), 'session');
  assert.equal(skipScopeFor('uncertified'), 'session');
  assert.equal(skipScopeFor('parse-failed'), 'session');
  assert.equal(skipScopeFor('none'), 'capability');
  assert.equal(retryAfterMsFor('hidden'), 1000);
  assert.equal(retryAfterMsFor('budget'), 250);
  assert.equal(retryAfterMsFor('timeout'), 1000);
  assert.equal(retryAfterMsFor('oversized'), undefined);
});

test('independent state frame carries running, tasks and turnState without content versions', () => {
  const turnState: SessionTurnState = {
    turnId: 'turn-1',
    phase: 'working',
    workedMs: 12_000,
    updatedAt: 1_700_000_000_000,
    backgroundRunning: true,
  };
  const snap = snapshot({
    run: { isWorking: true, isRunning: true, runStartedAt: '2026-01-01T00:00:00.000Z' },
    live: true,
    taskInventory: { tasks: [task('inv-1')], updatedAt: '2026-01-01T00:00:01.000Z' },
    turnState,
  });
  const built = buildIndependentStateFrame({
    sessionId: 's1',
    captured: captured(snap, 5),
    baseSummary: summary('s1'),
  });
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  assert.equal(built.frame.epoch, 'E1');
  assert.deepEqual(built.frame.stateOrder, stateOrder(5));
  assert.equal('metaVersion' in built.frame, false);
  assert.equal('contentOrder' in built.frame, false);
  assert.equal(built.frame.summary?.running, true);
  assert.equal(built.frame.turnState?.workedMs, 12_000);
  assert.equal(built.frame.turnState?.backgroundRunning, true);
  assert.equal(built.frame.tasksComplete, true);
  assert.deepEqual(
    built.frame.tasks?.map((entry) => entry.taskId),
    ['inv-1'],
  );
  const message = stateFrameMessage('s1', built.frame);
  assert.equal(message.type, 'session_tail_state');
  assert.equal('metaVersion' in message, false);
  assert.equal('contentOrder' in message, false);
  assert.equal(message.tasksComplete, true);
  assert.equal(message.turnState?.phase, 'working');
});

test('a missing summary base degrades to the stale minimal state frame', () => {
  const snap = snapshot({
    turnState: { turnId: 't1', phase: 'waiting', workedMs: 5_000, updatedAt: 1_700_000_000_000 },
  });
  const built = buildIndependentStateFrame({
    sessionId: 'missing',
    captured: captured(snap, 7),
    baseSummary: null,
  });
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  assert.equal(built.frame.stateStale, true);
  assert.equal(built.frame.summary, undefined);
  assert.equal(built.frame.tasks, undefined);
  assert.equal(built.frame.tasksComplete, false);
  assert.equal(built.frame.turnState?.phase, 'waiting');
  const message = stateFrameMessage('missing', built.frame);
  assert.equal(message.stateStale, true);
  assert.equal('summary' in message, false);
  assert.equal(message.stateOrder.seq, 7);
});

test('independent state keeps explicit stateGap and optional content versions when known', () => {
  const contentOrder = { epoch: 'E1', ms: 9, seq: 1 } as ContentOrder;
  const built = buildIndependentStateFrame({
    sessionId: 's2',
    captured: captured(snapshot(), 8),
    baseSummary: summary('s2'),
    metaVersion: 'm1',
    contentOrder,
    stateGap: true,
  });
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  assert.equal(built.frame.stateGap, true);
  assert.equal(built.frame.metaVersion, 'm1');
  assert.deepEqual(built.frame.contentOrder, contentOrder);
  assert.equal(built.frame.tasksComplete, false);
});

test('recorded completed turn state can arrive through the snapshot without a live run', () => {
  const snap = snapshot({
    turnState: { turnId: 'turn-done', phase: 'completed', workedMs: 2_158_329, updatedAt: 1_700_000_000_000 },
  });
  const built = buildIndependentStateFrame({
    sessionId: 's3',
    captured: captured(snap, 9),
    baseSummary: summary('s3'),
  });
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  assert.deepEqual(built.frame.turnState, {
    turnId: 'turn-done',
    phase: 'completed',
    workedMs: 2_158_329,
    updatedAt: 1_700_000_000_000,
  });
});

test('state gaps are marked, visible and consumed exactly once', () => {
  assert.equal(hasStateGap('gap-a'), false);
  markStateGap('gap-a');
  assert.equal(hasStateGap('gap-a'), true);
  assert.equal(consumeStateGap('gap-a'), true);
  assert.equal(hasStateGap('gap-a'), false);
  assert.equal(consumeStateGap('gap-a'), false);
});
