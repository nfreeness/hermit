import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexTaskBook, taskFromTerminal, terminalsFromResponse } from './tasks.js';

const T0 = '2026-01-01T10:00:00.000Z';

function terminal(processId: string, command = 'sleep 600', itemId = `call_${processId}`) {
  return { processId, itemId, command, cwd: '/tmp/work' };
}

test('a runtime terminal maps to the panel task shape', () => {
  const task = taskFromTerminal(terminal('42', 'pnpm dev\nsecond line'), T0);
  assert.equal(task.taskId, '42');
  assert.equal(task.taskType, 'local_bash');
  assert.equal(task.command, 'pnpm dev\nsecond line');
  assert.equal(task.description, 'pnpm dev');
  assert.equal(task.status, 'running');
  assert.equal(task.startedAt, T0);
  assert.equal(task.toolUseId, 'call_42');
});

test('a command without a first line still gets a readable label', () => {
  assert.match(taskFromTerminal(terminal('7', '   '), T0).description, /7/);
});

test('the list response is read defensively', () => {
  const terminals = terminalsFromResponse({
    data: [
      { processId: '1', itemId: 'call_1', command: 'sleep 1', cwd: '/tmp', osPid: 99 },
      { processId: '', command: 'ignored' },
      'nonsense',
    ],
    nextCursor: null,
  });
  assert.deepEqual(terminals, [{ processId: '1', itemId: 'call_1', command: 'sleep 1', cwd: '/tmp', osPid: 99 }]);
  assert.deepEqual(terminalsFromResponse(null), []);
});

test('a terminal that leaves the list settles as completed history', () => {
  let now = T0;
  const book = new CodexTaskBook(() => now);
  assert.equal(book.reconcile([terminal('1'), terminal('2')]), true);
  assert.equal(book.runningCount(), 2);

  now = '2026-01-01T10:01:00.000Z';
  assert.equal(book.reconcile([terminal('2')]), true);
  const settled = book.get('1')!;
  assert.equal(settled.status, 'completed');
  assert.equal(settled.terminalReason, 'completed');
  assert.equal(settled.endedAt, now);
  assert.equal(book.runningCount(), 1);
  assert.deepEqual(
    book.list().map((task) => [task.taskId, task.status]),
    [
      ['2', 'running'],
      ['1', 'completed'],
    ],
  );

  // An unchanged level read is not a change.
  assert.equal(book.reconcile([terminal('2')]), false);
});

test('a terminate the runtime confirmed reads stopped, not completed', () => {
  const book = new CodexTaskBook(() => T0);
  book.reconcile([terminal('9')]);
  assert.equal(book.markTerminated('9'), true);
  assert.equal(book.get('9')!.status, 'stopped');
  assert.equal(book.get('9')!.terminalReason, 'stopped');
  // A late list that still carries the terminal must not revive it.
  book.reconcile([terminal('9')]);
  assert.equal(book.get('9')!.status, 'stopped');
  assert.equal(book.get('9')!.terminalReason, 'stopped');
});

test('a reused process id starts a new run of the same task', () => {
  let now = T0;
  const book = new CodexTaskBook(() => now);
  book.reconcile([terminal('5')]);
  now = '2026-01-01T10:01:00.000Z';
  book.reconcile([]);
  assert.equal(book.get('5')!.status, 'completed');
  book.reconcile([terminal('5', 'npm test')]);
  assert.equal(book.get('5')!.status, 'running');
  assert.equal(book.get('5')!.command, 'npm test');
  assert.equal(book.get('5')!.endedAt, null);
});

test('closing the run settles everything it still owns', () => {
  const book = new CodexTaskBook(() => T0);
  book.reconcile([terminal('1'), terminal('2')]);
  assert.equal(book.settleAll('stopped'), true);
  assert.equal(book.runningCount(), 0);
  assert.equal(book.liveCount(), 0);
  assert.ok(book.list().every((task) => task.status === 'stopped' && task.terminalReason === 'stopped'));
  assert.equal(book.settleAll('stopped'), false);
});

test('running tasks sort before settled ones and history is capped', () => {
  let tick = 0;
  const book = new CodexTaskBook(() => new Date(Date.parse(T0) + tick * 1000).toISOString());
  for (let index = 0; index < 105; index += 1) {
    book.reconcile([terminal(String(index))]);
    tick += 1;
    book.reconcile([]);
    tick += 1;
  }
  book.reconcile([terminal('live')]);
  const list = book.list();
  assert.equal(list[0].taskId, 'live');
  assert.equal(list.filter((task) => task.status !== 'running').length, 100);
});
