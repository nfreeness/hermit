import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block, Item, RunSnapshot, ServerMsg, TurnInfo } from '@hermit/protocol';
import {
  currentTurnEntryIndexFor,
  descFromItem,
  groupRowTurns,
  lastOpenQuestionDesc,
  mergeViewRows,
  type LiveRowRef,
  type RowDesc,
  type ViewRow,
} from '../../web/src/state/rowDesc.ts';
import {
  emptyRuns,
  runsReducer,
  sessionActivities,
  settleItemBlocks,
  settleStaleItemBlocks,
  type RunsAction,
  type RunsState,
  type RunView,
} from '../../web/src/state/runs.ts';
import { RunsStore } from '../../web/src/state/runsStore.ts';
import { lastServerRow } from '../../web/src/state/transcriptPage.ts';
import { awaitsModelResponse, currentStep, latestStep } from '../../web/src/utils/tools.ts';

/**
 * SDK frame-marker constraints for turn attribution (checked with the real
 * CLI): each user prompt turn's first API-request `message_start`, its first
 * assistant frame and its `result` carry top-level `user_message_uuid` and/or
 * `user_message_uuids`; repeated `system`/`thinking_tokens` frames carry the
 * single value, `system`/`init` and `system`/`status` carry the array, and
 * follow-up requests, block/tool/user frames carry none. A wake-up turn's
 * first frame has no marker and its result has no uuid
 * (`origin: task-notification`, `num_turns: 1`).
 * - In a merged batch `user_message_uuid` is the last member and
 *   `user_message_uuids` lists every member; the singular value wins.
 * - Without markers and with out-of-order frames, attribution cannot be
 *   derived from the frames alone.
 */

type AssistantItem = Extract<Item, { kind: 'assistant' }>;
type UserItem = Extract<Item, { kind: 'user' }>;
type NoticeItem = Extract<Item, { kind: 'notice' }>;
type QuestionItem = Extract<Item, { kind: 'question' }>;
type CompactItem = Extract<Item, { kind: 'compact' }>;

function userItem(id: string, turnId?: string, text = id): UserItem {
  return {
    kind: 'user',
    id,
    text,
    timestamp: null,
    ...(turnId ? { turnId } : {}),
  };
}

function assistantItem(
  id: string,
  turnId?: string,
  blocks: Block[] = [{ kind: 'text', text: id }],
  messageId: string = id,
): AssistantItem {
  return {
    kind: 'assistant',
    id,
    timestamp: null,
    blocks,
    messageId,
    ...(turnId ? { turnId } : {}),
  };
}

function noticeItem(id: string, turnId?: string, local = false): NoticeItem {
  return {
    kind: 'notice',
    id,
    timestamp: null,
    text: id,
    level: 'info',
    ...(turnId ? { turnId } : {}),
    ...(local ? { local: true as const } : {}),
  };
}

function questionItem(id: string, turnId?: string, extra: Record<string, unknown> = {}): QuestionItem {
  return {
    kind: 'question',
    id,
    timestamp: null,
    questions: [{ question: 'ok?', header: 'H', multiSelect: false, options: [] }],
    ...(turnId ? { turnId } : {}),
    ...extra,
  } as QuestionItem;
}

function compactItem(id: string, turnId?: string): CompactItem {
  return {
    kind: 'compact',
    id,
    timestamp: null,
    trigger: 'auto',
    ...(turnId ? { turnId } : {}),
  };
}

function detailRowsOf(items: Item[]): RowDesc[] {
  return items.map((item) => descFromItem(item));
}

function liveRowsOf(items: Item[], runId = 'run-live'): LiveRowRef[] {
  return items.map((item) => ({ runId, desc: descFromItem(item) }));
}

function rowIds(rows: readonly ViewRow[]): string[] {
  return rows.map((row) => row.key);
}

function turnIds(entries: ReturnType<typeof groupRowTurns>): string[] {
  return entries.flatMap((entry) => (entry.kind === 'turn' ? [entry.turnId ?? 'null'] : []));
}

function lastTurnId(entries: ReturnType<typeof groupRowTurns>): string | null | undefined {
  const last = entries[entries.length - 1];
  return last?.kind === 'turn' ? last.turnId : undefined;
}

function turnInfo(id: string, startedAt: string, durationMs?: number): TurnInfo {
  return {
    id,
    startedAt,
    endedAt: null,
    source: durationMs !== undefined ? 'native' : 'span',
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function merge(
  detail: Item[],
  live: Item[],
  options: { currentTurnId?: string; userDedupe?: 'content' | 'id'; leadUserIds?: ReadonlySet<string> } = {},
) {
  return mergeViewRows(detailRowsOf(detail), liveRowsOf(live), options);
}

// ---------------------------------------------------------------------------
// mergeViewRows: turn anchoring

test('incident: old-turn live residue anchors to the old block and keeps the new turn last', () => {
  const detail = [
    userItem('T_old', 'T_old', 'first'),
    assistantItem('a_old_detail', 'T_old', [{ kind: 'text', text: 'old done' }], 'm_old'),
    userItem('T_new', 'T_new', 'second'),
    assistantItem('a_new_detail', 'T_new', [{ kind: 'text', text: 'new partial' }], 'm_new'),
  ];
  const live = [
    assistantItem('a_old_live', 'T_old', [{ kind: 'text', text: 'old late' }], 'm_old_late'),
    assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'new more' }], 'm_new_live'),
  ];
  const rows = merge(detail, live, { currentTurnId: 'T_new' });
  assert.deepEqual(rowIds(rows), ['T_old', 'a_old_detail', 'a_old_live', 'T_new', 'a_new_detail', 'a_new_live']);
  const turnsById = new Map([
    ['T_old', turnInfo('T_old', '2026-01-01T00:00:00.000Z', 194_000)],
    ['T_new', turnInfo('T_new', '2026-01-01T00:03:20.000Z')],
  ]);
  const entries = groupRowTurns(rows, turnsById);
  assert.deepEqual(turnIds(entries), ['T_old', 'T_new']);
  const lastTurn = entries[entries.length - 1];
  assert.equal(lastTurn?.kind === 'turn' && lastTurn.turnId, 'T_new');
  // The old group resolves to the old turn metadata (3m14s), not a new group.
  assert.equal(turnsById.get('T_old')?.durationMs, 194_000);
  assert.equal(entries.filter((entry) => entry.kind === 'turn' && entry.turnId === 'T_new').length, 1);
});

test('scenario 1: detail carries only the current turn and live has a late old assistant', () => {
  for (const variant of ['with-user', 'assistant-only'] as const) {
    const detail =
      variant === 'with-user'
        ? [
            userItem('T_new', 'T_new', 'second'),
            assistantItem('a_new_detail', 'T_new', [{ kind: 'text', text: 'new partial' }], 'm_new'),
          ]
        : [assistantItem('a_new_detail', 'T_new', [{ kind: 'text', text: 'new partial' }], 'm_new')];
    const liveOrderings = [
      [
        userItem('T_new', 'T_new', 'second'),
        assistantItem('a_old_late', 'T_old', [{ kind: 'text', text: 'old late' }], 'm_old_late'),
        assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'new more' }], 'm_new_live'),
      ],
      [
        assistantItem('a_old_late', 'T_old', [{ kind: 'text', text: 'old late' }], 'm_old_late'),
        userItem('T_new', 'T_new', 'second'),
        assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'new more' }], 'm_new_live'),
      ],
    ];
    for (const live of liveOrderings) {
      const rows = merge(detail, live, { currentTurnId: 'T_new' });
      assert.deepEqual(rowIds(rows), ['a_old_late', 'T_new', 'a_new_detail', 'a_new_live'], `${variant} live order`);
      const entries = groupRowTurns(rows);
      assert.deepEqual(turnIds(entries), ['T_old', 'T_new']);
      assert.equal(lastTurnId(entries), 'T_new');
    }
  }
});

test('scenario 2: old residue sits after the trailing old block and before the new prompt', () => {
  const detail = [
    userItem('T_old', 'T_old', 'first'),
    assistantItem('a_old_detail', 'T_old', [{ kind: 'text', text: 'old done' }], 'm_old'),
  ];
  const liveOrderings = [
    [
      userItem('T_new', 'T_new', 'second'),
      assistantItem('a_old_late', 'T_old', [{ kind: 'text', text: 'old late' }], 'm_old_late'),
      assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'new live' }], 'm_new_live'),
    ],
    [
      assistantItem('a_old_late', 'T_old', [{ kind: 'text', text: 'old late' }], 'm_old_late'),
      userItem('T_new', 'T_new', 'second'),
      assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'new live' }], 'm_new_live'),
    ],
  ];
  for (const live of liveOrderings) {
    const rows = merge(detail, live, { currentTurnId: 'T_new' });
    assert.deepEqual(rowIds(rows), ['T_old', 'a_old_detail', 'a_old_late', 'T_new', 'a_new_live']);
    assert.deepEqual(turnIds(groupRowTurns(rows)), ['T_old', 'T_new']);
  }

  // Old prompt opener missing from the transcript window: when live has it,
  // it goes in front of the old block; when not, the old block leads.
  const detailNoOpener = [assistantItem('a_old_detail', 'T_old', [{ kind: 'text', text: 'old done' }], 'm_old')];
  const liveWithOpener = [
    userItem('T_old', 'T_old', 'first'),
    userItem('T_new', 'T_new', 'second'),
    assistantItem('a_old_late', 'T_old', [{ kind: 'text', text: 'old late' }], 'm_old_late'),
    assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'new live' }], 'm_new_live'),
  ];
  assert.deepEqual(rowIds(merge(detailNoOpener, liveWithOpener, { currentTurnId: 'T_new' })), [
    'T_old',
    'a_old_detail',
    'a_old_late',
    'T_new',
    'a_new_live',
  ]);
  const liveWithoutOpener = liveWithOpener.slice(1);
  assert.deepEqual(rowIds(merge(detailNoOpener, liveWithoutOpener, { currentTurnId: 'T_new' })), [
    'a_old_detail',
    'a_old_late',
    'T_new',
    'a_new_live',
  ]);
});

