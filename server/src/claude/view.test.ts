import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveView, type ViewBoundary, type ViewCheckpoint, type ViewGraph, type ViewRow } from './view.js';

let line = 0;

test.beforeEach(() => {
  line = 0;
});

function row(uuid: string, parent: string | null, type: string, extra: Partial<ViewRow> = {}): ViewRow {
  line += 1;
  return {
    uuid,
    parent,
    type,
    timestamp: `2026-01-01T00:${String(line).padStart(2, '0')}:00.000Z`,
    entrypoint: 'cli',
    isSidechain: false,
    line,
    isPrompt: type === 'user',
    isAssistant: type === 'assistant',
    preview: uuid,
    excludeFromLastRow: false,
    ...extra,
  };
}

function graph(rows: ViewRow[], checkpoints: ViewCheckpoint[] = [], boundaries: ViewBoundary[] = []): ViewGraph {
  return {
    rows: new Map(rows.map((item) => [item.uuid, item])),
    checkpoints,
    boundaries,
  };
}

test('a trailing root metadata row cannot anchor the leaf', () => {
  // The CLI appends a rename with `parentUuid: null`. It is the newest row,
  // but it has no ancestry, so using it as the anchor left the whole session
  // without a leaf — every row rendered, nothing forkable.
  const g = graph([row('u1', null, 'user'), row('a1', 'u1', 'assistant'), row('ct', null, 'custom-title')]);
  const view = resolveView(g);
  assert.equal(view.leaf, 'a1');
  assert.equal(view.history.has('a1'), true);
});

test('D1: a checkpoint on an away_summary dead end falls back to the last reply', () => {
  const g = graph(
    [
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('td', 'a1', 'system', { subtype: 'turn_duration' }),
      row('aw', 'td', 'system', { subtype: 'away_summary' }),
    ],
    [{ leafUuid: 'aw', explicit: false, line: 4 }],
  );
  const view = resolveView(g);
  assert.equal(view.leaf, 'a1');
  assert.equal(view.reason, 'inferred');
  assert.deepEqual([...view.chain].sort(), ['a1', 'u1']);
});

test('D1: a metadata checkpoint with a real descendant extends to that reply', () => {
  const g = graph(
    [
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('att', 'a1', 'attachment'),
      row('a2', 'att', 'assistant'),
    ],
    [{ leafUuid: 'att', explicit: false, line: 4 }],
  );
  const view = resolveView(g);
  assert.equal(view.leaf, 'a2');
});

test('an explicit checkpoint is the leaf', () => {
  const g = graph(
    [row('u1', null, 'user'), row('a1', 'u1', 'assistant')],
    [{ leafUuid: 'a1', explicit: true, line: 2 }],
  );
  assert.equal(resolveView(g).leaf, 'a1');
  assert.equal(resolveView(g).reason, 'checkpoint');
});

test('a later non-explicit checkpoint releases the sticky explicit one', () => {
  const g = graph(
    [row('u1', null, 'user'), row('a1', 'u1', 'assistant'), row('u2', 'a1', 'user')],
    [
      { leafUuid: 'a1', explicit: true, line: 2 },
      { leafUuid: 'u2', explicit: false, line: 3 },
    ],
  );
  const view = resolveView(g);
  assert.equal(view.leaf, 'u2');
  assert.equal(view.reason, 'checkpoint');
});

test('rewind to empty clears the view', () => {
  const g = graph(
    [row('u1', null, 'user'), row('a1', 'u1', 'assistant')],
    [{ leafUuid: null, explicit: true, line: 2 }],
  );
  const view = resolveView(g);
  assert.equal(view.leaf, null);
  assert.equal(view.reason, 'none');
});

