import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-config-lock-test-'));
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_STATE_DIR = path.join(dataDir, 'state');
// A dev shell exports HERMIT_CONFIG_FILE to the production file; it outranks
// HERMIT_DATA_DIR, so without this the test would write real preferences.
process.env.HERMIT_CONFIG_FILE = path.join(dataDir, 'config.json');

const { CONFIG_FILE, initializeConfigRecovery, loadConfig, withFileLock, updateConfig } = await import('./config.js');
await initializeConfigRecovery();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('a lock serializes a second holder instead of interleaving', async () => {
  const order: string[] = [];
  const file = path.join(dataDir, 'order.json');
  const first = withFileLock(file, async () => {
    await sleep(25);
    order.push('first');
  });
  await sleep(5);
  const second = withFileLock(
    file,
    () => {
      order.push('second');
    },
    { retryMs: 2 },
  );
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first', 'second']);
});

test('a stale lock from a dead process is reclaimed', async () => {
  const file = path.join(dataDir, 'stale.json');
  fs.writeFileSync(`${file}.lock`, JSON.stringify({ pid: 999_999_999, at: Date.now() - 60_000, nonce: 'stale' }));
  const value = await withFileLock(file, () => 'acquired', { timeoutMs: 200 });
  assert.equal(value, 'acquired');
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test('an empty lock left by a crash is reclaimed once it is old', async () => {
  const file = path.join(dataDir, 'empty.json');
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const value = await withFileLock(file, () => 'acquired', { timeoutMs: 200 });
  assert.equal(value, 'acquired');
  assert.equal(fs.existsSync(lock), false);
});

test('concurrent config updates do not drop each other', async () => {
  await Promise.all([
    updateConfig((config) => {
      config.lastModel = 'model-a';
    }),
    updateConfig((config) => {
      config.defaultModel = 'model-b';
    }),
  ]);
  const config = loadConfig();
  assert.equal(config.lastModel, 'model-a');
  assert.equal(config.defaultModel, 'model-b');
  assert.equal(fs.existsSync(`${CONFIG_FILE}.lock`), false);
});

test('a lock held by a live process is never stolen, however old', async () => {
  const file = path.join(dataDir, 'busy.json');
  fs.writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() - 60_000, nonce: 'held' }));
  await assert.rejects(
    withFileLock(file, () => 'never', { timeoutMs: 20, retryMs: 1 }),
    /文件锁超时/,
  );
  // The holder may be paused (debugger, machine sleep); deleting its lock
  // would let two writers run at once.
  assert.equal(fs.existsSync(`${file}.lock`), true);
  fs.rmSync(`${file}.lock`, { force: true });
});
