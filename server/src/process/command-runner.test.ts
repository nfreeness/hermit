import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CommandCanceledError,
  CommandQueueFullError,
  CommandRunner,
  isCommandCanceled,
  isCommandQueueFull,
} from './command-runner.js';

const node = process.execPath;
const sleepScript = (ms: number) => ['-e', `setTimeout(() => console.log('ok'), ${ms})`];

test('commands run asynchronously with bounded concurrency and a bounded queue', async () => {
  const runner = new CommandRunner(1, 1);
  const first = runner.run(node, sleepScript(80));
  const second = runner.run(node, sleepScript(10));
  const third = runner.run(node, sleepScript(10));
  const rejected = await third.then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(rejected instanceof CommandQueueFullError);
  assert.ok(isCommandQueueFull(rejected));
  const mid = runner.statsSnapshot();
  assert.equal(mid.active, 1);
  assert.equal(mid.queued, 1);
  assert.equal(mid.queueRejected, 1);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.code, 0);
  assert.equal(a.stdout.trim(), 'ok');
  assert.equal(b.code, 0);
  const end = runner.statsSnapshot();
  assert.equal(end.active, 0);
  assert.equal(end.queued, 0);
  assert.equal(end.runs, 2);
  assert.equal(end.completed, 2);
});

test('a queued command can be canceled before it starts', async () => {
  const runner = new CommandRunner(1, 4);
  const first = runner.run(node, sleepScript(60));
  const controller = new AbortController();
  const queued = runner.run(node, sleepScript(10), { signal: controller.signal });
  controller.abort();
  const canceled = await queued.then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(canceled instanceof CommandCanceledError);
  assert.ok(isCommandCanceled(canceled));
  const done = await first;
  assert.equal(done.code, 0);
  assert.equal(runner.statsSnapshot().canceled, 1);
});

test('an active command is canceled when its signal aborts and the queue continues', async () => {
  const runner = new CommandRunner(1, 4);
  const controller = new AbortController();
  const active = runner.run(node, sleepScript(2_000), { signal: controller.signal });
  const next = runner.run(node, sleepScript(10));
  controller.abort();
  const canceled = await active.then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(isCommandCanceled(canceled));
  const result = await next;
  assert.equal(result.code, 0);
  const stats = runner.statsSnapshot();
  assert.equal(stats.active, 0);
  assert.equal(stats.canceled, 1, 'canceling a running command is counted as canceled');
});

test('a timed-out command resolves with timedOut and the runner stays usable', async () => {
  const runner = new CommandRunner(1, 2);
  const timedOut = await runner.run(node, sleepScript(2_000), { timeoutMs: 50 });
  assert.equal(timedOut.timedOut, true);
  assert.notEqual(timedOut.code, 0);
  assert.equal(runner.statsSnapshot().timedOut, 1);
  const next = await runner.run(node, sleepScript(10));
  assert.equal(next.code, 0);
});

test('a missing command is distinguishable from a command with no matches', async () => {
  const runner = new CommandRunner(1, 2);
  const missing = await runner.run('hermit-command-that-does-not-exist', []);
  assert.equal(missing.timedOut, false);
  assert.equal(missing.stdout, '');
  assert.notEqual(missing.code, 0);
  assert.notEqual(missing.code, 1);
});
