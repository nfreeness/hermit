import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { searchFiles } from './files.js';

function project(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-file-search-'));
  mkdirSync(path.join(root, 'web/src/i18n'), { recursive: true });
  mkdirSync(path.join(root, 'web/src/styles'), { recursive: true });
  mkdirSync(path.join(root, 'web/src/empty'), { recursive: true });
  writeFileSync(path.join(root, 'web/src/i18n/index.ts'), 'export {};\n');
  writeFileSync(path.join(root, 'web/src/styles/index.css'), 'a {}\n');
  writeFileSync(path.join(root, 'package.json'), '{}\n');
  return root;
}

test('a trailing slash browses one directory, folders first', () => {
  const root = project();
  try {
    const items = searchFiles(root, 'web/src/', 50).files;
    assert.deepEqual(
      items.map((item) => [item.kind, item.path]),
      [
        ['dir', 'web/src/i18n'],
        ['dir', 'web/src/styles'],
      ],
    );
    const rootItems = searchFiles(root, 'web/', 50).files.map((item) => item.path);
    assert.ok(rootItems.includes('web/src'));
    assert.equal(rootItems.includes('web/src/i18n'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a quoted path with spaces browses the same way', () => {
  const root = project();
  try {
    mkdirSync(path.join(root, 'docs/my notes'), { recursive: true });
    writeFileSync(path.join(root, 'docs/my notes/today.md'), '#\n');
    const items = searchFiles(root, '"docs/my notes/"', 10).files.map((item) => item.path);
    assert.deepEqual(items, ['docs/my notes/today.md']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('directories are candidates alongside files', () => {
  const root = project();
  try {
    const paths = searchFiles(root, 'web src', 50).files;
    const dir = paths.find((item) => item.path === 'web/src');
    const file = paths.find((item) => item.path === 'web/src/i18n/index.ts');
    assert.equal(dir?.kind, 'dir');
    assert.equal(dir?.name, 'src');
    assert.equal(dir?.dir, 'web');
    assert.equal(file?.kind, 'file');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a half-typed segment and spaced terms reach the same files', () => {
  const root = project();
  try {
    const half = searchFiles(root, 'web/src/in', 50).files.map((item) => item.path);
    assert.ok(half.includes('web/src/i18n/index.ts'));
    assert.ok(half.includes('web/src/styles/index.css'));
    const spaced = searchFiles(root, 'web src ind', 50).files.map((item) => item.path);
    assert.ok(spaced.indexOf('web/src/i18n/index.ts') >= 0);
    assert.ok(spaced.indexOf('web/src/styles/index.css') >= 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('empty directories are not offered', () => {
  const root = project();
  try {
    const paths = searchFiles(root, 'empty', 50).files.map((item) => item.path);
    assert.equal(paths.includes('web/src/empty'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an empty query reads like the project tree', () => {
  const root = project();
  try {
    const paths = searchFiles(root, '', 50).files.map((item) => item.path);
    assert.ok(paths.includes('web'));
    assert.ok(paths.includes('package.json'));
    assert.ok(paths.indexOf('package.json') < paths.indexOf('web/src'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
