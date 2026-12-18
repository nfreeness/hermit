/**
 * Viewport windowing for long vertical lists.
 *
 * Pure arithmetic lives here so the same rules (overscan, measured row
 * heights, anchor preservation across prepends and trims) can be tested
 * without a DOM. React components only feed scroll offsets and measurements
 * in, and render the returned index range with spacers for the rest.
 */

export interface VirtualRange {
  /** First rendered row (inclusive). */
  start: number;
  /** Last rendered row (exclusive). */
  end: number;
  /** Height above the rendered rows, kept as a spacer. */
  before: number;
  /** Height below the rendered rows, kept as a spacer. */
  after: number;
  /** Full list height including unmeasured estimates. */
  totalHeight: number;
}

export interface VirtualRangeInput {
  rowCount: number;
  scrollTop: number;
  viewportHeight: number;
  estimateHeight: number;
  overscan: number;
  /** Measured heights by row index; missing rows use `estimateHeight`. */
  measured?: ReadonlyMap<number, number>;
}

export interface VirtualAnchor {
  /** Row index visible at the anchor point. */
  index: number;
  /** Distance from the row top to the viewport top (negative if the row starts above it). */
  offset: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function heightAt(measured: ReadonlyMap<number, number> | undefined, index: number, estimate: number): number {
  const measuredHeight = measured?.get(index);
  return measuredHeight !== undefined && measuredHeight > 0 ? measuredHeight : estimate;
}

/** Prefix offsets for every row plus the trailing total, O(rowCount). */
export function rowOffsets(input: Pick<VirtualRangeInput, 'rowCount' | 'estimateHeight' | 'measured'>): number[] {
  const offsets = new Array<number>(input.rowCount + 1);
  offsets[0] = 0;
  for (let index = 0; index < input.rowCount; index += 1) {
    offsets[index + 1] = offsets[index]! + heightAt(input.measured, index, input.estimateHeight);
  }
  return offsets;
}

/** Index of the row containing `offset`; `rowCount` when past the end. */
export function indexAtOffset(offsets: readonly number[], offset: number): number {
  const rowCount = offsets.length - 1;
  if (rowCount <= 0) return 0;
  if (offset <= 0) return 0;
  if (offset >= offsets[rowCount]!) return rowCount;
  let low = 0;
  let high = rowCount - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const start = offsets[mid]!;
    const end = offsets[mid + 1]!;
    if (offset < start) high = mid - 1;
    else if (offset >= end) low = mid + 1;
    else return mid;
  }
  return clamp(low, 0, rowCount - 1);
}

/**
 * Rows intersecting the viewport plus `overscan` rows on each side. The
 * window is clamped to the list, so a short list renders everything.
 */
export function computeVirtualRange(input: VirtualRangeInput): VirtualRange {
  const rowCount = Math.max(0, input.rowCount);
  if (rowCount === 0) return { start: 0, end: 0, before: 0, after: 0, totalHeight: 0 };
  const offsets = rowOffsets({
    rowCount,
    estimateHeight: Math.max(1, input.estimateHeight),
    measured: input.measured,
  });
  const totalHeight = offsets[rowCount]!;
  const viewportHeight = Math.max(0, input.viewportHeight);
  const top = clamp(input.scrollTop, 0, totalHeight);
  const bottom = clamp(input.scrollTop + viewportHeight, 0, totalHeight);
  const firstVisible = indexAtOffset(offsets, top);
  // A zero-height viewport still shows one row so measurement can start.
  const lastVisible = viewportHeight > 0 ? indexAtOffset(offsets, Math.max(top, bottom - 0.5)) : firstVisible;
  const overscan = Math.max(0, Math.floor(input.overscan));
  const start = clamp(firstVisible - overscan, 0, rowCount);
  const end = clamp(lastVisible + 1 + overscan, start, rowCount);
  return {
    start,
    end,
    before: offsets[start]!,
    after: totalHeight - offsets[end]!,
    totalHeight,
  };
}

/** Capture the row under a viewport anchor point before a layout change. */
export function captureAnchor(offsets: readonly number[], scrollTop: number, anchorViewportOffset = 0): VirtualAnchor {
  const y = Math.max(0, scrollTop + anchorViewportOffset);
  const index = indexAtOffset(offsets, y);
  const rowCount = offsets.length - 1;
  if (index >= rowCount) {
    const last = Math.max(0, rowCount - 1);
    return { index: last, offset: offsets[last]! - y };
  }
  return { index, offset: offsets[index]! - y };
}