test('scenario 4: untagged, empty, lagging and trimmed windows place old residue safely', () => {
  const live = [
    userItem('T_new', 'T_new', 'new'),
    assistantItem('a_old_late', 'T_old', [{ kind: 'text', text: 'old late' }], 'm_old_late'),
    assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'new live' }], 'm_new_live'),
  ];

  // Detail has only an untagged row.
  assert.deepEqual(rowIds(merge([noticeItem('n0')], live, { currentTurnId: 'T_new' })), [
    'n0',
    'a_old_late',
    'T_new',
    'a_new_live',
  ]);

  // Empty detail.
  assert.deepEqual(rowIds(merge([], live, { currentTurnId: 'T_new' })), ['a_old_late', 'T_new', 'a_new_live']);

  // Detail lags behind: T1 on disk, live carries old T2 and current T3.
  const lagDetail = [userItem('T1', 'T1', 'one'), assistantItem('a1', 'T1', [{ kind: 'text', text: 'one' }], 'm1')];
  const lagLive = [
    userItem('T3', 'T3', 'three'),
    assistantItem('a2', 'T2', [{ kind: 'text', text: 'two' }], 'm2'),
    assistantItem('a3', 'T3', [{ kind: 'text', text: 'three' }], 'm3'),
  ];
  const lagRows = merge(lagDetail, lagLive, { currentTurnId: 'T3' });
  assert.deepEqual(rowIds(lagRows), ['T1', 'a1', 'a2', 'T3', 'a3']);
  assert.deepEqual(turnIds(groupRowTurns(lagRows)), ['T1', 'T2', 'T3']);

  // Window was trimmed to earlier history plus the current turn block.
  const historyDetail = [
    userItem('T0', 'T0', 'zero'),
    assistantItem('a0', 'T0', [{ kind: 'text', text: 'zero' }], 'm0'),
    assistantItem('a_new_detail', 'T_new', [{ kind: 'text', text: 'new partial' }], 'm_new'),
  ];
  const historyRows = merge(historyDetail, live, { currentTurnId: 'T_new' });
  assert.deepEqual(rowIds(historyRows), ['T0', 'a0', 'a_old_late', 'T_new', 'a_new_detail', 'a_new_live']);
  assert.deepEqual(turnIds(groupRowTurns(historyRows)), ['T0', 'T_old', 'T_new']);

  // Partial trim leaves only the tail row of the old turn.
  const tailDetail = [assistantItem('a_old_tail', 'T_old', [{ kind: 'text', text: 'old tail' }], 'm_old_tail')];
  assert.deepEqual(rowIds(merge(tailDetail, live, { currentTurnId: 'T_new' })), [
    'a_old_tail',
    'a_old_late',
    'T_new',
    'a_new_live',
  ]);
});

test('scenario 5: native goal auto turns keep lead prompts and the current turn last', () => {
  const lead = new Set(['goal-lead']);

  for (const withOldLate of [true, false]) {
    // Detail already carries the current auto turn; live has the lead row and
    // a matching current assistant (matched by message id).
    const detail = [assistantItem('a_auto2_detail', 'T_auto2', [{ kind: 'text', text: 'a2' }], 'm_auto2')];
    const live = [
      userItem('goal-lead', 'T_auto2', '/goal'),
      ...(withOldLate
        ? [assistantItem('a_auto1_late', 'T_auto1', [{ kind: 'text', text: 'late' }], 'm_auto1_late')]
        : []),
      assistantItem('a_auto2_live', 'T_auto2', [{ kind: 'text', text: 'a2 live' }], 'm_auto2'),
    ];
    const rows = merge(detail, live, { currentTurnId: 'T_auto2', leadUserIds: lead });
    assert.deepEqual(
      rowIds(rows),
      withOldLate ? ['a_auto1_late', 'goal-lead', 'a_auto2_detail'] : ['goal-lead', 'a_auto2_detail'],
    );
    const entries = groupRowTurns(rows);
    assert.equal(lastTurnId(entries), 'T_auto2');
    if (withOldLate) assert.deepEqual(turnIds(entries), ['T_auto1', 'T_auto2']);
  }

  for (const withOldLate of [true, false]) {
    // Detail ends on the old auto turn; the current auto turn is live-only.
    const detail = [assistantItem('a_auto1_detail', 'T_auto1', [{ kind: 'text', text: 'a1' }], 'm_auto1')];
    const live = [
      userItem('goal-lead', 'T_auto2', '/goal'),
      ...(withOldLate
        ? [assistantItem('a_auto1_late', 'T_auto1', [{ kind: 'text', text: 'late' }], 'm_auto1_late')]
        : []),
      assistantItem('a_auto2_live', 'T_auto2', [{ kind: 'text', text: 'a2 live' }], 'm_auto2_live'),
    ];
    const rows = merge(detail, live, { currentTurnId: 'T_auto2', leadUserIds: lead });
    assert.deepEqual(
      rowIds(rows),
      withOldLate
        ? ['a_auto1_detail', 'a_auto1_late', 'goal-lead', 'a_auto2_live']
        : ['a_auto1_detail', 'goal-lead', 'a_auto2_live'],
    );
    const entries = groupRowTurns(rows);
    assert.equal(lastTurnId(entries), 'T_auto2');
    if (withOldLate) assert.deepEqual(turnIds(entries), ['T_auto1', 'T_auto2']);
  }
});

test('scenario 6: old late owners never usurp, order is stable, and merging is idempotent', () => {
  const currentDetail = [
    userItem('T_new', 'T_new', 'new'),
    assistantItem('a_new_detail', 'T_new', [{ kind: 'text', text: 'new' }], 'm_new'),
  ];

  // A single old leftover sitting at the tail of the live rows.
  const rows = merge(currentDetail, [assistantItem('a_old_late', 'T_old', [{ kind: 'text', text: 'late' }], 'm_old')], {
    currentTurnId: 'T_new',
  });
  assert.deepEqual(rowIds(rows), ['a_old_late', 'T_new', 'a_new_detail']);
  assert.deepEqual(turnIds(groupRowTurns(rows)), ['T_old', 'T_new']);

  // Multiple old leftovers sharing the anchor keep their live order.
  const many = merge(
    currentDetail,
    [
      assistantItem('a_old_1', 'T_old', [{ kind: 'text', text: '1' }], 'm_old_1'),
      assistantItem('a_old_2', 'T_old', [{ kind: 'text', text: '2' }], 'm_old_2'),
      assistantItem('a_old_3', 'T_old2', [{ kind: 'text', text: '3' }], 'm_old_3'),
    ],
    { currentTurnId: 'T_new' },
  );
  assert.deepEqual(rowIds(many), ['a_old_1', 'a_old_2', 'a_old_3', 'T_new', 'a_new_detail']);

  // No leftovers: every live row matches a detail row by message id or
  // content, so the detail order and length are untouched (empty buckets).
  const matchedDetail = [
    userItem('T_new', 'T_new', 'new'),
    assistantItem('a_new_1', 'T_new', [{ kind: 'text', text: 'one' }], 'm_new_1'),
    assistantItem('a_new_2', 'T_new', [{ kind: 'text', text: 'two' }], 'm_new_2'),
  ];
  const matchedLive = [
    userItem('T_new', 'T_new', 'new'),
    assistantItem('live_1', 'T_new', [{ kind: 'text', text: 'one live' }], 'm_new_1'),
    assistantItem('live_2', 'T_new', [{ kind: 'text', text: 'two live' }], 'm_new_2'),
  ];
  const matched = merge(matchedDetail, matchedLive, { currentTurnId: 'T_new' });
  assert.deepEqual(rowIds(matched), ['T_new', 'a_new_1', 'a_new_2']);
  assert.equal(matched[1]?.merged, 'assistant');
  assert.equal(matched[1]?.liveItemId, 'live_1');
  assert.equal(matched[2]?.merged, 'assistant');

  // Idempotent: feeding the merged rows' descriptors back as detail yields
  // the same order.
  const again = mergeViewRows(
    matched.map((row) => row.desc),
    liveRowsOf(matchedLive),
    { currentTurnId: 'T_new' },
  );
  assert.deepEqual(rowIds(again), ['T_new', 'a_new_1', 'a_new_2']);

  // A residual row already present in detail by message id is never duplicated.
  const residualDetail = [
    userItem('T_new', 'T_new', 'new'),
    assistantItem('detail_residual', 'T_new', [{ kind: 'text', text: 'a' }], 'm_res'),
  ];
  const residual = merge(
    residualDetail,
    [assistantItem('live_residual', 'T_new', [{ kind: 'text', text: 'b' }], 'm_res')],
    { currentTurnId: 'T_new' },
  );
  assert.deepEqual(rowIds(residual), ['T_new', 'detail_residual']);
  assert.equal(residual[1]?.merged, 'assistant');
});

test('scenario 7: untagged notices and optimistic questions stay trailing singles without demoting the turn', () => {
  const detail = [
    userItem('T_new', 'T_new', 'new'),
    assistantItem('a_new_detail', 'T_new', [{ kind: 'text', text: 'reply' }], 'm_new'),
  ];
  const stateNotice = noticeItem('notice-state');
  const hookNotice = noticeItem('notice-hook');
  const optimisticQuestion = questionItem('question-live-q1', undefined, { toolUseId: 'tu-q' });

  const rows = merge(
    detail,
    [
      assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'more' }], 'm_new_live'),
      optimisticQuestion,
      stateNotice,
      hookNotice,
    ],
    { currentTurnId: 'T_new' },
  );
  assert.deepEqual(rowIds(rows), [
    'T_new',
    'a_new_detail',
    'a_new_live',
    'question-live-q1',
    'notice-state',
    'notice-hook',
  ]);

  const entries = groupRowTurns(rows);
  const index = currentTurnEntryIndexFor(entries, 'T_new');
  assert.equal(index, 1);
  assert.notEqual(index, entries.length - 1, 'trailing untagged singles follow the current turn');
  const isCurrentTurn = (entryIndex: number) => {
    const entry = entries[entryIndex];
    return entry?.kind === 'turn' && entryIndex === index;
  };
  assert.equal(isCurrentTurn(index), true);
  // The old "last entry" rule would have marked the trailing notice as the turn.
  const oldLastIndex = entries.length - 1;
  assert.equal(oldLastIndex === index, false);
  assert.equal(entries[oldLastIndex]?.kind, 'single');

  const hasCurrentTurnEntry = index >= 0 && entries[index]?.kind === 'turn';
  const running = true;
  const showRunningIndicator = running && !hasCurrentTurnEntry;
  assert.equal(showRunningIndicator, false);

  // Pending question binds by row identity, so a trailing notice does not steal it.
  const pendingQuestionRow = lastOpenQuestionDesc(rows);
  assert.equal(pendingQuestionRow?.desc.id, 'question-live-q1');
  const standalone = entries.filter((entry) => entry.kind === 'single');
  const bound = standalone.filter(
    (entry) => entry.kind === 'single' && entry.row.desc.id === pendingQuestionRow?.desc.id,
  );
  assert.deepEqual(
    bound.map((entry) => (entry.kind === 'single' ? entry.row.desc.id : '')),
    ['question-live-q1'],
  );
  assert.equal(
    bound.some((entry) => entry.kind === 'single' && entry.row.desc.id === 'notice-hook'),
    false,
  );

  // Reversed live order keeps the question after the notice but still binds
  // by identity rather than by tail position.
  const reversed = merge([detail[0]!, detail[1]!], [stateNotice, optimisticQuestion], { currentTurnId: 'T_new' });
  assert.deepEqual(rowIds(reversed), ['T_new', 'a_new_detail', 'notice-state', 'question-live-q1']);
  assert.equal(lastOpenQuestionDesc(reversed)?.desc.id, 'question-live-q1');
});

