import assert from 'node:assert/strict';
import test from 'node:test';
import { TOOL_RESULT_OMISSION_MARKER } from '@hermit/protocol';
import { headTailSlice, splitToolOmission } from '../../web/src/utils/tool-text.ts';

const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}`).join('\n');

test('a short text is shown whole', () => {
  const slice = headTailSlice(lines(5), 12, false);
  assert.equal(slice.head, lines(5));
  assert.equal(slice.tail, '');
  assert.equal(slice.hidden, 0);
});

test('a long text keeps both ends and counts the middle', () => {
  const slice = headTailSlice(lines(40), 12, false);
  assert.ok(slice.head.startsWith('line 0'));
  assert.ok(slice.head.endsWith('line 5'));
  assert.ok(slice.tail.startsWith('line 34'));
  assert.ok(slice.tail.endsWith('line 39'));
  assert.equal(slice.hidden, 28);
});

test('expanding returns the whole text', () => {
  const slice = headTailSlice(lines(40), 12, true);
  assert.equal(slice.head, lines(40));
  assert.equal(slice.tail, '');
  assert.equal(slice.hidden, 0);
});

test('a text without an omission mark is one part', () => {
  assert.deepEqual(splitToolOmission('plain'), ['plain']);
});

test('an omission mark becomes a boundary, not raw glyphs', () => {
  const text = `head\n\n${TOOL_RESULT_OMISSION_MARKER}\n\ntail`;
  assert.deepEqual(splitToolOmission(text), ['head', 'tail']);
  assert.equal(splitToolOmission(TOOL_RESULT_OMISSION_MARKER).length, 1);
});
