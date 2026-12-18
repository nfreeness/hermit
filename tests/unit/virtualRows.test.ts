import assert from 'node:assert/strict';
import test from 'node:test';
import { KeyedRowMetrics } from '../../web/src/utils/virtualRows.ts';

const keys = (count: number): string[] => Array.from({ length: count }, (_, index) => `k-${index}`);

test('setKeys keeps surviving measurements and drops rows outside the window', () => {
  const metrics = new KeyedRowMetrics(100, 10);
  metrics.setKeys(keys(5));
  assert.equal(metrics.count, 5);
  assert.equal(metrics.totalHeight, 5 * 100 + 4 * 10);
  assert.equal(metrics.measure('k-2', 250), true);
  assert.equal(metrics.measure('k-2', 250), false);
  assert.equal(metrics.heightOfKey('k-2'), 250);
  assert.equal(metrics.heightOfKey('k-0'), 100);
  // Re-setting the same keys is a no-op.
  assert.equal(metrics.setKeys(keys(5)), false);
  // A prepend keeps k-2's measurement and offsets every row by the new ones.
  assert.equal(metrics.setKeys(['new-0', ...keys(5)]), true);
  assert.equal(metrics.heightOfKey('k-2'), 250);
  assert.equal(metrics.offsetOfKey('new-0'), 0);
  assert.equal(metrics.offsetOfKey('k-0'), 110);
  assert.equal(metrics.offsetOfKey('k-2'), 3 * 110);
  // A trim drops measurements for keys that left the window.
  assert.equal(metrics.setKeys(['k-2', 'k-3']), true);
  assert.equal(metrics.heightOfKey('k-2'), 250);
  assert.equal(metrics.heightOfKey('k-3'), 100);
  assert.equal(metrics.heightOfKey('k-0'), 100, 'evicted key falls back to the estimate');
  assert.equal(metrics.totalHeight, 250 + 10 + 100);
});

test('offsets and total height include the flex gap between rows', () => {
  const metrics = new KeyedRowMetrics(100, 17);
  metrics.setKeys(['a', 'b', 'c']);
  assert.equal(metrics.offsetOfIndex(0), 0);
  assert.equal(metrics.offsetOfIndex(1), 117);
  assert.equal(metrics.offsetOfIndex(2), 234);
  assert.equal(metrics.offsetOfIndex(3), 351);
  assert.equal(metrics.totalHeight, 334);
  metrics.measure('b', 50);
  assert.equal(metrics.offsetOfIndex(2), 117 + 50 + 17);
  assert.equal(metrics.totalHeight, 100 + 17 + 50 + 17 + 100);
  assert.equal(metrics.setGap(0), true);
  assert.equal(metrics.totalHeight, 250);
  assert.equal(metrics.setGap(0), false);
  assert.equal(metrics.setGap(15), true);
  assert.equal(metrics.totalHeight, 280);
});

test('range covers the viewport plus overscan and clamps to both edges', () => {
  const metrics = new KeyedRowMetrics(20, 0);
  metrics.setKeys(keys(100));
  const middle = metrics.range(1000, 200, 6);
  // Rows are 20px tall: visible rows are 50..59, overscan adds six on each side.
  assert.deepEqual(
    [middle.start, middle.end, middle.before, middle.after, middle.totalHeight],
    [44, 66, 44 * 20, (100 - 66) * 20, 2000],
  );
  const top = metrics.range(0, 200, 6);
  assert.deepEqual([top.start, top.end, top.before], [0, 16, 0]);
  const bottom = metrics.range(1850, 200, 6);
  assert.equal(bottom.end, 100);
  assert.equal(bottom.after, 0);
  assert.equal(bottom.start, 86);
  // A zero-height viewport still yields the row under the scroll offset plus overscan.
  const zero = metrics.range(500, 0, 6);
  assert.equal(zero.start, 19);
  assert.equal(zero.end, 32);
  // An empty list has no range.
  const empty = new KeyedRowMetrics();
  assert.deepEqual(empty.range(0, 500, 6), { start: 0, end: 0, before: 0, after: 0, totalHeight: 0 });
  // Out-of-bounds scroll offsets are clamped.
  const pastEnd = metrics.range(5000, 200, 6);
  assert.equal(pastEnd.end, 100);
  assert.equal(pastEnd.start, 93);
});

test('pinned range is included even when it lies far outside the viewport', () => {
  const metrics = new KeyedRowMetrics(20, 0);
  metrics.setKeys(keys(100));
  const range = metrics.range(0, 200, 2, { start: 70, end: 74 });
  assert.equal(range.start, 0);
  assert.equal(range.end, 74);
  assert.equal(range.after, (100 - 74) * 20);
  // A pinned range inside the viewport does not change the result.
  const inside = metrics.range(1000, 200, 2, { start: 51, end: 54 });
  const plain = metrics.range(1000, 200, 2);
  assert.deepEqual(inside, plain);
});

test('anchorAt and scrollTopForAnchor preserve a row across prepend and trim', () => {
  const metrics = new KeyedRowMetrics(100, 10);
  metrics.setKeys(keys(10));
  metrics.measure('k-5', 180);
  // Row k-5 starts at 5 * 110 = 550; the viewport is 40px into it.
  const anchor = metrics.anchorAt(590);
  assert.deepEqual(anchor, { key: 'k-5', offset: -40 });
  assert.equal(metrics.scrollTopForAnchor(anchor!), 590);

  // Prepend ten rows: k-5 keeps its measured height and the same viewport offset.
  metrics.setKeys([...Array.from({ length: 10 }, (_, i) => `old-${i}`), ...keys(10)]);
  const moved = metrics.offsetOfKey('k-5')!;
  assert.equal(moved, 10 * 110 + 550);
  assert.equal(metrics.scrollTopForAnchor(anchor!), moved + 40);

  // Trim removes the anchored row: the caller can fall back instead of jumping to a wrong row.
  metrics.setKeys(keys(3));
  assert.equal(metrics.scrollTopForAnchor(anchor!), null);
  // A scroll offset past the end anchors on the last row.
  const past = metrics.anchorAt(metrics.totalHeight + 100);
  assert.equal(past?.key, 'k-2');
});

test('index lookups handle boundaries, missing keys and clearMeasurements', () => {
  const metrics = new KeyedRowMetrics(30, 0);
  metrics.setKeys(['a', 'b', 'c']);
  assert.equal(metrics.indexOfKey('a'), 0);
  assert.equal(metrics.indexOfKey('c'), 2);
  assert.equal(metrics.indexOfKey('missing'), -1);
  assert.equal(metrics.offsetOfKey('missing'), null);
  assert.equal(metrics.indexAtOffset(-10), 0);
  assert.equal(metrics.indexAtOffset(0), 0);
  assert.equal(metrics.indexAtOffset(29.9), 0);
  assert.equal(metrics.indexAtOffset(30), 1);
  assert.equal(metrics.indexAtOffset(60), 2);
  assert.equal(metrics.indexAtOffset(999), 3);
  assert.equal(metrics.scrollTopForRow('b', 12), 18);
  assert.equal(metrics.scrollTopForRow('missing'), null);

  metrics.measure('a', 90);
  assert.equal(metrics.totalHeight, 150);
  metrics.clearMeasurements();
  assert.equal(metrics.totalHeight, 90);
  assert.equal(metrics.measure('missing', 10), false);
  assert.equal(metrics.measure('a', 0), false);
  assert.equal(metrics.measure('a', Number.NaN), false);
});
