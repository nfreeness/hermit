import { structuredPatch } from 'diff';

/**
 * Pure parsing for code-shaped tool payloads: a read result's numbered lines
 * and an edit call's before/after. Both become {@link CodeLine} rows so one
 * code surface renders them.
 */

/** One row of a code surface. */
export interface CodeLine {
  /** 1-based source line, or null for a row that has none (a notice, a gap). */
  number: number | null;
  text: string;
  /** Diff role; undefined for plain code. */
  kind?: 'add' | 'del' | 'context' | 'gap';
}

/** The read tool's numbered-line format: optional padding, the number, a tab. */
const READ_LINE = /^\s*(\d+)\t(.*)$/;

/**
 * Split a read result into its numbered lines. Claude Code prints one line per
 * file line as `N\ttext`; a trailing note ("file has more lines…") keeps its
 * text without a number. Anything that is not mostly numbered is not a read
 * result and returns null, so the caller can fall back to plain text.
 * @param text - the tool result.
 * @returns the numbered lines, or null.
 */
export function parseReadResult(text: string): CodeLine[] | null {
  const rows: CodeLine[] = [];
  let numbered = 0;
  for (const line of text.split('\n')) {
    const match = READ_LINE.exec(line);
    if (match) {
      numbered += 1;
      rows.push({ number: Number(match[1]), text: match[2] });
    } else {
      rows.push({ number: null, text: line });
    }
  }
  // A stray tabbed line in prose should not turn a whole result into a code
  // surface; require the numbering to cover most of it.
  if (numbered === 0 || numbered < rows.length / 2) return null;
  return rows;
}

/** The text a file-mutation call replaces and writes, for one file. */
interface FileChange {
  oldText: string | null;
  newText: string;
}

function stringField(input: unknown, key: string): string | null {
  if (!input || typeof input !== 'object') return null;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

/**
 * The before/after a file-mutation call describes. `Write` has no before side;
 * `Edit` replaces one exact string.
 * @param name - the tool name.
 * @param input - the call's input.
 * @returns the change, or null when the call is not one this surface renders.
 */
export function fileChange(name: string, input: unknown): FileChange | null {
  if (name === 'Write') {
    const content = stringField(input, 'content');
    return content === null ? null : { oldText: null, newText: content };
  }
  if (name === 'Edit') {
    const oldText = stringField(input, 'old_string');
    const newText = stringField(input, 'new_string');
    return oldText === null || newText === null ? null : { oldText, newText };
  }
  return null;
}

/** Content lines of one diff side; a single trailing newline ends the last line. */
function contentLines(text: string): string[] {
  if (text === '') return [];
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.split('\n');
}

function normalized(text: string): string {
  return contentLines(text)
    .map((line) => `${line}\n`)
    .join('');
}

/**
 * Render a file change as diff rows. A local patch keeps three context lines;
 * a comparison past the edit limit falls back to the whole side as removed and
 * added, which is still an honest reading of the call.
 * @param name - the tool name.
 * @param input - the call's input.
 * @returns the diff rows, or null when the call is not a file mutation.
 */
export function fileDiffLines(name: string, input: unknown): CodeLine[] | null {
  const change = fileChange(name, input);
  if (!change) return null;
  const oldText = change.oldText ?? '';
  const patch = structuredPatch('', '', normalized(oldText), normalized(change.newText), undefined, undefined, {
    context: 3,
    maxEditLength: 256,
  });
  const hunks =
    patch && patch.hunks.length > 0
      ? patch.hunks
      : [
          {
            lines: [
              ...contentLines(oldText).map((line) => `-${line}`),
              ...contentLines(change.newText).map((line) => `+${line}`),
            ],
          },
        ];
  const rows: CodeLine[] = [];
  hunks.forEach((hunk, index) => {
    if (index > 0) rows.push({ number: null, text: '⋯', kind: 'gap' });
    for (const line of hunk.lines) {
      const kind = line.startsWith('-') ? 'del' : line.startsWith('+') ? 'add' : 'context';
      rows.push({ number: null, text: line.slice(1), kind });
    }
  });
  return rows.length > 0 ? rows : null;
}

/**
 * Count the added and removed rows of a diff surface, folded rows included, so
 * a tool row can print its `+N -N` totals without re-running the patch.
 * @param rows - the rows from {@link fileDiffLines}.
 * @returns the change counts.
 */
export function diffTotals(rows: CodeLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === 'add') added += 1;
    else if (row.kind === 'del') removed += 1;
  }
  return { added, removed };
}
