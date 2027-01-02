import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContentOrder, Item, SessionDetail, SessionSummary, SessionTurnState } from '@hermit/protocol';
import {
  BASE_CLIENT_CAPABILITIES,
  BOUNDED_FALLBACK_MAX_ATTEMPTS,
  SessionTailRuntime,
  TRANSIENT_SKIP_MAX_ATTEMPTS,
  negotiatedClientCapabilities,
  skipClassForMessage,
  skipFingerprint,
  type TailSkipMessage,
  type TailStateMessage,
} from '../../web/src/state/sessionTail.ts';
import { TranscriptStore } from '../../web/src/state/transcriptStore.ts';
import { finalStateTurnWorkedMs, stateTurnLiveView } from '../../web/src/utils/turns.ts';

function order(ms: number, seq = 1, epoch = 'E1'): ContentOrder {
  return { epoch, ms, seq };
}

function summary(id = 's1'): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/tmp/p',
    title: id,
    createdAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 100,
  };
}

function connected(overrides: { boundedDetail?: boolean; stateWatch?: boolean } = {}): SessionTailRuntime {
  const runtime = new SessionTailRuntime();
  runtime.setConnection({
    epoch: 'E1',
    supported: true,
    online: true,
    connGen: 1,
    boundedDetail: overrides.boundedDetail ?? true,
    stateWatch: overrides.stateWatch ?? true,
  });
  return runtime;
}

function frame(id: string, contentOrder: ContentOrder, metaVersion: string, extra: Record<string, unknown> = {}) {
  return {
    sessionId: id,
    epoch: contentOrder.epoch,
    metaVersion,
    contentOrder,
    metadataComplete: true,
    updatedItemsComplete: true,
    tail: {
      summary: summary(id),
      items: [{ id: `${id}-u1`, kind: 'user', text: 'hi', timestamp: null } as Item],
      before: `${id}-u1`,
    },
    ...extra,
  };
}

function skipMessage(overrides: Partial<TailSkipMessage> = {}): TailSkipMessage {
  return {
    sessionId: 's1',
    epoch: 'E1',
    reason: 'oversized',
    detail: 'latest-unit-over-limit',
    releaseOrder: order(20),
    stateOrder: order(21),
    ...overrides,
  };
}

function stateMessage(overrides: Partial<TailStateMessage> = {}): TailStateMessage {
  return {
    type: 'session_tail_state',
    sessionId: 's1',
    epoch: 'E1',
    stateOrder: order(10),
    summary: summary('s1'),
    tasksComplete: true,
    ...overrides,
  };
}

function turnState(overrides: Partial<SessionTurnState> = {}): SessionTurnState {
  return {
    turnId: 't1',
    phase: 'working',
    workedMs: 5000,
    updatedAt: 10_000,
    ...overrides,
  };
}

function detailWith(
  id: string,
  contentOrder: ContentOrder,
  metaVersion: string,
  extra: Partial<SessionDetail> = {},
): SessionDetail {
  return {
    summary: summary(id),
    items: [{ kind: 'user', id: `${id}-u1`, text: 'hi', timestamp: null } as Item],
    metaVersion,
    contentOrder,
    metadataComplete: true,
    ...extra,
  };
}

test('skip classes map explicit scope first and derive legacy reasons', () => {
  assert.equal(skipClassForMessage({ reason: 'oversized', scope: 'capability' }), 'capability');
  assert.equal(skipClassForMessage({ reason: 'oversized' }), 'session');
  assert.equal(skipClassForMessage({ reason: 'incomplete' }), 'session');
  assert.equal(skipClassForMessage({ reason: 'uncertified' }), 'session');
  assert.equal(skipClassForMessage({ reason: 'parse-failed' }), 'session');
  assert.equal(skipClassForMessage({ reason: 'hidden' }), 'transient');
  assert.equal(skipClassForMessage({ reason: 'budget' }), 'transient');
  assert.equal(skipClassForMessage({ reason: 'timeout' }), 'transient');
  assert.equal(skipClassForMessage({ reason: 'none' }), 'capability');
  assert.equal(skipClassForMessage({ reason: 'unknown-future' as never }), 'capability');
});

