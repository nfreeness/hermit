import assert from 'node:assert/strict';
import test from 'node:test';

import { fileMentionLabel, fileMentionSegments, fileMentionToken } from '../../web/src/utils/fileMention.ts';

test('the wire token keeps the CLI spelling', () => {
  assert.equal(fileMentionToken('web/src/app.ts', 'file'), '@web/src/app.ts');
  assert.equal(fileMentionToken('web/src', 'dir'), '@web/src/');
  assert.equal(fileMentionToken('tmp/my file.txt', 'file'), '@"tmp/my file.txt"');
});

test('the label is the name, with a directory slash', () => {
  assert.equal(fileMentionLabel('web/src/app.ts', 'file'), 'app.ts');
  assert.equal(fileMentionLabel('web/src', 'dir'), 'src/');
  assert.equal(fileMentionLabel('app.ts', 'file'), 'app.ts');
});

test('segments keep the surrounding text and tell files from folders', () => {
  assert.deepEqual(fileMentionSegments('看 @web/src/app.ts 和 @tmp/ 里的内容'), [
    { kind: 'text', text: '看 ' },
    { kind: 'reference', path: 'web/src/app.ts', fileKind: 'file' },
    { kind: 'text', text: ' 和 ' },
    { kind: 'reference', path: 'tmp', fileKind: 'dir' },
    { kind: 'text', text: ' 里的内容' },
  ]);
});

test('a quoted path may contain spaces', () => {
  assert.deepEqual(fileMentionSegments('读 @"tmp/my file.txt"'), [
    { kind: 'text', text: '读 ' },
    { kind: 'reference', path: 'tmp/my file.txt', fileKind: 'file' },
  ]);
});

test('an @ inside a word stays prose', () => {
  const text = 'mail me@example.com about @src/app.ts';
  assert.deepEqual(fileMentionSegments(text), [
    { kind: 'text', text: 'mail me@example.com about ' },
    { kind: 'reference', path: 'src/app.ts', fileKind: 'file' },
  ]);
});

test('a malformed or foreign reference stays text', () => {
  for (const text of ['看 @"tmp/my file.txt', '转给 @[标题] 看', '只有 @']) {
    assert.deepEqual(fileMentionSegments(text), [{ kind: 'text', text }]);
  }
});
