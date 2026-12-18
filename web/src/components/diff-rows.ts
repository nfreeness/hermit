import type { TurnDiffHunk } from '@hermit/protocol';
import { DIFF_PARSE_CHARS, DIFF_PARSE_ENTRIES, DIFF_PARSE_MAX_CHARS } from '../state/memoryBudget';
import { WeightedCache } from '../utils/weightedCache';

/** One numbered line of a unified diff. */
interface DiffLine {
  kind: 'ctx' | 'add' | 'del';
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

/** A run of unchanged lines the transcript did not record. */
interface DiffGap {
  kind: 'gap';
}

type DiffRow = DiffLine | DiffGap;

/** One side of a side-by-side row. */
export interface SplitCell {
  kind: DiffLine['kind'];
  no: number;
  text: string;
}

type SplitRow = { kind: 'row'; left: SplitCell | null; right: SplitCell | null } | DiffGap;

function drawn(text: string): string {
  return text.endsWith('\r') ? text.slice(0, -1) : text;
}

/**
 * Row arrays are derived from an item's immutable hunks. Keying by the array
 * reference means an unchanged item version hits across remounts and
 * re-renders, while a new item version (a new array) misses once; the WeakMap
 * lets old versions be collected with their item.
 */
const rowsByHunks = new WeakMap<readonly TurnDiffHunk[], DiffRow[]>();
const splitByRows = new WeakMap<readonly DiffRow[], SplitRow[]>();

/** Unified hunks with both line-number columns; hunks are separated by a gap. */
export function diffRows(hunks: TurnDiffHunk[]): DiffRow[] {
  const cached = rowsByHunks.get(hunks);
  if (cached) return cached;
  const rows: DiffRow[] = [];
  for (const hunk of hunks) {
    if (rows.length > 0) rows.push({ kind: 'gap' });
    let oldNo = hunk.oldStart;
    let newNo = hunk.newStart;
    for (const line of hunk.lines) {
      const mark = line.charAt(0);
      const text = drawn(line.slice(1));
      if (mark === '+') {
        rows.push({ kind: 'add', oldNo: null, newNo, text });
        newNo += 1;
      } else if (mark === '-') {
        rows.push({ kind: 'del', oldNo, newNo: null, text });
        oldNo += 1;
      } else if (mark !== '\\') {
        rows.push({ kind: 'ctx', oldNo, newNo, text });
        oldNo += 1;
        newNo += 1;
      }
    }
  }
  rowsByHunks.set(hunks, rows);
  return rows;
}

/**
 * Pair unified rows for the side-by-side view: each run of deletions sits
 * beside the run of additions that follows it, and context rows fill both
 * sides. The shorter run leaves empty cells on its side.
 */
export function splitRows(rows: DiffRow[]): SplitRow[] {
  const cached = splitByRows.get(rows);
  if (cached) return cached;
  const paired: SplitRow[] = [];
  let deleted: SplitCell[] = [];
  let added: SplitCell[] = [];
  const flush = () => {
    for (let at = 0; at < Math.max(deleted.length, added.length); at += 1) {
      paired.push({ kind: 'row', left: deleted[at] ?? null, right: added[at] ?? null });
    }
    deleted = [];
    added = [];
  };
  for (const row of rows) {
    if (row.kind === 'gap') {
      flush();
      paired.push(row);
    } else if (row.kind === 'del') {
      if (added.length > 0) flush();
      deleted.push({ kind: 'del', no: row.oldNo!, text: row.text });
    } else if (row.kind === 'add') {
      added.push({ kind: 'add', no: row.newNo!, text: row.text });
    } else {
      flush();
      paired.push({
        kind: 'row',
        left: { kind: 'ctx', no: row.oldNo!, text: row.text },
        right: { kind: 'ctx', no: row.newNo!, text: row.text },
      });
    }
  }
  flush();
  splitByRows.set(rows, paired);
  return paired;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Read the hunks of a raw `git diff` for one file. File headers and a
 * truncation marker are skipped; the parser stops at the last complete hunk.
 */
const patchCache = new WeightedCache<TurnDiffHunk[]>({
  entries: DIFF_PARSE_ENTRIES,
  weight: DIFF_PARSE_CHARS,
});

export function parsePatch(diff: string): TurnDiffHunk[] {
  const cached = patchCache.get(diff);
  if (cached) return cached;
  const hunks: TurnDiffHunk[] = [];
  let hunk: TurnDiffHunk | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of diff.split('\n')) {
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const mark = raw.charAt(0);
      if (mark === ' ') {
        oldLeft -= 1;
        newLeft -= 1;
        hunk.lines.push(raw);
      } else if (mark === '+') {
        newLeft -= 1;
        hunk.lines.push(raw);
      } else if (mark === '-') {
        oldLeft -= 1;
        hunk.lines.push(raw);
      } else if (mark !== '\\') {
        hunk = null;
      }
      if (hunk && oldLeft <= 0 && newLeft <= 0) hunk = null;
      continue;
    }
    const match = HUNK_HEADER.exec(raw);
    if (!match) continue;
    oldLeft = match[2] === undefined ? 1 : Number(match[2]);
    newLeft = match[4] === undefined ? 1 : Number(match[4]);
    hunk = {
      oldStart: Number(match[1]),
      oldLines: oldLeft,
      newStart: Number(match[3]),
      newLines: newLeft,
      lines: [],
    };
    hunks.push(hunk);
  }
  if (diff.length <= DIFF_PARSE_MAX_CHARS) patchCache.set(diff, hunks, diff.length);
  return hunks;
}

/** Whether a raw diff reports a binary file instead of hunks. */
export function binaryPatch(diff: string): boolean {
  return /^(Binary files .* differ|GIT binary patch)$/m.test(diff);
}

/** Addition and deletion counts of parsed hunks. */
export function patchStats(hunks: TurnDiffHunk[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }
  return { additions, deletions };
}

/** Patch parse cache counters for tests and diagnostics. */
export function diffCacheStats() {
  return patchCache.stats();
}
