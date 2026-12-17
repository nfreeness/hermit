import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TerminalOwner } from './manager.js';

/**
 * Terminal lifecycle tests against a real PTY.
 *
 * The properties under test are the ones that only show up over time:
 * terminate must take the shell's background job with it, and a reaper left
 * over from the previous generation must never touch the successor that reuses
 * the same terminal id. Ownership is the other axis: a shell belongs to the
 * window that opened it, and no other window can reach it.
 */

process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-terminal-'));
process.env.HERMIT_TOKEN = 'terminal-test-token';
// A predictable shell keeps the job-control and prompt behaviour stable.
process.env.SHELL = '/bin/sh';

const { TerminalManager, MAX_TERMINALS_PER_VIEW, buildEnv } = await import('./manager.js');
const { list } = await import('../process/registry.js');
const { isAlive } = await import('../process/tree.js');

test('a shell environment strips Hermit knobs and host terminal identity', () => {
  const saved = { ...process.env };
  try {
    process.env.HERMIT_STATE_DIR = '/tmp/hermit-state';
    process.env.HERMIT_TOKEN = 'dummy';
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.env.VSCODE_PID = '1';
    process.env.TERM_PROGRAM = 'iTerm.app';
    process.env.TERM_SESSION_ID = 'session';
    process.env.TERM = 'dumb';
    process.env.COLORTERM = '';
    process.env.PATH = '/usr/bin';
    const env = buildEnv();
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.TERM, 'xterm-256color');
    assert.equal(env.COLORTERM, 'truecolor');
    for (const key of [
      'HERMIT_STATE_DIR',
      'HERMIT_TOKEN',
      'ELECTRON_RUN_AS_NODE',
      'VSCODE_PID',
      'TERM_PROGRAM',
      'TERM_SESSION_ID',
    ]) {
      assert.equal(env[key], undefined, `${key} should be gone`);
    }
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
});

