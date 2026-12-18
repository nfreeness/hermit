import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, SessionSummary } from '@hermit/protocol';
import { applyServerDeltaList } from '../../web/src/state/sessionListSync.ts';
import { applyUpdatedItems } from '../../web/src/state/transcriptPage.ts';

/**
 * W0 frozen 10k-row copy baseline for the client delta paths.
 *
 * Numbers are deterministic structural counts of what a single-row delta
 * hands to React today: the array length written at the list boundary and how
 * many row objects keep their identity. They are the "before" side of the
 * W1.2 entity-store target (O(1) per delta, 0 full-list copies).
 */
const ROWS = 10_000;

function summary(index: number): SessionSummary {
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
  };
}

function item(index: number): Item {
  return { id: `i-${String(index).padStart(5, '0')}`, kind: 'user', text: `line ${index}`, timestamp: null };
}

test('10k sessions + 1-row delta baseline: full array copy, 1 row object replaced', () => {
  const current = Array.from({ length: ROWS }, (_, index) => summary(index));
  const currentRefs = new Set(current);
  const updated = summary(5_000);
  const result = applyServerDeltaList({
    current,
    sessions: [updated],
    removed: [],
    overlays: new Map(),
    requestEpoch: 1,
  });
  const baseline = {
    rows: result.sessions.length,
    copiedArraySlots: result.sessions.length,
    newRowObjects: result.sessions.filter((row) => !currentRefs.has(row)).length,
    retainedRowRefs: result.sessions.filter((row) => currentRefs.has(row)).length,
    changedRowId: updated.id,
  };
  assert.deepEqual(baseline, {
    rows: ROWS,
    copiedArraySlots: ROWS,
    newRowObjects: 1,
    retainedRowRefs: ROWS - 1,
    changedRowId: 's-05000',
  });
  assert.equal(
    result.sessions.find((row) => row.id === updated.id),
    updated,
  );
});

test('10k sessions + empty delta still rebuilds and sorts 10k slots', () => {
  const current = Array.from({ length: ROWS }, (_, index) => summary(index));
  const result = applyServerDeltaList({
    current,
    sessions: [],
    removed: [],
    overlays: new Map(),
    requestEpoch: 1,
  });
  assert.equal(result.sessions.length, ROWS);
  assert.notEqual(result.sessions, current);
  assert.ok(result.sessions.every((row, index) => row === current[ROWS - 1 - index]));
});

test('10k items + 1-row update baseline: full array copy, 1 item replaced, 9999 reused', () => {
  const current = Array.from({ length: ROWS }, (_, index) => item(index));
  const revised = item(4_000);
  const result = applyUpdatedItems(current, [revised]);
  const retained = result.filter((row, index) => row === current[index]).length;
  assert.notEqual(result, current);
  assert.equal(result.length, ROWS);
  assert.equal(result[4_000], revised);
  assert.equal(retained, ROWS - 1);
  assert.equal(current[4_000] !== revised, true);
});

test('10k items with no update returns the same array (0 copies)', () => {
  const current = Array.from({ length: ROWS }, (_, index) => item(index));
  assert.equal(applyUpdatedItems(current, undefined), current);
  assert.equal(applyUpdatedItems(current, []), current);
});
