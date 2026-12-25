import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BackgroundTaskInfo } from '@hermit/protocol';

// Config resolves the data dir at import time, so isolate it before the module
// graph loads; the test never touches the developer's real state directory.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-task-inventory-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const {
  clearTaskInventory,
  flushTaskInventory,
  markStaleTasks,
  mergeTaskLists,
  preloadTaskInventory,
  readTaskInventory,
  recordTaskInventory,
  setTaskInventoryChangeListener,
  settleTaskInventory,
  sortTaskList,
  taskDisplayKey,
} = await import('./task-inventory.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const T0 = '2026-01-01T10:00:00.000Z';

function task(id: string, overrides: Partial<BackgroundTaskInfo> = {}): BackgroundTaskInfo {
  return { taskId: id, taskType: 'local_bash', description: id, status: 'running', startedAt: T0, ...overrides };
}

test('a written inventory comes back after the writer is gone', () => {
  recordTaskInventory('session-a', [task('1'), task('2', { status: 'completed', endedAt: T0 })]);
  flushTaskInventory();
  const stored = readTaskInventory('session-a')!;
  assert.deepEqual(
    stored.tasks.map((item) => [item.taskId, item.status]),
    [
      ['1', 'running'],
      ['2', 'completed'],
    ],
  );
  assert.ok(Date.parse(stored.updatedAt));
  clearTaskInventory('session-a');
  assert.equal(readTaskInventory('session-a'), null);
});

test('startup preload fills the memory cache from disk; requests never read files', async () => {
  const dir = path.join(stateDir, 'task-inventory');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-preloaded.json'), JSON.stringify({ tasks: [task('p1')], updatedAt: T0 }));
  fs.writeFileSync(path.join(dir, 'session-corrupt.json'), '{not json');
  // A fresh process sees nothing until startup preloads the persisted files.
  assert.equal(readTaskInventory('session-preloaded'), null);
  await preloadTaskInventory();
  assert.deepEqual(
    readTaskInventory('session-preloaded')?.tasks.map((item) => item.taskId),
    ['p1'],
  );
  assert.equal(readTaskInventory('session-corrupt'), null);
  clearTaskInventory('session-preloaded');
});

test('an id that could escape the inventory directory is refused', () => {
  recordTaskInventory('../escape', [task('1')]);
  flushTaskInventory();
  assert.equal(readTaskInventory('../escape'), null);
  assert.equal(fs.existsSync(path.join(stateDir, 'escape.json')), false);
});

test('a new run settles what the previous writer left running', () => {
  recordTaskInventory('session-b', [task('running'), task('done', { status: 'completed', endedAt: T0 })]);
  flushTaskInventory();
  settleTaskInventory('session-b');
  const stored = readTaskInventory('session-b')!;
  const settled = stored.tasks.find((item) => item.taskId === 'running')!;
  assert.equal(settled.status, 'stopped');
  assert.equal(settled.terminalReason, 'stopped');
  assert.ok(settled.endedAt);
  // A second settle has nothing left to change.
  const before = stored.updatedAt;
  settleTaskInventory('session-b');
  assert.equal(readTaskInventory('session-b')!.updatedAt, before);
});

test('a failed write is best effort and never escapes the throttle timer', async () => {
  // The inventory is a memory. If the state dir cannot be written (read-only,
  // full disk), the throttled write used to throw from a timer and the
  // process-level handler stopped the whole server.
  const session = 'session-unwritable';
  recordTaskInventory(session, [task('first')]);
  const file = path.join(stateDir, 'task-inventory', `${session}.json`);
  assert.equal(fs.existsSync(file), true);
  // A directory at the target path makes every later write fail.
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.doesNotThrow(() => recordTaskInventory(session, [task('sync')]));
  assert.doesNotThrow(() => flushTaskInventory());
  // The same failure on the throttled path must stay inside the callback.
  recordTaskInventory(session, [task('throttled-1')]);
  recordTaskInventory(session, [task('throttled-2')]);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(readTaskInventory(session), null);
  fs.rmSync(file, { recursive: true, force: true });
});

test('stale running records read unknown and never block completion', () => {
  const tasks = markStaleTasks([task('live'), task('done', { status: 'completed' })]);
  assert.equal(tasks[0].status, 'unknown');
  assert.equal(tasks[0].terminalReason, 'unknown');
  assert.equal(tasks[0].endedAt, undefined);
  assert.equal(tasks[1].status, 'completed');
});

test('the fresher list owns the lifecycle and the older one fills metadata', () => {
  const fresh = task('1', { status: 'running', description: '' });
  const older = task('1', { status: 'completed', endedAt: T0, command: 'pnpm dev', toolUseId: 'call_1' });
  const merged = mergeTaskLists([fresh], [older])!;
  assert.equal(merged.length, 1);
  assert.equal(merged[0].status, 'running');
  assert.equal(merged[0].command, 'pnpm dev');
  assert.equal(merged[0].toolUseId, 'call_1');
  // The older record is unchanged (readers share the parser cache).
  assert.equal(older.command, 'pnpm dev');
});

test('merge keeps tasks only one side knows and sorts running first', () => {
  const merged = mergeTaskLists([task('live')], [task('old', { status: 'completed', endedAt: T0 })])!;
  assert.deepEqual(
    merged.map((item) => [item.taskId, item.status]),
    [
      ['live', 'running'],
      ['old', 'completed'],
    ],
  );
  assert.equal(mergeTaskLists(undefined, undefined), undefined);
  assert.deepEqual(
    sortTaskList([task('old', { status: 'completed', endedAt: T0 }), task('live')]).map((item) => item.taskId),
    ['live', 'old'],
  );
});

test('the inventory listener fires on display changes and successful writes only', async () => {
  const events: string[] = [];
  const id = 'session-notify';
  setTaskInventoryChangeListener((sessionId) => events.push(sessionId));
  try {
    assert.equal(
      taskDisplayKey([task('1', { progress: '10%', tokens: 1, toolUses: 1, durationMs: 10 })]),
      taskDisplayKey([task('1', { progress: '90%', tokens: 9, toolUses: 4, durationMs: 90 })]),
      'progress/usage counters must not shape the display key',
    );
    recordTaskInventory(id, [task('1', { progress: '10%', tokens: 1, durationMs: 10 })]);
    assert.deepEqual(events, [id]);
    events.length = 0;

    // Progress-only update: key unchanged, no callback.
    recordTaskInventory(id, [task('1', { progress: '50%', tokens: 3, durationMs: 50 })]);
    assert.deepEqual(events, []);

    // Structural change notifies immediately.
    recordTaskInventory(id, [task('1', { status: 'completed', endedAt: T0 })]);
    flushTaskInventory();
    assert.deepEqual(events, [id]);
    events.length = 0;

    // Throttled write completion notifies when its display key changes.
    recordTaskInventory(id, [task('1', { status: 'completed', endedAt: T0 }), task('2', { status: 'running' })]);
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.deepEqual(events, [id]);
    events.length = 0;

    // Settle always notifies (running record was rewritten to stopped).
    settleTaskInventory(id);
    assert.deepEqual(events, [id]);
    events.length = 0;

    // Clearing notifies; a failed write does not.
    clearTaskInventory(id);
    assert.deepEqual(events, [id]);
    events.length = 0;

    const file = path.join(stateDir, 'task-inventory', `${id}.json`);
    fs.mkdirSync(file, { recursive: true });
    recordTaskInventory(id, [task('3')]);
    assert.deepEqual(events, []);
    fs.rmSync(file, { recursive: true, force: true });
  } finally {
    setTaskInventoryChangeListener(null);
    clearTaskInventory(id);
  }
});
