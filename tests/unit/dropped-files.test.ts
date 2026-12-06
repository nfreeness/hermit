import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyDroppedFiles, directoriesIn, type DropItem } from '../../web/src/utils/droppedFiles.ts';

function file(name: string, type = '', content = 'x'): File {
  return new File([content], name, { type });
}

function item(kind: string, isDirectory?: boolean): DropItem {
  if (isDirectory === undefined) return { kind };
  return { kind, webkitGetAsEntry: () => ({ isDirectory }) };
}

test('items and files line up to find directories', () => {
  const note = file('note.md');
  const folder = file('src');
  const directories = directoriesIn([item('string'), item('file'), item('file', true)], [note, folder]);
  assert.deepEqual([...directories], [folder]);
});

test('an unreadable entry stays an ordinary file', () => {
  const broken = file('a.txt');
  const missing = file('b.txt');
  const directories = directoriesIn(
    [
      { kind: 'file', webkitGetAsEntry: () => null },
      {
        kind: 'file',
        webkitGetAsEntry: () => {
          throw new Error('denied');
        },
      },
    ],
    [broken, missing],
  );
  assert.equal(directories.size, 0);
});

test('a shell path turns files and folders into references', () => {
  const note = file('note.md');
  const folder = file('src');
  const paths = new Map([
    [note, '/Users/me/notes/note.md'],
    [folder, '/Users/me/project/src'],
  ]);
  const dropped = classifyDroppedFiles([note, folder], new Set([folder]), (entry) => paths.get(entry) ?? '');
  assert.deepEqual(dropped.references, [
    { path: '/Users/me/notes/note.md', kind: 'file' },
    { path: '/Users/me/project/src', kind: 'dir' },
  ]);
  assert.equal(dropped.folderWithoutPath, false);
  assert.equal(dropped.unsupportedPath, false);
});

test('images keep uploading even when they have a path', () => {
  const image = file('shot.png', 'image/png');
  const dropped = classifyDroppedFiles([image], new Set(), () => '/Users/me/shot.png');
  assert.deepEqual(dropped.images, [image]);
  assert.deepEqual(dropped.references, []);
});

test('without a shell path a file keeps its name and a folder is refused', () => {
  const note = file('note.md');
  const folder = file('src');
  const dropped = classifyDroppedFiles([note, folder], new Set([folder]), () => '');
  assert.deepEqual(dropped.references, [{ path: 'note.md', kind: 'file' }]);
  assert.equal(dropped.folderWithoutPath, true);
});

test('a path the mention grammar cannot carry is reported', () => {
  const odd = file('a"b.txt');
  const dropped = classifyDroppedFiles([odd], new Set(), () => '/Users/me/a"b.txt');
  assert.deepEqual(dropped.references, []);
  assert.equal(dropped.unsupportedPath, true);
});
