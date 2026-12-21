import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item, SessionSummary } from '@hermit/protocol';
import { resetStoreStats, type StoreStats } from '../../web/src/state/clientStore.ts';
import { ClientStoresContext } from '../../web/src/state/clientStoreContext.ts';
import { createClientStores } from '../../web/src/state/clientStores.ts';
import { SessionListStore } from '../../web/src/state/sessionStore.ts';
import { TranscriptStore } from '../../web/src/state/transcriptStore.ts';
import { RunsStore } from '../../web/src/state/runsStore.ts';
import { descFromItem, type ViewRow } from '../../web/src/state/rowDesc.ts';
import { viewRowChannel, viewRowsChannel } from '../../web/src/state/viewRowChannels.ts';
import type { RunsAction } from '../../web/src/state/runs.ts';
import {
  clearClientStoreChannels,
  runActivityChannel,
  runIdForSessionChannel,
  runItemChannel,
  runMetaChannel,
  runStructureChannel,
  runViewsChannel,
  runsMetaIndexChannel,
  runsSliceChannel,
  sessionEntityChannel,
  sessionLiveRowsChannel,
  sessionOrderChannel,
  sessionStructureChannel,
  transcriptItemChannel,
  transcriptMetaChannel,
  transcriptOrderChannel,
  transcriptStructureChannel,
} from '../../web/src/state/clientStoreChannels.ts';
import { resolveServerDelta } from '../../web/src/state/sessionListSync.ts';
import {
  useRun,
  useRunActivity,
  useRunIdForSession,
  useRunItem,
  useRunMeta,
  useRunStructure,
  useRunsMetaIndex,
  useSessionEntity,
  useSessionLiveRows,
  useSessionOrderIds,
  useSessionRunActivity,
  useSessionStructureSnapshot,
  useTranscriptItem,
  useTranscriptMeta,
  useTranscriptOrderIds,
  useTranscriptStructure,
  useViewRowItem,
  useViewRowItems,
} from '../../web/src/state/clientStoreHooks.ts';

test('fine-grained production hooks are exported for each store domain', () => {
  for (const hook of [
    useSessionStructureSnapshot,
    useSessionOrderIds,
    useTranscriptMeta,
    useTranscriptOrderIds,
    useTranscriptItem,
    useRunMeta,
    useRun,
    useRunItem,
    useRunIdForSession,
  ]) {
    assert.equal(typeof hook, 'function');
  }
});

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

function msg(type: string, fields: Record<string, unknown> = {}) {
  return { type, ...fields } as never;
}

test('session channels: 10k rows, row-local delta notifies one entity and never rebuilds the structure snapshot', () => {
  const store = new SessionListStore({ stats: true });
  const rows = Array.from({ length: ROWS }, (_, index) => summary(index));
  store.replaceAll(rows);
  const entity = sessionEntityChannel(store, 's-05000');
  const other = sessionEntityChannel(store, 's-00001');
  const structure = sessionStructureChannel(store);
  const order = sessionOrderChannel(store);

  let entityCalls = 0;
  let otherCalls = 0;
  let structureCalls = 0;
  let orderCalls = 0;
  const offEntity = entity.subscribe(() => {
    entityCalls += 1;
    assert.equal(entity.getSnapshot()?.costUsd, 1.25);
  });
  const offOther = other.subscribe(() => {
    otherCalls += 1;
  });
  const offStructure = structure.subscribe(() => {
    structureCalls += 1;
    assert.equal(structure.getSnapshot().length, ROWS);
  });
  const offOrder = order.subscribe(() => {
    orderCalls += 1;
  });

  const structureBefore = structure.getSnapshot();
  reset(store.stats);
  store.applyDelta(
    resolveServerDelta({
      sessions: [{ ...(rows[5000] as SessionSummary), costUsd: 1.25, messageCount: 99 }],
      removed: [],
      overlays: new Map(),
      requestEpoch: 1,
    }),
  );
  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(store.stats?.fullScans, 0);
  assert.equal(entityCalls, 1);
  assert.equal(otherCalls, 0);
  assert.equal(structureCalls, 0, 'row-local fields are outside the structure domain');
  assert.equal(orderCalls, 0);
  assert.equal(structure.getSnapshot(), structureBefore, 'cached structure snapshot reference is kept');
  assert.equal(structure.getSnapshot().length, ROWS);

  // A structural field change notifies structure listeners and rebuilds the
  // snapshot once; the row entity channel still sees only its own row.
  reset(store.stats);
  store.applyDelta(
    resolveServerDelta({
      sessions: [{ ...(store.get('s-05000') as SessionSummary), title: 'structural rename' }],
      removed: [],
      overlays: new Map(),
      requestEpoch: 1,
    }),
  );
  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(structureCalls, 1);
  assert.equal(entityCalls, 2);
  assert.equal(otherCalls, 0);
  assert.equal(orderCalls, 0);
  assert.notEqual(structure.getSnapshot(), structureBefore);
  assert.equal(structure.getSnapshot().find((row) => row.id === 's-05000')?.title, 'structural rename');
  assert.equal(store.stats?.fullScans, 1, 'structure snapshot materializes once, not per delta');

  // Selector path stays bounded: one cached evaluation for the row read.
  reset(store.stats);
  entity.getSnapshot();
  entity.getSnapshot();
  assert.ok((store.stats?.selectorEvaluations ?? 0) <= 1);
  assert.ok((store.stats?.selectorVisits ?? 0) <= 1);

  offEntity();
  offOther();
  offStructure();
  offOrder();
  store.dispose();
});

