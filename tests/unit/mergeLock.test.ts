import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { acquireMergeLock } from '../../scripts/merge-to-main.mjs';

/**
 * 合并锁让同一仓库的多个 worktree / 会话串行推进 main：后到者排队，
 * 死进程或过期锁自动清理，正常退出必须释放。
 */

function tempLock(): { dir: string; lockPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-merge-lock-'));
  return { dir, lockPath: path.join(dir, 'hermit-merge-gate.lock') };
}

function writeLock(lockPath: string, owner: Record<string, unknown>): void {
  fs.writeFileSync(lockPath, JSON.stringify(owner));
}

function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid ?? 999999;
}

test('a stale lock with a dead pid is replaced and released on demand', () => {
  const { dir, lockPath } = tempLock();
  try {
    writeLock(lockPath, {
      branch: 'old/branch',
      mode: 'ci',
      pid: deadPid(),
      startedAt: new Date().toISOString(),
    });
    const release = acquireMergeLock(
      lockPath,
      { branch: 'fix/demo', mode: 'local' },
      { pollMs: 5, maxWaitMs: 100, log: () => {} },
    );
    const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(owner.branch, 'fix/demo');
    assert.equal(owner.mode, 'local');
    assert.equal(owner.pid, process.pid);
    release();
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock held by a live process blocks until maxWaitMs and is left intact', () => {
  const { dir, lockPath } = tempLock();
  try {
    const owner = {
      branch: 'other/branch',
      mode: 'main',
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    writeLock(lockPath, owner);
    assert.throws(
      () => acquireMergeLock(lockPath, { branch: 'fix/demo', mode: 'ci' }, { pollMs: 5, maxWaitMs: 30, log: () => {} }),
      /等待合并锁超时：other\/branch（main，pid/,
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')), owner);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock older than staleMs is treated as stale even if its pid is alive', () => {
  const { dir, lockPath } = tempLock();
  try {
    writeLock(lockPath, {
      branch: 'old/branch',
      mode: 'local',
      pid: process.pid,
      startedAt: new Date(Date.now() - 10_000).toISOString(),
    });
    const release = acquireMergeLock(
      lockPath,
      { branch: 'fix/demo', mode: 'local' },
      { pollMs: 5, staleMs: 1000, maxWaitMs: 100, log: () => {} },
    );
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).branch, 'fix/demo');
    release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a waiter acquires the lock once the holder releases it', () => {
  const { dir, lockPath } = tempLock();
  try {
    writeLock(lockPath, {
      branch: 'other/branch',
      mode: 'ci',
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
    const child = spawn(process.execPath, [
      '-e',
      'setTimeout(() => require("node:fs").unlinkSync(process.argv[1]), 120)',
      lockPath,
    ]);
    const started = Date.now();
    const waitLogs: string[] = [];
    const release = acquireMergeLock(
      lockPath,
      { branch: 'fix/demo', mode: 'ci' },
      { pollMs: 10, maxWaitMs: 3000, log: (message) => waitLogs.push(message) },
    );
    assert.ok(Date.now() - started >= 100, '应等待到锁被释放后再获取');
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).branch, 'fix/demo');
    assert.ok(waitLogs.some((line) => /排队等待/.test(line)));
    assert.ok(waitLogs.some((line) => /已获得合并锁/.test(line)));
    release();
    child.kill();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('release never removes a lock that was replaced by another owner', () => {
  const { dir, lockPath } = tempLock();
  try {
    const release = acquireMergeLock(
      lockPath,
      { branch: 'fix/demo', mode: 'local' },
      { pollMs: 5, maxWaitMs: 100, log: () => {} },
    );
    const replacement = {
      branch: 'other/branch',
      mode: 'ci',
      pid: process.pid + 1,
      startedAt: new Date().toISOString(),
    };
    writeLock(lockPath, replacement);
    release();
    assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')), replacement);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const mergeModuleUrl = pathToFileURL(path.join(process.cwd(), 'scripts/merge-to-main.mjs')).href;

function runWorker(lockPath: string, activePath: string, holdMs: number): Promise<string> {
  const code = `
import fs from 'node:fs';
import { acquireMergeLock } from ${JSON.stringify(mergeModuleUrl)};
const [lockPath, activePath, holdMs] = process.argv.slice(1);
const release = acquireMergeLock(
  lockPath,
  { branch: 'w-' + process.pid, mode: 'ci' },
  { pollMs: 2, maxWaitMs: 30000, log: () => {} },
);
let violation = false;
try {
  const fd = fs.openSync(activePath, 'wx');
  fs.closeSync(fd);
} catch (error) {
  if (error.code === 'EEXIST') violation = true;
  else throw error;
}
await new Promise((resolve) => setTimeout(resolve, Number(holdMs)));
try {
  fs.unlinkSync(activePath);
} catch {}
release();
process.stdout.write(violation ? 'violation' : 'ok');
`;
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, lockPath, activePath, String(holdMs)]);
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', reject);
    child.on('close', (code: number | null) => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(`worker exit ${code}: ${err}`));
    });
  });
}

test('concurrent waiters never enter the critical section together when taking over a stale lock', async () => {
  const { dir, lockPath } = tempLock();
  try {
    const dead = deadPid();
    for (let round = 0; round < 10; round += 1) {
      writeLock(lockPath, {
        branch: 'stale',
        mode: 'ci',
        pid: dead,
        startedAt: new Date().toISOString(),
      });
      const activePath = path.join(dir, 'active');
      const results = await Promise.all([
        runWorker(lockPath, activePath, 4),
        runWorker(lockPath, activePath, 4),
        runWorker(lockPath, activePath, 4),
      ]);
      assert.deepEqual(results, ['ok', 'ok', 'ok'], `round ${round}`);
      assert.equal(fs.existsSync(lockPath), false, `round ${round} 锁未释放`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent waiters stay exclusive during normal handoff after the holder releases', async () => {
  const { dir, lockPath } = tempLock();
  try {
    for (let round = 0; round < 6; round += 1) {
      const release = acquireMergeLock(
        lockPath,
        { branch: 'holder', mode: 'local' },
        { pollMs: 1, maxWaitMs: 100, log: () => {} },
      );
      const activePath = path.join(dir, 'active');
      const workers = Promise.all([runWorker(lockPath, activePath, 4), runWorker(lockPath, activePath, 4)]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      release();
      const results = await workers;
      assert.deepEqual(results, ['ok', 'ok'], `round ${round}`);
      assert.equal(fs.existsSync(lockPath), false, `round ${round} 锁未释放`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
