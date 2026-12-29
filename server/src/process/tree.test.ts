import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import test from 'node:test';
import {
  collectGroups,
  groupAlive,
  isAlive,
  killGroupNow,
  listDescendants,
  parseLstart,
  reapGroup,
  reapPids,
  reapProcess,
  snapshot,
  type ProcessSnapshot,
} from './tree.js';

const canReap = process.platform === 'darwin' || process.platform === 'linux';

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

function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

test('a process group is listed and reaped with its descendants', { skip: !canReap }, async () => {
  const child = spawn('sh', ['-c', 'sleep 30 & sleep 30 & wait'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  assert.ok(pid > 0);

  let descendants: number[] = [];
  try {
    // Give the shell a moment to start both sleeps.
    await delay(200);
    descendants = await listDescendants(pid);
    assert.ok(descendants.length >= 2, `expected 2 descendants, got ${descendants.length}`);

    await reapProcess(pid, pid);
    await waitFor(() => [pid, ...descendants].every((entry) => !isAlive(entry)), 3000);

    // A reaped child may stay a zombie for a moment until its new parent reaps.
    assert.deepEqual([pid, ...descendants].filter(isAlive), []);
  } finally {
    killGroup(pid);
  }
});

test('reaping an uncooperative group keeps the event loop responsive', {
  skip: !canReap,
  timeout: 10_000,
}, async () => {
  const child = spawn('sh', ['-c', 'trap "" TERM; while :; do sleep 1; done'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  const monitor = monitorEventLoopDelay({ resolution: 20 });
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 25);

  try {
    await delay(150);
    monitor.enable();
    const started = Date.now();
    await reapGroup(pid, { graceMs: 600 });
    const elapsed = Date.now() - started;
    monitor.disable();

    assert.ok(elapsed >= 500, `the grace window did not elapse (${elapsed}ms)`);
    assert.ok(ticks >= 8, `the event loop only ticked ${ticks} times`);
    assert.ok(monitor.max / 1e6 < 300, `the event loop was blocked for ${Math.round(monitor.max / 1e6)}ms`);
    assert.ok(await waitFor(() => !groupAlive(pid), 3000), 'the group should be killed');
  } finally {
    clearInterval(timer);
    monitor.disable();
    killGroup(pid);
  }
});

test('a cooperative group is released before the grace window expires', {
  skip: !canReap,
  timeout: 10_000,
}, async () => {
  const child = spawn('sh', ['-c', 'sleep 30 & wait'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  try {
    await delay(150);
    const started = Date.now();
    await reapGroup(pid, { graceMs: 1500 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1200, `waited ${elapsed}ms instead of returning early`);
    assert.ok(await waitFor(() => !groupAlive(pid), 3000));
  } finally {
    killGroup(pid);
  }
});

test('lstart is parsed as UTC', () => {
  assert.equal(parseLstart('Fri Oct 30 10:43:16 2026'), Date.UTC(2026, 9, 30, 10, 43, 16));
});

test('collectGroups reaches a descendant that leads its own group', () => {
  // A terminal's foreground job under job control: same ancestry, new pgid.
  const table: ProcessSnapshot = new Map([
    [
      100,
      { pid: 100, ppid: 1, groupId: 100, identity: { startToken: 'Fri Oct 30 10:00:00 2026', command: '/bin/zsh' } },
    ],
    [
      200,
      { pid: 200, ppid: 100, groupId: 200, identity: { startToken: 'Fri Oct 30 10:00:01 2026', command: 'sleep 30' } },
    ],
  ]);
  const groups = collectGroups(table, [{ pid: 100, startedAt: Date.UTC(2026, 9, 30, 10, 0, 0) }]);
  assert.deepEqual(
    groups.map((group) => group.pgid).sort((a, b) => a - b),
    [100, 200],
    'the foreground job group must be reachable from the shutdown snapshot',
  );
});

test('a group whose leader started after the record is never SIGKILLed', {
  skip: !canReap,
  timeout: 10_000,
}, async () => {
  const child = spawn('sh', ['-c', 'trap "" TERM; while :; do sleep 1; done'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  try {
    await delay(150);
    // The leader started a minute after the record claims: a recycled pgid.
    const settled = await reapGroup(pid, {
      graceMs: 200,
      startedAt: Date.now() - 60_000,
    });
    assert.equal(settled, true, 'a group proven not ours needs no further action');
    assert.ok(groupAlive(pid), 'the recycled group must not be killed');
  } finally {
    killGroup(pid);
  }
});

test('a failed ps never escalates to SIGKILL', { skip: !canReap, timeout: 10_000 }, async () => {
  const child = spawn('sh', ['-c', 'trap "" TERM; while :; do sleep 1; done'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  try {
    await delay(150);
    const settled = await reapGroup(pid, {
      graceMs: 150,
      takeTable: async () => null,
    });
    assert.equal(settled, false, 'without a table the group cannot be settled');
    assert.ok(groupAlive(pid), 'an unverifiable group must be left running');
  } finally {
    killGroup(pid);
  }
});

test('reapPids skips a pid whose start time changed', { skip: !canReap, timeout: 10_000 }, async () => {
  const child = spawn('sh', ['-c', 'trap "" TERM; exec sleep 30'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  try {
    await delay(150);
    const settled = await reapPids([pid], {
      graceMs: 150,
      identities: new Map([[pid, 'Thu Jan  1 00:00:00 1970']]),
    });
    assert.equal(settled, true, 'a pid that is no longer ours is settled');
    assert.ok(isAlive(pid), 'the recycled pid must not be killed');
  } finally {
    killGroup(pid);
  }
});

test('killGroupNow only signals a group the table vouches for', { skip: !canReap, timeout: 10_000 }, async () => {
  const child = spawn('sh', ['-c', 'trap "" TERM; exec sleep 30'], {
    detached: true,
    stdio: 'ignore',
  });
  const pid = child.pid!;
  try {
    await delay(150);
    const table = await snapshot();
    assert.ok(table);
    assert.ok(table.has(pid));

    killGroupNow(pid, Date.parse('2020-01-01T00:00:00Z'), table);
    assert.ok(isAlive(pid), 'a leader younger than the record is a recycled pgid');

    killGroupNow(pid, Date.now(), table);
    assert.ok(await waitFor(() => !isAlive(pid), 3000), 'a matching group is SIGKILLed');
  } finally {
    killGroup(pid);
  }
});