test('scenario 7: a current turn without assistant rows is not the old turn, and the indicator shows', () => {
  const detail = [
    userItem('T_old', 'T_old', 'old'),
    assistantItem('a_old', 'T_old', [{ kind: 'text', text: 'old' }], 'm_old'),
  ];
  const rows = merge(detail, [userItem('T_new', 'T_new', 'new'), noticeItem('n1')], { currentTurnId: 'T_new' });
  assert.deepEqual(rowIds(rows), ['T_old', 'a_old', 'T_new', 'n1']);
  const entries = groupRowTurns(rows);
  assert.equal(currentTurnEntryIndexFor(entries, 'T_new'), -1);
  const oldTurnIndex = entries.findIndex((entry) => entry.kind === 'turn' && entry.turnId === 'T_old');
  assert.ok(oldTurnIndex >= 0);
  const currentIndex = currentTurnEntryIndexFor(entries, 'T_new');
  assert.equal(oldTurnIndex === currentIndex, false);
  const hasCurrentTurnEntry = currentIndex >= 0 && entries[currentIndex]?.kind === 'turn';
  assert.equal(hasCurrentTurnEntry, false);
  assert.equal(
    true && !hasCurrentTurnEntry,
    true,
    'the running indicator still shows while awaiting the first assistant row',
  );
});

test('currentTurnEntryIndexFor falls back to the last entry without a current turn id', () => {
  const entries = [
    { kind: 'turn' as const, id: 'turn:a1', parts: [], turnId: 'T1', startedAt: null },
    {
      kind: 'single' as const,
      row: {
        key: 'n1',
        desc: descFromItem(noticeItem('n1')),
        detailId: 'n1',
        liveRunId: null,
        liveItemId: null,
        merged: null,
      },
    },
  ];
  assert.equal(currentTurnEntryIndexFor(entries, undefined), entries.length - 1);
  assert.equal(currentTurnEntryIndexFor(entries, ''), entries.length - 1);
  assert.equal(currentTurnEntryIndexFor(entries, 'T1'), 0);
  assert.equal(currentTurnEntryIndexFor([], 'T1'), -1);
});

test('scenario 8: missing currentTurnId keeps legacy tail append; the derived id takes the anchored path', () => {
  const detail = [
    userItem('T_old', 'T_old', 'first'),
    assistantItem('a_old_detail', 'T_old', [{ kind: 'text', text: 'old done' }], 'm_old'),
  ];
  const live = [
    userItem('T_new', 'T_new', 'second'),
    assistantItem('a_old_late', 'T_old', [{ kind: 'text', text: 'old late' }], 'm_old_late'),
    assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'new live' }], 'm_new_live'),
  ];
  const legacy = merge(detail, live);
  assert.deepEqual(rowIds(legacy), ['T_old', 'a_old_detail', 'T_new', 'a_old_late', 'a_new_live']);
  assert.deepEqual(rowIds(merge(detail, live, { currentTurnId: '' })), rowIds(legacy));

  // The same input with the event-derived current turn takes the v3 path.
  const derived = merge(detail, live, { currentTurnId: 'T_new' });
  assert.deepEqual(rowIds(derived), ['T_old', 'a_old_detail', 'a_old_late', 'T_new', 'a_new_live']);
  assert.deepEqual(turnIds(groupRowTurns(derived)), ['T_old', 'T_new']);
});

test('regressions: id dedupe, question-only tools, compact dividers and lead users still work when anchored', () => {
  // userDedupe: 'id' keeps same-text prompts with different ids and still drops the same id.
  const dedupeDetail = [userItem('u-old', 'T_new', 'same words')];
  const dedupeLive = [userItem('u-new', 'T_new', 'same words')];
  assert.equal(merge(dedupeDetail, dedupeLive, { currentTurnId: 'T_new' }).length, 1);
  assert.deepEqual(rowIds(merge(dedupeDetail, dedupeLive, { currentTurnId: 'T_new', userDedupe: 'id' })), [
    'u-old',
    'u-new',
  ]);
  assert.deepEqual(
    rowIds(
      merge([userItem('u-old', 'T_new', 'same words')], [userItem('u-old', 'T_new', 'same words')], {
        currentTurnId: 'T_new',
        userDedupe: 'id',
      }),
    ),
    ['u-old'],
  );

  // A live assistant whose only tools are question tool ids is a duplicate of
  // the question row and is filtered out.
  const questionDetail = [questionItem('q1', 'T_new', { toolUseId: 'tu-q' }), userItem('T_new', 'T_new', 'new')];
  const toolOnly = assistantItem(
    'a_tool_only',
    'T_new',
    [{ kind: 'tool', id: 'tu-q', name: 'AskUserQuestion', input: {}, running: false }],
    'm_tool_only',
  );
  assert.deepEqual(rowIds(merge(questionDetail, [toolOnly], { currentTurnId: 'T_new' })), ['q1', 'T_new']);

  // Compact dividers stay inside the current turn and the live row remains part of it.
  const compactDetail = [
    userItem('T_new', 'T_new', 'new'),
    assistantItem('a_new_detail', 'T_new', [{ kind: 'text', text: 'partial' }], 'm_new'),
    compactItem('c1', 'T_new'),
  ];
  const compactRows = merge(
    compactDetail,
    [assistantItem('a_new_live', 'T_new', [{ kind: 'text', text: 'more' }], 'm_new_live')],
    { currentTurnId: 'T_new' },
  );
  assert.deepEqual(rowIds(compactRows), ['T_new', 'a_new_detail', 'c1', 'a_new_live']);
  const compactEntries = groupRowTurns(compactRows);
  const compactTurn = compactEntries.find((entry) => entry.kind === 'turn');
  assert.ok(compactTurn?.kind === 'turn');
  assert.deepEqual(
    compactTurn.parts.map((part) => part.kind),
    ['items', 'divider', 'items'],
  );
  assert.equal(currentTurnEntryIndexFor(compactEntries, 'T_new'), compactEntries.indexOf(compactTurn));

  // leadUserIds inserts a live lead prompt before the matched detail turn even
  // while anchoring old residue.
  const leadDetail = [userItem('u1', 'T1', 'one'), assistantItem('a1', 'T1', [{ kind: 'text', text: 'one' }], 'm1')];
  const leadLive = [
    userItem('lead-user', 'T1', 'lead'),
    assistantItem('a1-live', 'T1', [{ kind: 'text', text: 'one live' }], 'm1'),
  ];
  const leadRows = merge(leadDetail, leadLive, { currentTurnId: 'T1', leadUserIds: new Set(['lead-user']) });
  assert.deepEqual(rowIds(leadRows), ['lead-user', 'u1', 'a1']);
});

test('large anchored merge stays linear in detail and live row count', () => {
  const detail: RowDesc[] = [];
  const oldLive: LiveRowRef[] = [];
  const currentLive: LiveRowRef[] = [];
  const DETAIL = 4000;
  const OLD = 2000;
  const CURRENT = 2000;
  for (let i = 0; i < DETAIL; i += 1) {
    detail.push(descFromItem(assistantItem(`d-${i}`, 'T_old', [{ kind: 'text', text: `d${i}` }], `md-${i}`)));
  }
  for (let i = 0; i < OLD; i += 1) {
    oldLive.push({ runId: 'run-live', desc: descFromItem(assistantItem(`old-${i}`, 'T_old', [], `mo-${i}`)) });
  }
  for (let i = 0; i < CURRENT; i += 1) {
    currentLive.push({ runId: 'run-live', desc: descFromItem(assistantItem(`cur-${i}`, 'T_new', [], `mc-${i}`)) });
  }
  const started = performance.now();
  const rows = mergeViewRows(detail, [...oldLive, ...currentLive], { currentTurnId: 'T_new' });
  const elapsed = performance.now() - started;
  assert.equal(rows.length, DETAIL + OLD + CURRENT);
  assert.equal(rows[0]?.key, 'd-0');
  assert.equal(rows[DETAIL - 1]?.key, `d-${DETAIL - 1}`);
  assert.equal(rows[DETAIL]?.key, 'old-0');
  assert.equal(rows[DETAIL + OLD - 1]?.key, `old-${OLD - 1}`);
  assert.equal(rows[DETAIL + OLD]?.key, 'cur-0');
  assert.equal(rows[rows.length - 1]?.key, `cur-${CURRENT - 1}`);
  assert.ok(elapsed < 2000, `expected linear merge under 2s, took ${elapsed.toFixed(1)}ms`);
});

// ---------------------------------------------------------------------------
// reducer: currentTurnId sources, snapshots, hello truncation and resync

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

function fromSnapshot(overrides: Partial<RunSnapshot> = {}): RunsState {
  return runsReducer(emptyRuns, { type: 'run-snapshot', runs: [snapshotRun(overrides)] });
}

function helloAction(run: RunSnapshot): RunsAction {
  return {
    type: 'hello',
    message: {
      type: 'hello',
      tokenRequired: false,
      revision: 1,
      runs: [run],
      approvals: [],
      questions: [],
      telemetry: { totalCostUsd: 0, turns: 0, durationMs: 0 },
      models: {},
    },
  } as unknown as RunsAction;
}

function message(type: string, fields: Record<string, unknown> = {}): ServerMsg {
  return { type, ...fields } as unknown as ServerMsg;
}

function send(state: RunsState, msg: ServerMsg): RunsState {
  return runsReducer(state, { type: 'event', message: msg });
}

function sendEvent(state: RunsState, type: string, fields: Record<string, unknown> = {}): RunsState {
  return send(state, message(type, fields));
}