test('skip fingerprint ignores freshly allocated orders and keys on content identity', () => {
  const a = skipMessage({ stateOrder: order(21), releaseOrder: order(20) });
  const b = skipMessage({ stateOrder: order(99), releaseOrder: order(98) });
  assert.equal(skipFingerprint(a), skipFingerprint(b));
  assert.notEqual(skipFingerprint(a), skipFingerprint(skipMessage({ metaVersion: 'm2', contentOrder: order(30) })));
  assert.notEqual(skipFingerprint(a), skipFingerprint(skipMessage({ detail: 'frame-bytes' })));
  assert.notEqual(skipFingerprint(a), skipFingerprint(skipMessage({ reason: 'incomplete' })));
  // No version: falls back to session identity so different sessions do not collide.
  assert.notEqual(
    skipFingerprint({ sessionId: 'a', reason: 'budget' }),
    skipFingerprint({ sessionId: 'b', reason: 'budget' }),
  );
});

test('capability skip keeps the window readable and drops only the confirmation', () => {
  const runtime = connected();
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(runtime.isConfirmed('s1'), true);
  const result = runtime.acceptSkip(skipMessage({ reason: 'none', scope: 'capability' }));
  assert.equal(result.scope, 'capability');
  assert.equal(result.action, 'capability');
  assert.equal(runtime.isConfirmed('s1'), false);
  assert.equal(runtime.getRecord('s1')?.metaVersion, 'm1');
  assert.equal(runtime.confirmsHttpContent('s1'), true);
});

test('transient skips retain confirmation, respect retry timing and stop with one notice', () => {
  const runtime = connected();
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  const hidden = runtime.acceptSkip(skipMessage({ reason: 'hidden', scope: 'transient' }));
  assert.equal(hidden.action, 'ignore');
  assert.equal(runtime.isConfirmed('s1'), true);

  const budget = skipMessage({
    reason: 'budget',
    detail: undefined,
    scope: 'transient',
    retryAfterMs: 250,
    stateOrder: order(30),
  });
  const first = runtime.acceptSkip(budget, 1_000);
  assert.equal(first.action, 'refresh');
  assert.equal(first.attempt, 1);
  assert.equal(runtime.isConfirmed('s1'), true);
  assert.equal(runtime.transientSkipAttempts('s1'), 1);

  // Same event before the retry window is a dedup, not a new attempt.
  assert.equal(runtime.acceptSkip(budget, 1_100).action, 'dedup');
  // A fresh order after the window counts as attempt two.
  const second = runtime.acceptSkip({ ...budget, stateOrder: order(31), releaseOrder: order(32) }, 2_000);
  assert.equal(second.action, 'refresh');
  assert.equal(second.attempt, 2);
  const third = runtime.acceptSkip({ ...budget, stateOrder: order(33), releaseOrder: order(34) }, 9_000);
  assert.equal(third.action, 'notice');
  assert.equal(runtime.transientSkipAttempts('s1'), TRANSIENT_SKIP_MAX_ATTEMPTS);
  const fourth = runtime.acceptSkip({ ...budget, stateOrder: order(35), releaseOrder: order(36) }, 12_000);
  assert.equal(fourth.action, 'ignore');
  assert.equal(runtime.isConfirmed('s1'), true);
});

test('session skips fall back at most twice despite fresh state orders, then notice once', () => {
  const runtime = connected();
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  const first = runtime.acceptSkip(skipMessage({ detail: 'latest-unit-over-limit', stateOrder: order(21) }));
  assert.equal(first.scope, 'session');
  assert.equal(first.action, 'refresh');
  assert.equal(first.attempt, 1);
  assert.equal(runtime.isConfirmed('s1'), false);
  // The window record itself stays available for display/cache.
  assert.equal(runtime.getRecord('s1')?.metaVersion, 'm1');

  // Same content identity with a newly allocated state order must not reset the cap.
  const second = runtime.acceptSkip(skipMessage({ detail: 'latest-unit-over-limit', stateOrder: order(31) }));
  assert.equal(second.action, 'refresh');
  assert.equal(second.attempt, BOUNDED_FALLBACK_MAX_ATTEMPTS);

  const third = runtime.acceptSkip(skipMessage({ detail: 'latest-unit-over-limit', stateOrder: order(41) }));
  assert.equal(third.action, 'notice');
  const fourth = runtime.acceptSkip(skipMessage({ detail: 'latest-unit-over-limit', stateOrder: order(51) }));
  assert.equal(fourth.action, 'ignore');

  // A newer tail frame clears the cycle counter.
  runtime.acceptFrame(frame('s1', order(60), 'm2'));
  assert.equal(runtime.skipAttempts('s1'), 0);
  const next = runtime.acceptSkip(
    skipMessage({
      detail: 'latest-unit-over-limit',
      metaVersion: 'm2',
      contentOrder: order(60),
      stateOrder: order(61),
    }),
  );
  assert.equal(next.action, 'refresh');
  assert.equal(next.attempt, 1);
});

