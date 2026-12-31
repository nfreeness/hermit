import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { groupAlive, isAlive } from './tree.js';

// The registry paths are fixed at import time from the state dir.
process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-registry-'));
process.env.HERMIT_TOKEN = 'registry-test-token';

const { PROCESSES_FILE } = await import('../config.js');
const { add, list, removeById, sweepOrphans } = await import('./registry.js');
const { acceptWriteLease, installWriterGate, resetWriterGateForTests } = await import('../supervisor/writer-gate.js');

function record(pid: number, id = `claude:run:${pid}`) {
  return {
    id,
    kind: 'claude' as const,
    pid,
    pgid: pid,
    runId: 'run',
    sessionId: 'session',
    command: '/usr/bin/claude --print',
    startedAt: new Date().toISOString(),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await delay(50);
  }
  return condition();
}

test('entries survive a round trip to disk', () => {
  add(record(41001));
  add(record(41002));
  assert.deepEqual(
    list().map((entry) => entry.pid),
    [41001, 41002],
  );
  removeById('claude:run:41001');
  assert.deepEqual(
    list().map((entry) => entry.pid),
    [41002],
  );
  removeById('claude:run:41002');
  assert.equal(list().length, 0);
});

test('terminal entries can be removed by id', () => {
  add({
    id: 'terminal:t1:41003',
    kind: 'terminal',
    pid: 41003,
    pgid: 41003,
    terminalId: 't1',
    command: '/bin/zsh',
    startedAt: new Date().toISOString(),
  });
  removeById('terminal:t1:41003');
  assert.equal(list().length, 0);
});

test('draining API child exit does not throw or write the registry', () => {
  installWriterGate('api-registry-test');
  try {
    const holder = { apiBootId: 'api-registry-test', pid: process.pid, buildKey: 'test' };
    acceptWriteLease({ epoch: 1, state: 'held', holder });
    add(record(41101, 'claude:drain:41101'));
    acceptWriteLease({ epoch: 2, state: 'free', holder: null });
    assert.doesNotThrow(() => removeById('claude:drain:41101'));
    assert.equal(list().length, 1, 'draining child exit must not persist');
  } finally {
    resetWriterGateForTests();
    removeById('claude:drain:41101');
  }
  assert.equal(list().length, 0);
});

test('sweepOrphans clears dead pids without signalling', async () => {
  // Use a group we just created and observed go away, so the pgid cannot
  // accidentally match a real process on the machine.
  const child = spawn('sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
  const pid = child.pid!;
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  assert.equal(groupAlive(pid), false);

  add(record(pid, `claude:dead:${pid}`));
  assert.ok(existsSync(PROCESSES_FILE));
  await sweepOrphans();
  assert.equal(list().length, 0);
  assert.deepEqual(JSON.parse(readFileSync(PROCESSES_FILE, 'utf8')), { processes: [] });
});

test('sweepOrphans reaps a group whose leader is gone', { timeout: 10_000 }, async () => {
  const child = spawn('sh', ['-c', 'sleep 30 & wait'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  try {
    await delay(200);
    add(record(pid, `claude:orphan:${pid}`));

    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    process.kill(pid, 'SIGKILL');
    await exited;

    assert.equal(isAlive(pid), false);
    assert.ok(groupAlive(pid), 'the sleep should still hold the group id');

    await sweepOrphans({ graceMs: 300 });

    assert.equal(list().length, 0);
    assert.ok(await waitFor(() => !groupAlive(pid), 3000), 'the orphan group should be gone');
  } finally {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
});

test('sweepOrphans never signals a reused pid', { timeout: 10_000 }, async () => {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  const pid = child.pid!;
  try {
    add(record(pid, `claude:reused:${pid}`));
    await sweepOrphans({ graceMs: 300 });
    assert.ok(isAlive(pid), 'an unrelated live process must survive the sweep');
    assert.equal(list().length, 0, 'the stale record should be dropped');
  } finally {
    child.kill('SIGKILL');
  }
});

test('sweepOrphans rejects a reused pid that runs the recorded executable', { timeout: 10_000 }, async () => {
  // Same executable name as the record, different incarnation: only the
  // start time can tell them apart.
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  const pid = child.pid!;
  const id = `terminal:t-reused:${pid}`;
  try {
    add({
      id,
      kind: 'terminal',
      pid,
      pgid: pid,
      terminalId: 't-reused',
      command: '/bin/sleep',
      startedAt: '2020-01-01T00:00:00.000Z',
    });
    await sweepOrphans({ graceMs: 300 });
    assert.ok(isAlive(pid), 'the reused pid must not be signalled');
    assert.equal(list().length, 0, 'the record no longer describes a process');
  } finally {
    child.kill('SIGKILL');
    removeById(id);
  }
});

test('sweepOrphans keeps the breadcrumb when the process table is unavailable', { timeout: 10_000 }, async () => {
  const child = spawn('sh', ['-c', 'trap "" TERM; exec sleep 30'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  const id = `claude:psfail:${pid}`;
  try {
    await delay(100);
    add({
      id,
      kind: 'claude',
      pid,
      pgid: pid,
      runId: 'run',
      sessionId: 'session',
      command: 'sh',
      startedAt: new Date().toISOString(),
    });
    await sweepOrphans({ table: null });
    assert.ok(isAlive(pid), 'without a table nothing may be signalled');
    assert.ok(
      list().some((entry) => entry.id === id),
      'the record must survive for the next boot',
    );
  } finally {
    child.kill('SIGKILL');
    removeById(id);
  }
});

test('sweepOrphans keeps a record whose identity check could not run', { timeout: 10_000 }, async () => {
  const child = spawn('sh', ['-c', 'trap "" TERM; exec sleep 30'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  const id = `claude:noverify:${pid}`;
  try {
    await delay(100);
    add({
      id,
      kind: 'claude',
      pid,
      pgid: pid,
      runId: 'run',
      sessionId: 'session',
      // `exec` replaced the shell, so this is what `ps` reports.
      command: '/bin/sleep',
      startedAt: new Date().toISOString(),
    });
    await sweepOrphans({ graceMs: 150, takeTable: async () => null });
    assert.ok(isAlive(pid), 'an unverifiable pid must not be killed');
    assert.ok(
      list().some((entry) => entry.id === id),
      'an unsettled record must survive for the next boot',
    );
  } finally {
    child.kill('SIGKILL');
    removeById(id);
  }
});

test('sweepOrphans returns within its startup budget and keeps the rest', { timeout: 10_000 }, async () => {
  const child = spawn('sh', ['-c', 'trap "" TERM; exec sleep 30'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  const id = `claude:budget:${pid}`;
  try {
    await delay(100);
    add({
      id,
      kind: 'claude',
      pid,
      pgid: pid,
      runId: 'run',
      sessionId: 'session',
      command: '/bin/sleep',
      startedAt: new Date().toISOString(),
    });
    const started = Date.now();
    await sweepOrphans({ graceMs: 700, budgetMs: 100 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `startup waited ${elapsed}ms for the sweep`);
    assert.ok(isAlive(pid), 'the budget returns before the grace is over');
    assert.ok(
      list().some((entry) => entry.id === id),
      'records the sweep did not finish stay for the next boot',
    );
  } finally {
    child.kill('SIGKILL');
    removeById(id);
  }
});

test.after(() => {
  rmSync(process.env.HERMIT_STATE_DIR!, { recursive: true, force: true });
});