test('transcript channels: 10k items, streaming delta notifies one item channel and copies no order array', () => {
  const store = new TranscriptStore({ stats: true });
  const items = Array.from({ length: ROWS }, (_, index) => item(index));
  store.replace({ summary: summary(1), items, turns: [], before: items[0]?.id ?? null, hasMoreBefore: true });
  const changed = transcriptItemChannel(store, items[5000]!.id);
  const other = transcriptItemChannel(store, items[1]!.id);
  const meta = transcriptMetaChannel(store);
  const order = transcriptOrderChannel(store);

  let changedCalls = 0;
  let otherCalls = 0;
  let metaCalls = 0;
  let orderCalls = 0;
  const offChanged = changed.subscribe(() => {
    changedCalls += 1;
    assert.equal((changed.getSnapshot() as Extract<Item, { kind: 'user' }>).text, 'streamed token');
  });
  const offOther = other.subscribe(() => {
    otherCalls += 1;
  });
  const offMeta = meta.subscribe(() => {
    metaCalls += 1;
  });
  const offOrder = order.subscribe(() => {
    orderCalls += 1;
  });

  reset(store.stats);
  const revised = { ...(items[5000] as Extract<Item, { kind: 'user' }>), text: 'streamed token' };
  store.applyDelta({ summary: summary(1), items: [revised] });
  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(store.stats?.fullScans, 0, 'per-item consumers never materialize the detail');
  assert.equal(changedCalls, 1);
  assert.equal(otherCalls, 0);
  assert.equal(orderCalls, 0);
  assert.ok(metaCalls <= 1);
  assert.equal(order.getSnapshot().length, ROWS);

  reset(store.stats);
  changed.getSnapshot();
  changed.getSnapshot();
  assert.equal(store.stats?.selectorEvaluations, 0, 'repeated reads hit the cached selector');
  assert.equal(store.stats?.selectorVisits, 0);

  offChanged();
  offOther();
  offMeta();
  offOrder();
  store.dispose();
});