test('legacy server skips without scope map by reason and clear on HTTP version advance', () => {
  const runtime = connected();
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  const oversized = runtime.acceptSkip({ ...skipMessage({ reason: 'oversized' }), scope: undefined });
  assert.equal(oversized.scope, 'session');
  assert.equal(oversized.action, 'refresh');
  assert.equal(runtime.skipAttempts('s1'), 1);

  // Observing a newer HTTP version clears the fallback attempt count.
  assert.equal(runtime.observeDetailVersion('s1', 'm2', order(50)), true);
  assert.equal(runtime.skipAttempts('s1'), 0);

  const capability = runtime.acceptSkip({
    ...skipMessage({ reason: 'none', stateOrder: order(61), releaseOrder: order(60) }),
    scope: undefined,
  });
  assert.equal(capability.scope, 'capability');
  const transient = runtime.acceptSkip({
    ...skipMessage({ reason: 'budget', stateOrder: order(71), releaseOrder: order(70) }),
    scope: undefined,
  });
  assert.equal(transient.scope, 'transient');
  assert.equal(transient.action, 'refresh');
});

test('bounded detail acceptance rejects unbounded pages and preserves truncation/partial markers', () => {
  const runtime = connected();
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  const unbounded = runtime.acceptDetail(detailWith('s1', order(20), 'm2'), 'E1', { requireBounded: true });
  assert.equal(unbounded.accepted, false);
  assert.equal(unbounded.reason, 'unbounded');
  assert.equal(runtime.getRecord('s1')?.metaVersion, 'm1');
  // The already confirmed window stays confirmed; the unbounded page changed nothing.
  assert.equal(runtime.isConfirmed('s1'), true);
  const fresh = connected();
  const unboundedFresh = fresh.acceptDetail(detailWith('s2', order(20), 'm2'), 'E1', { requireBounded: true });
  assert.equal(unboundedFresh.accepted, false);
  assert.equal(fresh.isConfirmed('s2'), false);
  assert.equal(fresh.getRecord('s2'), null);

  const truncatedItem: Item = {
    kind: 'assistant',
    id: 'a1',
    timestamp: null,
    blocks: [{ kind: 'text', text: 'preview' }],
    truncated: true,
    originalBytes: 900_000,
    previewBytes: 500_000,
  };
  const bounded = runtime.acceptDetail(
    detailWith('s1', order(20), 'm2', {
      items: [truncatedItem],
      hasMoreBefore: true,
      before: 'a1',
      bounded: {
        outcome: 'bounded',
        reason: 'oversized',
        truncatedItems: [{ itemId: 'a1', originalBytes: 900_000, previewBytes: 500_000 }],
        partialTurn: true,
        hasMoreBefore: true,
        before: 'a1',
        contentOrder: order(20),
        metaVersion: 'm2',
        stateOrder: order(21),
        epoch: 'E1',
      },
    }),
    'E1',
    { requireBounded: true },
  );
  assert.equal(bounded.accepted, true);
  assert.equal(runtime.isConfirmed('s1'), true);
  assert.equal(runtime.getRecord('s1')?.partialTurn, true);
  assert.equal(runtime.getRecord('s1')?.hasMoreBefore, true);
  assert.equal((runtime.getRecord('s1')?.items[0] as { truncated?: boolean } | undefined)?.truncated, true);

  // An older version is still rejected.
  const older = runtime.acceptDetail(
    detailWith('s1', order(15), 'm9', {
      bounded: {
        outcome: 'bounded',
        reason: 'oversized',
        stateOrder: order(16),
        epoch: 'E1',
      },
    }),
    'E1',
    { requireBounded: true },
  );
  assert.equal(older.accepted, false);
  assert.equal(older.reason, 'order');
});

