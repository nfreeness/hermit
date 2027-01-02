import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item } from '@hermit/protocol';
import { TOOL_RESULT_OMISSION_MARKER } from '@hermit/protocol';
import {
  boundSelectedItem,
  cutMiddleBytes,
  fitBoundedSelection,
  latestTurnItems,
  selectBoundedItems,
  truncateBoundedItem,
} from './bounded-detail.js';
import { TAIL_FRAME_MAX_BYTES, TAIL_SINGLE_ROW_MAX_BYTES } from './tail-window.js';

function assistant(id: string, turnId: string, text: string): Item {
  return {
    kind: 'assistant',
    id,
    turnId,
    timestamp: '2026-01-01T00:00:00.000Z',
    blocks: [{ kind: 'text', text }],
  } as Item;
}

function user(id: string, turnId: string, text: string): Item {
  return { kind: 'user', id, turnId, text, timestamp: '2026-01-01T00:00:00.000Z' } as Item;
}

test('cutMiddleBytes keeps UTF-8 byte budget and preserves head/tail around the marker', () => {
  const text = '开头' + 'a'.repeat(500) + '结尾😀';
  const out = cutMiddleBytes(text, 120);
  assert.ok(Buffer.byteLength(out) <= 120);
  assert.ok(out.startsWith('开头'));
  assert.ok(out.endsWith('结尾😀'));
  assert.ok(out.includes(TOOL_RESULT_OMISSION_MARKER));
  assert.equal(cutMiddleBytes('short', 120), 'short');
});

test('truncateBoundedItem keeps identity and measured metadata for oversized rows only', () => {
  const small = assistant('small', 't1', 'hello');
  const untouched = truncateBoundedItem(small, 512 * 1024);
  assert.ok(untouched);
  assert.equal(untouched.truncated, false);
  assert.equal(untouched.item, small);

  const large = assistant('large', 't1', 'x'.repeat(700 * 1024));
  const bounded = truncateBoundedItem(large, TAIL_SINGLE_ROW_MAX_BYTES);
  assert.ok(bounded);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.item.id, 'large');
  assert.equal((bounded.item as { kind: string }).kind, 'assistant');
  assert.equal((bounded.item as { truncated?: true }).truncated, true);
  assert.equal((bounded.item as { originalBytes?: number }).originalBytes, bounded.originalBytes);
  assert.equal((bounded.item as { previewBytes?: number }).previewBytes, bounded.previewBytes);
  assert.ok(bounded.previewBytes <= TAIL_SINGLE_ROW_MAX_BYTES);
  assert.ok(bounded.previewBytes > 0);
  assert.ok(bounded.originalBytes > TAIL_SINGLE_ROW_MAX_BYTES);
  const text = (bounded.item as { blocks: Array<{ text?: string }> }).blocks[0]!.text ?? '';
  assert.ok(text.includes(TOOL_RESULT_OMISSION_MARKER));
  assert.ok(text.startsWith('x'));
  assert.ok(text.endsWith('x'));
});

test('latestTurnItems selects only the newest turn with a partial marker for older rows', () => {
  const items = [
    user('u1', 'turn-1', 'old'),
    assistant('a1', 'turn-1', 'old answer'),
    user('u2', 'turn-2', 'new'),
    assistant('a2', 'turn-2', 'new answer'),
  ];
  const latest = latestTurnItems(items);
  assert.equal(latest.partial, true);
  assert.deepEqual(
    latest.items.map((item) => item.id),
    ['u2', 'a2'],
  );
  assert.equal(latestTurnItems(items.slice(2)).partial, false);
  assert.equal(latestTurnItems([]).partial, false);
});

