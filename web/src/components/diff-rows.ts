import type { TurnDiffHunk } from '@hermit/protocol';

/** One numbered line of a unified diff. */
export interface DiffLine {
  kind: 'ctx' | 'add' | 'del';
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

/** A run of unchanged lines the transcript did not record. */
export interface DiffGap {
  kind: 'gap';
}

export type DiffRow = DiffLine | DiffGap;

/** One side of a side-by-side row. */
export interface SplitCell {
  kind: DiffLine['kind'];
  no: number;
  text: string;
}

export type SplitRow = { kind: 'row'; left: SplitCell | null; right: SplitCell | null } | DiffGap;

function drawn(text: string): string {
  return text.endsWith('\r') ? text.slice(0, -1) : text;
}

/** Unified hunks with both line-number columns; hunks are separated by a gap. */
export function diffRows(hunks: TurnDiffHunk[]): DiffRow[] {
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
  return rows;
}

/**
 * Pair unified rows for the side-by-side view: each run of deletions sits
 * beside the run of additions that follows it, and context rows fill both
 * sides. The shorter run leaves empty cells on its side.
 */
export function splitRows(rows: DiffRow[]): SplitRow[] {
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
  return paired;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Read the hunks of a raw `git diff` for one file. File headers and a
 * truncation marker are skipped; the parser stops at the last complete hunk.
 */
export function parsePatch(diff: string): TurnDiffHunk[] {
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
