import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executableMissReason, resolveExecutable } from './executable.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-executable-'));
const binDir = path.join(dir, 'bin');
fs.mkdirSync(binDir);
const defaultName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
const bareName = process.platform === 'win32' ? 'my-codex.cmd' : 'my-codex';
fs.writeFileSync(path.join(binDir, defaultName), '');
fs.writeFileSync(path.join(binDir, bareName), '');
const missing = path.join(dir, 'missing', 'codex');

const originalPath = process.env.PATH;

test.beforeEach(() => {
  process.env.PATH = `${binDir}${path.delimiter}/nonexistent`;
});

test.after(() => {
  process.env.PATH = originalPath;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('without an override the default name is found on PATH', () => {
  assert.equal(resolveExecutable('codex'), path.join(binDir, defaultName));
});

test('an explicit file path is used only when it exists', () => {
  assert.equal(resolveExecutable('codex', path.join(binDir, defaultName)), path.join(binDir, defaultName));
  assert.equal(resolveExecutable('codex', missing), null);
});

test('a relative path override is rejected, not resolved against the server cwd', () => {
  const relative = path.relative(process.cwd(), path.join(binDir, defaultName));
  assert.equal(fs.existsSync(relative), true);
  assert.equal(resolveExecutable('codex', relative), null);
});

test('a bare override resolves through PATH like a spawn would', () => {
  assert.equal(resolveExecutable('codex', 'my-codex'), path.join(binDir, bareName));
  assert.equal(resolveExecutable('codex', 'not-installed'), null);
});

test('an empty override falls back to the default name', () => {
  assert.equal(resolveExecutable('codex', ''), path.join(binDir, defaultName));
  assert.equal(resolveExecutable('codex', null), path.join(binDir, defaultName));
});

test('a missing name is not an error, it answers null', () => {
  assert.equal(resolveExecutable('not-on-path'), null);
});

test('the miss reason names a relative path instead of claiming the file is missing', () => {
  assert.match(executableMissReason('CODEX_BIN', './bin/codex'), /绝对路径/);
  assert.match(executableMissReason('CODEX_BIN', missing), /不存在/);
  assert.match(executableMissReason('CODEX_BIN', 'not-installed'), /不存在/);
});

test('the Windows shim is looked up as a .cmd file', { skip: process.platform !== 'win32' }, () => {
  assert.equal(resolveExecutable('codex'), path.join(binDir, 'codex.cmd'));
});