test('bounded unverified responses retry once then notify once', () => {
  const runtime = connected();
  assert.deepEqual(runtime.noteBoundedUnverified('s1'), { retry: true, attempt: 1, notify: false });
  assert.deepEqual(runtime.noteBoundedUnverified('s1'), { retry: false, attempt: 2, notify: true });
  assert.deepEqual(runtime.noteBoundedUnverified('s1'), { retry: false, attempt: 3, notify: false });
  runtime.clearBoundedUnverified('s1');
  assert.deepEqual(runtime.noteBoundedUnverified('s1'), { retry: true, attempt: 1, notify: false });
});

test('state frames apply optional content versions, turnState and explicit stateGap', () => {
  const runtime = connected();
  const t = turnState();
  assert.equal(
    runtime.acceptState(
      stateMessage({
        stateOrder: order(10),
        turnState: t,
        tasks: [{ id: 'task-1', title: 'bg', status: 'running' } as never],
        tasksComplete: true,
      }),
    ),
    true,
  );
  const obs = runtime.getObservation('s1');
  assert.deepEqual(obs?.turnState, t);
  assert.equal(obs?.metaVersion, undefined);
  assert.equal(obs?.contentOrder, undefined);

  // Older global HLC order and old epoch are rejected.
  assert.equal(runtime.acceptState(stateMessage({ stateOrder: order(9), summary: summary('s1') })), false);
  assert.equal(runtime.acceptState(stateMessage({ stateOrder: order(11, 1, 'E2'), summary: summary('s1') })), false);

  // A state gap at the same order still marks the observation and is observable.
  const gap = runtime.acceptState(stateMessage({ stateOrder: order(10), stateGap: true }));
  assert.equal(gap, true);
  assert.equal(runtime.hasStateGap('s1'), true);
  assert.equal(runtime.clearStateGapFlag('s1'), true);
  assert.equal(runtime.hasStateGap('s1'), false);

  // A stale minimal frame without a summary base is accepted.
  assert.equal(
    runtime.acceptState({
      type: 'session_tail_state',
      sessionId: 's2',
      epoch: 'E1',
      stateOrder: order(12),
      tasksComplete: false,
      stateStale: true,
    }),
    true,
  );
  assert.equal(runtime.getObservation('s2')?.stateStale, true);
});

test('state snapshots clear gaps only when applied and list rows use stateOrder CAS', () => {
  const runtime = connected();
  runtime.acceptState(stateMessage({ stateOrder: order(10), stateGap: true }));
  assert.equal(runtime.hasStateGap('s1'), true);

  // An older snapshot cannot overwrite the observation or clear the gap.
  assert.equal(
    runtime.acceptStateSnapshot({
      sessionId: 's1',
      epoch: 'E1',
      stateOrder: order(9),
      summary: summary('s1'),
      tasksComplete: true,
      turnState: turnState({ phase: 'completed' }),
    }),
    false,
  );
  assert.equal(runtime.hasStateGap('s1'), true);

  const applied = runtime.acceptStateSnapshot({
    sessionId: 's1',
    epoch: 'E1',
    stateOrder: order(20),
    summary: summary('s1'),
    tasksComplete: true,
    turnState: turnState({ phase: 'completed' }),
    stateGap: true,
  });
  assert.equal(applied, true);
  assert.equal(runtime.hasStateGap('s1'), false);
  assert.equal(runtime.getObservation('s1')?.turnState?.phase, 'completed');

  // List row newer than the observation updates the observation overlay.
  assert.equal(runtime.applyListState('s1', summary('s1'), order(25)), true);
  assert.deepEqual(runtime.getObservation('s1')?.stateOrder, order(25));
  // Equal or older list orders never overwrite a newer observation.
  assert.equal(runtime.applyListState('s1', summary('s1'), order(25)), false);
  assert.equal(runtime.applyListState('s1', summary('s1'), order(24)), false);
  assert.deepEqual(runtime.getObservation('s1')?.stateOrder, order(25));

  // A list row for a session with no observation seeds one.
  assert.equal(runtime.applyListState('s3', summary('s3'), order(5)), true);
  assert.equal(runtime.getObservation('s3')?.stateOrder.ms, 5);
  assert.equal(runtime.listStateOrder('s3')?.ms, 5);
  // State frame later than the list order still wins.
  assert.equal(runtime.acceptState(stateMessage({ sessionId: 's3', stateOrder: order(8) })), true);
  // A list row older than that frame is ignored.
  assert.equal(runtime.applyListState('s3', summary('s3'), order(7)), false);
  assert.equal(runtime.applyListState('s3', summary('s3'), order(9)), true);
});

