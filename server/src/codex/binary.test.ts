import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { codexAvailability, codexBinaryPath, codexCliAvailable, codexCommand } from './binary.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-binary-'));
const binDir = path.join(dir, 'bin');
fs.mkdirSync(binDir);
const file = (name: string) => (process.platform === 'win32' ? `${name}.cmd` : name);
const installed = path.join(binDir, file('codex'));
fs.writeFileSync(installed, '');
const explicit = path.join(dir, file('custom-codex'));
fs.writeFileSync(explicit, '');

const env = { PATH: process.env.PATH, CODEX_BIN: process.env.CODEX_BIN };

test.afterEach(() => {
  process.env.PATH = env.PATH;
  if (env.CODEX_BIN === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = env.CODEX_BIN;
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('an empty PATH has no Codex CLI', () => {
  delete process.env.CODEX_BIN;
  process.env.PATH = '';
  assert.equal(codexCliAvailable(), false);
  assert.equal(codexBinaryPath(), 'codex');
  assert.equal(codexCommand(), 'codex');
});

test('a Codex CLI on PATH is found the way a spawn finds it', () => {
  delete process.env.CODEX_BIN;
  process.env.PATH = `${binDir}${path.delimiter}/nonexistent`;
  assert.equal(codexCliAvailable(), true);
  assert.equal(codexBinaryPath(), installed);
  assert.equal(codexCommand(), 'codex');
});

test('CODEX_BIN as an existing file wins over PATH', () => {
  process.env.PATH = '';
  process.env.CODEX_BIN = explicit;
  assert.equal(codexCliAvailable(), true);
  assert.equal(codexBinaryPath(), explicit);
  assert.equal(codexCommand(), explicit);
});

test('CODEX_BIN pointing nowhere makes the runtime unavailable', () => {
  process.env.PATH = `${binDir}`;
  process.env.CODEX_BIN = path.join(dir, 'missing-codex');
  assert.equal(codexCliAvailable(), false);
  assert.equal(codexBinaryPath(), 'codex');
  assert.equal(codexCommand(), path.join(dir, 'missing-codex'));
});

test('CODEX_BIN as a bare command name resolves through PATH', () => {
  process.env.PATH = binDir;
  process.env.CODEX_BIN = 'codex';
  assert.equal(codexCliAvailable(), true);
  assert.equal(codexBinaryPath(), installed);
  assert.equal(codexCommand(), 'codex');
});

test('CODEX_BIN as a bare command name that is not installed is unavailable', () => {
  process.env.PATH = binDir;
  process.env.CODEX_BIN = 'other-codex';
  assert.equal(codexCliAvailable(), false);
  assert.equal(codexBinaryPath(), 'codex');
});

test('a relative CODEX_BIN is rejected instead of resolved against the server cwd', () => {
  process.env.PATH = '';
  process.env.CODEX_BIN = path.relative(process.cwd(), explicit);
  assert.equal(fs.existsSync(process.env.CODEX_BIN), true);
  const result = codexAvailability();
  assert.equal(result.available, false);
  assert.match(result.reason ?? '', /绝对路径/);
  assert.equal(codexBinaryPath(), 'codex');
});

test('an empty CODEX_BIN falls back to PATH', () => {
  process.env.PATH = binDir;
  process.env.CODEX_BIN = '';
  assert.equal(codexCliAvailable(), true);
  assert.equal(codexCommand(), 'codex');
});

test('codexAvailability carries the reason, and the boolean view agrees with it', () => {
  process.env.PATH = '';
  delete process.env.CODEX_BIN;
  const missing = codexAvailability();
  assert.equal(missing.available, false);
  assert.match(missing.reason ?? '', /PATH/);
  assert.equal(codexCliAvailable(), missing.available);

  process.env.PATH = binDir;
  const present = codexAvailability();
  assert.deepEqual(present, { available: true });
  assert.equal(codexCliAvailable(), present.available);

  process.env.CODEX_BIN = path.join(dir, 'missing-codex');
  const badOverride = codexAvailability();
  assert.equal(badOverride.available, false);
  assert.match(badOverride.reason ?? '', /missing-codex/);
  assert.equal(codexCliAvailable(), badOverride.available);
});