test('compaction relinks the preserved segment after the new-era anchor', () => {
  const g = graph(
    [
      // Old era; only u1/a1 are preserved.
      row('u0', null, 'user'),
      row('a0', 'u0', 'assistant'),
      row('u1', 'a0', 'user'),
      row('a1', 'u1', 'assistant'),
      // New era.
      row('c1', null, 'system', { subtype: 'compact_boundary' }),
      row('att1', 'c1', 'attachment'),
      row('u2', 'att1', 'user'),
      row('att2', 'u2', 'attachment'),
      row('a2', 'att2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 9 }],
    [
      {
        line: 5,
        uuid: 'c1',
        preserved: {
          headUuid: 'u1',
          anchorUuid: 'u2',
          tailUuid: 'a1',
          uuids: ['u1', 'a1'],
        },
      },
    ],
  );
  const view = resolveView(g);
  assert.equal(view.leaf, 'a2');
  assert.equal(view.deletedBefore, 5);
  assert.deepEqual([...view.chain].sort(), ['a1', 'a2', 'att1', 'att2', 'c1', 'u1', 'u2']);
  assert.equal(view.chain.has('u0'), false);
  assert.equal(view.chain.has('a0'), false);
  assert.equal(view.zeroUsage.has('a1'), true);
  assert.equal(view.branches.length, 0);
});

test('a broken preserved walk keeps the original graph instead of cropping it', () => {
  const g = graph(
    [
      row('u0', null, 'user'),
      row('u1', 'u0', 'user'),
      row('a1', 'u1', 'assistant'),
      row('c1', null, 'system', { subtype: 'compact_boundary' }),
      row('att1', 'c1', 'attachment'),
      row('u2', 'att1', 'user'),
      row('a2', 'u2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 7 }],
    [
      {
        line: 4,
        uuid: 'c1',
        preserved: {
          headUuid: 'u1',
          anchorUuid: 'u2',
          tailUuid: 'a1',
          uuids: ['u1', 'missing'],
        },
      },
    ],
  );
  const view = resolveView(g);
  assert.equal(view.deletedBefore, null);
  assert.equal(view.leaf, 'a2');
  assert.equal(view.chain.has('a1'), false);
});

test('branches need both a user prompt and an assistant; sidechains are ignored', () => {
  const g = graph(
    [
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('u2', 'a1', 'user'),
      row('a2', 'u2', 'assistant'),
      // A real sibling branch.
      row('b1', 'a1', 'user'),
      row('b2', 'b1', 'assistant'),
      // A bare interrupted prompt: no assistant, not a branch.
      row('c1', 'a1', 'user'),
      // An assistant-only continuation: no user input, not a branch.
      row('d1', 'a1', 'assistant'),
      // A sidechain leaf must never appear.
      row('s1', 'a1', 'assistant', { isSidechain: true }),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 9 }],
  );
  const view = resolveView(g);
  assert.equal(view.leaf, 'a2');
  assert.equal(view.branches.length, 1);
  assert.equal(view.branches[0]!.tipUuid, 'b2');
  assert.equal(view.branches[0]!.divergenceUuid, 'a1');
  assert.equal(view.branches[0]!.messageCount, 2);
});

test('a trailing file snapshot is not the last-row anchor', () => {
  const g = graph([
    row('u1', null, 'user'),
    row('a1', 'u1', 'assistant'),
    row('snap', null, 'system', { subtype: 'file_snapshot', excludeFromLastRow: true }),
  ]);
  const view = resolveView(g);
  assert.equal(view.leaf, 'a1');
  assert.equal(view.reason, 'last_row');
});

test('an explicit checkpoint does not walk into an abandoned branch', () => {
  const g = graph(
    [row('u1', null, 'user'), row('a1', 'u1', 'assistant'), row('b1', 'a1', 'user'), row('b2', 'b1', 'assistant')],
    [{ leafUuid: 'a1', explicit: true, line: 4 }],
  );
  const view = resolveView(g);
  assert.equal(view.leaf, 'a1');
  assert.equal(view.reason, 'checkpoint');
  assert.equal(view.chain.has('b1'), false);
  // The abandoned branch stays visible in the branch metadata; it just does
  // not become the selected chain.
  assert.equal(view.branches.length, 1);
  assert.equal(view.branches[0]!.tipUuid, 'b2');
});

test('rows deleted by n_o never become the leaf or a branch', () => {
  const g = graph(
    [
      row('dead', null, 'user'),
      row('h', 'dead', 'assistant'),
      row('t', 'h', 'user'),
      row('b', null, 'system', { subtype: 'compact_boundary' }),
      row('an', null, 'user'),
      row('na', 'an', 'assistant'),
    ],
    // A stale checkpoint on the deleted old-era row (the real 492a18e0 shape).
    [{ leafUuid: 'dead', explicit: false, line: 6 }],
    [
      {
        line: 4,
        uuid: 'b',
        preserved: {
          headUuid: 'h',
          anchorUuid: 'an',
          tailUuid: 't',
          uuids: ['h', 't'],
        },
      },
    ],
  );
  const view = resolveView(g);
  assert.equal(view.leaf, 'na');
  assert.equal(view.chain.has('dead'), false);
  assert.equal(view.branches.length, 0);
});

test('a sidechain checkpoint is not the leaf', () => {
  const g = graph(
    [
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('s1', null, 'user', { isSidechain: true }),
      row('s2', 's1', 'assistant', { isSidechain: true }),
    ],
    [{ leafUuid: 's2', explicit: true, line: 4 }],
  );
  const view = resolveView(g);
  assert.equal(view.leaf, 'a1');
  assert.equal(view.chain.has('s1'), false);
});

test('a parent cycle is a dead end, not a crash', () => {
  const g = graph([row('a', 'b', 'system'), row('b', 'a', 'system')]);
  const view = resolveView(g);
  assert.equal(view.leaf, null);
  assert.equal(view.reason, 'none');
});

// --- display history: every era, stitched at the compaction seams ---

function compact(
  uuid: string,
  preserved: { headUuid: string; anchorUuid: string; tailUuid: string; uuids: string[] },
): ViewBoundary {
  return { line: 0, uuid, preserved };
}

test('history keeps every era, while the chain stays on the newest one', () => {
  const g = graph(
    [
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      row('cs1', 'b1', 'user'),
      row('u2', 'b1', 'user'),
      row('a2', 'u2', 'assistant'),
      row('b2', null, 'system', { subtype: 'compact_boundary' }),
      row('cs2', 'b2', 'user'),
      row('u3', 'cs2', 'user'),
      row('a3', 'u3', 'assistant'),
    ],
    [{ leafUuid: 'a3', explicit: false, line: 10 }],
    [
      {
        ...compact('b1', {
          headUuid: 'u1',
          anchorUuid: 'cs1',
          tailUuid: 'a1',
          uuids: ['u1', 'a1'],
        }),
        line: 3,
      },
      {
        ...compact('b2', {
          headUuid: 'u2',
          anchorUuid: 'cs2',
          tailUuid: 'a2',
          uuids: ['u2', 'a2'],
        }),
        line: 7,
      },
    ],
  );
  const view = resolveView(g);
  assert.equal(view.chain.has('u1'), false, 'the model context starts at the last seam');
  assert.equal(view.history.has('u1'), true);
  assert.equal(view.history.has('a1'), true);
  assert.equal(view.history.has('b1'), true, 'the older compaction keeps its divider');
  assert.equal(view.history.has('u2'), true);
  assert.equal(view.history.has('a2'), true);
  assert.equal(view.history.has('b2'), true);
  assert.equal(view.history.has('u3'), true);
  assert.equal(view.history.has('a3'), true);
  assert.equal(view.historyTruncated, false);
});

test('a seam with no preserved segment stops the history instead of guessing', () => {
  const g = graph(
    [
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      row('u2', 'b1', 'user'),
      row('a2', 'u2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 5 }],
    [{ line: 3, uuid: 'b1' }],
  );
  const view = resolveView(g);
  assert.equal(view.history.has('u2'), true);
  assert.equal(view.history.has('u1'), false);
  assert.equal(view.historyTruncated, true);
});

test('a file that starts at a compaction seam reports its missing history', () => {
  // A session continued from an already-compacted one copies only the current
  // era: the boundary is the first row, its parent is `null`, and the eras
  // before it live in the upstream file. Walking parents alone would call this
  // a natural start, so the boundary's own accounting has to say otherwise.
  const g = graph(
    [
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('u2', 'b1', 'user'),
      row('a2', 'u2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 5 }],
    [
      {
        line: 1,
        uuid: 'b1',
        droppedTokens: 678363,
        preserved: { headUuid: 'u1', anchorUuid: 'u1', tailUuid: 'a1', uuids: ['u1', 'a1'] },
      },
    ],
  );
  const view = resolveView(g);
  assert.equal(view.historyTruncated, true);
});

test('a boundary that only summarized messages also reports the missing history', () => {
  const g = graph(
    [
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('u2', 'b1', 'user'),
      row('a2', 'u2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 5 }],
    [
      {
        line: 1,
        uuid: 'b1',
        messagesSummarized: 18,
        preserved: { headUuid: 'u1', anchorUuid: 'u1', tailUuid: 'a1', uuids: ['u1', 'a1'] },
      },
    ],
  );
  assert.equal(resolveView(g).historyTruncated, true);
});

test('a compacted file with real history before the seam is not truncated', () => {
  const g = graph(
    [
      row('u0', null, 'user'),
      row('a0', 'u0', 'assistant'),
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      row('u2', 'b1', 'user'),
      row('a2', 'u2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 5 }],
    [
      {
        line: 3,
        uuid: 'b1',
        droppedTokens: 40000,
        preserved: { headUuid: 'u0', anchorUuid: 'u0', tailUuid: 'a0', uuids: ['u0', 'a0'] },
      },
    ],
  );
  assert.equal(resolveView(g).historyTruncated, false);
});

test('a leading seam with no discarded content is a real start', () => {
  const g = graph(
    [
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('u2', 'b1', 'user'),
      row('a2', 'u2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 5 }],
    [
      {
        line: 1,
        uuid: 'b1',
        preserved: { headUuid: 'u1', anchorUuid: 'u1', tailUuid: 'a1', uuids: ['u1', 'a1'] },
      },
    ],
  );
  assert.equal(resolveView(g).historyTruncated, false);
});

test('a preserved row the CLI already pruned does not block the walk', () => {
  const g = graph(
    [
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      row('cs', 'b1', 'user'),
      row('u2', 'cs', 'user'),
      row('a2', 'u2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 6 }],
    [
      {
        line: 3,
        uuid: 'b1',
        preserved: {
          headUuid: 'u1',
          anchorUuid: 'cs',
          tailUuid: 'a1',
          uuids: ['u1', 'a1', 'gone'],
        },
      },
    ],
  );
  const view = resolveView(g);
  assert.equal(view.history.has('u1'), true);
  assert.equal(view.history.has('a1'), true);
  assert.equal(view.historyTruncated, false);
});

test('the seam is found even when the boundary is not parented onto the chain', () => {
  const g = graph(
    [
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      // The new era is parented to the old one, not to the boundary.
      row('u2', 'a1', 'user'),
      row('a2', 'u2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 5 }],
    [
      {
        line: 3,
        uuid: 'b1',
        preserved: {
          headUuid: 'u1',
          // The anchor row is gone, so the relink cannot run either.
          anchorUuid: 'gone',
          tailUuid: 'a1',
          uuids: ['u1', 'a1'],
        },
      },
    ],
  );
  const view = resolveView(g);
  assert.equal(
    view.history.has('b1'),
    true,
    'the preserved rows are written before the boundary and must not move the seam',
  );
  assert.equal(view.historyTruncated, false);
});

test('a preserved row the reader rewound past is not rendered inline', () => {
  const g = graph(
    [
      row('u1', null, 'user'),
      row('a1', 'u1', 'assistant'),
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      row('cs', 'b1', 'user'),
      row('u2', 'cs', 'user'),
      row('a2', 'u2', 'assistant'),
      // Rewound to u1 after the compaction: a1 and the era it opened are now
      // an abandoned branch.
      row('u3', 'u1', 'user'),
      row('a3', 'u3', 'assistant'),
    ],
    [{ leafUuid: 'a3', explicit: false, line: 8 }],
    [
      {
        line: 3,
        uuid: 'b1',
        preserved: {
          headUuid: 'u1',
          anchorUuid: 'cs',
          tailUuid: 'a1',
          uuids: ['u1', 'a1'],
        },
      },
    ],
  );
  const view = resolveView(g);
  assert.equal(view.history.has('u1'), true);
  assert.equal(view.history.has('a1'), false);
});

test('a deleted ancestor stops the history and reports it as truncated', () => {
  const g = graph(
    [
      // The row a1 points at was removed by `n_o`.
      row('a1', 'gone', 'assistant'),
      row('b1', null, 'system', { subtype: 'compact_boundary' }),
      row('u2', 'b1', 'user'),
      row('a2', 'u2', 'assistant'),
    ],
    [{ leafUuid: 'a2', explicit: false, line: 4 }],
    [
      {
        line: 2,
        uuid: 'b1',
        preserved: { headUuid: 'a1', anchorUuid: 'u2', tailUuid: 'a1', uuids: ['a1'] },
      },
    ],
  );
  const view = resolveView(g);
  assert.equal(view.history.has('a1'), true);
  assert.equal(view.historyTruncated, true);
});

test('parallel tool rows stay in the transcript even beside the chain', () => {
  // One API message split into two tool_use rows, each with its own result.
  // The CLI chains the turn through the result that landed last, so the other
  // call row is a sibling of the chain rather than an ancestor.
  const g = graph([
    row('u1', null, 'user'),
    row('a1', 'u1', 'assistant', { messageId: 'm1' }),
    row('a2', 'a1', 'assistant', { messageId: 'm1' }),
    row('r2', 'a2', 'user'),
    // An abandoned branch's own message must stay out.
    row('b1', 'a1', 'assistant', { messageId: 'm9' }),
    row('r1', 'a1', 'user'),
    row('a3', 'r1', 'assistant', { messageId: 'm2' }),
  ]);
  const view = resolveView(g);
  assert.equal(view.leaf, 'a3');
  assert.equal(view.history.has('a2'), true);
  assert.equal(view.history.has('b1'), false);
});

test('an agent transcript keeps the era before a compaction', () => {
  // Every conversation row in a subagent file is a sidechain row, so no leaf
  // ever resolves and the seam cannot be stitched. The compaction crop used to
  // delete the agent's earlier prompts even though its panel is the only
  // reader those rows ever have.
  const g = graph(
    [
      row('u1', null, 'user', { isSidechain: true }),
      row('a1', 'u1', 'assistant', { isSidechain: true }),
      row('cb', 'a1', 'system', {
        subtype: 'compact_boundary',
        isSidechain: true,
      }),
      row('u2', 'cb', 'user', { isSidechain: true }),
      row('a2', 'u2', 'assistant', { isSidechain: true }),
    ],
    [],
    [
      {
        line: 3,
        uuid: 'cb',
        preserved: { headUuid: 'u2', anchorUuid: 'a1', tailUuid: 'u2', uuids: ['u2'] },
      },
    ],
  );
  const view = resolveView(g, { agent: true });
  assert.equal(view.deletedBefore, null);
  assert.equal(view.historyTruncated, false);
  assert.deepEqual([...view.history].sort(), ['a1', 'a2', 'cb', 'u1', 'u2']);
});