test('run channels: streaming item delta notifies only that item, not run meta or unrelated slices', () => {
  const store = new RunsStore({ stats: true });
  const seed = Array.from({ length: ROWS }, (_, index) => assistant(index));
  store.dispatch({
    type: 'run-snapshot',
    runs: [
      {
        runId: 'run-1',
        sessionId: 'session-1',
        cwd: '/repo',
        startedAt: '2026-01-01T00:00:00.000Z',
        status: 'running',
        events: [],
        seedItems: seed,
        seq: 1,
      },
    ],
  } as RunsAction);

  const changedItem = runItemChannel(store, 'run-1', seed[5000]!.id);
  const otherItem = runItemChannel(store, 'run-1', seed[1]!.id);
  const runMeta = runMetaChannel(store, 'run-1');
  const runIndex = runIdForSessionChannel(store, 'session-1');
  const goals = runsSliceChannel(store, 'goals');
  const queues = runsSliceChannel(store, 'queues');
  const views = runViewsChannel(store);

  let itemCalls = 0;
  let otherCalls = 0;
  let metaCalls = 0;
  let goalsCalls = 0;
  let queuesCalls = 0;
  const offItem = changedItem.subscribe(() => {
    itemCalls += 1;
  });
  const offOther = otherItem.subscribe(() => {
    otherCalls += 1;
  });
  const offMeta = runMeta.subscribe(() => {
    metaCalls += 1;
  });
  const offGoals = goals.subscribe(() => {
    goalsCalls += 1;
  });
  const offQueues = queues.subscribe(() => {
    queuesCalls += 1;
  });

  assert.equal(runIndex.getSnapshot(), 'run-1');
  assert.equal(runMeta.getSnapshot()?.sessionId, 'session-1');

  reset(store.stats);
  store.dispatch({
    type: 'event',
    message: msg('block_delta', {
      runId: 'run-1',
      itemId: seed[5000]!.id,
      blockId: `${seed[5000]!.id}:0`,
      channel: 'text',
      text: ' tok',
    }),
  });
  assert.equal(store.stats?.entityCopies, 1);
  assert.equal(store.stats?.orderCopies, 0);
  assert.equal(store.stats?.fullScans, 0, 'item/meta consumers do not materialize the run view');
  assert.equal(store.stats?.topLevelCopies, 0, 'streaming delta never copies the top-level state');
  assert.equal(itemCalls, 1);
  assert.equal(otherCalls, 0);
  assert.equal(metaCalls, 0, 'streaming item text is not run metadata');
  assert.equal(goalsCalls, 0);
  assert.equal(queuesCalls, 0);
  assert.equal(runMeta.getSnapshot()?.runId, 'run-1');
  assert.equal((changedItem.getSnapshot() as Extract<Item, { kind: 'assistant' }>).blocks[0]?.kind, 'text');

  // A slice update notifies only that slice.
  reset(store.stats);
  store.dispatch({
    type: 'event',
    message: msg('goal_update', { sessionId: 'session-1', goal: { condition: 'done', status: 'active' } }),
  });
  assert.equal(goalsCalls, 1);
  assert.equal(queuesCalls, 0);
  assert.equal(itemCalls, 1, 'goals update does not notify run item consumers');

  // The views channel still materializes a run view on runs changes; this is
  // the coarse consumer and its cost is explicit, not hidden in item hooks.
  reset(store.stats);
  const snapshot = views.getSnapshot();
  assert.equal(snapshot.runs['run-1']?.items.length, ROWS);
  const again = views.getSnapshot();
  assert.equal(again, snapshot);
  assert.equal(store.stats?.topLevelCopies, 0);

  offItem();
  offOther();
  offMeta();
  offGoals();
  offQueues();
  store.dispose();
});

