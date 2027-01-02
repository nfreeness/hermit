import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BackgroundTaskInfo,
  ContentOrder,
  GoalState,
  Item,
  SessionDetail,
  SessionSummary,
} from '@hermit/protocol';
import {
  BASE_CLIENT_CAPABILITIES,
  SessionTailRuntime,
  TAIL_GATE_TIMEOUT_MS,
  mergeTailSummary,
  negotiatedClientCapabilities,
  type TailFrameMessage,
} from '../../web/src/state/sessionTail.ts';
import {
  mergeTailWindow,
  mergeTailWindowResult,
  selectTailMergeBase,
  tailGapReason,
  tailReplacementInvalidatesHistory,
} from '../../web/src/state/transcriptPage.ts';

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

function frame(
  id: string,
  contentOrder: ContentOrder,
  metaVersion: string,
  opts: Partial<TailFrameMessage> = {},
): TailFrameMessage {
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
    ...opts,
  };
}

function connected(epoch = 'E1'): SessionTailRuntime {
  const runtime = new SessionTailRuntime();
  runtime.setConnection({ epoch, supported: true, online: true });
  return runtime;
}

test('a frame confirms its version and an identical duplicate confirms after reconnect', () => {
  const runtime = connected();
  const first = runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(first.accepted, true);
  assert.equal(runtime.isConfirmed('s1'), true);

  // Drop the socket: confirmations are per connection, records stay local.
  runtime.setConnection({ supported: false, online: false });
  assert.equal(runtime.isConfirmed('s1'), false);
  runtime.setConnection({ epoch: 'E1', supported: true, online: true });
  assert.equal(runtime.isConfirmed('s1'), false);

  const replay = runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(replay.accepted, true);
  assert.equal(runtime.isConfirmed('s1'), true);
});

test('complete metadata is a one-way upgrade; late partial and older orders are rejected', () => {
  const runtime = connected();
  const partial = runtime.acceptFrame(
    frame('s1', order(10), 'm1', {
      metadataComplete: false,
      metadataPartial: true,
      tail: {
        summary: summary('s1'),
        items: [{ id: 'u1', kind: 'user', text: 'hi', timestamp: null } as Item],
        before: 'u1',
        turns: [{ id: 't1', startedAt: null, endedAt: null, source: 'span' }],
      },
    }),
  );
  assert.equal(partial.accepted, true);
  assert.equal(partial.record?.metadataComplete, false);

  const complete = runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(complete.accepted, true);
  assert.equal(complete.record?.metadataComplete, true);
  assert.equal(complete.completeUpgrade, true);
  assert.equal(runtime.isConfirmed('s1'), true);

  const latePartial = runtime.acceptFrame(
    frame('s1', order(10), 'm1', {
      metadataComplete: false,
      metadataPartial: true,
      tail: { summary: summary('s1'), items: [], before: null },
    }),
  );
  assert.equal(latePartial.accepted, false);
  assert.equal(latePartial.reason, 'partial');

  const older = runtime.acceptFrame(frame('s1', order(9), 'm0'));
  assert.equal(older.accepted, false);
  assert.equal(older.reason, 'order');

  const newer = runtime.acceptFrame(frame('s1', order(11), 'm2'));
  assert.equal(newer.accepted, true);
  assert.equal(runtime.getRecord('s1')?.metaVersion, 'm2');
});

test('same metaVersion with a larger content order advances the local order notation', () => {
  const runtime = connected();
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  const advanced = runtime.acceptFrame(frame('s1', order(12), 'm1'));
  assert.equal(advanced.accepted, true);
  assert.deepEqual(advanced.record?.contentOrder, order(12));
  assert.deepEqual(runtime.getRecord('s1')?.contentOrder, order(12));
  assert.equal(runtime.isConfirmed('s1'), true);
});

test('frames from another epoch are discarded', () => {
  const runtime = connected('E2');
  const result = runtime.acceptFrame(frame('s1', order(10, 1, 'E1'), 'm1'));
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'epoch');

  // Switching epoch clears old confirmations and releases.
  runtime.setConnection({ epoch: 'E1', supported: true, online: true });
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  runtime.acceptSkip({ sessionId: 's1', epoch: 'E1', reason: 'none', releaseOrder: order(11) });
  assert.ok(runtime.releaseOrderFor('s1'));
  runtime.setConnection({ epoch: 'E2', supported: true, online: true });
  assert.equal(runtime.releaseOrderFor('s1'), null);
  assert.equal(runtime.isConfirmed('s1'), false);
});

test('unread markers gate on a confirmed tail, a skip release, or the timeout', () => {
  const runtime = connected();
  const target = order(10);
  const row = { id: 's1', unreadAt: '2026-01-01T00:00:10.000Z', unreadContentOrder: target };
  assert.equal(runtime.isUnreadVisible(row, 1000), false);

  // An older confirmed tail does not release the marker.
  runtime.acceptFrame(frame('s1', order(9), 'm0'));
  assert.equal(runtime.isUnreadVisible(row, 1000), false);

  // A tail with the same or newer content order does.
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(runtime.isUnreadVisible(row, 1000), true);

  // The gate timeout releases when no tail arrives.
  const other = { ...row, id: 's2' };
  runtime.observeUnreadGates([other], 1000);
  assert.equal(runtime.isUnreadVisible(other, 1000 + TAIL_GATE_TIMEOUT_MS), true);

  // A skipped ack / skip with release order >= target releases the gate as well.
  const third = { ...row, id: 's3' };
  runtime.acceptSkip({ sessionId: 's3', epoch: 'E1', reason: 'incomplete', releaseOrder: order(10) });
  assert.equal(runtime.isUnreadVisible(third, 1000), true);

  // Legacy unread without an order is never hidden.
  assert.equal(runtime.isUnreadVisible({ id: 's4', unreadAt: row.unreadAt }, 1000), true);
});

