import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import type { Item, ProjectInfo, ServerMsg, SessionDetail, SessionSummary } from '@hermit/protocol';
import { SelectorCache, resetStoreStats, sameValue, type StoreStats } from '../../web/src/state/clientStore.ts';
import { createClientStores, clientStoreStats } from '../../web/src/state/clientStores.ts';
import { RunsStore } from '../../web/src/state/runsStore.ts';
import { SessionListStore } from '../../web/src/state/sessionStore.ts';
import {
  applyServerDeltaList,
  resolveServerDelta,
  type ActivityOverrides,
  type LocalOverlay,
} from '../../web/src/state/sessionListSync.ts';
import { TranscriptStore } from '../../web/src/state/transcriptStore.ts';
import { applyUpdatedItems, mergeDeltaItems, trimTailWindow } from '../../web/src/state/transcriptPage.ts';
import { emptyRuns, runsReducer, type RunsAction, type RunsState, type RunView } from '../../web/src/state/runs.ts';

const ROWS = 10_000;

function summary(index: number, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: `s-${String(index).padStart(5, '0')}`,
    projectId: 'p',
    projectPath: '/repo',
    title: `session ${index}`,
    createdAt: null,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
    ...extra,
  };
}

function item(index: number, text = `line ${index}`): Item {
  return { id: `i-${String(index).padStart(5, '0')}`, kind: 'user', text, timestamp: null };
}

function assistant(index: number, text = `line ${index}`): Extract<Item, { kind: 'assistant' }> {
  return {
    id: `i-${String(index).padStart(5, '0')}`,
    kind: 'assistant',
    timestamp: null,
    blocks: [{ kind: 'text', text }],
  };
}

function reset(stats: StoreStats | null | undefined): void {
  resetStoreStats(stats);
}

function last<T>(values: readonly T[]): T {
  assert.ok(values.length > 0, 'expected at least one observation');
  return values[values.length - 1] as T;
}

function msg(type: string, fields: Record<string, unknown> = {}): ServerMsg {
  return { type, ...fields } as unknown as ServerMsg;
}

function project(path: string): ProjectInfo {
  return {
    path,
    name: path,
    sessionCount: 0,
    lastActiveAt: null,
    exists: true,
    missingPaths: [],
  } as unknown as ProjectInfo;
}

// ---------------------------------------------------------------- session store

test('session store: 10k rows, one local update copies one entity and zero order arrays', () => {
  const store = new SessionListStore({ stats: true });
  const rows = Array.from({ length: ROWS }, (_, index) => summary(index));
  store.replaceAll(rows);
  assert.equal(store.getListSnapshot().length, ROWS);
  reset(store.stats);

  const orderBefore = store.getOrderIds();
  const untouchedBefore = store.get('s-00001');
  let changedCalls = 0;
  let otherCalls = 0;
  let orderCalls = 0;
  let listCalls = 0;
  const offA = store.subscribeSession('s-05000', () => {
    changedCalls += 1;
  });
  const offB = store.subscribeSession('s-00001', () => {
    otherCalls += 1;
  });
  const offOrder = store.subscribeOrder(() => {
    orderCalls += 1;
  });
  const offList = store.subscribeList(() => {
    listCalls += 1;
  });

  const updated = { ...rows[5000], title: 'changed' };
  assert.equal(store.updateLocal(updated), true);

  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(store.stats?.fullScans, 0);
  assert.equal(changedCalls, 1);
  assert.equal(otherCalls, 0);
  assert.equal(orderCalls, 0);
  assert.equal(listCalls, 1);
  assert.equal(store.getOrderIds(), orderBefore, 'order snapshot keeps its reference');
  assert.equal(store.get('s-00001'), untouchedBefore, 'untouched entity keeps its reference');
  assert.equal(store.get('s-05000')?.title, 'changed');
  assert.equal(Object.isFrozen(store.get('s-05000')), true, 'published entity is immutable');
  assert.equal(store.updateLocal({ ...rows[5000], title: 'changed' }), false, 'equal update publishes nothing');
  assert.equal(store.stats?.entityCopies, 1);

  // Selector: cached by entity version, one visit per miss, no re-eval on
  // unrelated rows.
  reset(store.stats);
  assert.equal(store.selectSession('s-00001'), untouchedBefore);
  assert.equal(store.selectSession('s-00001'), untouchedBefore);
  assert.equal(store.stats?.selectorEvaluations, 1);
  assert.equal(store.stats?.selectorVisits, 1);
  store.updateLocal({ ...rows[5000], title: 'changed again' });
  assert.equal(store.selectSession('s-00001'), untouchedBefore);
  assert.equal(store.stats?.selectorEvaluations, 1);
  store.updateLocal({ ...rows[1], title: 'row one changed' });
  assert.equal(store.selectSession('s-00001')?.title, 'row one changed');
  assert.equal(store.stats?.selectorEvaluations, 2);
  assert.equal(store.stats?.selectorVisits, 2);

  offA();
  offB();
  offOrder();
  offList();
  store.dispose();
});

test('session store: incremental server delta keeps entity refs, O(1) in place and scans only on order change', () => {
  const store = new SessionListStore({ stats: true });
  const rows = Array.from({ length: ROWS }, (_, index) => summary(index)).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  store.replaceAll(rows);
  reset(store.stats);

  const unchangedRefs = new Map(rows.slice(0, 100).map((row) => [row.id, store.get(row.id)]));
  const orderBefore = store.getOrderIds();

  // Empty delta: no entity, no order copy, no scan.
  const empty = resolveServerDelta({ sessions: [], removed: [], overlays: new Map(), requestEpoch: 1 });
  store.applyDelta(empty);
  assert.equal(store.stats?.entityCopies, 0);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(store.stats?.fullScans, 0);
  assert.equal(store.getOrderIds(), orderBefore);

  // One row changes without moving (same sort key): entity copy only, O(1)
  // — no order copy and no full scan.
  const inPlace = { ...(store.get('s-00010') as SessionSummary), title: 'renamed' };
  const inPlacePlan = resolveServerDelta({
    sessions: [inPlace],
    removed: [],
    overlays: new Map(),
    requestEpoch: 1,
  });
  store.applyDelta(inPlacePlan);
  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(store.stats?.fullScans, 0);
  assert.equal(store.getOrderIds(), orderBefore, 'in-place update keeps the order snapshot');
  assert.equal(store.get('s-00010')?.title, 'renamed');
  for (const [id, ref] of unchangedRefs) {
    if (id === 's-00010') continue;
    assert.equal(store.get(id), ref, 'untouched rows keep their references');
  }

  // One row changes its sort key (newer updatedAt): one new entity, one O(N)
  // order rebuild (stable sort); the other 9,999 rows keep their references.
  reset(store.stats);
  const changed = summary(5000, { updatedAt: '2027-01-01T00:00:00.000Z', title: 'newest' });
  const changedPlan = resolveServerDelta({
    sessions: [changed],
    removed: [],
    overlays: new Map(),
    requestEpoch: 1,
  });
  store.applyDelta(changedPlan);
  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.orderCopies, 1);
  assert.equal(store.stats?.fullScans, 1, 'order rebuild is an explicit O(N) scan');
  assert.notEqual(store.getOrderIds(), orderBefore);
  assert.equal(store.getOrderIds()[0], 's-05000');
  for (const [id, ref] of unchangedRefs) {
    if (id === 's-05000') continue;
    assert.equal(store.get(id), ref);
  }

  // Full refresh (cache paint / full GET) is structural and counted honestly.
  reset(store.stats);
  const snapshot = store.getListSnapshot();
  reset(store.stats);
  const refresh = store.replaceAll(snapshot);
  assert.deepEqual(refresh, { changedIds: [], orderChanged: false });
  assert.equal(store.stats?.fullScans, 1, 'replaceAll counts its full-table scan');
  assert.equal(store.stats?.entityCopies, 0);
  assert.equal(store.stats?.orderCopies, 0);
  store.dispose();
});

