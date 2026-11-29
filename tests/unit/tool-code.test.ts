import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ensureCodeHighlight,
  highlightCodeLines,
  highlightCodeLinesSync,
  languageFromPath,
} from '../../web/src/utils/highlight.ts';
import { diffTotals, fileDiffLines, parseReadResult } from '../../web/src/utils/tool-code.ts';

test('a read result keeps its file line numbers', () => {
  const rows = parseReadResult('     1\timport x from "y";\n     2\texport default x;\n');
  assert.deepEqual(rows, [
    { number: 1, text: 'import x from "y";' },
    { number: 2, text: 'export default x;' },
    { number: null, text: '' },
  ]);
});

test('a trailing note without a number stays as text', () => {
  const rows = parseReadResult('1\tone\n(File has more lines)');
  assert.deepEqual(rows, [
    { number: 1, text: 'one' },
    { number: null, text: '(File has more lines)' },
  ]);
});

test('prose is not a read result', () => {
  assert.equal(parseReadResult('no numbers here\njust text'), null);
  assert.equal(parseReadResult(''), null);
});

test('an edit becomes removed, added and context rows', () => {
  const rows = fileDiffLines('Edit', { old_string: 'a\nb\nc', new_string: 'a\nB\nc' });
  assert.deepEqual(rows, [
    { number: null, text: 'a', kind: 'context' },
    { number: null, text: 'b', kind: 'del' },
    { number: null, text: 'B', kind: 'add' },
    { number: null, text: 'c', kind: 'context' },
  ]);
});

test('a write has no removed side', () => {
  const rows = fileDiffLines('Write', { content: 'one\ntwo' });
  assert.deepEqual(rows, [
    { number: null, text: 'one', kind: 'add' },
    { number: null, text: 'two', kind: 'add' },
  ]);
});

test('other tools have no diff to show', () => {
  assert.equal(fileDiffLines('Bash', { command: 'ls' }), null);
});

test('a diff counts its changed rows', () => {
  const rows = fileDiffLines('Edit', { old_string: 'a\nb\nc', new_string: 'a\nB\nc\nd' });
  assert.deepEqual(rows && diffTotals(rows), { added: 2, removed: 1 });
  const write = fileDiffLines('Write', { content: 'one\ntwo' });
  assert.deepEqual(write && diffTotals(write), { added: 2, removed: 0 });
});

test('a file path names its grammar', () => {
  assert.equal(languageFromPath('/a/b.ts'), 'typescript');
  assert.equal(languageFromPath('/a/b.py'), 'python');
  assert.equal(languageFromPath('/a/Makefile'), 'makefile');
  assert.equal(languageFromPath('/a/b.unknown'), null);
  assert.equal(languageFromPath(null), null);
});

test('highlighting returns tokens per line', async () => {
  const lines = highlightCodeLines('const a = 1;\nlet b = 2;', 'typescript');
  await ensureCodeHighlight();
  const tokens = await lines;
  assert.equal(tokens?.length, 2);
  assert.ok(tokens?.[0].some((token) => token.className?.includes('hljs-keyword')));
  assert.equal(await highlightCodeLines('x', 'not-a-language'), null);
});

test('a loaded engine highlights synchronously for static export', async () => {
  await ensureCodeHighlight();
  const tokens = highlightCodeLinesSync('const a = 1;', 'typescript');
  assert.ok(tokens?.[0].some((token) => token.className?.includes('hljs-keyword')));
});
