import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { resolveView, type ViewCheckpoint, type ViewGraph, type ViewRow } from './view.js';

/**
 * Generated graphs for the view resolver.
 *
 * The hand-written cases in `view.test.ts` pin the rules (checkpoint, D1,
 * compaction, branches). These properties check the invariants every resolved
 * view must satisfy no matter how the rows are wired: the chain is a real
 * parent path, history contains the chain, and appending below the selected
 * leaf extends it instead of switching to another branch. A random graph can
 * contain cycles and missing parents on purpose; the resolver must terminate
 * and still return a consistent view.
 */

function timestamp(seconds: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
}

function makeRow(uuid: string, parent: string | null, type: string, line: number): ViewRow {
  return {
    uuid,
    parent,
    type,
    timestamp: timestamp(line),
    entrypoint: 'cli',
    isSidechain: false,
    line,
    isPrompt: type === 'user',
    isAssistant: type === 'assistant',
    preview: uuid,
    excludeFromLastRow: false,
  };
}

interface CheckpointSpec {
  index: number;
  explicit: boolean;
  cleared: boolean;
}

function buildGraph(specs: Array<[number | null, string]>, checkpoint: CheckpointSpec | null): ViewGraph {
  const rows = new Map<string, ViewRow>();
  const list: ViewRow[] = [];
  specs.forEach(([parentIndex, type], index) => {
    const uuid = `r${index}`;
    // Parents only point at earlier rows, so the generated graph is a DAG.
    const parent = parentIndex === null || index === 0 ? null : `r${parentIndex % index}`;
    const item = makeRow(uuid, parent, type, index + 1);
    rows.set(uuid, item);
    list.push(item);
  });
  const checkpoints: ViewCheckpoint[] = [];
  if (checkpoint && list.length > 0) {
    const line = list.length + 1;
    checkpoints.push(
      checkpoint.cleared
        ? { leafUuid: null, explicit: true, line }
        : { leafUuid: list[checkpoint.index % list.length]!.uuid, explicit: checkpoint.explicit, line },
    );
  }
  return { rows, checkpoints, boundaries: [] };
}

const graphArb = fc
  .tuple(
    fc.array(
      fc.tuple(fc.option(fc.nat({ max: 1000 }), { nil: null }), fc.constantFrom('user', 'assistant', 'system')),
      {
        maxLength: 24,
      },
    ),
    fc.option(
      fc.record({
        index: fc.nat({ max: 1000 }),
        explicit: fc.boolean(),
        cleared: fc.boolean(),
      }),
      { nil: null },
    ),
  )
  .map(([specs, checkpoint]) => buildGraph(specs, checkpoint));

function chainOf(view: ReturnType<typeof resolveView>): Set<string> {
  const chain = new Set<string>();
  let cursor: string | null = view.leaf;
  while (cursor !== null && !chain.has(cursor)) {
    chain.add(cursor);
    cursor = view.parents.get(cursor) ?? null;
  }
  return chain;
}

test('a resolved view is always a real parent path over known rows', () => {
  fc.assert(
    fc.property(graphArb, (graph) => {
      const view = resolveView(graph);

      if (view.leaf === null) {
        assert.equal(view.chain.size, 0);
      } else {
        assert.ok(view.rows.has(view.leaf));
        assert.ok(view.parents.has(view.leaf));
        assert.ok(view.chain.has(view.leaf));
        assert.deepEqual([...chainOf(view)].sort(), [...view.chain].sort());
      }

      for (const uuid of view.chain) {
        assert.ok(view.rows.has(uuid));
        assert.ok(view.history.has(uuid));
      }
      for (const uuid of view.history) assert.ok(view.rows.has(uuid));
      for (const branch of view.branches) {
        assert.notEqual(branch.tipUuid, view.leaf);
        assert.ok(view.rows.has(branch.tipUuid));
      }

      // Resolving the same graph twice must not depend on map iteration state.
      const again = resolveView(graph);
      assert.equal(again.leaf, view.leaf);
      assert.deepEqual([...again.chain].sort(), [...view.chain].sort());
      assert.deepEqual([...again.history].sort(), [...view.history].sort());
    }),
    { numRuns: 80 },
  );
});

const alternating = fc.array(fc.constantFrom('user', 'assistant'), { minLength: 1, maxLength: 20 });

function linearRows(types: readonly string[]): ViewRow[] {
  return types.map((type, index) => makeRow(`r${index}`, index === 0 ? null : `r${index - 1}`, type, index + 1));
}

test('appending below the selected leaf extends the chain instead of switching it', () => {
  fc.assert(
    fc.property(alternating, fc.boolean(), (types, explicit) => {
      const rows = linearRows(types);
      const last = rows[rows.length - 1]!;
      const base = resolveView({
        rows: new Map(rows.map((row) => [row.uuid, row])),
        checkpoints: [{ leafUuid: last.uuid, explicit, line: rows.length + 1 }],
        boundaries: [],
      });
      assert.equal(base.leaf, last.uuid);

      const child = makeRow('next', base.leaf, 'user', rows.length + 1);
      const next = resolveView({
        rows: new Map([...rows, child].map((row) => [row.uuid, row])),
        checkpoints: [{ leafUuid: child.uuid, explicit: true, line: rows.length + 2 }],
        boundaries: [],
      });

      assert.equal(next.leaf, child.uuid);
      assert.ok(next.chain.has(child.uuid));
      for (const uuid of base.chain) assert.ok(next.chain.has(uuid));
      assert.equal(next.chain.size, base.chain.size + 1);
    }),
    { numRuns: 60 },
  );
});

test('a checkpoint on a sibling selects that branch and reports the abandoned tail', () => {
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 20 }), fc.nat({ max: 1000 }), (length, seed) => {
      const rows = linearRows(Array.from({ length }, (_, index) => (index % 2 === 0 ? 'user' : 'assistant')));
      // Never diverge from the last row: the branch must be a real sibling.
      const divergence = rows[seed % (rows.length - 1)]!;
      const branch = makeRow('b', divergence.uuid, 'user', rows.length + 1);
      const view = resolveView({
        rows: new Map([...rows, branch].map((row) => [row.uuid, row])),
        checkpoints: [{ leafUuid: branch.uuid, explicit: true, line: rows.length + 2 }],
        boundaries: [],
      });

      assert.equal(view.leaf, branch.uuid);
      const expected = new Set<string>(['b']);
      let cursor: string | null = divergence.uuid;
      while (cursor !== null) {
        expected.add(cursor);
        cursor = view.parents.get(cursor) ?? null;
      }
      assert.deepEqual([...view.chain].sort(), [...expected].sort());

      const oldTail = rows[rows.length - 1]!;
      assert.equal(view.chain.has(oldTail.uuid), false);
      // The abandoned tail is a branch only when it contains a prompt and a
      // reply; a lone assistant row after the divergence is not user-facing.
      const abandoned = rows.slice(rows.indexOf(divergence) + 1);
      if (abandoned.some((row) => row.isPrompt) && abandoned.some((row) => row.isAssistant)) {
        assert.ok(view.branches.some((item) => item.tipUuid === oldTail.uuid));
      }
    }),
    { numRuns: 60 },
  );
});