test('session store: incremental delta matches applyServerDeltaList on 10k rows and measures O(1)', () => {
  const store = new SessionListStore({ stats: true });
  const rows = Array.from({ length: ROWS }, (_, index) => summary(index)).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  store.replaceAll(rows);
  reset(store.stats);

  // Production delta path: resolveServerDelta + store.applyDelta, no full array
  // materialization, no full table deep compare.
  const target = rows.find((row) => row.id === 's-05000') as SessionSummary;
  const iterations = 40;
  const deltaStart = process.hrtime.bigint();
  for (let i = 0; i < iterations; i += 1) {
    const plan = resolveServerDelta({
      sessions: [{ ...target, title: `renamed ${i}` }],
      removed: [],
      overlays: new Map(),
      requestEpoch: 1,
    });
    store.applyDelta(plan);
  }
  const deltaAvgMs = Number(process.hrtime.bigint() - deltaStart) / 1e6 / iterations;
  assert.equal(store.stats?.entityCopies, iterations);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(store.stats?.fullScans, 0);
  assert.equal(store.get('s-05000')?.title, `renamed ${iterations - 1}`);

  // Full refresh for comparison (structural O(N) scan + per-row deep compare).
  const snapshot = store.getListSnapshot();
  reset(store.stats);
  const refreshStart = process.hrtime.bigint();
  for (let i = 0; i < 10; i += 1) store.replaceAll(snapshot);
  const refreshAvgMs = Number(process.hrtime.bigint() - refreshStart) / 1e6 / 10;
  assert.equal(store.stats?.fullScans, 10);
  console.log(
    `[perf] 10k session delta in-place ${deltaAvgMs.toFixed(4)} ms/op, full refresh ${refreshAvgMs.toFixed(4)} ms/op`,
  );
  assert.ok(
    deltaAvgMs < refreshAvgMs,
    `in-place delta (${deltaAvgMs} ms) should beat full refresh (${refreshAvgMs} ms)`,
  );
  store.dispose();
});

test('session store: incremental server delta is equivalent to applyServerDeltaList for overlays, removal, sorting and activity', () => {
  const store = new SessionListStore({ stats: true });
  const row = (index: number, updatedAt: string, extra: Partial<SessionSummary> = {}) =>
    summary(index, { updatedAt, ...extra });
  const baseRows = [summary(1), summary(2), summary(3), summary(4)].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  store.replaceAll(baseRows);
  let reference = baseRows.slice();

  const applyReference = (args: {
    sessions: SessionSummary[];
    removed: string[];
    overlays: Map<string, LocalOverlay>;
    requestEpoch: number;
    activityOverrides?: ActivityOverrides;
  }) => {
    const merged = applyServerDeltaList({ current: reference, ...args });
    reference = merged.sessions;
    return merged;
  };
  const applyBoth = (
    args: {
      sessions: SessionSummary[];
      removed: string[];
      requestEpoch: number;
      activityOverrides?: ActivityOverrides;
    },
    overlayMutations: (overlays: Map<string, LocalOverlay>) => void = () => {},
  ) => {
    const storeOverlays = new Map(store.overlays);
    overlayMutations(storeOverlays);
    store.overlays = storeOverlays;
    const plan = resolveServerDelta({ ...args, overlays: storeOverlays });
    store.overlays = plan.overlays;
    store.applyDelta(plan);
    const merged = applyReference({ ...args, overlays: storeOverlays });
    assert.deepEqual(store.getListSnapshot(), merged.sessions);
    assert.deepEqual(
      store.getOrderIds(),
      merged.sessions.map((r) => r.id),
    );
    assert.deepEqual([...store.overlays.entries()], [...merged.overlays.entries()]);
  };

  // Newer local patch wins over an older delta; older overlay is confirmed and dropped.
  applyBoth(
    { sessions: [row(2, '2026-03-01T00:00:00.000Z', { title: 'server' })], removed: [], requestEpoch: 2 },
    (overlays) => {
      overlays.set('s-00002', { kind: 'patch', epoch: 5, patch: { title: 'local newer' } });
      overlays.set('s-00003', { kind: 'patch', epoch: 1, patch: { title: 'local older' } });
    },
  );

  // Newer local remove keeps the row gone even if the server still reports it.
  applyBoth({ sessions: [row(3, '2026-03-02T00:00:00.000Z')], removed: [], requestEpoch: 1 }, (overlays) => {
    overlays.set('s-00003', { kind: 'remove', epoch: 4 });
  });

  // Server removal deletes a row and prunes its old overlay.
  applyBoth({ sessions: [], removed: ['s-00004'], requestEpoch: 2 }, (overlays) => {
    overlays.set('s-00004', { kind: 'patch', epoch: 1, patch: { title: 'old' } });
  });

  // A local replace changed a sort key without moving the row; the next delta
  // (even empty) restores the sidebar order just like applyServerDeltaList.
  const movedLocal = { ...(store.get('s-00002') as SessionSummary), updatedAt: '2026-02-01T00:00:00.000Z' };
  store.patchLocal('s-00002', { updatedAt: '2026-02-01T00:00:00.000Z' });
  reference = reference.map((r) => (r.id === 's-00002' ? movedLocal : r));
  applyBoth({ sessions: [], removed: [], requestEpoch: 2 });

  // New row, sort-key change and activity override from a post-request frame.
  const freshActivity = { kind: 'thinking', text: 'fresh' } as const;
  const staleActivity = { kind: 'thinking', text: 'stale' } as const;
  store.applyServerActivity('s-00001', freshActivity);
  reference = reference.map((r) => (r.id === 's-00001' ? { ...r, activity: freshActivity } : r));
  const clock = store.activityClock;
  const activityOverrides = store.activityOverridesSince(clock - 1);
  applyBoth({
    sessions: [
      row(1, '2026-03-03T00:00:00.000Z', { title: 'moved', activity: staleActivity }),
      row(5, '2026-04-01T00:00:00.000Z', { title: 'brand new' }),
    ],
    removed: [],
    requestEpoch: 2,
    activityOverrides,
  });
  assert.equal(store.get('s-00001')?.activity?.kind, 'thinking');
  assert.equal((store.get('s-00001')?.activity as { text?: string } | undefined)?.text, 'fresh');
  assert.equal(store.getOrderIds()[0], 's-00005');
  store.dispose();
});