test('reducer: local-run sets currentTurnId and events update or derive it', () => {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'r1',
    uuid: 'T_local',
    sessionId: 's1',
    cwd: '/repo',
    text: 'hello',
    images: [],
    permissionMode: 'default',
  });
  assert.equal(state.runs.r1?.currentTurnId, 'T_local');

  // New server: field names the current turn; the event's own turn matches.
  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    turnStartedAt: '2026-01-01T00:00:01.000Z',
    turnActiveMs: 0,
    currentTurnId: 'T_new',
    item: { kind: 'user', id: 'T_new', turnId: 'T_new', text: 'new', timestamp: '2026-01-01T00:00:01.000Z' },
  });
  assert.equal(state.runs.r1?.currentTurnId, 'T_new');

  state = sendEvent(state, 'assistant_started', {
    runId: 'r1',
    itemId: 'a-new',
    timestamp: null,
    turnId: 'T_new2',
    currentTurnId: 'T_new2',
  });
  assert.equal(state.runs.r1?.currentTurnId, 'T_new2');

  // Old server without the field derives it from the event's own turn id.
  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    item: { kind: 'user', id: 'T_old_srv', turnId: 'T_old_srv', text: 'old server', timestamp: null },
  });
  assert.equal(state.runs.r1?.currentTurnId, 'T_old_srv');
  state = sendEvent(state, 'assistant_started', {
    runId: 'r1',
    itemId: 'a-old-srv',
    timestamp: null,
    turnId: 'T_old_srv2',
  });
  assert.equal(state.runs.r1?.currentTurnId, 'T_old_srv2');

  // Missing field and missing event turn keep the existing value.
  state = sendEvent(state, 'assistant_started', { runId: 'r1', itemId: 'a-untagged', timestamp: null });
  assert.equal(state.runs.r1?.currentTurnId, 'T_old_srv2');
  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    item: { kind: 'user', id: 'u-untagged', text: 'no turn', timestamp: null },
  });
  assert.equal(state.runs.r1?.currentTurnId, 'T_old_srv2');

  // A snapshot with no source at all does not get an explicit undefined key.
  const bare = sendEvent(fromSnapshot({ seedItems: [assistantItem('a0', undefined, [])] }), 'assistant_started', {
    runId: 'r1',
    itemId: 'a-bare',
    timestamp: null,
  });
  assert.equal('currentTurnId' in (bare.runs.r1 as object), false);
});

test('reducer: replaySnapshot takes the field as authoritative, derives from events, or leaves the key absent', () => {
  const fieldWins = fromSnapshot({
    currentTurnId: 'T_snap',
    events: [
      {
        type: 'user_item',
        runId: 'r1',
        item: { kind: 'user', id: 'T_event', turnId: 'T_event', text: 'event', timestamp: null },
      },
    ],
  });
  assert.equal(fieldWins.runs.r1?.currentTurnId, 'T_snap');

  const derived = fromSnapshot({
    events: [{ type: 'assistant_started', runId: 'r1', itemId: 'a1', timestamp: null, turnId: 'T_event' }],
  });
  assert.equal(derived.runs.r1?.currentTurnId, 'T_event');

  const absent = fromSnapshot({ seedItems: [assistantItem('a0', 'T_seed', [])] });
  assert.equal('currentTurnId' in (absent.runs.r1 as object), false);
});

test('reducer: run-snapshot merge keeps or overrides currentTurnId according to replay authority', () => {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'r1',
    uuid: 'T_local',
    sessionId: 's1',
    cwd: '/repo',
    text: 'old',
    images: [],
    permissionMode: 'default',
  });
  assert.equal(state.runs.r1?.currentTurnId, 'T_local');

  // Old server snapshot whose replayed events derive a newer turn overrides local.
  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [
      snapshotRun({
        events: [
          {
            type: 'user_item',
            runId: 'r1',
            item: { kind: 'user', id: 'T_event', turnId: 'T_event', text: 'event', timestamp: null },
          },
        ],
      }),
    ],
  });
  assert.equal(state.runs.r1?.currentTurnId, 'T_event');

  // Old server snapshot with no field and no deriving event keeps the existing value.
  state = runsReducer(state, { type: 'run-snapshot', runs: [snapshotRun({ events: [] })] });
  assert.equal(state.runs.r1?.currentTurnId, 'T_event');

  // Snapshot field overrides both the replayed derived value and existing.
  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [
      snapshotRun({
        currentTurnId: 'T_field',
        events: [
          {
            type: 'user_item',
            runId: 'r1',
            item: { kind: 'user', id: 'T_derived', turnId: 'T_derived', text: 'event', timestamp: null },
          },
        ],
      }),
    ],
  });
  assert.equal(state.runs.r1?.currentTurnId, 'T_field');
});

test('reducer: hello truncation preserves existing currentTurnId only when replay has none', () => {
  function localState() {
    return runsReducer(emptyRuns, {
      type: 'local-run',
      runId: 'r1',
      uuid: 'T_existing',
      sessionId: 's1',
      cwd: '/repo',
      text: 'old',
      images: [],
      permissionMode: 'default',
    });
  }

  // Truncated, no field, no deriving event: existing value survives.
  const kept = runsReducer(localState(), helloAction(snapshotRun({ truncated: true, events: [] })));
  assert.equal(kept.runs.r1?.currentTurnId, 'T_existing');

  // Truncated replay derives a newer turn: derivation wins over existing.
  const derived = runsReducer(
    localState(),
    helloAction(
      snapshotRun({
        truncated: true,
        events: [{ type: 'assistant_started', runId: 'r1', itemId: 'a1', timestamp: null, turnId: 'T_derived' }],
      }),
    ),
  );
  assert.equal(derived.runs.r1?.currentTurnId, 'T_derived');

  // Truncated snapshot field wins over replayed derivation.
  const field = runsReducer(
    localState(),
    helloAction(
      snapshotRun({
        truncated: true,
        currentTurnId: 'T_field',
        events: [{ type: 'assistant_started', runId: 'r1', itemId: 'a1', timestamp: null, turnId: 'T_derived' }],
      }),
    ),
  );
  assert.equal(field.runs.r1?.currentTurnId, 'T_field');

  // Truncated with neither existing nor replay value: stay absent, no guess.
  const bareExisting = fromSnapshot({ seedItems: [assistantItem('a0', 'T_seed', [])] });
  assert.equal('currentTurnId' in (bareExisting.runs.r1 as object), false);
  const bare = runsReducer(bareExisting, helloAction(snapshotRun({ truncated: true, events: [] })));
  assert.equal('currentTurnId' in (bare.runs.r1 as object), false);

  // Non-truncated hello replaces wholesale: the old value is not carried over.
  const replaced = runsReducer(localState(), helloAction(snapshotRun({ events: [] })));
  assert.equal('currentTurnId' in (replaced.runs.r1 as object), false);
  assert.equal(replaced.runs.r1?.local, true);

  const replacedWithField = runsReducer(
    localState(),
    helloAction(snapshotRun({ currentTurnId: 'T_field', events: [] })),
  );
  assert.equal(replacedWithField.runs.r1?.currentTurnId, 'T_field');
});

test('reducer: run-resync reads the field and leaves the key absent when the snapshot omits it', () => {
  const existing = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'r1',
    uuid: 'T_local',
    sessionId: 's1',
    cwd: '/repo',
    text: 'old',
    images: [],
    permissionMode: 'default',
  });
  const withField = runsReducer(existing, {
    type: 'run-resync',
    payload: { version: 1, run: snapshotRun({ currentTurnId: 'T_resync' }), items: [] },
  } as RunsAction);
  assert.equal(withField.runs.r1?.currentTurnId, 'T_resync');

  const withoutField = runsReducer(existing, {
    type: 'run-resync',
    payload: { version: 1, run: snapshotRun({}), items: [] },
  } as RunsAction);
  assert.equal('currentTurnId' in (withoutField.runs.r1 as object), false);
});

// ---------------------------------------------------------------------------
// reducer: stale-turn gating, settlement and late block updates

const OLD_BLOCKS: Block[] = [
  { kind: 'thinking', text: '', done: false },
  { kind: 'tool', id: 'tool-old', name: 'Read', input: {}, running: true },
];
const CURRENT_BLOCKS: Block[] = [
  { kind: 'thinking', text: '', done: false },
  { kind: 'tool', id: 'tool-new', name: 'Bash', input: {}, running: true },
];

function blocksSettled(item: Item | undefined): boolean {
  if (item?.kind !== 'assistant') return false;
  return item.blocks.every((block) => {
    if (block.kind === 'thinking') return block.done === true;
    if (block.kind === 'tool') return block.running !== true;
    return true;
  });
}

test('reducer: settle helpers return the original reference when nothing changes', () => {
  const settledOld = assistantItem('a-settled', 'T_old', [
    { kind: 'thinking', text: 'done', done: true },
    { kind: 'tool', id: 'tool-1', name: 'Read', input: {}, running: false, result: 'ok', isError: false },
  ]);
  assert.equal(settleStaleItemBlocks(settledOld, 'T_new'), settledOld);
  const user = userItem('u1', 'T_old');
  assert.equal(settleStaleItemBlocks(user, 'T_new'), user);
  assert.equal(settleStaleItemBlocks(settledOld, undefined), settledOld);
  assert.equal(settleStaleItemBlocks(settledOld, 'T_old'), settledOld);
  const untagged = assistantItem('a-untagged', undefined, [{ kind: 'thinking', text: '', done: false }]);
  assert.equal(settleStaleItemBlocks(untagged, 'T_new'), untagged);

  const unfinished = assistantItem('a-unfinished', 'T_old', OLD_BLOCKS);
  const settled = settleStaleItemBlocks(unfinished, 'T_new');
  assert.notEqual(settled, unfinished);
  assert.equal(blocksSettled(settled), true);
  assert.equal(blocksSettled(unfinished), false, 'input item is not mutated');
  const direct = settleItemBlocks(unfinished);
  assert.notEqual(direct, unfinished);
  assert.deepEqual(direct, settled);
  assert.equal(settleItemBlocks(settled), settled);
  assert.equal(settleItemBlocks(direct), direct);
  assert.equal(settleItemBlocks(user), user);
});

