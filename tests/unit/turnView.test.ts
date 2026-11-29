import assert from 'node:assert/strict';
import test from 'node:test';
import { createTurnViewStore, questionRowKey, thinkingRowKey, toolRowKey } from '../../web/src/state/turnView.ts';

/**
 * The store is read by a group when it renders and written when the reader
 * toggles. Keys must be stable and collision-free, or a group would believe a
 * row is open when it is not (and stop folding at the next group's start).
 */

test('a fresh store has no reader choices', () => {
  const store = createTurnViewStore();
  assert.equal(store.groupChoice('p:t:1'), null);
  assert.equal(store.rowOpen('t:tool1'), undefined);
});

test('group choices and row disclosures are remembered per key', () => {
  const store = createTurnViewStore();
  store.setGroupChoice('p:t:1', 'folded');
  store.setGroupChoice('p:t:2', 'open');
  store.setRowOpen('t:tool1', true);
  assert.equal(store.groupChoice('p:t:1'), 'folded');
  assert.equal(store.groupChoice('p:t:2'), 'open');
  assert.equal(store.groupChoice('p:t:3'), null);
  assert.equal(store.rowOpen('t:tool1'), true);
  assert.equal(store.rowOpen('t:tool2'), undefined);
  store.setRowOpen('t:tool1', false);
  assert.equal(store.rowOpen('t:tool1'), false);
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
});