test('session store: overlays, activity clock, projects and removal keep list sync semantics', () => {
  const store = new SessionListStore({ stats: true });
  store.replaceAll([summary(1), summary(2)]);
  store.setProjects([project('/a')]);
  assert.deepEqual(store.getProjects(), [project('/a')]);

  const epoch = store.beginLocalEpoch();
  store.overlays.set('s-00001', { kind: 'patch', epoch, patch: { title: 'local' } });
  assert.equal(store.patchLocal('s-00001', { title: 'local' }), true);
  assert.equal(store.get('s-00001')?.title, 'local');
  assert.equal(store.updateLocal(summary(999)), false, 'replace-only: unknown id is not added');
  assert.equal(store.has('s-00999'), false);

  const clock = store.activityClock;
  store.applyServerActivity('s-00002', { kind: 'thinking', text: 'step' });
  assert.equal(store.get('s-00002')?.activity?.kind, 'thinking');
  const overrides = store.activityOverridesSince(clock);
  assert.equal(overrides?.get('s-00002')?.kind, 'thinking');
  assert.equal(store.activityOverridesSince(store.activityClock), undefined);
  // A repeated activity frame still stamps the clock but publishes no entity.
  reset(store.stats);
  store.applyServerActivity('s-00002', { kind: 'thinking', text: 'step' });
  assert.equal(store.stats?.entityCopies, 0);
  store.applyServerActivity('s-00002', null);
  assert.equal(store.get('s-00002')?.activity, undefined);
  assert.equal('activity' in (store.get('s-00002') as SessionSummary), false);

  const orderBefore = store.getOrderIds();
  assert.equal(store.removeLocal('s-00001'), true);
  assert.equal(store.has('s-00001'), false);
  assert.notEqual(store.getOrderIds(), orderBefore);
  assert.equal(store.activityUpdates.has('s-00001'), false);
  store.dispose();
});

// ------------------------------------------------------------- transcript store

test('transcript store: 10k items, one streaming delta copies one entity and zero order arrays', () => {
  const store = new TranscriptStore({ stats: true });
  const items = Array.from({ length: ROWS }, (_, index) => item(index));
  store.replace({
    summary: summary(1),
    items,
    turns: [],
    before: items[0]?.id ?? null,
    hasMoreBefore: true,
  });
  assert.equal(store.size, ROWS);
  reset(store.stats);

  const orderBefore = store.getOrderIds();
  const untouchedBefore = store.getItem(items[1].id);
  const oldItem = store.getItem(items[5000].id);
  let changedCalls = 0;
  let otherCalls = 0;
  let orderCalls = 0;
  let detailCalls = 0;
  store.subscribeItem(items[5000].id, () => {
    changedCalls += 1;
  });
  store.subscribeItem(items[1].id, () => {
    otherCalls += 1;
  });
  store.subscribeOrder(() => {
    orderCalls += 1;
  });
  store.subscribeDetail(() => {
    detailCalls += 1;
  });

  const revised = { ...(items[5000] as Extract<Item, { kind: 'user' }>), text: 'streamed token' };
  const result = store.applyDelta({
    summary: { ...summary(1), updatedAt: '2026-02-01T00:00:00.000Z' },
    items: [revised],
  });

  assert.equal(result.changed, true);
  assert.deepEqual(result.changedIds, [items[5000].id]);
  assert.equal(result.orderChanged, false);
  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(store.stats?.fullScans, 0);
  assert.equal(changedCalls, 1);
  assert.equal(otherCalls, 0);
  assert.equal(orderCalls, 0);
  assert.equal(detailCalls, 1);
  assert.equal(store.getOrderIds(), orderBefore, 'order snapshot keeps its reference');
  assert.equal(store.getItem(items[1].id), untouchedBefore, 'untouched item keeps its reference');
  assert.notEqual(store.getItem(items[5000].id), oldItem);
  assert.equal((store.getItem(items[5000].id) as Extract<Item, { kind: 'user' }>).text, 'streamed token');
  assert.equal(Object.isFrozen(store.getItem(items[5000].id)), true);

  // Re-sending an unchanged row publishes nothing.
  reset(store.stats);
  store.applyDelta({ summary: { ...summary(1), updatedAt: '2026-02-01T00:00:00.000Z' }, items: [revised] });
  assert.equal(store.stats?.entityCopies, 0);
  assert.equal(store.stats?.orderCopies, 0);

  // Selector cached by entity version, one visit per miss.
  reset(store.stats);
  assert.equal(store.selectItem(items[1].id), untouchedBefore);
  assert.equal(store.selectItem(items[1].id), untouchedBefore);
  assert.equal(store.stats?.selectorEvaluations, 1);
  assert.equal(store.stats?.selectorVisits, 1);
  store.applyDelta({
    summary: { ...summary(1), updatedAt: '2026-02-01T00:00:00.000Z' },
    items: [{ ...(items[2] as Extract<Item, { kind: 'user' }>), text: 'x' }],
  });
  assert.equal(store.selectItem(items[1].id), untouchedBefore);
  assert.equal(store.stats?.selectorEvaluations, 1);
  store.dispose();
});

test('transcript store: append and trim are structural order copies and count as scans', () => {
  const store = new TranscriptStore({ stats: true });
  const items = Array.from({ length: 100 }, (_, index) => item(index));
  store.replace({ summary: summary(1), items, before: items[0]?.id ?? null, hasMoreBefore: true });
  reset(store.stats);

  let orderCalls = 0;
  store.subscribeOrder(() => {
    orderCalls += 1;
  });
  const appended = store.applyDelta({
    summary: summary(1),
    items: [{ id: 'new-row', kind: 'user', text: 'new', timestamp: null }],
  });
  assert.equal(appended.orderChanged, true);
  assert.equal(store.stats?.orderCopies, 1);
  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.fullScans, 0);
  assert.equal(orderCalls, 1);
  assert.equal(store.size, 101);

  // Tail trim: structural O(N) cut, one order copy and one counted scan.
  reset(store.stats);
  const trimmed = store.applyDelta({
    summary: summary(1),
    items: [],
    trim: { maxRows: 100, pinned: null },
  });
  assert.equal(trimmed.trimmed, true);
  assert.equal(store.size, 100);
  assert.equal(store.stats?.orderCopies, 1);
  assert.equal(store.stats?.fullScans, 1);
  assert.equal(store.getMeta()?.hasMoreBefore, true);
  assert.equal(store.getMeta()?.before, 'i-00001');
  assert.equal(orderCalls, 2);

  // Pinned live rows are never trimmed: the cut stops at the pinned row.
  reset(store.stats);
  const pinnedId = store.getOrderIds()[85] as string;
  const pinned = new Set([pinnedId]);
  const pinnedResult = store.applyDelta({
    summary: summary(1),
    items: [],
    trim: { maxRows: 10, pinned },
  });
  assert.equal(pinnedResult.trimmed, true);
  assert.equal(store.getOrderIds()[0], pinnedId);
  assert.equal(store.size, 15);
  store.dispose();
});