test('reducer: run-resync settles older-turn unfinished blocks and keeps current turn and local notices', () => {
  const oldItem = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  const curItem = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  const localNotice = noticeItem('local-note', undefined, true);
  const existing = fromSnapshot({ currentTurnId: 'T_old', seedItems: [localNotice] });

  const withField = runsReducer(existing, {
    type: 'run-resync',
    payload: {
      version: 1,
      run: snapshotRun({ currentTurnId: 'T_new' }),
      items: [oldItem, curItem],
    },
  } as RunsAction).runs.r1!;
  assert.equal(withField.currentTurnId, 'T_new');
  assert.deepEqual(
    withField.items.map((item) => item.id),
    ['a-old', 'a-new', 'local-note'],
    'payload order is kept and the local notice survives at the end',
  );
  assert.equal(blocksSettled(withField.items[0]), true, 'older turn is settled');
  assert.equal(blocksSettled(oldItem), false, 'the payload item is not mutated');
  assert.equal(withField.items[1], curItem, 'current turn item keeps its reference');
  assert.equal(blocksSettled(withField.items[1]), false, 'current turn stays unfinished');
  const keptNotice = withField.items[2];
  assert.equal(keptNotice?.kind === 'notice' && keptNotice.local, true);
  assert.equal(keptNotice, localNotice);

  // An older server sends no current turn id: leave every block untouched.
  const legacyPayload = { version: 1, run: snapshotRun({}), items: [oldItem, curItem] };
  const legacy = runsReducer(emptyRuns, {
    type: 'run-resync',
    payload: legacyPayload,
  } as RunsAction).runs.r1!;
  assert.equal('currentTurnId' in (legacy as object), false);
  assert.equal(legacy.items, legacyPayload.items, 'nothing changed keeps the payload array');
  assert.equal(blocksSettled(legacy.items[0]), false);
  assert.equal(blocksSettled(legacy.items[1]), false);
});

test('reducer: replaySnapshot settles older-turn blocks by snapshot field or derived turn', () => {
  const oldFieldItem = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  const curFieldItem = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  const field = fromSnapshot({
    currentTurnId: 'T_new',
    seedItems: [oldFieldItem, curFieldItem],
  }).runs.r1!;
  assert.equal(field.currentTurnId, 'T_new');
  assert.equal(blocksSettled(field.items[0]), true);
  assert.equal(blocksSettled(oldFieldItem), false);
  assert.equal(field.items[1], curFieldItem);
  assert.equal(blocksSettled(field.items[1]), false);

  // An older server derives the current turn from replayed events; the
  // restored older row is settled against it all the same.
  const oldDerivedItem = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  const derivedCurrent = assistantItem('a-derived', 'T_derived', CURRENT_BLOCKS);
  const derived = fromSnapshot({
    seedItems: [oldDerivedItem, derivedCurrent],
    events: [
      {
        type: 'user_item',
        runId: 'r1',
        item: { kind: 'user', id: 'u-derived', turnId: 'T_derived', text: 'derived', timestamp: null },
      },
    ],
  }).runs.r1!;
  assert.equal(derived.currentTurnId, 'T_derived');
  assert.equal(blocksSettled(derived.items.find((item) => item.id === 'a-old')), true);
  assert.equal(
    derived.items.find((item) => item.id === 'a-derived'),
    derivedCurrent,
  );
  assert.equal(blocksSettled(derived.items.find((item) => item.id === 'a-derived')), false);

  // Neither the field nor a deriving event: legacy behavior, blocks untouched.
  const oldLegacyItem = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  const legacy = fromSnapshot({ seedItems: [oldLegacyItem] }).runs.r1!;
  assert.equal('currentTurnId' in (legacy as object), false);
  assert.equal(legacy.items[0], oldLegacyItem);
  assert.equal(blocksSettled(legacy.items[0]), false);
});

test('reducer: run-snapshot merge settles older existing and replayed rows against the merged current turn', () => {
  const existingOld = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  const existingMid = assistantItem('a-mid', 'T_mid', CURRENT_BLOCKS);
  const existing = fromSnapshot({ seedItems: [existingOld, existingMid] });
  assert.equal('currentTurnId' in (existing.runs.r1 as object), false);

  const replayedNew = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  const merged = runsReducer(existing, {
    type: 'run-snapshot',
    runs: [snapshotRun({ currentTurnId: 'T_new', seedItems: [replayedNew] })],
  }).runs.r1!;
  assert.equal(merged.currentTurnId, 'T_new');
  assert.deepEqual(
    merged.items.map((item) => item.id),
    ['a-old', 'a-mid', 'a-new'],
  );
  assert.equal(blocksSettled(merged.items[0]), true, 'existing older row is settled');
  assert.equal(blocksSettled(merged.items[1]), true, 'existing previous-current row is settled');
  assert.equal(merged.items[2], replayedNew);
  assert.equal(blocksSettled(merged.items[2]), false, 'new current row stays unfinished');

  // Legacy snapshot without a current turn id keeps the legacy blocks.
  const legacyOld = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  const legacyExisting = fromSnapshot({ seedItems: [legacyOld] });
  const legacyMerged = runsReducer(legacyExisting, {
    type: 'run-snapshot',
    runs: [snapshotRun({ events: [] })],
  }).runs.r1!;
  assert.equal('currentTurnId' in (legacyMerged as object), false);
  assert.equal(blocksSettled(legacyMerged.items[0]), false);
});

test('reducer: hello truncation settles older merged rows against the final current turn', () => {
  const existingOld = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  const existingCurrent = assistantItem('a-cur', 'T_new', CURRENT_BLOCKS);
  const existing = fromSnapshot({ seedItems: [existingOld, existingCurrent] });

  const withField = runsReducer(
    existing,
    helloAction(snapshotRun({ truncated: true, currentTurnId: 'T_new', events: [] })),
  ).runs.r1!;
  assert.equal(withField.currentTurnId, 'T_new');
  assert.deepEqual(
    withField.items.map((item) => item.id),
    ['a-old', 'a-cur'],
  );
  assert.equal(blocksSettled(withField.items[0]), true, 'existing older row is settled');
  assert.equal(withField.items[1], existingCurrent);
  assert.equal(blocksSettled(withField.items[1]), false, 'current row stays unfinished');

  // Truncated hello with no field/no deriving event keeps the existing
  // current turn, and that turn's own block stays open.
  const currentOnlyOld = assistantItem('a-cur', 'T_old', CURRENT_BLOCKS);
  const currentOnly = fromSnapshot({ currentTurnId: 'T_old', seedItems: [currentOnlyOld] });
  const kept = runsReducer(currentOnly, helloAction(snapshotRun({ truncated: true, events: [] }))).runs.r1!;
  assert.equal(kept.currentTurnId, 'T_old');
  assert.equal(blocksSettled(kept.items[0]), false);
});

test('reducer: stale assistant_started appends the old row without touching current state', () => {
  const newItem = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  let state = fromSnapshot({
    currentTurnId: 'T_new',
    paused: true,
    turnActiveMs: 5000,
    seedItems: [newItem],
  });
  const beforeRun = state.runs.r1!;
  assert.equal(beforeRun.paused, true);
  assert.equal(beforeRun.turnActiveMs, 5000);
  assert.equal(beforeRun.turnActiveAt, undefined);

  state = sendEvent(state, 'assistant_started', {
    runId: 'r1',
    itemId: 'a-old-late',
    timestamp: null,
    turnId: 'T_old',
    currentTurnId: 'T_new',
    turnActiveMs: 9999,
  });
  const after = state.runs.r1!;
  assert.equal(after.currentTurnId, 'T_new');
  assert.equal(after.paused, true);
  assert.equal(after.turnActiveMs, 5000);
  assert.equal(after.turnActiveAt, undefined);
  assert.equal(
    after.items.find((item) => item.id === 'a-new'),
    newItem,
    'current item keeps identity',
  );
  assert.equal(blocksSettled(newItem), false, 'current blocks stay unfinished');
  const old = after.items.find((item) => item.id === 'a-old-late');
  assert.equal(old?.kind === 'assistant' && old.turnId, 'T_old');
  assert.equal(old?.kind === 'assistant' && old.blocks.length, 0);

  // Repeating the same stale event is a no-op returning the same run reference.
  const repeated = send(
    state,
    message('assistant_started', {
      runId: 'r1',
      itemId: 'a-old-late',
      timestamp: null,
      turnId: 'T_old',
      currentTurnId: 'T_new',
      turnActiveMs: 9999,
    }),
  );
  assert.equal(repeated.runs.r1, after);
});

test('reducer: stale user_item while paused only appends an unseen old row or returns the same reference', () => {
  const oldUser = userItem('u-old', 'T_old', 'old');
  const newItem = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  let state = fromSnapshot({
    currentTurnId: 'T_new',
    paused: true,
    turnActiveMs: 5000,
    seedItems: [oldUser, newItem],
  });
  const beforeRun = state.runs.r1!;

  // Already present: no change, returns the same run object.
  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    turnStartedAt: '2026-01-01T00:00:09.000Z',
    turnActiveMs: 0,
    currentTurnId: 'T_new',
    item: { kind: 'user', id: 'u-old', turnId: 'T_old', text: 'old', timestamp: null },
  });
  assert.equal(state.runs.r1, beforeRun);
  assert.equal(state.runs.r1?.paused, true);
  assert.equal(state.runs.r1?.turnActiveMs, 5000);
  assert.equal(state.runs.r1?.turnActiveAt, undefined);

  // Not present: only the old row is appended; pause, clock and current blocks stay.
  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    turnStartedAt: '2026-01-01T00:00:09.000Z',
    turnActiveMs: 0,
    currentTurnId: 'T_new',
    item: { kind: 'user', id: 'u-old-2', turnId: 'T_old', text: 'old 2', timestamp: null },
  });
  const after = state.runs.r1!;
  assert.equal(after.paused, true);
  assert.equal(after.turnActiveMs, 5000);
  assert.equal(after.turnActiveAt, undefined);
  assert.equal(after.currentTurnId, 'T_new');
  assert.equal(
    after.items.some((item) => item.id === 'u-old-2' && item.turnId === 'T_old'),
    true,
  );
  assert.equal(
    after.items.find((item) => item.id === 'a-new'),
    newItem,
  );
  assert.equal(blocksSettled(newItem), false);
});