test('unread gates before hello, then follows legacy, offline, tail and epoch semantics', () => {
  const target = order(10);
  const row = { id: 's1', unreadAt: '2026-01-01T00:00:10.000Z', unreadContentOrder: target };

  // Before hello the capability is unknown: no marker while a cached tail may
  // still be unconfirmed. The timeout keeps an offline start from hiding it
  // forever.
  const fresh = new SessionTailRuntime();
  assert.equal(fresh.isUnreadVisible(row, 1000), false);
  assert.equal(fresh.isUnreadVisible({ id: 'legacy', unreadAt: row.unreadAt }, 1000), true);
  fresh.observeUnreadGates([row], 1000);
  assert.equal(fresh.isUnreadVisible(row, 1000 + TAIL_GATE_TIMEOUT_MS - 1), false);
  assert.equal(fresh.isUnreadVisible(row, 1000 + TAIL_GATE_TIMEOUT_MS), true);

  // An explicit legacy hello (old server without the capability) releases.
  fresh.reset();
  fresh.setConnection({ epoch: null, supported: false, online: true });
  assert.equal(fresh.active, false);
  assert.equal(fresh.isUnreadVisible(row, 1000), true);

  // Offline keeps that legacy behavior after the handshake was seen.
  fresh.setConnection({ supported: false, online: false });
  assert.equal(fresh.isUnreadVisible(row, 1000), true);

  // A tail hello activates the gate until a confirmation or release arrives.
  fresh.setConnection({ epoch: 'E1', supported: true, online: true });
  assert.equal(fresh.isUnreadVisible(row, 1000), false);
  fresh.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(fresh.isUnreadVisible(row, 1000), true);

  // A new epoch invalidates the old confirmed tail and gates the old order
  // until the timeout or a fresh list update.
  fresh.setConnection({ epoch: 'E2', supported: true, online: true });
  assert.equal(fresh.isUnreadVisible(row, 1000), false);
  fresh.observeUnreadGates([row], 1000);
  assert.equal(fresh.isUnreadVisible(row, 1000 + TAIL_GATE_TIMEOUT_MS), true);

  // Dropping the socket after a tail hello returns to the offline legacy path.
  fresh.setConnection({ supported: false, online: false });
  assert.equal(fresh.isUnreadVisible(row, 1000), true);
});

test('ack current requires exact metaVersion and order; skipped ack releases the gate', () => {
  const runtime = connected();
  runtime.loadRecord({
    sessionId: 's1',
    schema: 8,
    currentEpoch: 'E1',
    metaVersion: 'm1',
    contentOrder: order(10),
    metadataComplete: true,
    updatedItemsComplete: true,
    summary: summary('s1'),
    items: [],
    savedAt: Date.now(),
    bytes: 0,
    usedAt: Date.now(),
  });
  const wrongOrder = runtime.applyAck({
    epoch: 'E1',
    entries: [
      {
        id: 's1',
        status: 'current',
        metaVersion: 'm1',
        contentOrder: order(11),
        stateOrder: order(12),
        releaseOrder: order(11),
      },
    ],
  });
  assert.deepEqual(wrongOrder.confirmed, []);
  assert.equal(runtime.isConfirmed('s1'), false);

  const exact = runtime.applyAck({
    epoch: 'E1',
    entries: [
      {
        id: 's1',
        status: 'current',
        metaVersion: 'm1',
        contentOrder: order(10),
        stateOrder: order(12),
        releaseOrder: order(10),
      },
    ],
  });
  assert.deepEqual(exact.confirmed, ['s1']);
  assert.equal(runtime.isConfirmed('s1'), true);

  const skipped = runtime.applyAck({
    epoch: 'E1',
    entries: [{ id: 's2', status: 'skipped', stateOrder: order(20), releaseOrder: order(20), reason: 'budget' }],
  });
  assert.deepEqual(skipped.skipped, ['s2']);
  assert.deepEqual(runtime.releaseOrderFor('s2'), order(20));
});

test('complete metadata response upgrades only the exact version', () => {
  const runtime = connected();
  runtime.acceptFrame(
    frame('s1', order(10), 'm1', {
      metadataComplete: false,
      metadataPartial: true,
      tail: { summary: summary('s1'), items: [], before: null, tasks: [{ id: 'old' } as never] },
    }),
  );
  assert.equal(runtime.acceptCompleteMetadata('s1', 'wrong', { turns: [] }), null);
  const upgraded = runtime.acceptCompleteMetadata('s1', 'm1', {
    turns: [{ id: 't1', startedAt: null, endedAt: null, source: 'span' }],
    branches: [],
  });
  assert.ok(upgraded);
  assert.equal(upgraded.metadataComplete, true);
  assert.equal(upgraded.turns?.length, 1);
  assert.equal(upgraded.tasks, undefined);
  // Complete is never downgraded by another complete merge.
  const again = runtime.acceptCompleteMetadata('s1', 'm1', { turns: [] });
  assert.equal(again?.turns?.length, 1);
});

test('mergeTailSummary keeps live/app-state fields and drops stale ones', () => {
  const current: SessionSummary = {
    ...summary('s1'),
    unreadAt: '2026-01-01T00:00:10.000Z',
    pinnedAt: '2026-01-01T00:00:11.000Z',
    running: true,
    permissionMode: 'plan',
    planBaseMode: 'default',
    bypassAvailable: true,
    preferredModel: 'claude-sonnet-5-5',
    effort: 'high',
    preferredEffort: 'low',
    heldBy: 'terminal',
    context: { usedTokens: 100, maxTokens: 200000, model: 'claude-sonnet-5-5', percentage: 0.1 },
  };
  const stale: SessionSummary = {
    ...summary('s1'),
    title: 'fresh title from tail',
    unreadAt: '2026-01-01T00:00:01.000Z',
    pinnedAt: undefined,
    running: false,
    permissionMode: 'bypassPermissions',
    planBaseMode: undefined,
    bypassAvailable: false,
    preferredModel: 'stale-model',
    effort: 'low',
    preferredEffort: 'high',
    heldBy: undefined,
    context: { usedTokens: 1, maxTokens: 200000, model: 'claude-sonnet-5-5', percentage: 0.01 },
    activity: { kind: 'thinking' } as never,
  };
  const merged = mergeTailSummary(stale, current)!;
  assert.equal(merged.title, 'fresh title from tail');
  assert.equal(merged.unreadAt, current.unreadAt);
  assert.equal(merged.pinnedAt, current.pinnedAt);
  assert.equal(merged.running, true);
  assert.equal(merged.activity, current.activity);
  assert.equal(merged.permissionMode, 'plan');
  assert.equal(merged.planBaseMode, 'default');
  assert.equal(merged.bypassAvailable, true);
  assert.equal(merged.preferredModel, 'claude-sonnet-5-5');
  assert.equal(merged.effort, 'high');
  assert.equal(merged.preferredEffort, 'low');
  assert.equal(merged.heldBy, 'terminal');
  assert.deepEqual(merged.context, current.context);
});