test('selectBoundedItems truncates oversized newest rows and reports truncation metadata', () => {
  const items = [
    user('u1', 'turn-1', 'old'),
    assistant('a1', 'turn-1', 'old answer'),
    user('u2', 'turn-2', 'new'),
    assistant('a2', 'turn-2', 'y'.repeat(600 * 1024)),
  ];
  const selection = selectBoundedItems(items, { hasMoreBefore: true, before: 'u1' });
  assert.ok(selection);
  assert.equal(selection.partialTurn, true);
  assert.equal(selection.hasMoreBefore, true);
  assert.equal(selection.before, 'u2');
  assert.deepEqual(
    selection.items.map((item) => item.id),
    ['u2', 'a2'],
  );
  assert.equal(selection.truncatedItems.length, 1);
  assert.equal(selection.truncatedItems[0]!.itemId, 'a2');
  assert.ok(selection.truncatedItems[0]!.originalBytes > TAIL_SINGLE_ROW_MAX_BYTES);
  assert.ok(selection.truncatedItems[0]!.previewBytes <= TAIL_SINGLE_ROW_MAX_BYTES);
});

test('fitBoundedSelection trims oldest rows to the frame budget but never drops the newest', () => {
  const items = [
    user('u1', 'turn-2', 'a'.repeat(28 * 1024)),
    assistant('a1', 'turn-2', 'b'.repeat(28 * 1024)),
    assistant('a2', 'turn-2', 'c'.repeat(28 * 1024)),
  ];
  const selection = selectBoundedItems(items, { hasMoreBefore: false, before: null });
  assert.ok(selection);
  const measure = (subset: Item[]) =>
    Buffer.byteLength(JSON.stringify({ items: subset, bounded: { partialTurn: true } }));
  const fitted = fitBoundedSelection(selection, measure, 60 * 1024);
  assert.ok(fitted);
  assert.ok(measure(fitted.items) <= 60 * 1024);
  assert.equal(fitted.items[fitted.items.length - 1]!.id, 'a2');
  assert.equal(fitted.partialTurn, true);
  assert.equal(fitted.hasMoreBefore, true);
  assert.equal(fitted.truncatedItems.length, 0);

  const tooBig = fitBoundedSelection(selection, measure, 1024);
  assert.equal(tooBig, null);
});

test('fitBoundedSelection filters truncatedItems to the retained rows', () => {
  const big = 'z'.repeat(40 * 1024);
  const items = [assistant('t1', 'turn-3', big), assistant('t2', 'turn-3', big)];
  const selection = selectBoundedItems(items, { hasMoreBefore: false, before: null }, 32 * 1024);
  assert.ok(selection);
  assert.equal(selection.truncatedItems.length, 2);
  const measure = (subset: Item[]) => Buffer.byteLength(JSON.stringify({ items: subset }));
  const fitted = fitBoundedSelection(selection, measure, 38 * 1024);
  assert.ok(fitted);
  assert.equal(fitted.items.length, 1);
  assert.equal(fitted.truncatedItems.length, 1);
  assert.equal(fitted.truncatedItems[0]!.itemId, fitted.items[0]!.id);
});

test('boundSelectedItem uses the smaller per-response cap and returns null when impossible', () => {
  const item = assistant('m1', 'turn-4', 'q'.repeat(100 * 1024));
  const fitted = boundSelectedItem(item, 64 * 1024);
  assert.ok(fitted);
  assert.ok(fitted.truncated);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted.item)) <= 64 * 1024);
  assert.equal(fitted.truncated!.itemId, 'm1');
  const noChange = boundSelectedItem(assistant('small', 'turn-4', 'ok'), 64 * 1024);
  assert.ok(noChange);
  assert.equal(noChange.truncated, undefined);
  assert.equal(boundSelectedItem(item, 10), null);
});

test('tail frame budget constants keep bounded rows inside the hard frame cap', () => {
  const row = truncateBoundedItem(assistant('cap', 'turn-5', 'w'.repeat(900 * 1024)), TAIL_SINGLE_ROW_MAX_BYTES);
  assert.ok(row);
  assert.ok(row.previewBytes <= TAIL_SINGLE_ROW_MAX_BYTES);
  assert.ok(TAIL_SINGLE_ROW_MAX_BYTES < TAIL_FRAME_MAX_BYTES);
});