test('reducer: advancing user_item while paused settles only older turns and keeps the current turn open', (t) => {
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  const oldItem = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  const newItem = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  let state = fromSnapshot({
    currentTurnId: 'T_new',
    paused: true,
    turnActiveMs: 5000,
    seedItems: [oldItem, newItem],
  });
  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    turnStartedAt: '2026-01-01T00:00:07.000Z',
    turnActiveMs: 7000,
    currentTurnId: 'T_new',
    item: { kind: 'user', id: 'u-next', turnId: 'T_new', text: 'next', timestamp: null },
  });
  let after = state.runs.r1!;
  assert.equal(after.currentTurnId, 'T_new');
  assert.equal(after.paused, false);
  assert.equal(after.turnStartedAt, Date.parse('2026-01-01T00:00:07.000Z'));
  assert.equal(after.turnActiveMs, 7000);
  assert.equal(after.turnActiveAt, 1_700_000_000_000);
  assert.equal(blocksSettled(after.items.find((item) => item.id === 'a-old')), true);
  assert.equal(
    after.items.find((item) => item.id === 'a-new'),
    newItem,
    'current turn assistant stays unfinished',
  );
  assert.equal(blocksSettled(after.items.find((item) => item.id === 'a-new')), false);
  assert.equal(
    after.items.some((item) => item.id === 'u-next'),
    true,
  );

  // Moving to a newer turn settles the previous current turn too.
  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    turnStartedAt: '2026-01-01T00:00:08.000Z',
    turnActiveMs: 0,
    currentTurnId: 'T_new2',
    item: { kind: 'user', id: 'u-new2', turnId: 'T_new2', text: 'next 2', timestamp: null },
  });
  after = state.runs.r1!;
  assert.equal(after.currentTurnId, 'T_new2');
  assert.equal(blocksSettled(after.items.find((item) => item.id === 'a-new')), true);
  assert.equal(
    after.items.some((item) => item.id === 'u-new2'),
    true,
  );
});

test('reducer: duplicate current user_item echo keeps clock fields and settles older blocks', (t) => {
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  const oldItem = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  const newItem = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  const echo = userItem('u-echo', 'T_new', 'echo');
  let state = fromSnapshot({
    currentTurnId: 'T_new',
    paused: true,
    turnActiveMs: 5000,
    seedItems: [oldItem, newItem, echo],
  });
  const beforeItems = state.runs.r1!.items;
  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    turnStartedAt: '2026-01-01T00:00:01.000Z',
    turnActiveMs: 0,
    currentTurnId: 'T_new',
    item: { kind: 'user', id: 'u-echo', turnId: 'T_new', text: 'echo', timestamp: null },
  });
  const after = state.runs.r1!;
  assert.equal(after.items.length, beforeItems.length, 'the duplicate echo is not appended');
  assert.equal(
    after.items.find((item) => item.id === 'u-echo'),
    echo,
  );
  assert.equal(after.paused, false);
  assert.equal(after.turnStartedAt, Date.parse('2026-01-01T00:00:01.000Z'));
  assert.equal(after.turnActiveMs, 0);
  assert.equal(after.turnActiveAt, 1_700_000_000_000);
  assert.equal(blocksSettled(after.items.find((item) => item.id === 'a-old')), true);
  assert.equal(
    after.items.find((item) => item.id === 'a-new'),
    newItem,
  );
  assert.equal(blocksSettled(after.items.find((item) => item.id === 'a-new')), false);

  // With no old unfinished blocks and no clock fields, the items array is not copied.
  const clean = fromSnapshot({
    currentTurnId: 'T_new',
    paused: true,
    seedItems: [userItem('u1', 'T_new', 'u1')],
  });
  const cleanBefore = clean.runs.r1!;
  const cleanAfter = sendEvent(clean, 'user_item', {
    runId: 'r1',
    currentTurnId: 'T_new',
    item: { kind: 'user', id: 'u1', turnId: 'T_new', text: 'u1', timestamp: null },
  }).runs.r1!;
  assert.equal(cleanAfter.items, cleanBefore.items);
  assert.equal(cleanAfter.paused, false);
});

test('reducer: duplicate current assistant_started returns the same run reference', () => {
  const newItem = assistantItem('a-new', 'T_new', []);
  let state = fromSnapshot({ currentTurnId: 'T_new', seedItems: [newItem] });
  const beforeRun = state.runs.r1!;
  state = sendEvent(state, 'assistant_started', {
    runId: 'r1',
    itemId: 'a-new',
    timestamp: null,
    turnId: 'T_new',
    currentTurnId: 'T_new',
  });
  assert.equal(state.runs.r1, beforeRun);
});

test('reducer: late block events of an old turn update only that item and settle it', () => {
  const oldItem = assistantItem('a-old', 'T_old', [
    { kind: 'thinking', text: 'start', done: false },
    { kind: 'tool', id: 'tool-old', name: 'Read', input: {}, running: true },
  ]);
  const newItem = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  const untagged = assistantItem('a-untagged', undefined, [{ kind: 'thinking', text: 'x', done: false }]);
  const base = fromSnapshot({
    currentTurnId: 'T_new',
    paused: true,
    turnActiveMs: 5000,
    seedItems: [oldItem, newItem, untagged],
  });

  function assertMetaUnchanged(run: RunView) {
    assert.equal(run.currentTurnId, 'T_new');
    assert.equal(run.paused, true);
    assert.equal(run.turnActiveMs, 5000);
    assert.equal(run.turnActiveAt, undefined);
  }
  function assertCurrentUnchanged(run: RunView) {
    assert.equal(
      run.items.find((item) => item.id === 'a-new'),
      newItem,
    );
    assert.equal(
      run.items.find((item) => item.id === 'a-untagged'),
      untagged,
    );
  }

  // block_started on the old item: appended block is also settled.
  let state = sendEvent(base, 'block_started', {
    runId: 'r1',
    itemId: 'a-old',
    blockId: 'a-old:2',
    block: { kind: 'thinking', text: 'late', done: false },
  });
  let run = state.runs.r1!;
  assertMetaUnchanged(run);
  assertCurrentUnchanged(run);
  let old = run.items.find((item) => item.id === 'a-old');
  assert.equal(old?.kind === 'assistant' && old.blocks.length, 3);
  assert.equal(blocksSettled(old), true);
  assert.equal(old?.kind === 'assistant' && old.blocks[2]?.kind === 'thinking' && old.blocks[2].text, 'late');

  // block_delta on the old item: content is kept, block settles.
  state = sendEvent(state, 'block_delta', {
    runId: 'r1',
    itemId: 'a-old',
    blockId: 'a-old:0',
    channel: 'thinking',
    text: ' more',
  });
  run = state.runs.r1!;
  assertMetaUnchanged(run);
  assertCurrentUnchanged(run);
  old = run.items.find((item) => item.id === 'a-old');
  assert.equal(old?.kind === 'assistant' && old.blocks[0]?.kind === 'thinking' && old.blocks[0].text, 'start more');
  assert.equal(old?.kind === 'assistant' && old.blocks[0]?.kind === 'thinking' && old.blocks[0].done, true);
  assert.equal(blocksSettled(old), true);

  // tool_input on the old item: input updates, tool settles.
  state = sendEvent(state, 'tool_input', {
    runId: 'r1',
    itemId: 'a-old',
    blockId: 'a-old:1',
    input: { file_path: 'late.ts' },
  });
  run = state.runs.r1!;
  assertMetaUnchanged(run);
  assertCurrentUnchanged(run);
  old = run.items.find((item) => item.id === 'a-old');
  assert.equal(old?.kind === 'assistant' && old.blocks[1]?.kind === 'tool' && old.blocks[1].running, false);
  assert.deepEqual(old?.kind === 'assistant' && old.blocks[1]?.kind === 'tool' ? old.blocks[1].input : null, {
    file_path: 'late.ts',
  });

  // tool_result on the old item: result lands and any other unfinished block still settles.
  state = sendEvent(state, 'tool_result', {
    runId: 'r1',
    itemId: 'a-old',
    blockId: 'a-old:1',
    result: 'late result',
    isError: false,
  });
  run = state.runs.r1!;
  assertMetaUnchanged(run);
  assertCurrentUnchanged(run);
  old = run.items.find((item) => item.id === 'a-old');
  assert.equal(old?.kind === 'assistant' && old.blocks[1]?.kind === 'tool' && old.blocks[1].result, 'late result');
  assert.equal(old?.kind === 'assistant' && old.blocks[1]?.kind === 'tool' && old.blocks[1].running, false);
  assert.equal(blocksSettled(old), true);

  // A current-turn block update stays unfinished and never settles the current item.
  const clean = fromSnapshot({
    currentTurnId: 'T_new',
    paused: true,
    turnActiveMs: 5000,
    seedItems: [
      assistantItem('a-old-settled', 'T_old', [
        { kind: 'thinking', text: '', done: true },
        { kind: 'tool', id: 't-old', name: 'Read', input: {}, running: false },
      ]),
      newItem,
    ],
  });
  const next = sendEvent(clean, 'block_started', {
    runId: 'r1',
    itemId: 'a-new',
    blockId: 'a-new:2',
    block: { kind: 'thinking', text: 'current', done: false },
  }).runs.r1!;
  assert.equal(next.currentTurnId, 'T_new');
  assert.equal(next.paused, true);
  assert.equal(next.turnActiveMs, 5000);
  assert.equal(next.items.find((item) => item.id === 'a-old-settled')?.id, 'a-old-settled');
  const updatedNew = next.items.find((item) => item.id === 'a-new');
  assert.equal(updatedNew?.kind === 'assistant' && updatedNew.blocks.length, 3);
  assert.equal(blocksSettled(updatedNew), false);
  assert.equal(
    updatedNew?.kind === 'assistant' && updatedNew.blocks[1]?.kind === 'tool' && updatedNew.blocks[1].running,
    true,
  );
});

test('reducer: untagged assistant items are never settled by turn advancement', () => {
  const untagged = assistantItem('a-untagged', undefined, [{ kind: 'thinking', text: '', done: false }]);
  let state = fromSnapshot({
    currentTurnId: 'T_old',
    paused: true,
    turnActiveMs: 5000,
    seedItems: [untagged],
  });
  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    turnStartedAt: '2026-01-01T00:00:01.000Z',
    turnActiveMs: 0,
    currentTurnId: 'T_new',
    item: { kind: 'user', id: 'u-new', turnId: 'T_new', text: 'new', timestamp: null },
  });
  const after = state.runs.r1!;
  assert.equal(after.currentTurnId, 'T_new');
  assert.equal(
    after.items.find((item) => item.id === 'a-untagged'),
    untagged,
  );
  assert.equal(blocksSettled(untagged), false);
});