test('mergeTailSummary keeps compact-omitted details the list row leaves out', () => {
  const tailContext = { usedTokens: 1200, maxTokens: 200000, model: 'claude-sonnet-5-5', percentage: 0.006 };
  const tailGoal: GoalState = { condition: '所有测试通过', active: true };
  const tail: SessionSummary = {
    ...summary('s1'),
    title: 'tail title',
    lastTurnId: 't-tail',
    context: tailContext,
    goal: tailGoal,
    unreadAt: '2026-01-01T00:00:01.000Z',
  };
  // The compact sidebar list omits detail-only fields and never carries them.
  const compactRow: SessionSummary = { ...summary('s1'), title: 'row title' };
  assert.equal('context' in compactRow, false);
  assert.equal('goal' in compactRow, false);
  assert.equal('lastTurnId' in compactRow, false);

  const merged = mergeTailSummary(tail, compactRow)!;
  assert.equal(merged.title, 'tail title');
  assert.deepEqual(merged.context, tailContext);
  assert.deepEqual(merged.goal, tailGoal);
  assert.equal(merged.lastTurnId, 't-tail');
  // App-state fields still follow the row: absent there means cleared.
  assert.equal(merged.unreadAt, undefined);
});

test('mergeTailSummary lets the row override or clear compact-omitted details', () => {
  const rowContext = { usedTokens: 10, maxTokens: 200000, model: 'claude-sonnet-5-5', percentage: 0.00005 };
  const tail: SessionSummary = {
    ...summary('s1'),
    lastTurnId: 't-tail',
    context: { usedTokens: 999, maxTokens: 200000, model: 'claude-sonnet-5-5', percentage: 0.005 },
    goal: { condition: 'tail goal', active: true },
  };
  const overridden = mergeTailSummary(tail, {
    ...summary('s1'),
    lastTurnId: 't-row',
    context: rowContext,
    goal: { condition: 'row goal', active: false },
  })!;
  assert.equal(overridden.lastTurnId, 't-row');
  assert.deepEqual(overridden.context, rowContext);
  assert.deepEqual(overridden.goal, { condition: 'row goal', active: false });

  // An explicit null on the row is a known cleared value and wins over the tail.
  const cleared = mergeTailSummary(tail, { ...summary('s1'), context: null, goal: null })!;
  assert.equal(cleared.context, null);
  assert.equal(cleared.goal, null);
});

test('a server without the session_tail capability keeps the tail path inactive', () => {
  const runtime = new SessionTailRuntime();
  runtime.setConnection({ epoch: 'E1', supported: false, online: true });
  assert.equal(runtime.active, false);
  runtime.setConnection({ epoch: null, supported: true, online: true });
  assert.equal(runtime.active, false);
  runtime.setConnection({ epoch: 'E1', supported: true, online: true });
  assert.equal(runtime.active, true);
});

test('HTTP content confirms cached windows only after hello rules out tail or tail confirms', () => {
  const fresh = new SessionTailRuntime();
  assert.equal(fresh.confirmsHttpContent('s1'), false);
  fresh.setConnection({ epoch: null, supported: false, online: true });
  assert.equal(fresh.confirmsHttpContent('s1'), true);

  const runtime = connected();
  assert.equal(runtime.confirmsHttpContent('s1'), false);
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(runtime.confirmsHttpContent('s1'), true);
  runtime.setConnection({ supported: true, online: false });
  assert.equal(runtime.confirmsHttpContent('s1'), false);
});

test('HTTP content confirms a session that fell back from tail in this connection', () => {
  const runtime = connected();
  runtime.noteTailUnavailable('s1');
  assert.equal(runtime.confirmsHttpContent('s1'), true);
  assert.equal(runtime.confirmsHttpContent('s2'), false);

  // Reconnecting needs a fresh fallback signal.
  runtime.setConnection({ supported: true, online: false });
  runtime.setConnection({ supported: true, online: true });
  assert.equal(runtime.confirmsHttpContent('s1'), false);

  // A tail confirmation supersedes the fallback until a skip arrives again.
  runtime.noteTailUnavailable('s1');
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(runtime.confirmsHttpContent('s1'), true);
  runtime.acceptSkip({ sessionId: 's1', epoch: 'E1', reason: 'oversized', releaseOrder: order(11) });
  assert.equal(runtime.confirmsHttpContent('s1'), false);
  runtime.noteTailUnavailable('s1');
  assert.equal(runtime.confirmsHttpContent('s1'), true);

  // Forgetting a deleted session and switching epoch both clear the fallback.
  runtime.forget('s1');
  assert.equal(runtime.confirmsHttpContent('s1'), false);
  runtime.noteTailUnavailable('s2');
  runtime.setConnection({ epoch: 'E2', supported: true, online: true });
  assert.equal(runtime.confirmsHttpContent('s2'), false);
});

