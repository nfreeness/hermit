import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContentOrder, GoalState, Item, SessionDetail, SessionSummary } from '@hermit/protocol';
import {
  BASE_CLIENT_CAPABILITIES,
  SessionTailRuntime,
  TAIL_GATE_TIMEOUT_MS,
  mergeTailSummary,
  negotiatedClientCapabilities,
  type TailFrameMessage,
} from '../../web/src/state/sessionTail.ts';
import { mergeTailWindow } from '../../web/src/state/transcriptPage.ts';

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

test('ack current requires exact metaVersion and order; skipped ack releases the gate', () => {
  const runtime = connected();
  runtime.loadRecord({
    sessionId: 's1',
    schema: 7,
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
  assert.equal(runtime.acceptDetail(detail, null), null);
  assert.equal(runtime.acceptDetail({ ...detail, contentOrder: order(10, 1, 'E9') }, 'E1'), null);
  const record = runtime.acceptDetail(detail, 'E1');
  assert.ok(record);
  assert.equal(record.metaVersion, 'm1');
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
  assert.deepEqual(negotiatedClientCapabilities(undefined), []);
  assert.deepEqual(BASE_CLIENT_CAPABILITIES, ['resync', 'frame_chunks']);
});
