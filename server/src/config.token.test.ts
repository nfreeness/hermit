import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-config-token-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
delete process.env.HERMIT_TOKEN;
delete process.env.NODE_TEST_CONTEXT;

const { refreshTokenFromFile, writeTokenFile } = await import('./config.js');
const tokenFile = path.join(stateDir, 'token');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('writeTokenFile replaces the token atomically with private permissions', () => {
  writeTokenFile('first-token');
  assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'first-token\n');
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);

  const olderFd = fs.openSync(tokenFile, 'r');
  try {
    writeTokenFile('second-token');
    assert.equal(fs.readFileSync(tokenFile, 'utf8'), 'second-token\n');
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    // Atomic rename leaves an already-open reader on the complete old file.
    assert.equal(fs.readFileSync(olderFd, 'utf8'), 'first-token\n');
  } finally {
    fs.closeSync(olderFd);
  }
  assert.deepEqual(
    fs.readdirSync(stateDir).filter((name) => name.includes('.tmp')),
    [],
  );
});

test('refreshTokenFromFile caches by mtime/size and picks up rotated or touched files', () => {
  const t1 = new Date(Date.now() - 5_000);
  writeTokenFile('cache-aaaa');
  fs.utimesSync(tokenFile, t1, t1);
  assert.equal(refreshTokenFromFile(), 'cache-aaaa');

  // Same inode, size and mtime: served from cache without re-reading.
  fs.writeFileSync(tokenFile, 'cache-bbbb\n', { mode: 0o600 });
  fs.utimesSync(tokenFile, t1, t1);
  assert.equal(refreshTokenFromFile(), 'cache-aaaa');

  // A changed mtime invalidates the cache.
  const t2 = new Date(t1.getTime() + 1_000);
  fs.utimesSync(tokenFile, t2, t2);
  assert.equal(refreshTokenFromFile(), 'cache-bbbb');

  // Atomic replacement (new inode) is seen immediately.
  writeTokenFile('cache-cccc');
  assert.equal(refreshTokenFromFile(), 'cache-cccc');
});