test('HTTP tail detail is accepted only with the current epoch version', () => {
  const runtime = connected();
  const detail: SessionDetail = {
    summary: summary('s1'),
    items: [{ id: 'u1', kind: 'user', text: 'hi', timestamp: null }],
    before: 'u1',
    metaVersion: 'm1',
    contentOrder: order(10),
    stateOrder: order(11),
    metadataComplete: true,
  };
  const missing = runtime.acceptDetail(detail, null);
  assert.equal(missing.accepted, false);
  assert.equal(missing.reason, 'missing-version');
  const wrongEpoch = runtime.acceptDetail({ ...detail, contentOrder: order(10, 1, 'E9') }, 'E1');
  assert.equal(wrongEpoch.accepted, false);
  assert.equal(wrongEpoch.reason, 'epoch');
  const accepted = runtime.acceptDetail(detail, 'E1');
  assert.ok(accepted.accepted);
  assert.equal(accepted.record?.metaVersion, 'm1');
  assert.equal(runtime.isConfirmed('s1'), true);
});

test('mergeTailWindow keeps older loaded rows and local notices', () => {
  const items = [
    { id: 'u0', kind: 'user', text: 'zero', timestamp: null } as Item,
    { id: 'u1', kind: 'user', text: 'one', timestamp: null } as Item,
    { id: 'n1', kind: 'notice', text: 'local', level: 'info', timestamp: null, local: true } as Item,
    { id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item,
  ];
  const current: SessionDetail = {
    summary: summary('s1'),
    items,
    hasMoreBefore: true,
    before: 'u0',
  };
  const incoming: SessionDetail = {
    summary: summary('s1'),
    items: [
      { id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item,
      { id: 'a2', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'reply' }] } as Item,
    ],
    turns: [{ id: 'u2' } as NonNullable<SessionDetail['turns']>[number]],
    hasMoreBefore: true,
    before: 'u2',
  };
  const merged = mergeTailWindow(current, incoming);
  assert.deepEqual(
    merged.items.map((item) => item.id),
    ['u0', 'u1', 'n1', 'u2', 'a2'],
  );
  assert.equal(merged.hasMoreBefore, true);
  assert.equal(merged.before, 'u0');
  const result = mergeTailWindowResult(current, incoming);
  assert.equal(result.kind, 'merged');
  assert.equal(result.prefixRows, 2);
});

test('mergeTailWindow never rewinds to an older tail version', () => {
  const current: SessionDetail = {
    summary: { ...summary('s1'), lastTurnId: 'u2' },
    items: [
      { id: 'u1', kind: 'user', text: 'zero', timestamp: null } as Item,
      { id: 'u2', kind: 'user', text: 'one', timestamp: null } as Item,
      { id: 'a1', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'old' }] } as Item,
      { id: 'a2', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'final' }] } as Item,
    ],
    turns: [{ id: 'u2', durationMs: 1080755 } as NonNullable<SessionDetail['turns']>[number]],
    hasMoreBefore: true,
    before: 'u1',
    metaVersion: 'm2',
    contentOrder: order(20),
  };
  const stale: SessionDetail = {
    summary: { ...summary('s1'), lastTurnId: 'u2' },
    items: [
      { id: 'u2', kind: 'user', text: 'one', timestamp: null } as Item,
      { id: 'a1', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'old' }] } as Item,
    ],
    turns: [{ id: 'u2' } as NonNullable<SessionDetail['turns']>[number]],
    hasMoreBefore: true,
    before: 'u2',
    metaVersion: 'm1',
    contentOrder: order(10),
  };
  // The stale record's anchor exists in the newer window, but its older
  // content order must not truncate the final reply or its turn duration.
  const rejected = mergeTailWindowResult(current, stale);
  assert.equal(rejected.kind, 'stale');
  assert.equal(rejected.detail, current);
  assert.deepEqual(
    rejected.detail.items.map((item) => item.id),
    ['u1', 'u2', 'a1', 'a2'],
  );
  assert.equal(rejected.detail.metaVersion, 'm2');
  assert.equal(rejected.detail.turns?.[0]?.durationMs, 1080755);

  // The same order with a different version is also not a newer window.
  const sameOrder = mergeTailWindowResult(current, { ...stale, contentOrder: order(20), metaVersion: 'mx' });
  assert.equal(sameOrder.kind, 'stale');
  assert.equal(sameOrder.detail, current);

  // A genuinely newer window still merges over the prefix.
  const newer = mergeTailWindowResult(current, {
    ...stale,
    items: [
      { id: 'u2', kind: 'user', text: 'one', timestamp: null } as Item,
      { id: 'a3', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'newer' }] } as Item,
    ],
    metaVersion: 'm3',
    contentOrder: order(30),
  });
  assert.equal(newer.kind, 'merged');
  assert.deepEqual(
    newer.detail.items.map((item) => item.id),
    ['u1', 'u2', 'a3'],
  );
  assert.equal(newer.detail.metaVersion, 'm3');
});