test('reducer: old-server events without the field still advance, derive and settle', (t) => {
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  const oldItem = assistantItem('a-old', 'T_old', OLD_BLOCKS);
  let state = fromSnapshot({
    paused: true,
    turnActiveMs: 5000,
    seedItems: [oldItem],
  });
  assert.equal('currentTurnId' in (state.runs.r1 as object), false);

  state = sendEvent(state, 'user_item', {
    runId: 'r1',
    turnStartedAt: '2026-01-01T00:00:01.000Z',
    turnActiveMs: 0,
    item: { kind: 'user', id: 'T_new', turnId: 'T_new', text: 'new', timestamp: null },
  });
  let after = state.runs.r1!;
  assert.equal(after.currentTurnId, 'T_new');
  assert.equal(after.paused, false);
  assert.equal(after.turnStartedAt, Date.parse('2026-01-01T00:00:01.000Z'));
  assert.equal(after.turnActiveMs, 0);
  assert.equal(after.turnActiveAt, 1_700_000_000_000);
  assert.equal(blocksSettled(after.items.find((item) => item.id === 'a-old')), true);

  // Old server assistant_started also advances and settles the previous turn.
  const currentItem = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  state = fromSnapshot({
    currentTurnId: 'T_new',
    paused: true,
    turnActiveMs: 5000,
    seedItems: [currentItem],
  });
  state = sendEvent(state, 'assistant_started', {
    runId: 'r1',
    itemId: 'a-next',
    timestamp: null,
    turnId: 'T_new2',
    turnActiveMs: 8000,
  });
  after = state.runs.r1!;
  assert.equal(after.currentTurnId, 'T_new2');
  assert.equal(after.paused, false);
  assert.equal(after.turnActiveMs, 8000);
  assert.equal(after.turnActiveAt, 1_700_000_000_000);
  assert.equal(blocksSettled(after.items.find((item) => item.id === 'a-new')), true);
});

// ---------------------------------------------------------------------------
// RunsStore: streaming settlement, batches, index and activity

interface DebugRecord {
  meta: RunView;
  metaVersion: number;
  assistantTurnIds: Map<string, string[]>;
}

function recordsOf(store: RunsStore): Map<string, DebugRecord> {
  return (store as unknown as { records: Map<string, DebugRecord> }).records;
}

function currentTurnAssistantsOf(store: RunsStore, record: DebugRecord): Item[] {
  return (store as unknown as { currentTurnAssistants(record: DebugRecord): Item[] }).currentTurnAssistants(record);
}

function snapshotAction(run: RunSnapshot): RunsAction {
  return { type: 'run-snapshot', runs: [run] };
}

test('RunsStore: late streaming block events settle the old item immediately and match the reducer', () => {
  const oldItem = assistantItem('a-old', 'T_old', [
    { kind: 'thinking', text: 'start', done: false },
    { kind: 'tool', id: 'tool-old', name: 'Read', input: {}, running: true },
  ]);
  const newItem = assistantItem('a-new', 'T_new', CURRENT_BLOCKS);
  const setup = snapshotAction(
    snapshotRun({ currentTurnId: 'T_new', paused: true, turnActiveMs: 5000, seedItems: [oldItem, newItem] }),
  );
  const store = new RunsStore();
  store.dispatch(setup);
  let pure: RunsState = runsReducer(emptyRuns, setup);

  const meta = store.getRunMeta('r1')!;
  assert.equal(meta.currentTurnId, 'T_new');
  assert.equal(meta.paused, true);
  assert.equal(meta.turnActiveMs, 5000);

  const events = [
    message('block_started', {
      runId: 'r1',
      itemId: 'a-old',
      blockId: 'a-old:2',
      block: { kind: 'thinking', text: 'late', done: false },
    }),
    message('block_delta', {
      runId: 'r1',
      itemId: 'a-old',
      blockId: 'a-old:0',
      channel: 'thinking',
      text: ' more',
    }),
    message('tool_input', { runId: 'r1', itemId: 'a-old', blockId: 'a-old:1', input: { file_path: 'late.ts' } }),
    message('tool_result', {
      runId: 'r1',
      itemId: 'a-old',
      blockId: 'a-old:1',
      result: 'late result',
      isError: false,
    }),
  ];
  for (const ev of events) {
    pure = runsReducer(pure, { type: 'event', message: ev });
    store.dispatch({ type: 'event', message: ev });
    assert.deepEqual(store.getState(), pure);
    assert.equal(store.getRunMeta('r1')?.currentTurnId, 'T_new');
    assert.equal(store.getRunMeta('r1')?.paused, true);
    assert.equal(store.getRunMeta('r1')?.turnActiveMs, 5000);
    assert.equal(store.getRunMeta('r1')?.turnActiveAt, undefined);
    const current = store.getItem('r1', 'a-new');
    assert.equal(current, newItem, 'current item keeps identity');
    assert.equal(blocksSettled(current), false);
    const old = store.getItem('r1', 'a-old');
    assert.equal(blocksSettled(old), true, 'old item settles immediately on every late event');
  }
  const finalOld = store.getItem('r1', 'a-old');
  assert.equal(
    finalOld?.kind === 'assistant' && finalOld.blocks[0]?.kind === 'thinking' && finalOld.blocks[0].text,
    'start more',
  );
  assert.equal(
    finalOld?.kind === 'assistant' && finalOld.blocks[1]?.kind === 'tool' && finalOld.blocks[1].result,
    'late result',
  );
  store.dispatch({
    type: 'event',
    message: message('block_started', {
      runId: 'r1',
      itemId: 'a-new',
      blockId: 'a-new:2',
      block: { kind: 'thinking', text: 'current', done: false },
    }),
  });
  const currentRun = store.getItem('r1', 'a-new');
  assert.equal(blocksSettled(currentRun), false, 'current turn block stays unfinished');
  assert.equal(store.getRunMeta('r1')?.paused, true);
  store.dispose();
});

test('RunsStore: batch order (old block before vs after assistant_started) converges and matches the reducer', (t) => {
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  const oldItem = assistantItem('a-old', 'T_old', [
    { kind: 'thinking', text: 'start', done: false },
    { kind: 'tool', id: 'tool-old', name: 'Read', input: {}, running: true },
  ]);
  const setup = snapshotAction(snapshotRun({ currentTurnId: 'T_old', turnActiveMs: 1000, seedItems: [oldItem] }));
  const oldBlock = message('block_started', {
    runId: 'r1',
    itemId: 'a-old',
    blockId: 'a-old:2',
    block: { kind: 'thinking', text: 'late', done: false },
  });
  const started = message('assistant_started', {
    runId: 'r1',
    itemId: 'a-new',
    timestamp: null,
    turnId: 'T_new',
    currentTurnId: 'T_new',
    turnActiveMs: 2000,
  });
  const currentBlock = message('block_started', {
    runId: 'r1',
    itemId: 'a-new',
    blockId: 'a-new:0',
    block: { kind: 'tool', id: 'tool-new', name: 'Bash', input: {}, running: true },
  });

  for (const [label, messages] of [
    ['old-block-first', [oldBlock, started, currentBlock]],
    ['assistant-first', [started, oldBlock, currentBlock]],
  ] as const) {
    const store = new RunsStore();
    store.dispatch(setup);
    const pureSetup = runsReducer(emptyRuns, setup);
    store.dispatch({ type: 'events', messages: [...messages] });
    const pure = runsReducer(pureSetup, { type: 'events', messages: [...messages] });
    assert.deepEqual(store.getState(), pure, label);
    const old = store.getItem('r1', 'a-old');
    assert.equal(old?.kind === 'assistant' && old.blocks.length, 3, label);
    assert.equal(blocksSettled(old), true, label);
    const current = store.getItem('r1', 'a-new');
    assert.equal(current?.kind === 'assistant' && current.turnId, 'T_new', label);
    assert.equal(blocksSettled(current), false, label);
    assert.equal(
      current?.kind === 'assistant' && current.blocks[0]?.kind === 'tool' && current.blocks[0].running,
      true,
      label,
    );
    assert.equal(store.getRunMeta('r1')?.currentTurnId, 'T_new', label);
    store.dispose();
  }
});

test('RunsStore: a batch advancing user_item settles old blocks that arrived earlier in the same batch', (t) => {
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  const oldItem = assistantItem('a-old', 'T_old', [
    { kind: 'thinking', text: 'start', done: false },
    { kind: 'tool', id: 'tool-old', name: 'Read', input: {}, running: true },
  ]);
  const setup = snapshotAction(
    snapshotRun({ currentTurnId: 'T_old', paused: true, turnActiveMs: 5000, seedItems: [oldItem] }),
  );
  const messages = [
    message('block_started', {
      runId: 'r1',
      itemId: 'a-old',
      blockId: 'a-old:2',
      block: { kind: 'thinking', text: 'late', done: false },
    }),
    message('user_item', {
      runId: 'r1',
      turnStartedAt: '2026-01-01T00:00:01.000Z',
      turnActiveMs: 0,
      currentTurnId: 'T_new',
      item: { kind: 'user', id: 'T_new', turnId: 'T_new', text: 'new', timestamp: null },
    }),
  ];
  const store = new RunsStore();
  store.dispatch(setup);
  store.dispatch({ type: 'events', messages });
  const pure = runsReducer(runsReducer(emptyRuns, setup), { type: 'events', messages });
  assert.deepEqual(store.getState(), pure);
  const old = store.getItem('r1', 'a-old');
  assert.equal(old?.kind === 'assistant' && old.blocks.length, 3);
  assert.equal(blocksSettled(old), true);
  assert.equal(store.getRunMeta('r1')?.currentTurnId, 'T_new');
  assert.equal(store.getRunMeta('r1')?.paused, false);
  store.dispose();
});

