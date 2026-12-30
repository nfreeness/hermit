import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// config.ts resolves state paths at import time; keep the test out of ~/.hermit-ai.
const stateDir = mkdtempSync(path.join(tmpdir(), 'hermit-files-state-'));
process.env.HERMIT_STATE_DIR = stateDir;

const { resolveFileTarget } = await import('./files.js');

test('a resolvable reference returns its absolute path', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-files-'));
  const file = path.join(root, 'a.ts');
  writeFileSync(file, '');
  try {
    assert.deepEqual(resolveFileTarget(root, 'a.ts'), { target: realpathSync(file) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a missing reference is the same 404 every file route reports', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-files-'));
  try {
    assert.deepEqual(resolveFileTarget(root, 'missing.ts'), {
      error: { status: 404, code: 'file_missing', message: '文件不存在' },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a protected root is refused before any route acts on it', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-files-'));
  const secret = path.join(stateDir, 'secret.txt');
  writeFileSync(secret, '');
  try {
    assert.deepEqual(resolveFileTarget(root, secret), {
      error: { status: 403, code: 'path_forbidden', message: '该路径受保护，不能打开或预览' },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a bare file name that misses the root resolves by its unique suffix', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-files-'));
  const nested = path.join(root, 'artifacts', 'shot');
  mkdirSync(nested, { recursive: true });
  const file = path.join(nested, '1-rest.png');
  writeFileSync(file, '');
  try {
    assert.deepEqual(resolveFileTarget(root, '1-rest.png'), { target: realpathSync(file) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a gitignored artifact is still found by its bare name', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-files-'));
  mkdirSync(path.join(root, '.git'), { recursive: true });
  mkdirSync(path.join(root, 'artifacts', 'shot'), { recursive: true });
  writeFileSync(path.join(root, '.gitignore'), 'artifacts/\n');
  const file = path.join(root, 'artifacts', 'shot', '2-hover.png');
  writeFileSync(file, '');
  try {
    assert.deepEqual(resolveFileTarget(root, '2-hover.png'), { target: realpathSync(file) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('two files with the same suffix name are reported, not guessed', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-files-'));
  mkdirSync(path.join(root, 'a'), { recursive: true });
  mkdirSync(path.join(root, 'b'), { recursive: true });
  writeFileSync(path.join(root, 'a', 'example.txt'), '');
  writeFileSync(path.join(root, 'b', 'example.txt'), '');
  try {
    assert.deepEqual(resolveFileTarget(root, 'example.txt'), {
      error: { status: 409, code: 'file_ambiguous', message: '有多个同名文件，请用完整路径' },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('worktree copies under .claude are not suffix candidates', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-files-'));
  mkdirSync(path.join(root, '.claude', 'worktrees', 'w'), { recursive: true });
  mkdirSync(path.join(root, 'artifacts'), { recursive: true });
  writeFileSync(path.join(root, '.claude', 'worktrees', 'w', 'shot.png'), '');
  const file = path.join(root, 'artifacts', 'shot.png');
  writeFileSync(file, '');
  try {
    assert.deepEqual(resolveFileTarget(root, 'shot.png'), { target: realpathSync(file) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a path with a folder resolves literally instead of searching nested copies', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-files-'));
  mkdirSync(path.join(root, 'reference', 'a', 'public'), { recursive: true });
  mkdirSync(path.join(root, 'reference', 'b', 'public'), { recursive: true });
  writeFileSync(path.join(root, 'reference', 'a', 'public', 'favicon.svg'), '');
  writeFileSync(path.join(root, 'reference', 'b', 'public', 'favicon.svg'), '');
  try {
    assert.deepEqual(resolveFileTarget(root, 'public/favicon.svg'), {
      error: { status: 404, code: 'file_missing', message: '文件不存在' },
    });
    mkdirSync(path.join(root, 'public'), { recursive: true });
    const literal = path.join(root, 'public', 'favicon.svg');
    writeFileSync(literal, '');
    assert.deepEqual(resolveFileTarget(root, 'public/favicon.svg'), { target: realpathSync(literal) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a bare word without an extension is not searched', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'hermit-files-'));
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  writeFileSync(path.join(root, 'docs', 'notes'), '');
  try {
    assert.deepEqual(resolveFileTarget(root, 'notes'), {
      error: { status: 404, code: 'file_missing', message: '文件不存在' },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.after(() => {
  rmSync(stateDir, { recursive: true, force: true });
});