test('production hooks render 10k sessions/items and stream deltas without full scans or slice churn', () => {
  const stores = createClientStores({ stats: true });
  const sessions = Array.from({ length: ROWS }, (_, index) => summary(index));
  stores.sessions.replaceAll(sessions);

  const transcriptItems: Item[] = Array.from({ length: ROWS }, (_, index) => ({
    id: `i-${String(index).padStart(5, '0')}`,
    kind: 'assistant',
    timestamp: null,
    turnId: `t-${index}`,
    blocks: [{ kind: 'text', text: `line ${index}` }],
  }));
  stores.transcript.replace({
    summary: summary(1),
    items: transcriptItems,
    turns: [],
    before: transcriptItems[0]?.id ?? null,
    hasMoreBefore: true,
  });

  const runItems: Item[] = transcriptItems.map((entry) => ({ ...entry }));
  stores.runs.dispatch({
    type: 'local-run',
    runId: 'run-1',
    uuid: 'local-prompt',
    sessionId: 'session-1',
    cwd: '/repo',
    text: 'prompt',
    images: [],
    permissionMode: 'default',
  } as RunsAction);
  stores.runs.dispatch({
    type: 'run-snapshot',
    runs: [
      {
        runId: 'run-1',
        sessionId: 'session-1',
        cwd: '/repo',
        startedAt: '2026-01-01T00:00:00.000Z',
        status: 'running',
        events: [],
        seedItems: runItems,
        seq: 1,
      },
    ],
  } as RunsAction);

  const row5000: ViewRow = {
    key: transcriptItems[5000]!.id,
    desc: descFromItem(transcriptItems[5000]!),
    detailId: transcriptItems[5000]!.id,
    liveRunId: null,
    liveItemId: null,
    merged: null,
  };
  const row1: ViewRow = {
    key: transcriptItems[1]!.id,
    desc: descFromItem(transcriptItems[1]!),
    detailId: transcriptItems[1]!.id,
    liveRunId: null,
    liveItemId: null,
    merged: null,
  };
  const viewRows: ViewRow[] = [row5000, row1];
  const noQuestionTools = new Set<string>();

  function Probe() {
    const sessionStructure = useSessionStructureSnapshot();
    const entity = useSessionEntity('s-05000');
    const transcriptStructure = useTranscriptStructure();
    const transcriptItem = useTranscriptItem('i-05000');
    const runsMeta = useRunsMetaIndex();
    const runMeta = useRunMeta('run-1');
    const runItem = useRunItem('run-1', 'i-05000');
    const runId = useRunIdForSession('session-1');
    const liveRows = useSessionLiveRows('session-1', 'run-1', null);
    const runStructure = useRunStructure('run-1');
    const activity = useRunActivity('run-1');
    const sessionActivity = useSessionRunActivity('session-1');
    const viewItem = useViewRowItem(row5000, noQuestionTools);
    const viewItems = useViewRowItems(viewRows, noQuestionTools);
    return createElement(
      'div',
      null,
      JSON.stringify({
        sessions: sessionStructure.length,
        title: entity?.title,
        transcriptRows: transcriptStructure?.rows.length,
        transcriptVersion: transcriptStructure?.version,
        transcriptText:
          transcriptItem?.kind === 'assistant' && transcriptItem.blocks[0]?.kind === 'text'
            ? transcriptItem.blocks[0].text
            : null,
        runOrder: runsMeta.order,
        runSession: runsMeta.metas['run-1']?.sessionId,
        runMetaSession: runMeta?.sessionId,
        runItemText:
          runItem?.kind === 'assistant' && runItem.blocks[0]?.kind === 'text' ? runItem.blocks[0].text : null,
        runId,
        liveRows: liveRows.length,
        runRows: runStructure?.rows.length,
        activity,
        sessionActivity,
        viewText:
          viewItem?.kind === 'assistant' && viewItem.blocks[0]?.kind === 'text' ? viewItem.blocks[0].text : null,
        viewTexts: viewItems.map((item) =>
          item?.kind === 'assistant' && item.blocks[0]?.kind === 'text' ? item.blocks[0].text : null,
        ),
      }),
    );
  }

  const tree = createElement(ClientStoresContext.Provider, { value: stores }, createElement(Probe));
  const readProbe = (html: string): Record<string, unknown> => {
    const text = html
      .replace(/^<div>|<\/div>$/g, '')
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    return JSON.parse(text) as Record<string, unknown>;
  };
  stores.resetStats();
  const first = renderToStaticMarkup(tree);
  const firstData = readProbe(first);
  assert.equal(firstData.sessions, ROWS);
  assert.equal(firstData.title, 'session 5000');
  assert.equal(firstData.transcriptRows, ROWS);
  assert.equal(firstData.transcriptText, 'line 5000');
  assert.deepEqual(firstData.runOrder, ['run-1']);
  assert.equal(firstData.runSession, 'session-1');
  assert.equal(firstData.runMetaSession, 'session-1');
  assert.equal(firstData.runItemText, 'line 5000');
  assert.equal(firstData.runId, 'run-1');
  assert.equal(firstData.runRows, ROWS + 1, 'local prompt plus the seeded run rows');
  assert.equal(firstData.viewText, 'line 5000');
  assert.deepEqual(firstData.viewTexts, ['line 5000', 'line 1']);
  // Hook snapshots are bounded: no full detail materialization, no top-level
  // RunsState copy, and only a handful of selector misses.
  assert.equal(stores.transcript.stats?.fullScans, 0, 'hooks never call getDetail()');
  assert.equal(stores.transcript.stats?.topLevelCopies, 0);
  assert.equal(stores.runs.stats?.topLevelCopies, 0);
  assert.equal(stores.runs.stats?.fullScans, 0);
  assert.ok((stores.sessions.stats?.selectorVisits ?? 0) <= 10);
  assert.ok((stores.transcript.stats?.selectorVisits ?? 0) <= 10);
  assert.ok((stores.runs.stats?.selectorVisits ?? 0) <= 10);

  // Production channels used by the hooks.
  const transcriptChanged = transcriptItemChannel(stores.transcript, 'i-05000');
  const transcriptOther = transcriptItemChannel(stores.transcript, 'i-00001');
  const transcriptStructure = transcriptStructureChannel(stores.transcript);
  const transcriptMeta = transcriptMetaChannel(stores.transcript);
  const viewChanged = viewRowChannel(stores.transcript, stores.runs, row5000, noQuestionTools);
  const viewOther = viewRowChannel(stores.transcript, stores.runs, row1, noQuestionTools);
  const viewGroup = viewRowsChannel(stores.transcript, stores.runs, viewRows, noQuestionTools);
  const runsMeta = runsMetaIndexChannel(stores.runs);
  const runMeta = runMetaChannel(stores.runs, 'run-1');
  const runItemChanged = runItemChannel(stores.runs, 'run-1', 'i-05000');
  const runItemOther = runItemChannel(stores.runs, 'run-1', 'i-00001');
  const runStructure = runStructureChannel(stores.runs, 'run-1');
  const runIndex = runIdForSessionChannel(stores.runs, 'session-1');
  const liveRows = sessionLiveRowsChannel(stores.runs, 'session-1', 'run-1', null);
  const runActivity = runActivityChannel(stores.runs, 'run-1');

  const structureBefore = stores.transcript.getStructure();
  const runMetaIndexBefore = stores.runs.getRunMetaIndex();
  const runStructureBefore = stores.runs.getRunStructure('run-1');
  const liveRowsBefore = liveRows.getSnapshot();
  assert.equal(transcriptStructure.getSnapshot(), structureBefore);
  assert.equal(runsMeta.getSnapshot(), runMetaIndexBefore);
  assert.equal(runStructure.getSnapshot(), runStructureBefore);
  assert.equal(viewGroup.getSnapshot().length, 2);

  const counts = {
    transcriptChanged: 0,
    transcriptOther: 0,
    transcriptStructure: 0,
    transcriptMeta: 0,
    viewChanged: 0,
    viewOther: 0,
    viewGroup: 0,
    runsMeta: 0,
    runMeta: 0,
    runItemChanged: 0,
    runItemOther: 0,
    runStructure: 0,
    runIndex: 0,
    liveRows: 0,
    runActivity: 0,
  };
  const offs = [
    transcriptChanged.subscribe(() => {
      counts.transcriptChanged += 1;
      assert.equal(transcriptChanged.getSnapshot()?.id, 'i-05000');
    }),
    transcriptOther.subscribe(() => {
      counts.transcriptOther += 1;
    }),
    transcriptStructure.subscribe(() => {
      counts.transcriptStructure += 1;
    }),
    transcriptMeta.subscribe(() => {
      counts.transcriptMeta += 1;
    }),
    viewChanged.subscribe(() => {
      counts.viewChanged += 1;
    }),
    viewOther.subscribe(() => {
      counts.viewOther += 1;
    }),
    viewGroup.subscribe(() => {
      counts.viewGroup += 1;
    }),
    runsMeta.subscribe(() => {
      counts.runsMeta += 1;
    }),
    runMeta.subscribe(() => {
      counts.runMeta += 1;
    }),
    runItemChanged.subscribe(() => {
      counts.runItemChanged += 1;
    }),
    runItemOther.subscribe(() => {
      counts.runItemOther += 1;
    }),
    runStructure.subscribe(() => {
      counts.runStructure += 1;
    }),
    runIndex.subscribe(() => {
      counts.runIndex += 1;
    }),
    liveRows.subscribe(() => {
      counts.liveRows += 1;
    }),
    runActivity.subscribe(() => {
      counts.runActivity += 1;
    }),
  ];

  // Streaming: one transcript token update and one run block delta.
  stores.resetStats();
  const groupBefore = viewGroup.getSnapshot();
  stores.transcript.applyDelta({
    summary: summary(1),
    items: [
      {
        id: 'i-05000',
        kind: 'assistant',
        timestamp: null,
        turnId: 't-5000',
        blocks: [{ kind: 'text', text: 'line 5000 streamed' }],
      },
    ],
  });
  stores.runs.dispatch({
    type: 'event',
    message: msg('block_delta', {
      runId: 'run-1',
      itemId: 'i-05000',
      blockId: 'i-05000:0',
      channel: 'text',
      text: ' tok',
    }),
  });
  const groupAfter = viewGroup.getSnapshot();
  assert.notEqual(groupAfter, groupBefore);
  assert.equal(groupAfter[1], groupBefore[1], 'unchanged row item keeps its identity');
  assert.notEqual(groupAfter[0], groupBefore[0]);
  assert.equal(
    groupAfter[0]?.kind === 'assistant' && groupAfter[0].blocks[0]?.kind === 'text'
      ? groupAfter[0].blocks[0].text
      : null,
    'line 5000 streamed',
  );

  assert.equal(stores.transcript.stats?.entityCopies, 1);
  assert.equal(stores.transcript.stats?.orderCopies, 0);
  assert.equal(stores.transcript.stats?.fullScans, 0);
  assert.equal(stores.runs.stats?.entityCopies, 1);
  assert.equal(stores.runs.stats?.orderCopies, 0);
  assert.equal(stores.runs.stats?.topLevelCopies, 0);
  assert.equal(stores.runs.stats?.fullScans, 0);
  assert.equal(counts.transcriptChanged, 1);
  assert.equal(counts.transcriptOther, 0);
  assert.equal(counts.transcriptStructure, 0, 'assistant text change leaves the descriptor equal');
  assert.equal(counts.transcriptMeta, 0);
  assert.equal(counts.viewChanged, 1);
  assert.equal(counts.viewOther, 0);
  assert.equal(counts.viewGroup, 1);
  assert.equal(counts.runsMeta, 0, 'run meta index is untouched by token deltas');
  assert.equal(counts.runMeta, 0);
  assert.equal(counts.runItemChanged, 1);
  assert.equal(counts.runItemOther, 0);
  assert.equal(counts.runStructure, 0);
  assert.equal(counts.runIndex, 0);
  assert.equal(counts.liveRows, 0, 'token deltas change no live row descriptor');
  assert.equal(counts.runActivity, 1);
  assert.equal(stores.transcript.getStructure(), structureBefore);
  assert.equal(stores.runs.getRunMetaIndex(), runMetaIndexBefore);
  assert.equal(stores.runs.getRunStructure('run-1'), runStructureBefore);
  assert.equal(liveRows.getSnapshot(), liveRowsBefore);
  assert.equal(runIndex.getSnapshot(), 'run-1');
  assert.ok(runActivity.getSnapshot() !== null);

  // Re-render the same production hooks after the stream: only the changed
  // item's selector misses, and still no detail materialization/top-level copy.
  stores.resetStats();
  const second = renderToStaticMarkup(tree);
  const secondData = readProbe(second);
  assert.equal(secondData.transcriptText, 'line 5000 streamed');
  assert.equal(secondData.runItemText, 'line 5000 tok');
  assert.equal(secondData.viewText, 'line 5000 streamed');
  assert.equal(stores.transcript.stats?.fullScans, 0);
  assert.equal(stores.runs.stats?.topLevelCopies, 0);
  assert.ok((stores.transcript.stats?.selectorVisits ?? 0) <= 4);
  assert.ok((stores.runs.stats?.selectorVisits ?? 0) <= 4);

  for (const off of offs) off();
  stores.dispose();
});

