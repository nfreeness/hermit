import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync as realRenameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ATOMIC_RENAME_RETRY_DELAYS_MS,
  LONG_PATH_THRESHOLD,
  createHostFs,
  fsPath,
  openExclusive as defaultOpenExclusive,
  removeTree as defaultRemoveTree,
  stripFsPath,
  stripWindowsLongPath,
  toLongWindowsPath,
  writeJsonAtomic as defaultWriteJsonAtomic,
} from '../../packages/platform/src/fs.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-platform-fs-'));
test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

function tempDir(name: string): string {
  return mkdtempSync(path.join(root, `${name}-`));
}

function codedError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

test('Windows long paths use \\\\?\\ and \\\\?\\UNC\\ prefixes and strip back', () => {
  const short = 'C:\\Users\\hermit\\file.json';
  assert.equal(toLongWindowsPath(short), short);
  const near = `C:\\${'a'.repeat(LONG_PATH_THRESHOLD - 4)}`;
  assert.equal(toLongWindowsPath(near), near);
  const long = `C:\\${'a'.repeat(260)}`;
  assert.equal(toLongWindowsPath(long), `\\\\?\\${long}`);
  const unc = `\\\\server\\share\\${'b'.repeat(260)}`;
  assert.equal(toLongWindowsPath(unc), `\\\\?\\UNC\\server\\share\\${'b'.repeat(260)}`);
  assert.equal(stripWindowsLongPath(`\\\\?\\${long}`), long);
  assert.equal(
    stripWindowsLongPath(`\\\\?\\UNC\\server\\share\\${'b'.repeat(10)}`),
    `\\\\server\\share\\${'b'.repeat(10)}`,
  );
  assert.equal(fsPath(long, 'win32'), `\\\\?\\${long}`);
  assert.equal(fsPath(long, 'linux'), long);
  assert.equal(stripFsPath(`\\\\?\\${long}`), long);
});

test('atomic writes retry Windows rename conflicts with the documented delays', () => {
  const dir = tempDir('atomic-retry');
  const file = path.join(dir, 'nested', 'state.json');
  const delays: number[] = [];
  let renames = 0;
  const fs = createHostFs({
    platform: 'win32',
    sleepSync: (ms) => delays.push(ms),
    renameSync: (from, to) => {
      renames += 1;
      if (renames <= 2) throw codedError(renames === 1 ? 'EPERM' : 'EACCES');
      realRenameSync(from, to);
    },
  });
  fs.atomicWriteFile(file, '{"ok":true}\n');
  assert.equal(readFileSync(file, 'utf8'), '{"ok":true}\n');
  assert.equal(renames, 3);
  assert.deepEqual(delays, [...ATOMIC_RENAME_RETRY_DELAYS_MS.slice(0, 2)]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.dirname(file)), ['state.json'], 'temporary file is renamed away');
});

test('atomic writes give up after the retry budget and remove the temporary file', () => {
  const dir = tempDir('atomic-fail');
  const file = path.join(dir, 'state.json');
  const delays: number[] = [];
  let renames = 0;
  const fs = createHostFs({
    platform: 'win32',
    sleepSync: (ms) => delays.push(ms),
    renameSync: () => {
      renames += 1;
      throw codedError('EBUSY');
    },
  });
  assert.throws(() => fs.atomicWriteFile(file, 'x'), /EBUSY/);
  assert.equal(renames, ATOMIC_RENAME_RETRY_DELAYS_MS.length + 1);
  assert.deepEqual(delays, [...ATOMIC_RENAME_RETRY_DELAYS_MS]);
  assert.equal(existsSync(file), false);
  assert.deepEqual(readdirSync(dir), []);
});

test('openExclusive creates once with 0600 and reports EEXIST without overwriting', () => {
  const dir = tempDir('exclusive');
  const file = path.join(dir, 'lock.json');
  const fs = createHostFs({ platform: 'linux' });
  assert.equal(fs.openExclusive(file, 'first'), true);
  assert.equal(fs.openExclusive(file, 'second'), false);
  assert.equal(readFileSync(file, 'utf8'), 'first');
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const defaultFile = path.join(dir, 'default.json');
  assert.equal(defaultOpenExclusive(defaultFile, '{"a":1}\n'), true);
  assert.equal(defaultOpenExclusive(defaultFile, '{"b":2}\n'), false);
  assert.equal(readFileSync(defaultFile, 'utf8'), '{"a":1}\n');
});

test('writeJsonAtomic and default removeTree use the shared fs primitives', async () => {
  const dir = tempDir('defaults');
  const file = path.join(dir, 'value.json');
  defaultWriteJsonAtomic(file, { value: 1 });
  assert.equal(readFileSync(file, 'utf8'), '{"value":1}\n');
  const removed = await defaultRemoveTree(dir);
  assert.equal(removed.ok, true);
  assert.equal(existsSync(dir), false);
});

test('removeTree retries busy errors, reports attempts and classifies failures', async () => {
  const slept: number[] = [];
  let calls = 0;
  const busyThenOk = createHostFs({
    platform: 'win32',
    sleep: async (ms) => {
      slept.push(ms);
    },
    rmSync: (() => {
      calls += 1;
      if (calls <= 3) throw codedError(calls === 1 ? 'EBUSY' : calls === 2 ? 'EPERM' : 'ENOTEMPTY');
    }) as never,
  });
  const ok = await busyThenOk.removeTree('C:\\temp\\dir');
  assert.deepEqual(ok, { ok: true, attempts: 4 });
  assert.deepEqual(slept, [200, 200, 200]);

  const sleeps: number[] = [];
  const alwaysBusy = createHostFs({
    platform: 'win32',
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    rmSync: (() => {
      throw codedError('EACCES');
    }) as never,
  });
  const busy = await alwaysBusy.removeTree('C:\\temp\\dir', { maxRetries: 2, retryDelayMs: 50 });
  assert.deepEqual(busy, { ok: false, attempts: 3, reason: 'busy', code: 'EACCES' });
  assert.deepEqual(sleeps, [50, 50]);

  const hardError = createHostFs({
    platform: 'linux',
    sleep: async () => {},
    rmSync: (() => {
      throw codedError('EIO');
    }) as never,
  });
  assert.deepEqual(await hardError.removeTree('/tmp/x'), {
    ok: false,
    attempts: 1,
    reason: 'error',
    code: 'EIO',
  });

  const missing = createHostFs({
    platform: 'linux',
    sleep: async () => {},
    rmSync: (() => {
      throw codedError('ENOENT');
    }) as never,
  });
  assert.deepEqual(await missing.removeTree('/tmp/missing'), { ok: true, attempts: 1 });
});

test('removeTree deletes a real nested directory through the default fs', async () => {
  const dir = tempDir('real-remove');
  const nested = path.join(dir, 'a', 'b');
  mkdirSync(nested, { recursive: true });
  writeFileSync(path.join(nested, 'file.txt'), 'x');
  const result = await defaultRemoveTree(dir);
  assert.equal(result.ok, true);
  assert.equal(existsSync(dir), false);
});
