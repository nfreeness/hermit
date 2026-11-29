import assert from 'node:assert/strict';
import test from 'node:test';
import type { TurnDiffHunk } from '@hermit/protocol';
import { diffRows, parsePatch, patchStats, splitRows } from '../../web/src/components/diff-rows.ts';

const hunk: TurnDiffHunk = {
  oldStart: 4,
  oldLines: 4,
  newStart: 4,
  newLines: 5,
  lines: [' one', '-two', '+TWO', '+new', ' three'],
};

test('unified rows number both sides and separate hunks with a gap', () => {
  const rows = diffRows([hunk, { oldStart: 20, oldLines: 1, newStart: 21, newLines: 1, lines: [' tail'] }]);
  assert.deepEqual(rows[0], { kind: 'ctx', oldNo: 4, newNo: 4, text: 'one' });
  assert.deepEqual(rows[1], { kind: 'del', oldNo: 5, newNo: null, text: 'two' });
  assert.deepEqual(rows[2], { kind: 'add', oldNo: null, newNo: 5, text: 'TWO' });
  assert.deepEqual(rows[3], { kind: 'add', oldNo: null, newNo: 6, text: 'new' });
  assert.deepEqual(rows[4], { kind: 'ctx', oldNo: 6, newNo: 7, text: 'three' });
  assert.deepEqual(rows[5], { kind: 'gap' });
  assert.deepEqual(rows[6], { kind: 'ctx', oldNo: 20, newNo: 21, text: 'tail' });
});

test('side-by-side rows pair a deletion run with the additions that follow', () => {
  const paired = splitRows(diffRows([hunk]));
  assert.deepEqual(paired[0], {
    kind: 'row',
    left: { kind: 'ctx', no: 4, text: 'one' },
    right: { kind: 'ctx', no: 4, text: 'one' },
  });
  assert.deepEqual(paired[1], {
    kind: 'row',
    left: { kind: 'del', no: 5, text: 'two' },
    right: { kind: 'add', no: 5, text: 'TWO' },
  });
  assert.deepEqual(paired[2], {
    kind: 'row',
    left: null,
    right: { kind: 'add', no: 6, text: 'new' },
  });
  assert.deepEqual(paired[3], {
    kind: 'row',
    left: { kind: 'ctx', no: 6, text: 'three' },
    right: { kind: 'ctx', no: 7, text: 'three' },
  });
});

test('a raw git diff parses each hunk and ignores its file headers', () => {
  const raw = [
    'diff --git a/a.ts b/a.ts',
    'index 1111111..2222222 100644',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,2 +1,3 @@',
    ' one',
    '-two',
    '+TWO',
    '+three',
    '\\ No newline at end of file',
    '@@ -9 +10 @@',
    '-old',
    '+new',
    '',
  ].join('\n');
  const hunks = parsePatch(raw);
  assert.equal(hunks.length, 2);
  assert.deepEqual(hunks[0], {
    oldStart: 1,
    oldLines: 2,
    newStart: 1,
    newLines: 3,
    lines: [' one', '-two', '+TWO', '+three'],
  });
  assert.deepEqual(hunks[1], {
    oldStart: 9,
    oldLines: 1,
    newStart: 10,
    newLines: 1,
    lines: ['-old', '+new'],
  });
  assert.deepEqual(patchStats(hunks), { additions: 3, deletions: 2 });
});

test('a truncated patch stops after the lines it still has', () => {
  const hunks = parsePatch('@@ -1,3 +1,3 @@\n one\n-two\n+');
  assert.equal(hunks.length, 1);
  assert.deepEqual(hunks[0]!.lines, [' one', '-two', '+']);
});