/**
 * Scroll offset that keeps a previously captured anchor at the same screen
 * position after rows were prepended or trimmed. Returns null when the anchor
 * row no longer exists.
 */
export function restoreAnchor(offsets: readonly number[], anchor: VirtualAnchor): number | null {
  const rowCount = offsets.length - 1;
  if (rowCount <= 0 || anchor.index < 0 || anchor.index >= rowCount) return null;
  return Math.max(0, offsets[anchor.index]! - anchor.offset);
}

/** Scroll offset that brings a row to the top of the viewport (clamped). */
export function offsetForRow(offsets: readonly number[], index: number): number {
  const rowCount = offsets.length - 1;
  if (rowCount <= 0) return 0;
  const clamped = clamp(index, 0, rowCount - 1);
  return offsets[clamped]!;
}

/**
 * Mutable row-height bookkeeping for a component. Measured heights override
 * the estimate for rows the DOM has actually laid out; callers recompute the
 * range after `setCount` or `measure` returns true.
 */
export class VirtualRowMetrics {
  private count = 0;
  private estimate: number;
  private readonly measured = new Map<number, number>();
  private offsets: number[] = [0];

  constructor(count: number, estimate: number) {
    this.count = Math.max(0, count);
    this.estimate = Math.max(1, estimate);
    this.offsets = rowOffsets({ rowCount: this.count, estimateHeight: this.estimate });
  }

  get rowCount(): number {
    return this.count;
  }

  get totalHeight(): number {
    return this.offsets[this.count]!;
  }

  /** Update the row count; unchanged counts keep measurements. */
  setCount(count: number): void {
    const next = Math.max(0, count);
    if (next === this.count) return;
    this.count = next;
    for (const index of [...this.measured.keys()]) {
      if (index >= next) this.measured.delete(index);
    }
    this.offsets = rowOffsets({ rowCount: this.count, estimateHeight: this.estimate, measured: this.measured });
  }

  /** Record a measured row height; returns whether the layout changed. */
  measure(index: number, height: number): boolean {
    if (index < 0 || index >= this.count) return false;
    if (!Number.isFinite(height) || height <= 0) return false;
    const rounded = Math.round(height * 100) / 100;
    if (this.measured.get(index) === rounded) return false;
    this.measured.set(index, rounded);
    this.offsets = rowOffsets({ rowCount: this.count, estimateHeight: this.estimate, measured: this.measured });
    return true;
  }

  heightOf(index: number): number {
    return heightAt(this.measured, index, this.estimate);
  }

  offsetOf(index: number): number {
    if (this.count <= 0) return 0;
    return this.offsets[clamp(index, 0, this.count)]!;
  }

  indexAt(offset: number): number {
    return indexAtOffset(this.offsets, offset);
  }

  range(scrollTop: number, viewportHeight: number, overscan: number): VirtualRange {
    if (this.count === 0) return { start: 0, end: 0, before: 0, after: 0, totalHeight: 0 };
    const totalHeight = this.totalHeight;
    const top = clamp(scrollTop, 0, totalHeight);
    const bottom = clamp(scrollTop + Math.max(0, viewportHeight), 0, totalHeight);
    const firstVisible = indexAtOffset(this.offsets, top);
    const lastVisible = viewportHeight > 0 ? indexAtOffset(this.offsets, Math.max(top, bottom - 0.5)) : firstVisible;
    const pad = Math.max(0, Math.floor(overscan));
    const start = clamp(firstVisible - pad, 0, this.count);
    const end = clamp(lastVisible + 1 + pad, start, this.count);
    return {
      start,
      end,
      before: this.offsets[start]!,
      after: totalHeight - this.offsets[end]!,
      totalHeight,
    };
  }

  capture(scrollTop: number, anchorViewportOffset = 0): VirtualAnchor {
    return captureAnchor(this.offsets, scrollTop, anchorViewportOffset);
  }

  restore(anchor: VirtualAnchor): number | null {
    return restoreAnchor(this.offsets, anchor);
  }

  clearMeasurements(): void {
    if (this.measured.size === 0) return;
    this.measured.clear();
    this.offsets = rowOffsets({ rowCount: this.count, estimateHeight: this.estimate });
  }
}
