import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_INDEX_LINE_BYTES } from './read.js';
import { clearLineIndexCache, lineIndexStats, readValidLine } from './line-index.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-line-index-'));
let counter = 0;
function tempFile(): string {
  counter += 1;
  return path.join(root, `file-${counter}.jsonl`);
}

test.after(() => {
  clearLineIndexCache();
  rmSync(root, { recursive: true, force: true });
});

test('valid line numbering matches the parser predicate across empty, bad, falsy, CRLF, multibyte and long lines', async () => {
  clearLineIndexCache();
  const file = tempFile();
  const long = JSON.stringify({ marker: 'long', pad: 'x'.repeat(MAX_INDEX_LINE_BYTES + 4) });
  const lines = [
    JSON.stringify({ marker: 'zero' }),
    '',
    '{not json',
    'null',
    'false',
    '0',
    '   ',
    `${JSON.stringify({ marker: 'slice-crlf' })}\r`,
    JSON.stringify({ marker: '多字节中文', text: '你好世界' }),
    long,
    JSON.stringify({ marker: 'after-long' }),
    '  ',
    JSON.stringify({ marker: 'last' }),
  ];
  writeFileSync(file, `${lines.join('\n')}\n`);
  const markers: (string | undefined)[] = [];
  for (let line = 0; line < 5; line += 1) {
    const row = await readValidLine(file, line);
    markers.push(row?.marker as string | undefined);
  }
  assert.deepEqual(markers, ['zero', 'slice-crlf', '多字节中文', 'after-long', 'last']);
  assert.equal(await readValidLine(file, 5), null);
  assert.equal(await readValidLine(file, -1), null);
  assert.equal(await readValidLine(file, 1.5), null);
});

test('sparse checkpoints are reused, extended only on newline append, and rebuilt on snapshot change', async () => {
  clearLineIndexCache();
  const file = tempFile();
  const rows = Array.from({ length: 200 }, (_, i) => JSON.stringify({ marker: `m${i}` }));
  writeFileSync(file, `${rows.join('\n')}\n`);
  const row = await readValidLine(file, 150);
  assert.equal(row?.marker, 'm150');
  const stats = lineIndexStats(file);
  assert.ok(stats && stats.checkpoints >= 3, JSON.stringify(stats));
  assert.equal(stats.validCount, 200);

  appendFileSync(file, `${JSON.stringify({ marker: 'appended' })}\n`);
  const appended = await readValidLine(file, 200);
  assert.equal(appended?.marker, 'appended');

  // Rewrite the file with different content at the same path: old checkpoints
  // must not be trusted after the snapshot identity changes.
  writeFileSync(file, `${JSON.stringify({ marker: 'rewritten' })}\n`);
  const rewritten = await readValidLine(file, 0);
  assert.equal(rewritten?.marker, 'rewritten');
  assert.equal(await readValidLine(file, 1), null);
});

test('unterminated final line is readable and does not leave a corrupt checkpoint on append', async () => {
  clearLineIndexCache();
  const file = tempFile();
  writeFileSync(file, `${JSON.stringify({ marker: 'a' })}\n${JSON.stringify({ marker: 'partial' })}`);
  assert.equal((await readValidLine(file, 1))?.marker, 'partial');
  appendFileSync(file, `\n${JSON.stringify({ marker: 'after-append' })}\n`);
  assert.equal((await readValidLine(file, 1))?.marker, 'partial');
  assert.equal((await readValidLine(file, 2))?.marker, 'after-append');
});

test('truthy non-object JSON rows (arrays, scalars) are counted like the parser predicate', async () => {
  clearLineIndexCache();
  const file = tempFile();
  const lines = [
    JSON.stringify({ marker: 'first' }),
    '[1]',
    '42',
    '"scalar"',
    'true',
    '[]',
    '{}',
    'null',
    'false',
    '0',
    '""',
    '   ',
    '{bad json',
    JSON.stringify({ marker: 'last' }),
  ];
  writeFileSync(file, `${lines.join('\n')}\n`);
  const expected = lines
    .map((line) => {
      if (!line.trim()) return null;
      try {
        const value: unknown = JSON.parse(line);
        return value ? value : null;
      } catch {
        return null;
      }
    })
    .filter((value) => value !== null);
  for (let index = 0; index < expected.length; index += 1) {
    assert.deepEqual(await readValidLine(file, index), expected[index], `line ${index}`);
  }
  assert.equal(await readValidLine(file, expected.length), null);
  assert.equal(lineIndexStats(file)?.validCount, expected.length);
});

test('same-inode in-place rewrite with a larger file rebuilds instead of extending stale checkpoints', async () => {
  clearLineIndexCache();
  const file = tempFile();
  const oldRows = Array.from({ length: 200 }, (_, i) => JSON.stringify({ marker: `old-${i}` }));
  writeFileSync(file, `${oldRows.join('\n')}\n`);
  const oldStat = statSync(file);
  assert.equal((await readValidLine(file, 150))?.marker, 'old-150');
  assert.ok(lineIndexStats(file)!.checkpoints >= 3);

  const newRows = Array.from({ length: 300 }, (_, i) =>
    JSON.stringify({ marker: `new-${i}`, pad: 'z'.repeat(i % 5 === 0 ? 5000 : 10) }),
  );
  writeFileSync(file, `${newRows.join('\n')}\n`);
  const newStat = statSync(file);
  assert.equal(newStat.ino, oldStat.ino, 'rewrite must stay on the same inode');
  assert.ok(newStat.size > oldStat.size, 'rewrite must be larger than the cached snapshot');
  assert.equal((await readValidLine(file, 70))?.marker, 'new-70');
  assert.equal((await readValidLine(file, 150))?.marker, 'new-150');
  assert.equal((await readValidLine(file, 299))?.marker, 'new-299');
  assert.equal(await readValidLine(file, 300), null);
  assert.equal(lineIndexStats(file)?.validCount, 300);
});

test('truncation, same-size rewrite with restored mtime, and partial tails rebuild or read correctly', async () => {
  clearLineIndexCache();
  const file = tempFile();
  const rows = Array.from({ length: 120 }, (_, i) => JSON.stringify({ marker: `v1-${i}` }));
  writeFileSync(file, `${rows.join('\n')}\n`);
  const original = statSync(file);
  assert.equal((await readValidLine(file, 100))?.marker, 'v1-100');

  // Same-size rewrite with identical mtime: ctime changes and the snapshot check rebuilds.
  const rewritten = rows.map((row, i) => (i === 5 ? JSON.stringify({ marker: 'v2-5' }) : row));
  const atime = original.atime;
  const mtime = original.mtime;
  writeFileSync(file, `${rewritten.join('\n')}\n`);
  utimesSync(file, atime, mtime);
  assert.equal((await readValidLine(file, 5))?.marker, 'v2-5');

  // Truncate to fewer lines: cached checkpoints beyond the new end must not be trusted.
  writeFileSync(file, `${rows.slice(0, 3).join('\n')}\n`);
  assert.equal((await readValidLine(file, 2))?.marker, 'v1-2');
  assert.equal(await readValidLine(file, 3), null);

  // Truncate mid-line (no trailing newline), then complete it.
  writeFileSync(file, `${rows[0]}\n${rows[1]}\n${rows[2]!.slice(0, 10)}`);
  assert.equal(await readValidLine(file, 2), null);
  appendFileSync(file, `${rows[2]!.slice(10)}\n${rows[3]}\n`);
  assert.equal((await readValidLine(file, 2))?.marker, 'v1-2');
  assert.equal((await readValidLine(file, 3))?.marker, 'v1-3');
});