test('transcript store: delta output matches array merge + trimTailWindow reference', () => {
  const store = new TranscriptStore({ stats: true });
  const baseItems: Item[] = [
    item(1),
    { id: 'a-1', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'one' }] },
    item(2),
    { id: 'a-2', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'two' }] },
    { id: 'notice-1', kind: 'notice', timestamp: null, text: 'local', level: 'info', local: true },
  ];
  let oldDetail: SessionDetail = {
    summary: summary(1),
    items: baseItems,
    turns: [],
    tasks: [],
    branches: [],
    before: 'i-00001',
    hasMoreBefore: true,
    historyTruncated: false,
  };
  store.replace(oldDetail);
  reset(store.stats);

  const deltas: Array<{
    summary: SessionSummary;
    items: Item[];
    updatedItems?: Item[];
    turns?: [];
    tasks?: [];
    tasksStale?: boolean;
    branches?: [];
    trim?: { maxRows: number; pinned?: ReadonlySet<string> | null } | null;
  }> = [
    {
      summary: { ...summary(1), updatedAt: '2026-02-01T00:00:00.000Z' },
      items: [
        item(2, 'edited'),
        { id: 'a-2', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'two more' }] },
        item(3),
      ],
      updatedItems: [
        { id: 'a-1', kind: 'assistant', timestamp: null, blocks: [{ kind: 'text', text: 'plan card' }] },
        item(999, 'unknown'),
      ],
      turns: [],
    },
    {
      summary: { ...summary(1), updatedAt: '2026-02-02T00:00:00.000Z' },
      items: [item(4)],
      trim: { maxRows: 4, pinned: new Set(['a-2']) },
    },
    {
      summary: { ...summary(1), updatedAt: '2026-02-03T00:00:00.000Z' },
      items: [],
      tasks: [],
      tasksStale: true,
      branches: [],
    },
  ];

  for (const delta of deltas) {
    const merged = {
      ...oldDetail,
      summary: delta.summary,
      items: applyUpdatedItems(mergeDeltaItems(oldDetail.items, delta.items), delta.updatedItems),
      ...(delta.turns ? { turns: delta.turns } : {}),
      ...(delta.tasks !== undefined ? { tasks: delta.tasks } : {}),
      ...(delta.tasksStale !== undefined ? { tasksStale: delta.tasksStale } : {}),
      ...(delta.branches !== undefined ? { branches: delta.branches } : {}),
    };
    const expected = delta.trim ? trimTailWindow(merged, delta.trim.maxRows, delta.trim.pinned) : merged;
    store.applyDelta(delta);
    const actual = store.getDetail();
    assert.deepEqual(actual, expected);
    assert.equal(actual?.items.length, expected.items.length);
    oldDetail = expected;
  }
  store.dispose();
});

// -------------------------------------------------------------------- runs store

function runSnapshot(
  runId: string,
  sessionId: string | null,
  seedItems: Item[],
  status: RunView['status'] = 'running',
) {
  return {
    runId,
    sessionId,
    cwd: '/repo',
    startedAt: '2026-01-01T00:00:00.000Z',
    status,
    events: [],
    seedItems,
    seq: 1,
  };
}

test('runs store: 10k items, one block_delta copies one entity with zero order copy, scan or top-level copy', () => {
  const store = new RunsStore({ stats: true });
  const items = Array.from({ length: ROWS }, (_, index) => assistant(index));
  store.dispatch({ type: 'run-snapshot', runs: [runSnapshot('run-1', 'session-1', items)] } as RunsAction);
  assert.equal(store.getRunIds().length, 1);
  assert.equal(store.getItem('run-1', items[5000].id)?.id, items[5000].id);
  reset(store.stats);

  const orderBefore = store.getRunIds();
  const untouchedBefore = store.getItem('run-1', items[1].id);
  const oldItem = store.getItem('run-1', items[5000].id);
  let itemCalls = 0;
  let otherItemCalls = 0;
  let runCalls = 0;
  let orderCalls = 0;
  let goalCalls = 0;
  let globalCalls = 0;
  store.subscribeItem('run-1', items[5000].id, () => {
    itemCalls += 1;
  });
  store.subscribeItem('run-1', items[1].id, () => {
    otherItemCalls += 1;
  });
  store.subscribeRun('run-1', () => {
    runCalls += 1;
  });
  store.subscribeOrder(() => {
    orderCalls += 1;
  });
  store.subscribeSlice('goals', () => {
    goalCalls += 1;
  });
  store.subscribeAll(() => {
    globalCalls += 1;
  });

  const delta = msg('block_delta', {
    runId: 'run-1',
    itemId: items[5000].id,
    blockId: `${items[5000].id}:0`,
    channel: 'text',
    text: ' token',
  });
  store.dispatch({ type: 'event', message: delta });

  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(store.stats?.fullScans, 0);
  assert.equal(store.stats?.topLevelCopies, 0, 'dispatch itself never materializes the top-level snapshot');
  assert.equal(itemCalls, 1);
  assert.equal(otherItemCalls, 0);
  assert.equal(runCalls, 1);
  assert.equal(orderCalls, 0);
  assert.equal(goalCalls, 0);
  assert.equal(globalCalls, 1);
  assert.equal(store.getRunIds(), orderBefore);
  assert.equal(store.getItem('run-1', items[1].id), untouchedBefore);
  assert.notEqual(store.getItem('run-1', items[5000].id), oldItem);
  const changed = store.getItem('run-1', items[5000].id);
  assert.equal(
    changed?.kind === 'assistant' && changed.blocks[0]?.kind === 'text' ? changed.blocks[0].text : '',
    'line 5000 token',
  );
  assert.equal(Object.isFrozen(changed), true);

  // The materialized legacy snapshot equals the pure reducer for the same action.
  const setup = { type: 'run-snapshot', runs: [runSnapshot('run-1', 'session-1', items)] } as RunsAction;
  const pureAfter = runsReducer(runsReducer(emptyRuns, setup), { type: 'event', message: delta });
  const replay = new RunsStore();
  replay.dispatch(setup);
  replay.dispatch({ type: 'event', message: delta });
  assert.deepEqual(replay.getState(), pureAfter);
  reset(store.stats);
  const materialized = store.getState();
  assert.equal(store.stats?.topLevelCopies, 1, 'reading getState() after the delta copies the top-level snapshot');
  assert.equal(store.stats?.fullScans, 1, 'reading getState() re-materializes the changed run view');
  assert.deepEqual(materialized, pureAfter);
  store.dispose();
  replay.dispose();
});

