import assert from 'node:assert/strict';
import test from 'node:test';

import { fileMentionLabel, fileMentionSegments, formatFileMention } from '../../packages/protocol/src/file-mention.ts';

test('the wire token keeps the CLI spelling', () => {
  assert.equal(formatFileMention('web/src/app.ts', 'file'), '@web/src/app.ts');
  assert.equal(formatFileMention('web/src', 'dir'), '@web/src/');
  assert.equal(formatFileMention('tmp/my file.txt', 'file'), '@"tmp/my file.txt"');
});

test('a path that would lose sentence punctuation is quoted', () => {
  assert.equal(formatFileMention('tmp/foo,', 'file'), '@"tmp/foo,"');
  assert.equal(formatFileMention('tmp/foo', 'dir'), '@tmp/foo/');
  assert.equal(formatFileMention('tmp/foo,', 'dir'), '@tmp/foo,/');
  assert.equal(formatFileMention('tmp/a,b.ts', 'file'), '@tmp/a,b.ts');
  assert.equal(formatFileMention('说明，v2.md', 'file'), '@"说明，v2.md"');
});

test('a path with a quote stays bare, the only form this grammar reads', () => {
  assert.equal(formatFileMention('tmp/a"b,', 'file'), '@tmp/a"b,');
  assert.deepEqual(fileMentionSegments('@tmp/a"b,'), [
    { kind: 'reference', path: 'tmp/a"b,', fileKind: 'file', start: 0, end: 9 },
  ]);
});

test('the label is the name, with a directory slash', () => {
  assert.equal(fileMentionLabel('web/src/app.ts', 'file'), 'app.ts');
  assert.equal(fileMentionLabel('web/src', 'dir'), 'src/');
});

test('segments keep the surrounding text and tell files from folders', () => {
  assert.deepEqual(fileMentionSegments('看 @web/src/app.ts 和 @tmp/ 里的内容'), [
    { kind: 'text', text: '看 ' },
    { kind: 'reference', path: 'web/src/app.ts', fileKind: 'file', start: 2, end: 17 },
    { kind: 'text', text: ' 和 ' },
    { kind: 'reference', path: 'tmp', fileKind: 'dir', start: 20, end: 25 },
    { kind: 'text', text: ' 里的内容' },
  ]);
});

test('a quoted path may contain spaces', () => {
  assert.deepEqual(fileMentionSegments('读 @"tmp/my file.txt"'), [
    { kind: 'text', text: '读 ' },
    { kind: 'reference', path: 'tmp/my file.txt', fileKind: 'file', start: 2, end: 20 },
  ]);
});

test('a bare mention ends before the sentence punctuation', () => {
  assert.deepEqual(fileMentionSegments('看 @a.ts，。；：！？ 和 @b.md.,;:!? 完'), [
    { kind: 'text', text: '看 ' },
    { kind: 'reference', path: 'a.ts', fileKind: 'file', start: 2, end: 7 },
    { kind: 'text', text: '，。；：！？ 和 ' },
    { kind: 'reference', path: 'b.md', fileKind: 'file', start: 16, end: 21 },
    { kind: 'text', text: '.,;:!? 完' },
  ]);
});

test('a folder mention keeps its trailing slash before punctuation', () => {
  assert.deepEqual(fileMentionSegments('进入 @dir/。'), [
    { kind: 'text', text: '进入 ' },
    { kind: 'reference', path: 'dir', fileKind: 'dir', start: 3, end: 8 },
    { kind: 'text', text: '。' },
  ]);
});

test('a bare mention ends at a full-width mark without a following space', () => {
  assert.deepEqual(fileMentionSegments('看 @src/app.ts，然后改'), [
    { kind: 'text', text: '看 ' },
    { kind: 'reference', path: 'src/app.ts', fileKind: 'file', start: 2, end: 13 },
    { kind: 'text', text: '，然后改' },
  ]);
});

test('a trailing closing bracket stays outside the path', () => {
  assert.deepEqual(fileMentionSegments('见（@src/app.ts）'), [
    { kind: 'text', text: '见（' },
    { kind: 'reference', path: 'src/app.ts', fileKind: 'file', start: 2, end: 13 },
    { kind: 'text', text: '）' },
  ]);
});

test('an @ inside a word stays prose', () => {
  const text = 'mail me@example.com about @src/app.ts';
  assert.deepEqual(fileMentionSegments(text), [
    { kind: 'text', text: 'mail me@example.com about ' },
    { kind: 'reference', path: 'src/app.ts', fileKind: 'file', start: 26, end: 37 },
  ]);
});

test('a foreign or malformed reference stays text', () => {
  for (const text of ['看 @"tmp/my file.txt', '转给 @[标题] 看', '只有 @']) {
    assert.deepEqual(fileMentionSegments(text), [{ kind: 'text', text }]);
  }
});
