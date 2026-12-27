import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindRevealLatestRow,
  createTurnViewStore,
  questionItemKey,
  questionRowKey,
  revealLatestMatches,
  revealLatestReady,
  thinkingRowKey,
  toolRowKey,
  turnViewKeys,
  turnViewStoreForScope,
} from '../../web/src/state/turnView.ts';

/**
 * The store is read by a group when it renders and written when the reader
 * toggles. Keys must be stable and collision-free, or a group would believe a
 * row is open when it is not (and stop folding at the next group's start).
 */

test('a fresh store has no reader choices', () => {
  const store = createTurnViewStore();
  assert.equal(store.groupChoiceFor(['g:tool:1']), null);
  assert.equal(store.bodyPositionFor(['g:tool:1']), undefined);
  assert.equal(store.rowOpen('t:tool1'), undefined);
});

test('group choices and row disclosures are remembered per key', () => {
  const store = createTurnViewStore();
  store.setGroupChoiceFor(['g:tool:1'], 'folded');
  store.setGroupChoiceFor(['g:tool:2'], 'open');
  store.setRowOpen('t:tool1', true);
  assert.equal(store.groupChoiceFor(['g:tool:1']), 'folded');
  assert.equal(store.groupChoiceFor(['g:tool:2']), 'open');
  assert.equal(store.groupChoiceFor(['g:tool:3']), null);
  assert.equal(store.rowOpen('t:tool1'), true);
  assert.equal(store.rowOpen('t:tool2'), undefined);
  store.setRowOpen('t:tool1', false);
  assert.equal(store.rowOpen('t:tool1'), false);
});

test('a group choice follows its nodes when the run splits or merges', () => {
  const store = createTurnViewStore();
  // Collapse a run of two steps: the placement is recorded on both nodes.
  store.setGroupChoiceFor(['g:tool:a', 'g:tool:b'], 'folded');
  // One step leaves the run for a standalone activity row; what remains is
  // still the group the reader collapsed.
  assert.equal(store.groupChoiceFor(['g:tool:b']), 'folded');
  // Opening the remaining fragment is the reader's newest placement, and it
  // must win when the run joins back together.
  store.setGroupChoiceFor(['g:tool:b'], 'open');
  assert.equal(store.groupChoiceFor(['g:tool:a', 'g:tool:b']), 'open');
  // A group with no shared node keeps its default.
  assert.equal(store.groupChoiceFor(['g:tool:c']), null);
});

test('the inner body scroll position follows the group nodes too', () => {
  const store = createTurnViewStore();
  store.setBodyPositionFor(['g:tool:a', 'g:tool:b'], { top: 120, following: false });
  assert.deepEqual(store.bodyPositionFor(['g:tool:b']), { top: 120, following: false });
  store.setBodyPositionFor(['g:tool:a'], { top: 0, following: true });
  assert.deepEqual(store.bodyPositionFor(['g:tool:a', 'g:tool:b']), { top: 0, following: true });
  assert.equal(store.bodyPositionFor(['g:tool:c']), undefined);
});

test('stores are scoped per session and keep their choices separately', () => {
  const stores = new Map();
  const a = turnViewStoreForScope(stores, 'session-a');
  const b = turnViewStoreForScope(stores, 'session-b');
  assert.notEqual(a, b);
  assert.equal(turnViewStoreForScope(stores, 'session-a'), a);
  a.setGroupChoiceFor(['g:tool:shared'], 'folded');
  assert.equal(a.groupChoiceFor(['g:tool:shared']), 'folded');
  assert.equal(b.groupChoiceFor(['g:tool:shared']), null);
});

test('row keys stay distinct across rows and thinking blocks', () => {
  // A tool call keeps its id from live stream to transcript row, so the same
  // reader disclosure survives the merge.
  assert.equal(toolRowKey('toolu_1'), 't:toolu_1');
  assert.notEqual(toolRowKey('toolu_1'), toolRowKey('toolu_2'));
  // One thinking node can hold several blocks; each opens on its own.
  assert.notEqual(thinkingRowKey('h:x:0', 0), thinkingRowKey('h:x:0', 1));
  assert.notEqual(thinkingRowKey('h:x:0', 0), thinkingRowKey('h:y:0', 0));
  assert.equal(questionRowKey('q1'), 'q:q1');
  assert.notEqual(questionRowKey('q1'), toolRowKey('toolu_1'));
  // A question keeps its call id when the live item id changes to the parsed
  // row id; both the group and row keys follow that stable id.
  const live = { id: 'question-live-req-1', toolUseId: 'toolu_q1' };
  const disk = { id: 'row-uuid:12', toolUseId: 'toolu_q1' };
  assert.equal(questionItemKey(live), 'toolu_q1');
  assert.equal(questionItemKey(disk), 'toolu_q1');
  assert.equal(questionItemKey({ id: 'q1' }), 'q1');
  assert.equal(questionRowKey(questionItemKey(live)), questionRowKey(questionItemKey(disk)));
});