test('runs store: streaming block events match runsReducer', () => {
  const store = new RunsStore({ stats: true });
  let pure: RunsState = emptyRuns;
  const realNow = Date.now;
  Date.now = () => Date.UTC(2026, 0, 1);
  const run = (action: RunsAction) => {
    pure = runsReducer(pure, action);
    store.dispatch(action);
    assert.deepEqual(store.getState(), pure);
  };
  try {
    runStreamingCases();
  } finally {
    Date.now = realNow;
    store.dispose();
  }

  function runStreamingCases(): void {
    run({
      type: 'local-run',
      runId: 'r1',
      uuid: 'u1',
      sessionId: 's1',
      cwd: '/repo',
      text: 'hi',
      images: [],
      permissionMode: 'auto',
    });
    run({
      type: 'event',
      message: msg('assistant_started', {
        runId: 'r1',
        itemId: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        turnId: 't1',
      }),
    });
    run({
      type: 'event',
      message: msg('block_started', {
        runId: 'r1',
        itemId: 'a1',
        blockId: 'a1:0',
        block: { kind: 'thinking', text: '', done: false },
      }),
    });
    run({
      type: 'event',
      message: msg('block_started', {
        runId: 'r1',
        itemId: 'a1',
        blockId: 'a1:1',
        block: { kind: 'tool', id: 'tool-1', name: 'Read', input: {}, running: true },
      }),
    });
    // Unknown block / wrong channel / wrong item are no-ops.
    run({
      type: 'event',
      message: msg('block_delta', { runId: 'r1', itemId: 'a1', blockId: 'a1:0', channel: 'text', text: 'ignored' }),
    });
    run({
      type: 'event',
      message: msg('block_delta', { runId: 'r1', itemId: 'a1', blockId: 'a1:9', channel: 'thinking', text: 'x' }),
    });
    run({
      type: 'event',
      message: msg('block_delta', { runId: 'r1', itemId: 'missing', blockId: 'missing:0', channel: 'text', text: 'x' }),
    });
    run({
      type: 'event',
      message: msg('block_delta', { runId: 'r1', itemId: 'a1', blockId: 'a1:0', channel: 'thinking', text: 'think ' }),
    });
    run({
      type: 'event',
      message: msg('block_delta', { runId: 'r1', itemId: 'a1', blockId: 'a1:0', channel: 'thinking', text: 'more' }),
    });
    run({
      type: 'event',
      message: msg('tool_input', { runId: 'r1', itemId: 'a1', blockId: 'a1:1', input: { path: 'a.ts' } }),
    });
    run({
      type: 'event',
      message: msg('tool_result', {
        runId: 'r1',
        itemId: 'a1',
        blockId: 'a1:1',
        result: 'ok',
        isError: false,
        images: [{ id: 'img-1', mime: 'image/png', name: 'a.png', size: 1 }],
      }),
    });
    // Non-streaming events go through the reducer path.
    run({
      type: 'event',
      message: msg('notice', {
        runId: 'r1',
        item: { id: 'n1', kind: 'notice', timestamp: null, text: 'note', level: 'info' },
      }),
    });
    run({
      type: 'event',
      message: msg('permission_request', {
        runId: 'r1',
        requestId: 'p1',
        backend: 'claude',
        toolName: 'Bash',
        toolUseId: 'tu1',
        input: { cmd: 'ls' },
      }),
    });
    run({ type: 'event', message: msg('permission_resolved', { runId: 'r1', requestId: 'p1' }) });
    run({
      type: 'event',
      message: msg('question_request', {
        runId: 'r1',
        requestId: 'q1',
        toolUseId: 'tu2',
        questions: [{ question: 'ok?', options: [] }],
      }),
    });
    run({ type: 'event', message: msg('question_resolved', { runId: 'r1', requestId: 'q1', answers: { ok: 'yes' } }) });
    run({ type: 'event', message: msg('run_status', { runId: 'r1', state: 'running', sessionId: 's1' }) });
    run({ type: 'event', message: msg('turn_pause', { runId: 'r1', backgroundTasks: 0, aborted: false }) });
    run({ type: 'event', message: msg('turn_end', { runId: 'r1', aborted: false, durationMs: 10 }) });
  }
});

test('runs store: full reducer sequence matches runsReducer and slices stay isolated', (t) => {
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  const store = new RunsStore({ stats: true });
  let pure: RunsState = emptyRuns;
  const steps: RunsAction[] = [
    {
      type: 'hello',
      message: msg('hello', {
        runs: [],
        approvals: [],
        questions: [],
        telemetry: { a: 1 },
        models: {},
        commands: [],
        queues: [],
        interrupted: [],
      }) as Extract<ServerMsg, { type: 'hello' }>,
    },
    {
      type: 'local-run',
      runId: 'r1',
      uuid: 'u1',
      sessionId: 's1',
      cwd: '/repo',
      text: 'hello',
      images: [],
      permissionMode: 'auto',
    },
    { type: 'event', message: msg('assistant_started', { runId: 'r1', itemId: 'a1', timestamp: null }) },
    {
      type: 'events',
      messages: [
        msg('block_started', { runId: 'r1', itemId: 'a1', blockId: 'a1:0', block: { kind: 'text', text: '' } }),
        msg('block_delta', { runId: 'r1', itemId: 'a1', blockId: 'a1:0', channel: 'text', text: 'a' }),
        msg('block_delta', { runId: 'r1', itemId: 'a1', blockId: 'a1:0', channel: 'text', text: 'b' }),
      ],
    },
    {
      type: 'event',
      message: msg('approval_request', { runId: 'r1', approvals: [{ id: 'ap1', toolName: 'X', input: {} }] }),
    },
    { type: 'event', message: msg('approval_resolved', { runId: 'r1', approvalId: 'ap1' }) },
    {
      type: 'event',
      message: msg('goal_update', { sessionId: 's1', goal: { condition: 'go', active: true, setAt: 1 } }),
    },
    { type: 'event', message: msg('context_update', { sessionId: 's1', usage: { used: 1, total: 10 } }) },
    { type: 'event', message: msg('models_update', { backend: 'claude', cwd: '/repo', models: [] }) },
    { type: 'event', message: msg('commands_update', { backend: 'claude', cwd: '/repo', commands: [] }) },
    {
      type: 'event',
      message: msg('queue_state', { state: { sessionId: 's1', runId: 'r1', items: [{ id: 'q1', text: 'next' }] } }),
    },
    { type: 'event', message: msg('run_interrupted', { sessionId: 's1' }) },
    { type: 'event', message: msg('session_mode', { sessionId: 's1', permissionMode: 'plan', planBaseMode: 'auto' }) },
    { type: 'event', message: msg('effort_update', { runId: 'r1', effort: 'high' }) },
    { type: 'event', message: msg('background_tasks', { runId: 'r1', tasks: [] }) },
    { type: 'event', message: msg('error', { runId: 'r1', message: 'boom', code: 'E' }) },
    { type: 'event', message: msg('local_output', { runId: 'r1', output: 'out' }) },
    { type: 'set-time', runId: 'r1', startedAt: 1 },
    { type: 'event', message: msg('run_removed', { runId: 'r1' }) },
    { type: 'goal-restore', sessionId: 's1', goal: null, epoch: 1 },
    { type: 'event', message: msg('session_deleted', { sessionId: 's1' }) },
    { type: 'run-snapshot', runs: [runSnapshot('r2', 's2', [item(1)], 'idle')] },
    { type: 'set-time', runId: 'r2', startedAt: 5 },
    { type: 'event', message: msg('run_removed', { runId: 'r2' }) },
    { type: 'drop-run', runId: 'r2' },
  ];

  let runCalls = 0;
  let goalCalls = 0;
  let orderCalls = 0;
  let itemCalls = 0;
  store.subscribeRun('r1', () => {
    runCalls += 1;
  });
  store.subscribeSlice('goals', () => {
    goalCalls += 1;
  });
  store.subscribeOrder(() => {
    orderCalls += 1;
  });

  for (const action of steps) {
    const nextPure = runsReducer(pure, action);
    const actionType = action.type;
    const goalsBefore = pure.goals;
    const orderBefore = pure.order.slice();
    const runBefore = pure.runs.r1;
    const runsBefore = runCalls;
    const goalsBeforeCalls = goalCalls;
    const orderBeforeCalls = orderCalls;
    store.dispatch(action);
    assert.deepEqual(store.getState(), nextPure, `action ${actionType}`);
    if (actionType === 'event' && action.message.type === 'goal_update') {
      assert.equal(goalCalls, goalsBeforeCalls + 1, 'goal slice notified');
      assert.equal(runCalls, runsBefore, 'run listeners not notified by goal slice');
      assert.equal(orderCalls, orderBeforeCalls, 'order not notified by goal slice');
    }
    const orderChanged =
      nextPure.order.length !== orderBefore.length || nextPure.order.some((id, index) => id !== orderBefore[index]);
    if (orderChanged) {
      assert.equal(orderCalls > orderBeforeCalls, true, `order change notifies order listeners (${actionType})`);
    }
    if (nextPure.runs.r1 === runBefore) {
      assert.equal(runCalls, runsBefore, 'unchanged run does not notify run listeners');
    }
    if (nextPure.goals === goalsBefore) {
      assert.equal(goalCalls, goalsBeforeCalls);
    }
    pure = nextPure;
  }

  // Item subscription only fires for that item.
  store.dispatch({ type: 'run-snapshot', runs: [runSnapshot('r3', 's3', [assistant(1), assistant(2)])] } as RunsAction);
  pure = runsReducer(pure, {
    type: 'run-snapshot',
    runs: [runSnapshot('r3', 's3', [assistant(1), assistant(2)])],
  } as RunsAction);
  store.subscribeItem('r3', 'i-00001', () => {
    itemCalls += 1;
  });
  store.dispatch({
    type: 'event',
    message: msg('block_delta', { runId: 'r3', itemId: 'i-00002', blockId: 'i-00002:0', channel: 'text', text: 'x' }),
  });
  assert.equal(itemCalls, 0);
  store.dispose();
});