test('a shell environment falls back to a UTF-8 locale when none is set', () => {
  const saved = { ...process.env };
  try {
    delete process.env.LANG;
    delete process.env.LC_ALL;
    delete process.env.LC_CTYPE;
    assert.equal(buildEnv().LANG, 'en_US.UTF-8');

    // A non-UTF-8 locale (the C locale from launchd) is replaced.
    process.env.LANG = 'C';
    assert.equal(buildEnv().LANG, 'en_US.UTF-8');

    // A UTF-8 locale from the launching shell is kept as chosen.
    process.env.LANG = 'zh_CN.UTF-8';
    assert.equal(buildEnv().LANG, 'zh_CN.UTF-8');

    // LC_CTYPE overrides LANG, so a non-UTF-8 LC_CTYPE must be cleared too.
    process.env.LC_CTYPE = 'C';
    const replaced = buildEnv();
    assert.equal(replaced.LANG, 'en_US.UTF-8');
    assert.equal(replaced.LC_CTYPE, undefined);

    // LC_ALL wins over both; a UTF-8 LC_ALL keeps the inherited values intact.
    process.env.LC_ALL = 'en_SG.UTF-8';
    process.env.LANG = 'C';
    const kept = buildEnv();
    assert.equal(kept.LC_ALL, 'en_SG.UTF-8');
    assert.equal(kept.LANG, 'C');
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
});

const workDir = mkdtempSync(path.join(tmpdir(), 'hermit-terminal-cwd-'));
const canPty = process.platform === 'darwin' || process.platform === 'linux';

const ownerA: TerminalOwner = { deviceId: 'dev-a', viewId: 'view-a' };
const ownerA2: TerminalOwner = { deviceId: 'dev-a', viewId: 'view-a2' };
const ownerB: TerminalOwner = { deviceId: 'dev-b', viewId: 'view-b' };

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

interface Events {
  data: Array<{ id: string; data: string }>;
  removed: Array<{ id: string; owner: TerminalOwner }>;
  exits: Array<{ id: string; owner: TerminalOwner }>;
}

function createManager(): { manager: InstanceType<typeof TerminalManager>; events: Events } {
  const events: Events = { data: [], removed: [], exits: [] };
  const manager = new TerminalManager({
    onData: (id, data) => events.data.push({ id, data }),
    onExit: (id, _code, _signal, owner) => events.exits.push({ id, owner }),
    onRemove: (id, owner) => events.removed.push({ id, owner }),
  });
  return { manager, events };
}

function textOf(events: Events, id: string): string {
  return events.data
    .filter((entry) => entry.id === id)
    .map((entry) => entry.data)
    .join('');
}

/** Start a background job in `terminalId` and return its pid. */
async function startBackgroundJob(
  manager: { write: (id: string, owner: TerminalOwner, data: string) => boolean },
  events: Events,
  terminalId: string,
  owner: TerminalOwner = ownerA,
): Promise<number> {
  manager.write(terminalId, owner, 'sleep 30 & echo CHILD=$!\n');
  const found = await waitFor(() => /CHILD=\d+/.test(textOf(events, terminalId)), 5000);
  assert.ok(found, `the shell never reported the job: ${JSON.stringify(textOf(events, terminalId))}`);
  return Number(/CHILD=(\d+)/.exec(textOf(events, terminalId))![1]);
}

test('terminate reaps the shell background job and reports one removal', {
  skip: !canPty,
  timeout: 20_000,
}, async () => {
  const { manager, events } = createManager();
  try {
    const created = manager.create({
      terminalId: 't1',
      cwd: workDir,
      cols: 80,
      rows: 24,
      owner: ownerA,
    });
    assert.equal(created.ok, true);
    const childPid = await startBackgroundJob(manager, events, 't1');
    assert.ok(isAlive(childPid), 'the background job should be running');

    assert.equal(manager.terminate('t1', ownerA), true);
    assert.deepEqual(events.removed, [{ id: 't1', owner: ownerA }]);

    assert.ok(await waitFor(() => !isAlive(childPid), 6000), 'the background job should be reaped with its shell');
    assert.equal(manager.list().length, 0);
  } finally {
    manager.terminate('t1', ownerA);
  }
});

test('restart replaces the shell and the old reaper leaves it alone', { skip: !canPty, timeout: 25_000 }, async () => {
  const { manager, events } = createManager();
  try {
    const created = manager.create({
      terminalId: 't2',
      cwd: workDir,
      cols: 80,
      rows: 24,
      owner: ownerA,
    });
    assert.equal(created.ok, true);
    const childPid = await startBackgroundJob(manager, events, 't2');
    const before = list().filter((record) => record.terminalId === 't2');
    assert.equal(before.length, 1);

    const restarted = manager.restart('t2', ownerA, 80, 24);
    assert.equal(restarted.ok, true);
    // A restart is not a removal: the id stays on screen.
    assert.deepEqual(events.removed, []);

    assert.ok(await waitFor(() => !isAlive(childPid), 6000), 'the old background job should be reaped');
    // Past the old reaper's grace: it must not touch the successor.
    await delay(2500);
    assert.deepEqual(
      manager.list().map((entry) => entry.terminalId),
      ['t2'],
    );
    const after = list().filter((record) => record.terminalId === 't2');
    assert.equal(after.length, 1, 'only the successor keeps a breadcrumb');
    assert.notEqual(after[0].id, before[0].id);

    // The successor is a live shell, not a husk the reaper removed.
    assert.equal(manager.write('t2', ownerA, 'echo NEW$((1+1))\n'), true);
    assert.ok(await waitFor(() => /NEW2/.test(textOf(events, 't2')), 5000), 'the restarted shell should answer');
    assert.deepEqual(events.exits, [], 'the old shell exit must not surface as the new one');
  } finally {
    manager.terminate('t2', ownerA);
  }
});

test('a recreated terminal survives the previous reaper', { skip: !canPty, timeout: 25_000 }, async () => {
  const { manager, events } = createManager();
  try {
    assert.equal(manager.create({ terminalId: 't3', cwd: workDir, cols: 80, rows: 24, owner: ownerA }).ok, true);
    const before = list().find((record) => record.terminalId === 't3');
    assert.ok(before);

    assert.equal(manager.terminate('t3', ownerA), true);
    assert.deepEqual(
      events.removed.map((entry) => entry.id),
      ['t3'],
    );
    assert.equal(manager.create({ terminalId: 't3', cwd: workDir, cols: 80, rows: 24, owner: ownerA }).ok, true);

    await delay(2500);
    assert.deepEqual(
      manager.list().map((entry) => entry.terminalId),
      ['t3'],
    );
    const after = list().filter((record) => record.terminalId === 't3');
    assert.equal(after.length, 1, 'the old breadcrumb must be gone');
    assert.notEqual(after[0].id, before.id);

    assert.equal(manager.write('t3', ownerA, 'echo OK$((2+2))\n'), true);
    assert.ok(await waitFor(() => /OK4/.test(textOf(events, 't3')), 5000));
  } finally {
    manager.terminate('t3', ownerA);
  }
});

test('many terminals can be open at once', { skip: !canPty, timeout: 30_000 }, async () => {
  const { manager } = createManager();
  const ids = Array.from({ length: 10 }, (_, index) => `many-${index}`);
  try {
    for (const id of ids) {
      const created = manager.create({ terminalId: id, cwd: workDir, cols: 80, rows: 24, owner: ownerA });
      assert.equal(created.ok, true);
    }
    assert.equal(manager.list().length, ids.length);
  } finally {
    for (const id of ids) manager.terminate(id, ownerA);
  }
});

test('another window cannot see or reach a terminal', { skip: !canPty, timeout: 20_000 }, async () => {
  const { manager, events } = createManager();
  try {
    assert.equal(manager.create({ terminalId: 'own-1', cwd: workDir, cols: 80, rows: 24, owner: ownerA }).ok, true);
    assert.deepEqual(
      manager.listForView(ownerA).map((info) => info.terminalId),
      ['own-1'],
    );
    assert.deepEqual(manager.listForView(ownerB), []);
    // Same device, another window: still a different owner.
    assert.deepEqual(manager.listForView(ownerA2), []);

    assert.equal(manager.owns('own-1', ownerA), true);
    assert.equal(manager.owns('own-1', ownerB), false);
    assert.equal(manager.attach('own-1', ownerB), null);
    assert.equal(manager.write('own-1', ownerB, 'echo NOPE\n'), false);
    assert.equal(manager.resize('own-1', ownerB, 100, 40), false);
    assert.equal(manager.terminate('own-1', ownerB), false);
    assert.equal(manager.restart('own-1', ownerB, 80, 24).ok, false);
    assert.deepEqual(events.removed, []);

    assert.equal(manager.write('own-1', ownerA, 'echo YES$((3+4))\n'), true);
    assert.ok(await waitFor(() => /YES7/.test(textOf(events, 'own-1')), 5000));
    assert.equal(manager.attach('own-1', ownerA)?.info.terminalId, 'own-1');
  } finally {
    manager.terminate('own-1', ownerA);
  }
});

test('terminateByView kills one window, terminateByDevice every window of a device', {
  skip: !canPty,
  timeout: 20_000,
}, async () => {
  const { manager, events } = createManager();
  try {
    for (const [id, owner] of [
      ['bv-a', ownerA],
      ['bv-a2', ownerA2],
      ['bv-b', ownerB],
    ] as const) {
      assert.equal(manager.create({ terminalId: id, cwd: workDir, cols: 80, rows: 24, owner }).ok, true);
    }

    assert.deepEqual(manager.terminateByView(ownerA), ['bv-a']);
    assert.deepEqual(manager.listForView(ownerA), []);
    assert.equal(manager.listForView(ownerA2).length, 1, 'the other window of the device survives');
    assert.equal(manager.listForView(ownerB).length, 1);

    assert.deepEqual(manager.terminateByDevice('dev-a').sort(), ['bv-a2']);
    assert.equal(manager.listForView(ownerB).length, 1, 'another device is untouched');
    assert.deepEqual(events.removed.map((entry) => entry.id).sort(), ['bv-a', 'bv-a2']);
  } finally {
    manager.terminate('bv-b', ownerB);
  }
});

test('a missing device id is a value, not a wildcard', { skip: !canPty, timeout: 20_000 }, async () => {
  const { manager } = createManager();
  const localOne: TerminalOwner = { deviceId: null, viewId: 'local-1' };
  const localTwo: TerminalOwner = { deviceId: null, viewId: 'local-2' };
  try {
    assert.equal(manager.create({ terminalId: 'local', cwd: workDir, cols: 80, rows: 24, owner: localOne }).ok, true);
    assert.equal(manager.owns('local', { deviceId: null, viewId: 'local-1' }), true);
    assert.equal(manager.owns('local', localTwo), false);
    assert.equal(manager.owns('local', ownerA), false);
    assert.deepEqual(manager.terminateByView(localTwo), []);
    assert.equal(manager.list().length, 1);
  } finally {
    manager.terminate('local', localOne);
  }
});

test('per-window cap counts running shells and is not shared across windows', {
  skip: !canPty,
  timeout: 40_000,
}, async () => {
  const { manager } = createManager();
  const ids = Array.from({ length: MAX_TERMINALS_PER_VIEW }, (_, index) => `cap-${index}`);
  try {
    for (const id of ids) {
      assert.equal(manager.create({ terminalId: id, cwd: workDir, cols: 80, rows: 24, owner: ownerA }).ok, true);
    }
    const over = manager.create({
      terminalId: 'cap-over',
      cwd: workDir,
      cols: 80,
      rows: 24,
      owner: ownerA,
    });
    assert.equal(over.ok, false);
    assert.equal(over.ok ? null : over.code, 'terminal_limit_window');

    // Another window has its own budget.
    assert.equal(manager.create({ terminalId: 'cap-b', cwd: workDir, cols: 80, rows: 24, owner: ownerB }).ok, true);

    // Freeing a slot lets the next one in.
    assert.equal(manager.terminate(ids[0], ownerA), true);
    assert.equal(manager.create({ terminalId: 'cap-again', cwd: workDir, cols: 80, rows: 24, owner: ownerA }).ok, true);
  } finally {
    for (const id of ids) manager.terminate(id, ownerA);
    manager.terminate('cap-again', ownerA);
    manager.terminate('cap-b', ownerB);
  }
});

test.after(async () => {
  await delay(300);
  rmSync(process.env.HERMIT_STATE_DIR!, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});