test('mergeTailWindow replaces the window when turns cannot prove the same branch', () => {
  const current: SessionDetail = {
    summary: { ...summary('s1'), lastTurnId: 'u1' },
    items: [
      { id: 'u0', kind: 'user', text: 'zero', timestamp: null } as Item,
      { id: 'u1', kind: 'user', text: 'one', timestamp: null } as Item,
      { id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item,
    ],
    hasMoreBefore: true,
    before: 'u0',
  };
  const baseIncoming: SessionDetail = {
    summary: summary('s1'),
    items: [
      { id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item,
      { id: 'a2', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'new' }] } as Item,
    ],
    hasMoreBefore: true,
    before: 'u2',
  };
  // A branch switch/rewind: the last base turn is no longer in the list.
  const branch = mergeTailWindowResult(current, {
    ...baseIncoming,
    turns: [{ id: 'u2' } as NonNullable<SessionDetail['turns']>[number]],
  });
  assert.equal(branch.kind, 'replaced');
  assert.deepEqual(
    branch.detail.items.map((item) => item.id),
    ['u2', 'a2'],
  );
  assert.equal(branch.detail.before, 'u2');

  // Partial metadata or missing turns cannot prove the branch, but an
  // anchorable `before` still connects the incoming window to the loaded prefix.
  const partial = mergeTailWindowResult(current, {
    ...baseIncoming,
    turns: [{ id: 'u1' } as NonNullable<SessionDetail['turns']>[number]],
    metadataPartial: true,
  });
  assert.equal(partial.kind, 'merged');
  assert.deepEqual(
    partial.detail.items.map((item) => item.id),
    ['u0', 'u1', 'u2', 'a2'],
  );
  const noTurns = mergeTailWindowResult(current, baseIncoming);
  assert.equal(noTurns.kind, 'merged');
  assert.deepEqual(
    noTurns.detail.items.map((item) => item.id),
    ['u0', 'u1', 'u2', 'a2'],
  );

  // An explicit reset always replaces, even with a matching turn list.
  const reset = mergeTailWindowResult(current, {
    ...baseIncoming,
    turns: [{ id: 'u1' } as NonNullable<SessionDetail['turns']>[number]],
    reset: true,
  });
  assert.equal(reset.kind, 'replaced');
  // A repeated tail carrying historyTruncated still keeps an anchorable prefix.
  const truncated = mergeTailWindowResult(current, {
    ...baseIncoming,
    turns: [{ id: 'u1' } as NonNullable<SessionDetail['turns']>[number]],
    historyTruncated: true,
  });
  assert.equal(truncated.kind, 'merged');
  assert.deepEqual(
    truncated.detail.items.map((item) => item.id),
    ['u0', 'u1', 'u2', 'a2'],
  );
  // Without an overlapping anchor the same update replaces the window instead
  // of showing a hole.
  const unanchored = mergeTailWindowResult(current, {
    ...baseIncoming,
    before: 'u-new',
    turns: [{ id: 'u1' } as NonNullable<SessionDetail['turns']>[number]],
    historyTruncated: true,
  });
  assert.equal(unanchored.kind, 'replaced');
});