test('client store channels bound inactive per-entity cache and release on dispose', () => {
  const store = new SessionListStore();
  const first = sessionEntityChannel(store, 's-0');
  for (let i = 0; i < 1000; i += 1) sessionEntityChannel(store, `s-${i + 1}`);
  assert.notEqual(sessionEntityChannel(store, 's-0'), first, 'least recently used inactive channel is evicted');

  const active = sessionEntityChannel(store, 'active');
  const off = active.subscribe(() => {});
  for (let i = 0; i < 1000; i += 1) sessionEntityChannel(store, `b-${i}`);
  assert.equal(sessionEntityChannel(store, 'active'), active, 'subscribed channel stays cached');
  off();
  for (let i = 0; i < 1000; i += 1) sessionEntityChannel(store, `c-${i}`);
  assert.notEqual(
    sessionEntityChannel(store, 'active'),
    active,
    'inactive channel becomes evictable after unsubscribe',
  );

  const beforeClear = sessionEntityChannel(store, 'persist');
  clearClientStoreChannels(store);
  assert.notEqual(sessionEntityChannel(store, 'persist'), beforeClear, 'clear drops cached channels');

  const stores = createClientStores();
  const cached = sessionEntityChannel(stores.sessions, 'x');
  stores.dispose();
  assert.notEqual(sessionEntityChannel(stores.sessions, 'x'), cached, 'store dispose clears channels');
});