test('digest state clock advances only while visible, freezes while waiting and adopts final workedMs', () => {
  const serverNowMs = () => 1_000_000;
  const working = turnState({ phase: 'working', workedMs: 5000, updatedAt: 990_000 });
  const visible = stateTurnLiveView(working, { visible: true, serverNowMs, nowMs: 980_000 });
  assert.equal(visible?.turnActiveMs, 5000);
  // localUpdatedAt = updatedAt - (serverNow - now) = 990000 - 20000 = 970000
  assert.equal(visible?.turnActiveAt, 970_000);
  const hidden = stateTurnLiveView(working, { visible: false, serverNowMs, nowMs: 980_000 });
  assert.equal(hidden?.turnActiveMs, 5000);
  assert.equal(hidden?.turnActiveAt, undefined, 'hidden pages do not extrapolate locally');
  assert.equal(hidden?.frozen, undefined);

  const waiting = turnState({
    phase: 'waiting',
    workedMs: 31_200,
    backgroundRunning: true,
  });
  const held = stateTurnLiveView(waiting, { visible: true, aborted: true, serverNowMs });
  assert.equal(held?.turnActiveMs, undefined);
  assert.equal(held?.frozen?.workedMs, 31_200);
  assert.equal(held?.frozen?.backgroundTasks, 1);
  assert.equal(held?.frozen?.aborted, true);

  const completed = turnState({ phase: 'completed', turnId: 't1', workedMs: 2_158_000 });
  assert.equal(stateTurnLiveView(completed, { visible: true, serverNowMs }), null);
  assert.equal(finalStateTurnWorkedMs(completed, 't1'), 2_158_000);
  assert.equal(finalStateTurnWorkedMs(completed, 'other'), undefined);
  assert.equal(finalStateTurnWorkedMs(turnState({ phase: 'working' }), 't1'), undefined);
  assert.equal(finalStateTurnWorkedMs(turnState({ phase: 'failed', workedMs: 42 }), 't1'), 42);
});

test('new capabilities are negotiated only after hello while base stays legacy-safe', () => {
  assert.equal(BASE_CLIENT_CAPABILITIES.includes('session_bounded_detail' as never), false);
  assert.equal(BASE_CLIENT_CAPABILITIES.includes('session_state_watch' as never), false);
  const negotiated = negotiatedClientCapabilities(['session_tail', 'session_bounded_detail', 'session_state_watch']);
  assert.equal(negotiated.includes('session_bounded_detail' as never), true);
  assert.equal(negotiated.includes('session_state_watch' as never), true);
  assert.equal(negotiatedClientCapabilities(['session_tail']).includes('session_bounded_detail' as never), false);
});

test('transcript store replaces one existing item in place and ignores unknown ids', () => {
  const store = new TranscriptStore({ stats: true });
  const truncated: Item = {
    kind: 'assistant',
    id: 'a1',
    timestamp: null,
    blocks: [{ kind: 'text', text: 'preview' }],
    truncated: true,
    originalBytes: 100,
    previewBytes: 20,
  };
  store.replace(detailWith('s1', order(10), 'm1', { items: [truncated] }));
  assert.equal(store.updateItem({ kind: 'user', id: 'missing', text: 'x', timestamp: null }), false);
  const full: Item = {
    kind: 'assistant',
    id: 'a1',
    timestamp: null,
    blocks: [{ kind: 'text', text: 'full content' }],
  };
  assert.equal(store.updateItem(full), true);
  assert.equal((store.getItem('a1') as Extract<Item, { kind: 'assistant' }>).blocks[0]?.kind, 'text');
  assert.equal(
    ((store.getItem('a1') as Extract<Item, { kind: 'assistant' }>).blocks[0] as { text?: string }).text,
    'full content',
  );
  assert.equal(store.getItem('a1')?.truncated, undefined);
  assert.deepEqual(
    store.getDetail()?.items.map((entry) => entry.id),
    ['a1'],
  );
});