test('runs store: batch events notify once and match the reducer', () => {
  const store = new RunsStore({ stats: true });
  const setup = { type: 'run-snapshot', runs: [runSnapshot('r1', 's1', [assistant(1)])] } as RunsAction;
  store.dispatch(setup);
  let pure = runsReducer(emptyRuns, setup);
  let globals = 0;
  let itemCalls = 0;
  store.subscribeAll(() => {
    globals += 1;
  });
  store.subscribeItem('r1', 'i-00001', () => {
    itemCalls += 1;
  });
  const action: RunsAction = {
    type: 'events',
    messages: [
      msg('block_delta', { runId: 'r1', itemId: 'i-00001', blockId: 'i-00001:0', channel: 'text', text: 'a' }),
      msg('block_delta', { runId: 'r1', itemId: 'i-00001', blockId: 'i-00001:0', channel: 'text', text: 'b' }),
      msg('block_delta', { runId: 'r1', itemId: 'i-00001', blockId: 'i-00001:0', channel: 'text', text: 'c' }),
    ],
  };
  pure = runsReducer(pure, action);
  store.dispatch(action);
  assert.equal(globals, 1);
  assert.equal(itemCalls, 1);
  assert.deepEqual(store.getState(), pure);
  store.dispose();
});

test('production hooks still subscribe whole snapshots: getListSnapshot/getDetail/getState materialize O(N) until stage C', () => {
  // Sessions list: useSessionsData subscribes the whole list and reads getListSnapshot().
  const sessions = new SessionListStore({ stats: true });
  const rows = Array.from({ length: ROWS }, (_, index) => summary(index)).sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );
  sessions.replaceAll(rows);
  let listSnapshots = 0;
  const offList = sessions.subscribeList(() => {
    assert.equal(sessions.getListSnapshot().length, ROWS);
    listSnapshots += 1;
  });
  reset(sessions.stats);
  sessions.applyDelta(
    resolveServerDelta({
      sessions: [{ ...(rows[5000] as SessionSummary), title: 'streamed title' }],
      removed: [],
      overlays: new Map(),
      requestEpoch: 1,
    }),
  );
  assert.equal(listSnapshots, 1);
  assert.equal(sessions.stats?.entityCopies, 1);
  assert.equal(sessions.stats?.orderCopies, 0);
  assert.equal(sessions.stats?.fullScans, 1, 'consumer getListSnapshot materializes all rows');
  offList();

  // Transcript: useSessionsData subscribes the whole detail and reads getDetail().
  const transcript = new TranscriptStore({ stats: true });
  const items = Array.from({ length: ROWS }, (_, index) => item(index));
  transcript.replace({ summary: summary(1), items });
  let detailSnapshots = 0;
  const offDetail = transcript.subscribeDetail(() => {
    assert.equal(transcript.getDetail()?.items.length, ROWS);
    detailSnapshots += 1;
  });
  reset(transcript.stats);
  transcript.applyDelta({
    summary: summary(1),
    items: [{ ...(items[5000] as Extract<Item, { kind: 'user' }>), text: 'streamed' }],
  });
  assert.equal(detailSnapshots, 1);
  assert.equal(transcript.stats?.entityCopies, 1);
  assert.equal(transcript.stats?.orderCopies, 0);
  assert.equal(transcript.stats?.fullScans, 1, 'consumer getDetail materializes all items');
  offDetail();

  // Runs: useRunsData subscribes the whole state and reads getState().
  const runs = new RunsStore({ stats: true });
  runs.dispatch({
    type: 'run-snapshot',
    runs: [
      runSnapshot(
        'run-1',
        'session-1',
        Array.from({ length: ROWS }, (_, index) => assistant(index)),
      ),
    ],
  } as RunsAction);
  let stateSnapshots = 0;
  const offAll = runs.subscribeAll(() => {
    assert.equal(runs.getState().runs['run-1']?.items.length, ROWS);
    stateSnapshots += 1;
  });
  reset(runs.stats);
  runs.dispatch({
    type: 'event',
    message: msg('block_delta', {
      runId: 'run-1',
      itemId: 'i-05000',
      blockId: 'i-05000:0',
      channel: 'text',
      text: ' tok',
    }),
  });
  assert.equal(stateSnapshots, 1);
  assert.equal(runs.stats?.entityCopies, 1);
  assert.equal(runs.stats?.orderCopies, 0);
  assert.equal(runs.stats?.fullScans, 1, 'consumer getState re-materializes the changed run view');
  assert.equal(runs.stats?.topLevelCopies, 1, 'topLevelCopies is asserted after the getState() read');
  offAll();
  sessions.dispose();
  transcript.dispose();
  runs.dispose();
});

