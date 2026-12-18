import { structuredPatch } from 'diff';

/** One row of a code surface. */
export interface CodeLine {
  number: number | null;
  text: string;
  kind?: 'add' | 'del' | 'context' | 'gap';
}

const READ_LINE = /^\s*(\d+)\t(.*)$/;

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
  if (numbered === 0 || numbered < rows.length / 2) return null;
  return rows;
}

interface FileChange {
  oldText: string | null;
  newText: string;
}

function stringField(input: unknown, key: string): string | null {
  if (!input || typeof input !== 'object') return null;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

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

export function diffTotals(rows: CodeLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === 'add') added += 1;
    else if (row.kind === 'del') removed += 1;
  }
  return { added, removed };
}
