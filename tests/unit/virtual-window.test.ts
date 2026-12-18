import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VirtualRowMetrics,
  captureAnchor,
  computeVirtualRange,
  indexAtOffset,
  offsetForRow,
  restoreAnchor,
  rowOffsets,
} from '../../web/src/utils/virtualWindow.ts';

test('fixed-height range includes overscan and clamps to the list edges', () => {
  const atTop = computeVirtualRange({
    rowCount: 100,
    scrollTop: 0,
    viewportHeight: 200,
    estimateHeight: 20,
    overscan: 2,
  });
  assert.deepEqual(atTop, { start: 0, end: 12, before: 0, after: 1760, totalHeight: 2000 });

  const middle = computeVirtualRange({
    rowCount: 100,
    scrollTop: 1000,
    viewportHeight: 200,
    estimateHeight: 20,
    overscan: 2,
  });
  assert.equal(middle.start, 48);
  assert.equal(middle.end, 62);
  assert.equal(middle.before, 48 * 20);
  assert.equal(middle.after, (100 - 62) * 20);
  assert.equal(middle.before + (middle.end - middle.start) * 20 + middle.after, middle.totalHeight);

  const atBottom = computeVirtualRange({
    rowCount: 100,
    scrollTop: 1900,
    viewportHeight: 200,
    estimateHeight: 20,
    overscan: 2,
  });
  assert.equal(atBottom.end, 100);
  assert.equal(atBottom.after, 0);
  assert.equal(atBottom.start, 93);

  assert.deepEqual(
    computeVirtualRange({ rowCount: 0, scrollTop: 0, viewportHeight: 200, estimateHeight: 20, overscan: 2 }),
    { start: 0, end: 0, before: 0, after: 0, totalHeight: 0 },
  );
  // A short list renders in full.
  const short = computeVirtualRange({
    rowCount: 3,
    scrollTop: 0,
    viewportHeight: 500,
    estimateHeight: 20,
    overscan: 6,
  });
  assert.deepEqual(short, { start: 0, end: 3, before: 0, after: 0, totalHeight: 60 });
});

test('measured row heights replace estimates and keep offsets consistent', () => {
  const metrics = new VirtualRowMetrics(10, 20);
  assert.equal(metrics.totalHeight, 200);
  assert.equal(metrics.measure(3, 120), true);
  assert.equal(metrics.measure(3, 120), false, 'same measurement is a no-op');
  assert.equal(metrics.totalHeight, 300);
  assert.equal(metrics.offsetOf(3), 60);
  assert.equal(metrics.offsetOf(4), 180);
  const range = metrics.range(0, 100, 1);
  assert.deepEqual([range.start, range.end], [0, 5]);
  assert.equal(range.totalHeight, 300);
  assert.equal(metrics.indexAt(150), 3);
  // Shrinking the row count drops measurements beyond the new end.
  metrics.setCount(2);
  assert.equal(metrics.totalHeight, 40);
});

test('prepend anchor keeps the same row at the same screen offset', () => {
  const before = rowOffsets({ rowCount: 10, estimateHeight: 20 });
  const anchor = captureAnchor(before, 105, 0);
  assert.equal(anchor.index, 5);
  assert.equal(anchor.offset, -5);
  // Five rows are prepended (older page); every row shifts by 5.
  const after = rowOffsets({ rowCount: 15, estimateHeight: 20 });
  const shifted = { index: anchor.index + 5, offset: anchor.offset };
  assert.equal(restoreAnchor(after, shifted), 205);
  // The row under the anchor is the same one at the same viewport position.
  const restoredTop = restoreAnchor(after, shifted)!;
  const rowTop = after[shifted.index]!;
  assert.equal(rowTop - restoredTop, anchor.offset);
  // A trimmed anchor returns null instead of scrolling to a wrong row.
  assert.equal(restoreAnchor(rowOffsets({ rowCount: 2, estimateHeight: 20 }), shifted), null);
});

test('offsetForRow jumps to a row and indexAtOffset handles boundaries', () => {
  const offsets = rowOffsets({ rowCount: 5, estimateHeight: 30 });
  assert.equal(offsetForRow(offsets, 0), 0);
  assert.equal(offsetForRow(offsets, 3), 90);
  assert.equal(offsetForRow(offsets, 99), 120);
  assert.equal(offsetForRow(offsets, -4), 0);
  assert.equal(indexAtOffset(offsets, -10), 0);
  assert.equal(indexAtOffset(offsets, 0), 0);
  assert.equal(indexAtOffset(offsets, 29.9), 0);
  assert.equal(indexAtOffset(offsets, 30), 1);
  assert.equal(indexAtOffset(offsets, 150), 5);
});

test('a zero-height viewport still yields a measurable row window', () => {
  const range = computeVirtualRange({
    rowCount: 10,
    scrollTop: 0,
    viewportHeight: 0,
    estimateHeight: 20,
    overscan: 2,
  });
  assert.equal(range.start, 0);
  assert.equal(range.end, 3);
  assert.equal(range.totalHeight, 200);
});
