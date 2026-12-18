/**
 * Keyed viewport windowing for the transcript rows.
 *
 * Rows are identified by a stable key (the transcript item id, or a turn id),
 * not by index: prepending an older page or trimming the tail shifts indices,
 * while the measured height of every surviving row stays attached to its key.
 * Offsets include the flex `gap` between rows; the rendered top/bottom spacers
 * subtract one gap where needed so the list keeps the exact scroll height.
 *
 * Pure arithmetic only: the component feeds scroll offsets and measurements in
 * and renders the returned key range with spacers for the rest.
 */

export interface KeyedVirtualRange {
  /** First rendered row (inclusive). */
  start: number;
  /** Last rendered row (exclusive). */
  end: number;
  /** Height above the rendered rows (before the gap that precedes the first row). */
  before: number;
  /** Height below the rendered rows. */
  after: number;
  /** Full list height including unmeasured estimates. */
  totalHeight: number;
}

export interface KeyedAnchor {
  key: string;
  /** Row top minus the viewport top; negative when the row starts above it. */
  offset: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export class KeyedRowMetrics {
  private keys: readonly string[] = [];
  private index = new Map<string, number>();
  private readonly measured = new Map<string, number>();
  private offsets: number[] = [0];
  private estimate: number;
  private gap: number;

  constructor(estimate = 120, gap = 17) {
    this.estimate = Math.max(1, estimate);
    this.gap = Math.max(0, gap);
  }

  get count(): number {
    return this.keys.length;
  }

  get rowKeys(): readonly string[] {
    return this.keys;
  }

  get rowGap(): number {
    return this.gap;
  }

  get totalHeight(): number {
    if (this.keys.length === 0) return 0;
    return Math.max(0, (this.offsets[this.keys.length] ?? 0) - this.gap);
  }

  setKeys(keys: readonly string[]): boolean {
    if (keys.length === this.keys.length) {
      let same = true;
      for (let i = 0; i < keys.length; i += 1) {
        if (keys[i] !== this.keys[i]) {
          same = false;
          break;
        }
      }
      if (same) return false;
    }
    this.keys = keys;
    this.index = new Map();
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i] as string;
      this.index.set(key, i);
    }
    // Measurements belong to rows still in the window; dropping the rest keeps
    // the bookkeeping bounded by the loaded window.
    for (const key of [...this.measured.keys()]) {
      if (!this.index.has(key)) this.measured.delete(key);
    }
    this.recompute();
    return true;
  }

  setGap(gap: number): boolean {
    const next = Math.max(0, gap);
    if (Math.abs(next - this.gap) < 0.01) return false;
    this.gap = next;
    this.recompute();
    return true;
  }

  /** Record one row's content height; returns whether layout changed. */
  measure(key: string, height: number): boolean {
    if (!this.index.has(key)) return false;
    if (!Number.isFinite(height) || height <= 0) return false;
    const rounded = Math.round(height * 100) / 100;
    if (this.measured.get(key) === rounded) return false;
    this.measured.set(key, rounded);
    this.recompute();
    return true;
  }

  heightOfKey(key: string): number {
    return this.measured.get(key) ?? this.estimate;
  }

  indexOfKey(key: string): number {
    return this.index.get(key) ?? -1;
  }

  offsetOfKey(key: string): number | null {
    const i = this.index.get(key);
    return i === undefined ? null : (this.offsets[i] ?? 0);
  }

  offsetOfIndex(index: number): number {
    if (this.keys.length === 0) return 0;
    return this.offsets[clamp(index, 0, this.keys.length)] ?? 0;
  }

  indexAtOffset(offset: number): number {
    const count = this.keys.length;
    if (count === 0) return 0;
    if (offset <= 0) return 0;
    if (offset >= this.totalHeight) return count;
    let low = 0;
    let high = count - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const start = this.offsets[mid] ?? 0;
      const end = this.offsets[mid + 1] ?? start;
      if (offset < start) high = mid - 1;
      else if (offset >= end) low = mid + 1;
      else return mid;
    }
    return clamp(low, 0, count - 1);
  }

  range(
    scrollTop: number,
    viewportHeight: number,
    overscan: number,
    pinned?: { start: number; end: number } | null,
  ): KeyedVirtualRange {
    const count = this.keys.length;
    if (count === 0) return { start: 0, end: 0, before: 0, after: 0, totalHeight: 0 };
    const totalHeight = this.totalHeight;
    const top = clamp(scrollTop, 0, totalHeight);
    const bottom = clamp(scrollTop + Math.max(0, viewportHeight), 0, totalHeight);
    const firstVisible = Math.min(count - 1, this.indexAtOffset(top));
    const lastVisible =
      viewportHeight > 0 ? Math.min(count - 1, this.indexAtOffset(Math.max(top, bottom - 0.5))) : firstVisible;
    const pad = Math.max(0, Math.floor(overscan));
    let start = clamp(firstVisible - pad, 0, count);
    let end = clamp(lastVisible + 1 + pad, start, count);
    if (pinned) {
      const pinnedStart = clamp(Math.floor(pinned.start), 0, count);
      const pinnedEnd = clamp(Math.ceil(pinned.end), 0, count);
      if (pinnedEnd > pinnedStart) {
        start = Math.min(start, pinnedStart);
        end = Math.max(end, pinnedEnd);
      }
    }
    return {
      start,
      end,
      before: start > 0 ? (this.offsets[start] ?? 0) : 0,
      after: end < count ? totalHeight - (this.offsets[end] ?? 0) : 0,
      totalHeight,
    };
  }

  anchorAt(scrollTop: number): KeyedAnchor | null {
    const count = this.keys.length;
    if (count === 0) return null;
    const index = this.indexAtOffset(scrollTop);
    if (index >= count) {
      const last = count - 1;
      return { key: this.keys[last] as string, offset: (this.offsets[last] ?? 0) - scrollTop };
    }
    return { key: this.keys[index] as string, offset: (this.offsets[index] ?? 0) - scrollTop };
  }

  scrollTopForAnchor(anchor: KeyedAnchor): number | null {
    const index = this.index.get(anchor.key);
    if (index === undefined) return null;
    return Math.max(0, (this.offsets[index] ?? 0) - anchor.offset);
  }

  /** Scroll offset that places the row's top at `viewportOffset` from the viewport top. */
  scrollTopForRow(key: string, viewportOffset = 0): number | null {
    const offset = this.offsetOfKey(key);
    if (offset === null) return null;
    return Math.max(0, offset - viewportOffset);
  }

  clearMeasurements(): void {
    if (this.measured.size === 0) return;
    this.measured.clear();
    this.recompute();
  }

  private recompute(): void {
    const count = this.keys.length;
    const offsets = new Array<number>(count + 1);
    offsets[0] = 0;
    for (let i = 0; i < count; i += 1) {
      const key = this.keys[i] as string;
      const height = this.measured.get(key) ?? this.estimate;
      offsets[i + 1] = (offsets[i] ?? 0) + height + this.gap;
    }
    this.offsets = offsets;
  }
}