test('tail replacement invalidates history only when the branch or reset is proven', () => {
  const current: SessionDetail = {
    summary: { ...summary('s1'), lastTurnId: 'u1' },
    items: [
      { id: 'u0', kind: 'user', text: 'zero', timestamp: null } as Item,
      { id: 'u1', kind: 'user', text: 'one', timestamp: null } as Item,
    ],
    hasMoreBefore: true,
    before: 'u0',
  };
  const incoming: SessionDetail = {
    summary: summary('s1'),
    items: [{ id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item],
    hasMoreBefore: true,
    before: 'u2',
  };
  const turn = (id: string) => ({ id }) as NonNullable<SessionDetail['turns']>[number];

  // Unverifiable prefix (partial metadata / missing turns) is not a history reset.
  assert.equal(
    tailReplacementInvalidatesHistory(current, { ...incoming, turns: [turn('u1')], metadataPartial: true }),
    false,
  );
  assert.equal(tailReplacementInvalidatesHistory(current, incoming), false);
  // A verifiable turn list that no longer contains the base last turn is a branch switch.
  assert.equal(tailReplacementInvalidatesHistory(current, { ...incoming, turns: [turn('u2')] }), true);
  assert.equal(tailReplacementInvalidatesHistory(current, { ...incoming, turns: [turn('u1')], reset: true }), true);
  assert.equal(
    tailReplacementInvalidatesHistory(current, { ...incoming, turns: [turn('u1')], historyTruncated: true }),
    true,
  );
  assert.equal(tailReplacementInvalidatesHistory({ ...current, historyTruncated: true }, incoming), true);
  assert.equal(tailReplacementInvalidatesHistory(null, incoming), false);
});

test('same-branch reload and full-detail replacements keep an in-flight restore alive', () => {
  const current: SessionDetail = {
    summary: { ...summary('s1'), lastTurnId: 'u2' },
    items: [{ id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item],
    hasMoreBefore: true,
    before: 'u2',
  };
  const turns = ['u1', 'u2'].map((id) => ({ id }) as NonNullable<SessionDetail['turns']>[number]);
  // A same-branch reload window and a full detail both carry the base's last
  // turn in their turn list: they cannot prove the anchor turn is gone.
  const reload: SessionDetail = {
    summary: summary('s1'),
    items: [{ id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item],
    hasMoreBefore: true,
    before: 'u2',
    turns,
  };
  const full: SessionDetail = {
    summary: summary('s1'),
    items: [
      { id: 'u1', kind: 'user', text: 'one', timestamp: null } as Item,
      { id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item,
    ],
    turns,
  };
  assert.equal(tailReplacementInvalidatesHistory(current, reload), false);
  assert.equal(tailReplacementInvalidatesHistory(current, full), false);
  assert.equal(tailReplacementInvalidatesHistory(current, { ...reload, metadataPartial: true }), false);
  assert.equal(tailReplacementInvalidatesHistory(current, { ...reload, turns: undefined }), false);
  // A reset, truncation, or a turn list without the base's last turn proves
  // history moved to another branch and must still clear the restore.
  assert.equal(tailReplacementInvalidatesHistory(current, { ...reload, reset: true }), true);
  assert.equal(tailReplacementInvalidatesHistory(current, { ...reload, historyTruncated: true }), true);
  assert.equal(
    tailReplacementInvalidatesHistory(current, {
      ...reload,
      turns: [{ id: 'u3' } as NonNullable<SessionDetail['turns']>[number]],
    }),
    true,
  );
  assert.equal(tailReplacementInvalidatesHistory(current, { ...full, turns: [{ id: 'u3' } as never] }), true);
});

test('tail merge base prefers the materialized transcript, then memory, never another session', () => {
  const transcript = { ...summary('s1'), lastTurnId: 'u1' };
  const current: SessionDetail = {
    summary: transcript,
    items: [{ id: 'u1', kind: 'user', text: 'one', timestamp: null } as Item],
    before: 'u1',
    hasMoreBefore: true,
  };
  const remembered: SessionDetail = {
    summary: summary('s1'),
    items: [{ id: 'u0', kind: 'user', text: 'zero', timestamp: null } as Item],
    before: 'u0',
    hasMoreBefore: true,
  };
  const other: SessionDetail = {
    summary: summary('s2'),
    items: [{ id: 's2u0', kind: 'user', text: 'other', timestamp: null } as Item],
  };
  assert.equal(selectTailMergeBase('s1', current, remembered), current);
  assert.equal(selectTailMergeBase('s1', null, remembered), remembered);
  assert.equal(selectTailMergeBase('s1', other, remembered), remembered);
  assert.equal(selectTailMergeBase('s1', other, null), null);

  // Merging into memory keeps the loaded older prefix and its cursor.
  const incoming: SessionDetail = {
    summary: summary('s1'),
    items: [
      { id: 'u1', kind: 'user', text: 'one', timestamp: null } as Item,
      { id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item,
    ],
    turns: [{ id: 'u1' } as NonNullable<SessionDetail['turns']>[number]],
    before: 'u1',
    hasMoreBefore: true,
  };
  const merge = mergeTailWindowResult(selectTailMergeBase('s1', null, current), incoming);
  assert.equal(merge.kind, 'merged');
  assert.deepEqual(
    merge.detail.items.map((item) => item.id),
    ['u1', 'u2'],
  );
  assert.equal(merge.detail.before, 'u1');
});

test('mergeTailWindow uses the last user row when summary.lastTurnId is absent', () => {
  const current: SessionDetail = {
    summary: summary('s1'),
    items: [
      { id: 'u0', kind: 'user', text: 'zero', timestamp: null } as Item,
      { id: 'u1', kind: 'user', text: 'one', timestamp: null } as Item,
    ],
    hasMoreBefore: true,
    before: 'u0',
  };
  const incoming: SessionDetail = {
    summary: summary('s1'),
    items: [
      { id: 'u1', kind: 'user', text: 'one', timestamp: null } as Item,
      { id: 'u2', kind: 'user', text: 'two', timestamp: null } as Item,
    ],
    turns: [{ id: 'u1' } as NonNullable<SessionDetail['turns']>[number]],
    hasMoreBefore: true,
    before: 'u1',
  };
  assert.equal(mergeTailWindowResult(current, incoming).kind, 'merged');
});

test('a newer versioned HTTP detail observed on the tail runtime rejects stale tail frames', () => {
  const runtime = connected();
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(runtime.observeDetailVersion('s1', 'm2', order(20)), true);
  // Old frame arriving after the newer HTTP detail must not roll content back.
  const stale = runtime.acceptFrame(frame('s1', order(15), 'm1'));
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'order');
  // A frame from a different version at the same order is also stale.
  const sameOrder = runtime.acceptFrame(frame('s1', order(20), 'm3'));
  assert.equal(sameOrder.accepted, false);
  // The matching version still confirms and replaces the old window.
  const current = runtime.acceptFrame(frame('s1', order(20), 'm2'));
  assert.equal(current.accepted, true);
  assert.equal(runtime.getRecord('s1')?.metaVersion, 'm2');
});

test('a new clock epoch clears the observed version floor', () => {
  const runtime = connected();
  assert.equal(runtime.observeDetailVersion('s1', 'm1', order(20)), true);
  runtime.setConnection({ epoch: 'E2', supported: true, online: true });
  assert.equal(runtime.observeDetailVersion('s1', 'm1', order(10, 1, 'E2')), true);
  const accepted = runtime.acceptFrame(frame('s1', order(11, 1, 'E2'), 'm1'));
  assert.equal(accepted.accepted, true);
});

test('client_state capabilities are limited to what the connected server advertised', () => {
  // An older server whitelists only resync/frame_chunks; declaring session_tail
  // makes it drop the whole client_state frame (visibility, viewing session).
  assert.deepEqual(negotiatedClientCapabilities(['resync', 'frame_chunks']), ['resync', 'frame_chunks']);
  assert.deepEqual(negotiatedClientCapabilities(['resync', 'frame_chunks', 'session_tail']), [
    'resync',
    'frame_chunks',
    'session_tail',
  ]);
  assert.deepEqual(negotiatedClientCapabilities(['session_tail', 'unknown']), ['session_tail']);
  // A new capability follows the same rule: hello must advertise it first, so
  // a pre-hello or offline report to an older server carries only the baseline.
  assert.deepEqual(BASE_CLIENT_CAPABILITIES, ['resync', 'frame_chunks']);
  assert.deepEqual(negotiatedClientCapabilities(['resync', 'frame_chunks', 'view_subscription']), [
    'resync',
    'frame_chunks',
    'view_subscription',
  ]);
  assert.deepEqual(negotiatedClientCapabilities(undefined), []);
});

function stateMessage(
  id: string,
  opts: Partial<{
    epoch: string;
    metaVersion: string;
    contentOrder: ContentOrder;
    stateOrder: ContentOrder;
    summary: SessionSummary;
    tasks: BackgroundTaskInfo[];
    tasksComplete: boolean;
    tasksStale: boolean;
  }> = {},
) {
  const epoch = opts.epoch ?? 'E1';
  return {
    type: 'session_tail_state' as const,
    sessionId: id,
    epoch,
    metaVersion: opts.metaVersion ?? 'm1',
    contentOrder: opts.contentOrder ?? order(10, 1, epoch),
    stateOrder: opts.stateOrder ?? order(11, 1, epoch),
    summary: opts.summary ?? summary(id),
    tasksComplete: opts.tasksComplete ?? true,
    ...(opts.tasks !== undefined ? { tasks: opts.tasks } : {}),
    ...(opts.tasksStale ? { tasksStale: true } : {}),
  };
}

test('acceptState validates epoch, order, summary and task shape', () => {
  const runtime = connected();
  assert.equal(runtime.acceptState({ ...stateMessage('s1'), epoch: 'E9' }), false);
  assert.equal(runtime.acceptState({ ...stateMessage('s1'), contentOrder: order(1, 1, 'E9') }), false);
  assert.equal(runtime.acceptState({ ...stateMessage('s1'), stateOrder: { epoch: 'E9', ms: 1, seq: 1 } }), false);
  assert.equal(
    runtime.acceptState({ ...stateMessage('s1'), stateOrder: { epoch: 'E1', ms: Number.NaN, seq: 1 } }),
    false,
  );
  assert.equal(runtime.acceptState({ ...stateMessage('s1'), metaVersion: '' }), false);
  assert.equal(runtime.acceptState({ ...stateMessage('s1'), summary: null as never }), false);
  assert.equal(runtime.acceptState({ ...stateMessage('s1'), tasksComplete: 'yes' as never }), false);
  assert.equal(runtime.acceptState({ ...stateMessage('s1'), tasks: 'bad' as never }), false);
  assert.equal(runtime.getObservation('s1'), null);
  assert.equal(runtime.acceptState(stateMessage('s1')), true);
  assert.equal(runtime.getObservation('s1')?.tasksComplete, true);
});

test('observations advance within an epoch, allow equal stateOrder only for newer static versions and reject older or incomparable orders', () => {
  const runtime = connected();
  assert.equal(
    runtime.acceptState(stateMessage('s1', { stateOrder: order(20), metaVersion: 'm2', contentOrder: order(10) })),
    true,
  );
  // Older stateOrder is ignored even with a newer static version.
  assert.equal(
    runtime.acceptState(stateMessage('s1', { stateOrder: order(19), metaVersion: 'm3', contentOrder: order(30) })),
    false,
  );
  assert.equal(runtime.getObservation('s1')?.metaVersion, 'm2');
  // Newer stateOrder replaces across static versions.
  assert.equal(
    runtime.acceptState(stateMessage('s1', { stateOrder: order(21), metaVersion: 'm1', contentOrder: order(5) })),
    true,
  );
  assert.equal(runtime.getObservation('s1')?.metaVersion, 'm1');
  // Equal stateOrder only replaces when static content strictly advances.
  assert.equal(
    runtime.acceptState(stateMessage('s1', { stateOrder: order(21), metaVersion: 'm1', contentOrder: order(5) })),
    false,
  );
  assert.equal(
    runtime.acceptState(stateMessage('s1', { stateOrder: order(21), metaVersion: 'm1', contentOrder: order(6) })),
    true,
  );
  assert.equal(runtime.getObservation('s1')?.contentOrder?.ms, 6);
  // Incomparable epoch orders never replace or create.
  assert.equal(runtime.acceptState(stateMessage('s2', { stateOrder: { epoch: 'other', ms: 1, seq: 1 } })), false);
  assert.equal(runtime.getObservation('s2'), null);
});

test('observations clear on offline, epoch changes and reset', () => {
  const runtime = connected();
  runtime.acceptState(stateMessage('s1'));
  assert.ok(runtime.getObservation('s1'));
  runtime.setConnection({ supported: true, online: false });
  assert.equal(runtime.getObservation('s1'), null);
  runtime.setConnection({ epoch: 'E1', supported: true, online: true });
  runtime.acceptState(stateMessage('s1'));
  runtime.setConnection({ epoch: 'E2', supported: true, online: true });
  assert.equal(runtime.getObservation('s1'), null);
  runtime.acceptState(
    stateMessage('s1', { epoch: 'E2', contentOrder: order(1, 1, 'E2'), stateOrder: order(2, 1, 'E2') }),
  );
  runtime.reset();
  assert.equal(runtime.getObservation('s1'), null);
});

test('current ack and legacy responses never create observations', () => {
  const runtime = connected();
  runtime.acceptFrame(frame('s1', order(10), 'm1'));
  const ack = runtime.applyAck({
    epoch: 'E1',
    entries: [
      {
        id: 's1',
        status: 'current',
        releaseOrder: order(12),
        stateOrder: order(12),
        metaVersion: 'm1',
        contentOrder: order(10),
      },
    ],
  });
  assert.deepEqual(ack.confirmed, ['s1']);
  assert.equal(runtime.getObservation('s1'), null);
  // A versionless legacy detail and one without stateOrder are ignored.
  assert.equal(
    runtime.observeDetailResponse({ summary: summary('s1'), metaVersion: 'm1', contentOrder: order(10) }),
    false,
  );
  assert.equal(runtime.observeDetailResponse({ summary: summary('s1'), items: [] }), false);
  assert.equal(runtime.getObservation('s1'), null);
});

test('observeDetailResponse keeps delta tasks when omitted and respects stateOrder CAS', () => {
  const runtime = connected();
  const tasks: BackgroundTaskInfo[] = [
    { taskId: 't1', taskType: 'local_bash', description: 'work', status: 'running' },
  ];
  assert.equal(
    runtime.observeDetailResponse({
      summary: summary('s1'),
      metaVersion: 'm1',
      contentOrder: order(10),
      stateOrder: order(20),
      tasks: tasks as never,
      tasksComplete: true,
    }),
    true,
  );
  // A delta without tasks keeps the previous task view instead of clearing it.
  assert.equal(
    runtime.observeDetailResponse({
      summary: summary('s1'),
      after: 'a1',
      metaVersion: 'm1',
      contentOrder: order(10),
      stateOrder: order(21),
      epoch: 'E1',
    } as never),
    true,
  );
  assert.equal(runtime.getObservation('s1')?.tasks?.length, 1);
  assert.equal(runtime.getObservation('s1')?.tasksComplete, true);
  // A delta with tasks applies its own completeness flag.
  assert.equal(
    runtime.observeDetailResponse({
      summary: summary('s1'),
      after: 'a1',
      metaVersion: 'm1',
      contentOrder: order(10),
      stateOrder: order(22),
      tasks: [],
      tasksComplete: false,
    } as never),
    true,
  );
  assert.deepEqual(runtime.getObservation('s1')?.tasks, []);
  assert.equal(runtime.getObservation('s1')?.tasksComplete, false);
  // Older stateOrder response is rejected and leaves the observation intact.
  assert.equal(
    runtime.observeDetailResponse({
      summary: summary('s1'),
      metaVersion: 'm2',
      contentOrder: order(30),
      stateOrder: order(18),
      tasks: [tasks[0]],
      tasksComplete: true,
    }),
    false,
  );
  assert.equal(runtime.getObservation('s1')?.stateOrder.ms, 22);
});

test('acceptDetail rejects with no side effects and distinguishes every reason', () => {
  const runtime = connected();
  const base: SessionDetail = {
    summary: summary('s1'),
    items: [{ id: 'u1', kind: 'user', text: 'hi', timestamp: null }],
    metaVersion: 'm1',
    contentOrder: order(10),
    stateOrder: order(11),
    metadataComplete: false,
    metadataPartial: true,
  };
  // Missing version: no record created.
  const missing = runtime.acceptDetail({ summary: summary('s1'), items: [] }, 'E1');
  assert.deepEqual(missing, { accepted: false, reason: 'missing-version', record: null });
  // Wrong epoch: no side effects even when a record exists.
  const wrongEpoch = runtime.acceptDetail({ ...base, contentOrder: order(10, 1, 'E2') }, 'E1');
  assert.equal(wrongEpoch.accepted, false);
  assert.equal(wrongEpoch.reason, 'epoch');
  assert.equal(runtime.getRecord('s1'), null);
  // Initial partial is accepted, then complete upgrades it.
  const partial = runtime.acceptDetail(base, 'E1');
  assert.equal(partial.accepted, true);
  assert.equal(partial.reason, 'ok');
  assert.equal(partial.record?.metadataComplete, false);
  const complete = runtime.acceptDetail({ ...base, metadataComplete: true, metadataPartial: undefined }, 'E1');
  assert.equal(complete.accepted, true);
  assert.equal(complete.record?.metadataComplete, true);
  const completeRecord = runtime.getRecord('s1');
  // Same-version partial (or omitted count) is rejected with zero side effects.
  const rejectedPartial = runtime.acceptDetail(
    {
      ...base,
      metadataComplete: true,
      metadataPartial: true,
      items: [{ id: 'late', kind: 'user', text: 'late', timestamp: null }],
    },
    'E1',
  );
  assert.equal(rejectedPartial.accepted, false);
  assert.equal(rejectedPartial.reason, 'partial');
  assert.equal(rejectedPartial.record, completeRecord);
  assert.equal(runtime.getRecord('s1'), completeRecord);
  const rejectedOmitted = runtime.acceptDetail(
    { ...base, metadataComplete: true, metadataOmitted: { turns: 2 } },
    'E1',
  );
  assert.equal(rejectedOmitted.accepted, false);
  assert.equal(rejectedOmitted.reason, 'partial');
  assert.equal(runtime.getRecord('s1')?.items[0]?.id, 'u1');
  // Older order is rejected and does not replace or confirm.
  const orderReject = runtime.acceptDetail({ ...base, metaVersion: 'm2', contentOrder: order(9) }, 'E1');
  assert.equal(orderReject.accepted, false);
  assert.equal(orderReject.reason, 'order');
  assert.equal(runtime.getRecord('s1'), completeRecord);
});

test('a same-branch tail gap is classified for automatic delta repair', () => {
  const current: SessionDetail = {
    summary: { ...summary('s1'), lastTurnId: 'u1' },
    items: [{ id: 'u1', kind: 'user', text: 'one', timestamp: null }],
  };
  const incoming: SessionDetail = {
    summary: summary('s1'),
    items: [{ id: 'u9', kind: 'user', text: 'nine', timestamp: null }],
    before: 'u9',
    turns: [{ id: 'u1' } as NonNullable<SessionDetail['turns']>[number]],
  };
  const merge = mergeTailWindowResult(current, incoming);
  assert.equal(merge.kind, 'replaced');
  assert.equal(tailGapReason(current, incoming, merge), 'anchor-missing');
  assert.equal(tailGapReason(null, incoming, merge), null);
  assert.equal(tailGapReason(current, { ...incoming, metadataPartial: true }, merge), 'metadata-partial');
  assert.equal(tailGapReason(current, { ...incoming, turns: undefined }, merge), 'turns-missing');
  // Proven resets, branch switches and history truncations replace directly.
  assert.equal(tailGapReason(current, { ...incoming, reset: true }, merge), null);
  assert.equal(tailGapReason(current, { ...incoming, historyTruncated: true }, merge), null);
  assert.equal(
    tailGapReason(
      current,
      { ...incoming, turns: [{ id: 'other' } as NonNullable<SessionDetail['turns']>[number]] },
      merge,
    ),
    null,
  );
  assert.equal(tailGapReason({ ...current, historyTruncated: true }, incoming, merge), null);
  // Once the delta bridge brings the anchor into the loaded window, the same
  // tail merges instead of remaining a gap.
  const bridged: SessionDetail = {
    ...current,
    items: [
      ...current.items,
      { id: 'u9', kind: 'user', text: 'nine', timestamp: null },
      { id: 'a9', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'reply' }] },
    ],
  };
  const merged = mergeTailWindowResult(bridged, incoming);
  assert.equal(merged.kind, 'merged');
  assert.equal(tailGapReason(bridged, incoming, merged), null);
});

test('confirmations are bound to connection generation and invalidate on content advance', () => {
  const runtime = new SessionTailRuntime();
  runtime.setConnection({ epoch: 'E1', supported: true, online: true, connGen: 1 });
  const accepted = runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(accepted.accepted, true);
  assert.equal(runtime.isConfirmed('s1'), true);

  // A new hello generation on the same epoch drops old-generation confirmations.
  runtime.setConnection({ epoch: 'E1', supported: true, online: true, connGen: 2 });
  assert.equal(runtime.isConfirmed('s1'), false);
  const replay = runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(replay.accepted, true);
  assert.equal(runtime.isConfirmed('s1'), true);

  // A same-generation content advance invalidates the old confirmation.
  runtime.invalidateConfirmation('s1');
  assert.equal(runtime.isConfirmed('s1'), false);
  const advanced = runtime.acceptFrame(frame('s1', order(20), 'm2'));
  assert.equal(advanced.accepted, true);
  assert.equal(runtime.isConfirmed('s1'), true);
  // A stale version is rejected and cannot confirm the newer record.
  const stale = runtime.acceptFrame(frame('s1', order(10), 'm1'));
  assert.equal(stale.accepted, false);
  assert.equal(runtime.isConfirmed('s1'), true);
});