test('RunsStore: assistantTurnIds index tracks add, replace, turn change and removal and rechecks items', () => {
  const store = new RunsStore();
  store.dispatch(
    snapshotAction(
      snapshotRun({
        currentTurnId: 'T1',
        seedItems: [
          assistantItem('a1', 'T1', [{ kind: 'text', text: 'a1' }], 'm1'),
          assistantItem('a2', 'T_old', [{ kind: 'text', text: 'a2' }], 'm2'),
          userItem('u1', 'T1', 'u1'),
        ],
      }),
    ),
  );
  const record = recordsOf(store).get('r1')!;
  assert.deepEqual(record.assistantTurnIds.get('T1'), ['a1']);
  assert.deepEqual(record.assistantTurnIds.get('T_old'), ['a2']);
  assert.deepEqual(
    currentTurnAssistantsOf(store, record).map((item) => item.id),
    ['a1'],
  );

  // Replace: a1 moves to T2, a2 is removed. Old keys are cleaned.
  store.dispatch({
    type: 'run-resync',
    payload: {
      version: 1,
      run: snapshotRun({ currentTurnId: 'T1' }),
      items: [assistantItem('a1', 'T2', [{ kind: 'text', text: 'changed' }], 'm1')],
    },
  } satisfies RunsAction);
  assert.deepEqual([...record.assistantTurnIds.keys()], ['T2']);
  assert.deepEqual(record.assistantTurnIds.get('T2'), ['a1']);
  assert.deepEqual(currentTurnAssistantsOf(store, record), [], 'current T1 has no assistant rows left');

  // Replacing the same id with another payload of the same turn does not duplicate the index.
  store.dispatch({
    type: 'run-resync',
    payload: {
      version: 1,
      run: snapshotRun({ currentTurnId: 'T2' }),
      items: [assistantItem('a1', 'T2', [{ kind: 'text', text: 'again' }], 'm1')],
    },
  } satisfies RunsAction);
  assert.deepEqual(record.assistantTurnIds.get('T2'), ['a1']);
  assert.deepEqual(
    currentTurnAssistantsOf(store, record).map((item) => item.id),
    ['a1'],
  );

  // Removing the last item clears its turn key.
  store.dispatch({
    type: 'run-resync',
    payload: { version: 1, run: snapshotRun({ currentTurnId: 'T2' }), items: [] },
  } satisfies RunsAction);
  assert.equal(record.assistantTurnIds.size, 0);
  assert.deepEqual(currentTurnAssistantsOf(store, record), []);

  // A stale index entry is rejected by rechecking the item's own turnId.
  store.dispatch({
    type: 'run-resync',
    payload: {
      version: 1,
      run: snapshotRun({ currentTurnId: 'T2' }),
      items: [assistantItem('a3', 'T_other', [{ kind: 'text', text: 'x' }], 'm3')],
    },
  } satisfies RunsAction);
  // Above resync normally indexes a3 under T_other; force a stale T2 entry.
  record.assistantTurnIds.set('T2', ['a3']);
  assert.deepEqual(currentTurnAssistantsOf(store, record), []);
  store.dispose();
});

test('RunsStore: missing currentTurnId falls back to trailing-turn inference', () => {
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
  });
  store.dispatch({
    type: 'run-resync',
    payload: {
      version: 1,
      run: snapshotRun({ status: 'running' }),
      items: [
        assistantItem('a-tail', undefined, [
          { kind: 'tool', id: 'tool-tail', name: 'Read', input: { file_path: '/tmp/fallback.ts' }, running: true },
        ]),
      ],
    },
  } satisfies RunsAction);
  const meta = store.getRunMeta('r1');
  assert.equal(meta?.streaming, true, 'resync keeps the local streaming flag');
  assert.equal('currentTurnId' in (meta as object), false);
  assert.equal(store.selectActivity('r1'), '读取 fallback.ts');
  store.dispose();
});

test('RunsStore: selectActivity filters by currentTurnId and invalidates when it changes', () => {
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
  });
  store.dispatch({
    type: 'event',
    message: message('assistant_started', { runId: 'r1', itemId: 'a-old', timestamp: null, turnId: 'T_old' }),
  });
  store.dispatch({
    type: 'event',
    message: message('block_started', {
      runId: 'r1',
      itemId: 'a-old',
      blockId: 'a-old:0',
      block: { kind: 'tool', id: 'tool-old', name: 'Read', input: { file_path: '/tmp/old.ts' }, running: true },
    }),
  });
  assert.equal(store.selectActivity('r1'), '读取 old.ts');

  const metaBefore = store.getRunMeta('r1')!;
  const record = recordsOf(store).get('r1')!;
  const versionBefore = record.metaVersion;
  assert.equal(record.metaVersion, versionBefore);

  // Advancing the turn changes metadata, invalidates the activity cache, and
  // settles the old turn's running tool.
  store.dispatch({
    type: 'event',
    message: message('user_item', {
      runId: 'r1',
      turnStartedAt: '2026-01-01T00:00:01.000Z',
      turnActiveMs: 0,
      item: { kind: 'user', id: 'T_new', turnId: 'T_new', text: 'new', timestamp: null },
    }),
  });
  const metaAfter = store.getRunMeta('r1')!;
  assert.notEqual(metaAfter, metaBefore);
  assert.equal(record.metaVersion, versionBefore + 1);
  assert.equal(metaAfter.currentTurnId, 'T_new');
  assert.equal(blocksSettled(store.getItem('r1', 'a-old')), true);
  assert.equal(store.selectActivity('r1'), '等待模型响应');

  // A current-turn running tool drives activity; a late old turn row appended
  // at the tail does not replace it.
  store.dispatch({
    type: 'event',
    message: message('assistant_started', {
      runId: 'r1',
      itemId: 'a-new',
      timestamp: null,
      turnId: 'T_new',
      currentTurnId: 'T_new',
    }),
  });
  store.dispatch({
    type: 'event',
    message: message('block_started', {
      runId: 'r1',
      itemId: 'a-new',
      blockId: 'a-new:0',
      block: { kind: 'tool', id: 'tool-new', name: 'Read', input: { file_path: '/tmp/new.ts' }, running: true },
    }),
  });
  assert.equal(store.selectActivity('r1'), '读取 new.ts');
  store.dispatch({
    type: 'event',
    message: message('assistant_started', {
      runId: 'r1',
      itemId: 'a-old-late',
      timestamp: null,
      turnId: 'T_old',
      currentTurnId: 'T_new',
    }),
  });
  store.dispatch({
    type: 'event',
    message: message('block_started', {
      runId: 'r1',
      itemId: 'a-old-late',
      blockId: 'a-old-late:0',
      block: { kind: 'text', text: 'late old reply' },
    }),
  });
  const order = store.getState().runs.r1?.items.map((item) => item.id) ?? [];
  assert.equal(order.at(-1), 'a-old-late');
  assert.equal(store.selectActivity('r1'), '读取 new.ts');
  store.dispose();
});

// ---------------------------------------------------------------------------
// activity consumers

test('activity consumers: tools filter by currentTurnId even when an old assistant row is appended last', () => {
  const current = assistantItem(
    'a-current',
    'T_new',
    [{ kind: 'tool', id: 'tool-new', name: 'Read', input: { file_path: '/tmp/new.ts' }, running: true }],
    'm-current',
  );
  const oldTail = assistantItem(
    'a-old',
    'T_old',
    [{ kind: 'tool', id: 'tool-old', name: 'Bash', input: { command: 'ls' }, running: true }],
    'm-old',
  );
  const items = [current, oldTail];
  assert.equal(currentStep(items, 'T_new'), '读取 new.ts');
  assert.equal(latestStep(items, 'T_new'), '读取 new.ts');
  assert.equal(awaitsModelResponse(items, 'T_new'), false);
  assert.notEqual(currentStep(items), '读取 new.ts');

  // Current turn settled its call; the tail old running call must not keep it from awaiting.
  const settledCurrent = assistantItem(
    'a-current-2',
    'T_new',
    [
      {
        kind: 'tool',
        id: 'tool-new-2',
        name: 'Read',
        input: { file_path: '/tmp/new.ts' },
        running: false,
        result: 'ok',
        isError: false,
      },
    ],
    'm-current-2',
  );
  const waitingItems = [settledCurrent, oldTail];
  assert.equal(awaitsModelResponse(waitingItems, 'T_new'), true);
  assert.equal(latestStep(waitingItems, 'T_new'), '读取 new.ts');
  assert.equal(awaitsModelResponse(waitingItems), false);
});

test('activity consumers: sessionActivities reads only the current turn of each run', () => {
  const oldTail = assistantItem(
    'a-old',
    'T_old',
    [{ kind: 'tool', id: 'tool-old', name: 'Read', input: { file_path: '/tmp/old.ts' }, running: true }],
    'm-old',
  );
  const newReply = assistantItem('a-new', 'T_new', [{ kind: 'text', text: 'new reply' }], 'm-new');
  const settledNew = assistantItem(
    'a-new-2',
    'T_new',
    [
      {
        kind: 'tool',
        id: 'tool-new',
        name: 'Read',
        input: { file_path: '/tmp/new.ts' },
        running: false,
        result: 'ok',
        isError: false,
      },
    ],
    'm-new-2',
  );
  function activityState(items: Item[], currentTurnId: string | undefined) {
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
        },
      },
    };
  }
  assert.equal(sessionActivities(activityState([newReply, oldTail], 'T_new')).get('s1'), '回复：new reply');
  assert.equal(sessionActivities(activityState([settledNew, oldTail], 'T_new')).get('s1'), '等待模型响应');
  // Same items, another current turn: the old turn wins when it is current.
  assert.equal(sessionActivities(activityState([oldTail, newReply], 'T_old')).get('s1'), '读取 old.ts');
});

// ---------------------------------------------------------------------------
// drop-run boundary: lastServerRow

test('lastServerRow skips late rows of an older turn but still returns untagged notices', () => {
  const items = [
    userItem('u1', 'T1', 'one'),
    assistantItem('a1', 'T1', [{ kind: 'text', text: 'done' }], 'm1'),
    assistantItem('a-old-late', 'T_old', [{ kind: 'text', text: 'late' }], 'm-old'),
  ];
  assert.equal(lastServerRow(items, 'T1')?.id, 'a1');
  assert.equal(lastServerRow(items)?.id, 'a-old-late');
  assert.equal(lastServerRow([userItem('u1', 'T1', 'one'), assistantItem('a-old-late', 'T_old', [])], 'T1')?.id, 'u1');

  // Current turn has no row in the window: no cursor, so the run cannot be released.
  assert.equal(lastServerRow([assistantItem('a-old-late', 'T_old', [])], 'T1'), undefined);

  // Existing limitation: an untagged notice at the tail is still a candidate
  // and can keep an old-turn run alive until its row lands.
  const withUntaggedNotice = [
    userItem('u1', 'T1', 'one'),
    assistantItem('a1', 'T1', [{ kind: 'text', text: 'done' }], 'm1'),
    noticeItem('notice-no-turn'),
  ];
  assert.equal(lastServerRow(withUntaggedNotice, 'T1')?.id, 'notice-no-turn');
  assert.equal(
    lastServerRow([...withUntaggedNotice, assistantItem('a-old-late', 'T_old', [])], 'T1')?.id,
    'notice-no-turn',
  );

  // Local notices are skipped as before, and an old-turn local notice is too.
  assert.equal(lastServerRow([userItem('u1', 'T1', 'one'), noticeItem('local-old', 'T_old', true)], 'T1')?.id, 'u1');
});