test('a manual turn fold choice survives row regeneration and wins over auto reveal', () => {
  const store = createTurnViewStore();
  const keys = turnViewKeys('T1', 'm-answer');
  assert.deepEqual(keys, ['turn:T1', 'turn-row:m-answer']);
  store.setTurnChoiceFor(keys, 'folded');
  // The live row is later replaced by the transcript copy: another row key,
  // same turn id. A folded choice on any row of the turn stays folded.
  const regenerated = turnViewKeys('T1', 'm-copy');
  assert.equal(store.turnChoiceFor(regenerated), 'folded');
  // Auto reveal opens a finished turn only when no manual fold exists.
  store.setTurnChoiceFor(regenerated, 'open');
  assert.equal(store.turnChoiceFor(keys), 'open');
  assert.equal(store.turnChoiceFor(turnViewKeys('T2', 'm-other')), null);
});

test('a reveal intent binds to the requested turn and does not follow later turns', () => {
  const unbound = { sessionId: 's1', seq: 1, rowKey: null };
  // Before the latest row has rendered, the newest turn entry receives it.
  assert.equal(revealLatestMatches(unbound, 's1', 'turn:T1', 1, 1), true);
  assert.equal(revealLatestMatches(unbound, 's1', 'turn:T2', 2, 2), true);
  assert.equal(revealLatestMatches(unbound, 's2', 'turn:T1', 1, 1), false);

  const bound = bindRevealLatestRow(unbound, 's1', 'turn:T1');
  assert.equal(bound?.rowKey, 'turn:T1');
  assert.equal(revealLatestMatches(bound, 's1', 'turn:T1', 1, 1), true);
  // T2 later completes and becomes the newest turn; the old visit must not
  // expand its process.
  assert.equal(revealLatestMatches(bound, 's1', 'turn:T2', 2, 2), false);
  // A bound intent keeps its row and never rebinds to a newer latest row.
  assert.equal(bindRevealLatestRow(bound, 's1', 'turn:T2')?.rowKey, 'turn:T1');
  assert.equal(bindRevealLatestRow(unbound, 's2', 'turn:T1'), unbound);
  assert.equal(bindRevealLatestRow(unbound, 's1', null), unbound);
});

test('a stale remembered or cached window cannot bind the reveal intent before confirmation', () => {
  const stale = { sessionId: 's1', phase: 'paintable', unconfirmed: true };
  assert.equal(revealLatestReady(stale, 's1'), false);
  // The same stale render must not match/reveal T1 either.
  const unbound = { sessionId: 's1', seq: 1, rowKey: null };
  const ready = revealLatestReady({ sessionId: 's1', phase: 'paintable', unconfirmed: false }, 's1');
  assert.equal(ready, true);
  // Once confirmed content with T2 lands, the still-unbound intent binds T2.
  const bound = bindRevealLatestRow(unbound, 's1', 'turn:T2');
  assert.equal(bound?.rowKey, 'turn:T2');
  assert.equal(revealLatestMatches(bound, 's1', 'turn:T2', 2, 2), true);
  // A later T3 completing in the same visit is not revealed.
  assert.equal(revealLatestMatches(bound, 's1', 'turn:T3', 3, 3), false);
  // Another session or an open that has not settled content is never ready.
  assert.equal(revealLatestReady({ sessionId: 's1', phase: 'paintable', unconfirmed: false }, 's2'), false);
  assert.equal(revealLatestReady({ sessionId: 's1', phase: 'reading-cache' }, 's1'), false);
  assert.equal(revealLatestReady(null, 's1'), false);
  assert.equal(revealLatestReady({ sessionId: 's1', phase: 'paintable', unconfirmed: false }, null), false);
});
