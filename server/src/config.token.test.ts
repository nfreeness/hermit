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

const { refreshTokenFromFile, refreshTokenFromFileAsync, writeTokenFile } = await import('./config.js');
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

test('refreshTokenFromFileAsync caches by inode/size/mtime and picks up rotated or touched files', async () => {
  const t1 = new Date(Date.now() - 5_000);
  writeTokenFile('cache-aaaa');
  fs.utimesSync(tokenFile, t1, t1);
  assert.equal(await refreshTokenFromFileAsync(), 'cache-aaaa');

  // Same inode, size and mtime: served from cache without re-reading.
  fs.writeFileSync(tokenFile, 'cache-bbbb\n', { mode: 0o600 });
  fs.utimesSync(tokenFile, t1, t1);
  assert.equal(await refreshTokenFromFileAsync(), 'cache-aaaa');

  // A changed mtime invalidates the cache.
  const t2 = new Date(t1.getTime() + 1_000);
  fs.utimesSync(tokenFile, t2, t2);
  assert.equal(await refreshTokenFromFileAsync(), 'cache-bbbb');

  // A replacement written by another process (new inode) is seen immediately.
  const rotated = path.join(stateDir, 'token.external.tmp');
  fs.writeFileSync(rotated, 'external-rot\n', { mode: 0o600 });
  fs.renameSync(rotated, tokenFile);
  assert.equal(await refreshTokenFromFileAsync(), 'external-rot');

  // A local atomic rotation is visible on the next refresh as well.
  writeTokenFile('cache-cccc');
  assert.equal(await refreshTokenFromFileAsync(), 'cache-cccc');
});

test('refreshTokenFromFile reads the current token file synchronously', () => {
  writeTokenFile('sync-aaaa');
  assert.equal(refreshTokenFromFile(), 'sync-aaaa');

  fs.writeFileSync(tokenFile, 'sync-bbbb\n', { mode: 0o600 });
  assert.equal(refreshTokenFromFile(), 'sync-bbbb');
});

test('async refresh never returns an empty token from a truncated token file', async () => {
  fs.writeFileSync(tokenFile, '', { mode: 0o600 });
  const token = await refreshTokenFromFileAsync();
  assert.notEqual(token, '');
  assert.equal(token, fs.readFileSync(tokenFile, 'utf8').trim());
});

test('syncActiveTokenFromFile picks up a rotation immediately', async () => {
  const { isOwnerRequest, syncActiveTokenFromFile } = await import('./http/auth.js');
  const authRequest = (token: string) =>
    ({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { authorization: `Bearer ${token}`, host: '127.0.0.1:8787' },
      query: {},
      url: '/api/health',
    }) as never;

  writeTokenFile('auth-before');
  await syncActiveTokenFromFile();
  assert.equal(isOwnerRequest(authRequest('auth-before')), true);

  writeTokenFile('auth-after');
  await syncActiveTokenFromFile();
  assert.equal(isOwnerRequest(authRequest('auth-before')), false);
  assert.equal(isOwnerRequest(authRequest('auth-after')), true);
});

test('concurrent refreshes during atomic rotation never return an empty token and settle on the new one', async () => {
  writeTokenFile('conc-seed');
  await refreshTokenFromFileAsync();
  for (let iteration = 0; iteration < 20; iteration += 1) {
    const next = `conc-${iteration}-token`;
    const temp = path.join(stateDir, `token.rotate-${iteration}.tmp`);
    fs.writeFileSync(temp, `${next}\n`, { mode: 0o600 });
    const pending = Promise.all(Array.from({ length: 8 }, () => refreshTokenFromFileAsync()));
    fs.renameSync(temp, tokenFile);
    const tokens = await pending;
    assert.ok(
      tokens.every((token) => token.length > 0),
      `empty token in iteration ${iteration}`,
    );
    assert.equal(await refreshTokenFromFileAsync(), next);
  }
});