test('transcript store: listeners read consistent item/meta/detail snapshots (no torn detail)', () => {
  const store = new TranscriptStore({ stats: true });
  const firstItems: Item[] = [item(1), item(2)];
  store.replace({
    summary: summary(1),
    items: firstItems,
    turns: [],
    before: 'i-00001',
    hasMoreBefore: true,
  });
  const initialDetail = store.getDetail();
  assert.ok(initialDetail);

  interface ItemObservation {
    item?: Item;
    metaTitle?: string;
    detail?: SessionDetail | null;
    metaVersion: number;
  }
  const observedList: ItemObservation[] = [];
  const orderObservedList: { orderIds: readonly string[]; metaTitle?: string; detailIds: string[] }[] = [];
  const metaObservedList: { metaTitle?: string; detailTitle?: string }[] = [];
  let detailCalls = 0;
  store.subscribeItem('i-00002', () => {
    observedList.push({
      item: store.getItem('i-00002'),
      metaTitle: store.getMeta()?.summary.title,
      detail: store.getDetail(),
      metaVersion: store.getMetaVersion(),
    });
  });
  store.subscribeOrder(() => {
    orderObservedList.push({
      orderIds: store.getOrderIds(),
      metaTitle: store.getMeta()?.summary.title,
      detailIds: store.getDetail()?.items.map((row) => row.id) ?? [],
    });
  });
  store.subscribeMeta(() => {
    metaObservedList.push({ metaTitle: store.getMeta()?.summary.title, detailTitle: store.getDetail()?.summary.title });
  });
  store.subscribeDetail(() => {
    detailCalls += 1;
  });

  // In-place delta: item + meta change together; the item listener sees the new
  // meta and a fresh consistent detail, never old meta + new item.
  store.applyDelta({
    summary: { ...summary(1), title: 'new title' },
    items: [{ ...(firstItems[1] as Extract<Item, { kind: 'user' }>), text: 'new text' }],
  });
  const observed = last(observedList);
  assert.equal((observed.item as Extract<Item, { kind: 'user' }>).text, 'new text');
  assert.equal(observed.metaTitle, 'new title');
  assert.ok(observed.detail);
  assert.equal(observed.detail.summary.title, 'new title');
  assert.equal((observed.detail.items[1] as Extract<Item, { kind: 'user' }>).text, 'new text');
  assert.equal(observed.metaVersion, store.getMetaVersion());
  assert.equal(store.getDetail(), observed.detail, 'consistent detail snapshot is cached, not torn');
  assert.equal(detailCalls, 1);
  const metaObserved = last(metaObservedList);
  assert.equal(metaObserved.metaTitle, 'new title');
  assert.equal(metaObserved.detailTitle, 'new title');

  // Append (order change) notifies order listeners with new meta/detail.
  store.applyDelta({
    summary: { ...summary(1), title: 'new title' },
    items: [{ id: 'i-new', kind: 'user', text: 'appended', timestamp: null }],
  });
  const orderObserved = last(orderObservedList);
  assert.deepEqual(orderObserved.orderIds, ['i-00001', 'i-00002', 'i-new']);
  assert.equal(orderObserved.metaTitle, 'new title');
  assert.deepEqual(orderObserved.detailIds, ['i-00001', 'i-00002', 'i-new']);

  // replace(detail): item listener sees the new meta and new detail, not the previous snapshot.
  const replacement: SessionDetail = {
    summary: { ...summary(1), title: 'replaced' },
    items: [item(1, 'replaced text')],
    turns: [],
    before: 'i-00001',
    hasMoreBefore: false,
  };
  observedList.length = 0;
  store.replace(replacement);
  const replacedObserved = last(observedList);
  assert.equal(replacedObserved.metaTitle, 'replaced');
  assert.ok(replacedObserved.detail);
  assert.equal(replacedObserved.detail.summary.title, 'replaced');
  assert.equal((replacedObserved.detail.items[0] as Extract<Item, { kind: 'user' }>).text, 'replaced text');
  assert.equal(replacedObserved.detail.items.length, 1);
  assert.notEqual(replacedObserved.detail, initialDetail);

  // replace(null): item/order/meta/detail listeners all see an empty consistent store.
  store.subscribeItem('i-00001', () => {
    observedList.push({
      item: store.getItem('i-00001'),
      metaTitle: store.getMeta()?.summary.title,
      detail: store.getDetail(),
      metaVersion: store.getMetaVersion(),
    });
  });
  observedList.length = 0;
  orderObservedList.length = 0;
  metaObservedList.length = 0;
  store.replace(null);
  const clearedObserved = last(observedList);
  assert.equal(clearedObserved.item, undefined);
  assert.equal(clearedObserved.metaTitle, undefined);
  assert.equal(clearedObserved.detail, null);
  const clearedOrder = last(orderObservedList);
  assert.deepEqual(clearedOrder.orderIds, []);
  assert.equal(clearedOrder.detailIds.length, 0);
  const clearedMeta = last(metaObservedList);
  assert.equal(clearedMeta.metaTitle, undefined);
  assert.equal(clearedMeta.detailTitle, undefined);
  store.dispose();
});