test('currentTurnId changes notify run meta and activity channels and settle the old item', () => {
  const store = new RunsStore();
  store.dispatch({
    type: 'local-run',
    runId: 'r1',
    uuid: 'T_old',
    sessionId: 's1',
    cwd: '/repo',
    text: 'old',
    images: [],
    permissionMode: 'default',
  } as RunsAction);
  store.dispatch({
    type: 'event',
    message: msg('assistant_started', { runId: 'r1', itemId: 'a-old', timestamp: null, turnId: 'T_old' }),
  });
  store.dispatch({
    type: 'event',
    message: msg('block_started', {
      runId: 'r1',
      itemId: 'a-old',
      blockId: 'a-old:0',
      block: { kind: 'tool', id: 'tool-old', name: 'Read', input: { file_path: '/tmp/old.ts' }, running: true },
    }),
  });
  const meta = runMetaChannel(store, 'r1');
  const activity = runActivityChannel(store, 'r1');
  const item = runItemChannel(store, 'r1', 'a-old');
  assert.equal(activity.getSnapshot(), '读取 old.ts');
  assert.equal(meta.getSnapshot()?.currentTurnId, 'T_old');
  let metaCalls = 0;
  let activityCalls = 0;
  const offMeta = meta.subscribe(() => {
    metaCalls += 1;
  });
  const offActivity = activity.subscribe(() => {
    activityCalls += 1;
  });

  store.dispatch({
    type: 'event',
    message: msg('user_item', {
      runId: 'r1',
      turnStartedAt: '2026-01-01T00:00:01.000Z',
      turnActiveMs: 0,
      item: { kind: 'user', id: 'T_new', turnId: 'T_new', text: 'new', timestamp: null },
    }),
  });
  assert.equal(meta.getSnapshot()?.currentTurnId, 'T_new');
  assert.equal(metaCalls, 1);
  assert.equal(activity.getSnapshot(), '等待模型响应');
  assert.ok(activityCalls >= 1, 'the activity channel woke for the turn change');
  const old = item.getSnapshot();
  assert.equal(old?.kind === 'assistant' && old.blocks[0]?.kind === 'tool' && old.blocks[0].running, false);
  offMeta();
  offActivity();
  store.dispose();
});