test('runs store: slice/run/order/item listeners read updated getState() and versions (no tearing)', () => {
  const store = new RunsStore({ stats: true });

  // Slice listener: goal update publishes stateSnapshot/version before notifying.
  const goalObservations: { state: RunsState; version: number }[] = [];
  store.subscribeSlice('goals', () => {
    goalObservations.push({ state: store.getState(), version: store.getSliceVersion('goals') });
  });
  store.dispatch({
    type: 'event',
    message: msg('goal_update', { sessionId: 's1', goal: { condition: 'go', active: true, setAt: 1 } }),
  });
  const goalObservation = last(goalObservations);
  assert.deepEqual(goalObservation.state.goals.s1, { condition: 'go', active: true, setAt: 1 });
  assert.equal(goalObservation.version, store.getSliceVersion('goals'));
  assert.equal(goalObservation.version, 1);

  // Run + order listeners on creation and deletion see the matching snapshot/versions.
  const runObservations: {
    state: RunsState;
    run: RunView | undefined;
    runIds: readonly string[];
    runsVersion: number;
    orderVersion: number;
  }[] = [];
  const orderObservations: {
    state: RunsState;
    runIds: readonly string[];
    orderVersion: number;
    runsVersion: number;
  }[] = [];
  store.subscribeRun('r-del', () => {
    runObservations.push({
      state: store.getState(),
      run: store.getRun('r-del'),
      runIds: store.getRunIds(),
      runsVersion: store.getRunsVersion(),
      orderVersion: store.getOrderVersion(),
    });
  });
  store.subscribeOrder(() => {
    orderObservations.push({
      state: store.getState(),
      runIds: store.getRunIds(),
      orderVersion: store.getOrderVersion(),
      runsVersion: store.getRunsVersion(),
    });
  });

  store.dispatch({
    type: 'run-snapshot',
    runs: [runSnapshot('r-del', 's-del', [assistant(1)])],
  } as RunsAction);
  const createdRun = last(runObservations);
  assert.ok(createdRun.state.runs['r-del'], 'creation listener sees the new run in getState()');
  assert.ok(createdRun.run);
  assert.deepEqual(createdRun.runIds, ['r-del']);
  assert.equal(createdRun.runsVersion, store.getRunsVersion());
  assert.equal(createdRun.orderVersion, store.getOrderVersion());
  const createdOrder = last(orderObservations);
  assert.deepEqual(createdOrder.state.order, ['r-del']);
  assert.deepEqual(createdOrder.runIds, ['r-del']);
  assert.equal(createdOrder.orderVersion, store.getOrderVersion());

  runObservations.length = 0;
  orderObservations.length = 0;
  store.dispatch({ type: 'drop-run', runId: 'r-del' });
  const deletedRun = last(runObservations);
  assert.equal(deletedRun.state.runs['r-del'], undefined, 'deletion listener sees the run gone from getState()');
  assert.equal(deletedRun.run, undefined);
  assert.deepEqual(deletedRun.runIds, []);
  assert.equal(deletedRun.runsVersion, store.getRunsVersion());
  assert.equal(deletedRun.orderVersion, store.getOrderVersion());
  const deletedOrder = last(orderObservations);
  assert.deepEqual(deletedOrder.state.order, []);
  assert.deepEqual(deletedOrder.runIds, []);
  assert.equal(deletedOrder.runsVersion, store.getRunsVersion());

  // Item listener on streaming sees the new item in getState() and bumped versions.
  store.dispatch({
    type: 'run-snapshot',
    runs: [runSnapshot('r-item', 's-item', [assistant(1)])],
  } as RunsAction);
  const itemObservations: {
    state: RunsState;
    item: Item | undefined;
    runsVersion: number;
    sliceVersion: number;
  }[] = [];
  store.subscribeItem('r-item', 'i-00001', () => {
    itemObservations.push({
      state: store.getState(),
      item: store.getItem('r-item', 'i-00001'),
      runsVersion: store.getRunsVersion(),
      sliceVersion: store.getSliceVersion('runs'),
    });
  });
  store.dispatch({
    type: 'event',
    message: msg('block_delta', {
      runId: 'r-item',
      itemId: 'i-00001',
      blockId: 'i-00001:0',
      channel: 'text',
      text: ' x',
    }),
  });
  const itemObservation = last(itemObservations);
  assert.equal(
    itemObservation.item?.kind === 'assistant' && itemObservation.item.blocks[0]?.kind === 'text'
      ? itemObservation.item.blocks[0].text
      : '',
    'line 1 x',
  );
  const stateItem = itemObservation.state.runs['r-item']?.items[0];
  assert.equal(
    stateItem?.kind === 'assistant' && stateItem.blocks[0]?.kind === 'text' ? stateItem.blocks[0].text : '',
    'line 1 x',
  );
  assert.equal(itemObservation.runsVersion, store.getRunsVersion());
  assert.equal(itemObservation.sliceVersion, store.getSliceVersion('runs'));
  store.dispose();
});

// ------------------------------------------------------------- lifecycle / cache

test('store dispose releases listeners, timers and indexes; instances are independent', async () => {
  const stores = createClientStores({ stats: true });
  const other = createClientStores({ stats: true });
  assert.equal(clientStoreStats(stores).length, 3);

  stores.sessions.replaceAll([summary(1)]);
  other.sessions.replaceAll([summary(2)]);
  assert.equal(stores.sessions.has('s-00002'), false);
  assert.equal(other.sessions.has('s-00001'), false);

  let listCalls = 0;
  let timerCalls = 0;
  stores.sessions.subscribeList(() => {
    listCalls += 1;
  });
  stores.sessions.subscribeOrder(() => {
    listCalls += 1;
  });
  stores.sessions.subscribeSession('s-00001', () => {
    listCalls += 1;
  });
  stores.transcript.subscribeDetail(() => {
    listCalls += 1;
  });
  stores.runs.subscribeAll(() => {
    listCalls += 1;
  });
  stores.runs.subscribeRun('r1', () => {
    listCalls += 1;
  });
  stores.runs.subscribeItem('r1', 'i1', () => {
    listCalls += 1;
  });
  stores.runs.subscribeSlice('goals', () => {
    listCalls += 1;
  });
  stores.runs.subscribeOrder(() => {
    listCalls += 1;
  });
  stores.sessions.scheduleDeltaFlush(5, () => {
    timerCalls += 1;
  });
  assert.equal(stores.sessions.hasDeltaFlush(), true);
  assert.equal(stores.sessions.listenerCount() > 0, true);
  assert.equal(stores.transcript.listenerCount() > 0, true);
  assert.equal(stores.runs.listenerCount() > 0, true);

  stores.dispose();
  assert.equal(stores.sessions.isDisposed, true);
  assert.equal(stores.sessions.hasDeltaFlush(), false, 'dispose clears the coalescing timer');
  assert.equal(stores.sessions.listenerCount(), 0);
  assert.equal(stores.transcript.listenerCount(), 0);
  assert.equal(stores.runs.listenerCount(), 0);
  assert.equal(stores.sessions.size, 0);
  assert.equal(stores.sessions.updateLocal(summary(1)), false);
  assert.equal(stores.sessions.setProjects([project('/a')]), false);
  stores.runs.dispatch({ type: 'event', message: msg('goal_update', { sessionId: 's1', goal: null }) });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(timerCalls, 0, 'disposed store timer never fires');
  assert.equal(listCalls, 0, 'disposed stores never notify');
  assert.equal(other.sessions.isDisposed, false, 'disposing one window does not affect another');
  other.dispose();
  stores.dispose();
});

test('WeakRef generations collect after copy-on-write replacement and dispose', () => {
  const loader = pathToFileURL(fileURLToPath(new URL('./lingui-setup.mjs', import.meta.url))).href;
  const fixture = fileURLToPath(new URL('./fixtures/clientStoreGc.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--expose-gc', '--import', loader, fixture], {
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}');
  assert.deepEqual(parsed, {
    oldSessionEntityCollected: true,
    oldDetailCollected: true,
    sessionAliveAfterDispose: 0,
    transcriptAliveAfterDispose: 0,
    transcriptSnapshotAliveAfterDispose: 0,
  });
});

test('SelectorCache caches by dependency versions with bounded LRU entries', () => {
  const stats = { selectorEvaluations: 0 } as StoreStats;
  const cache = new SelectorCache<number>({ stats, maxEntries: 2 });
  let computes = 0;
  const compute = () => {
    computes += 1;
    return computes;
  };
  assert.equal(cache.select('a', [1], compute), 1);
  assert.equal(cache.select('a', [1], compute), 1);
  assert.equal(stats.selectorEvaluations, 1);
  assert.equal(cache.select('a', [2], compute), 2);
  assert.equal(stats.selectorEvaluations, 2);
  cache.select('b', [1], compute);
  assert.equal(cache.size, 2);
  cache.select('c', [1], compute);
  assert.equal(cache.size, 2, 'evicts the least recently used entry');
  assert.equal(cache.select('a', [2], compute), 5, 'evicted key recomputes');
  assert.equal(sameValue({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true);
  assert.equal(sameValue({ a: [1] }, { a: [2] }), false);
});
