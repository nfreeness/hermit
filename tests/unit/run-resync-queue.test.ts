import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RunResyncQueue,
  helloRunResyncTargets,
  snapshotRunResyncTargets,
  type RunResyncQueueOptions,
} from '../../web/src/state/runResyncQueue.ts';

function fakeSchedule() {
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean; fired: boolean }> = [];
  const schedule = (fn: () => void, ms: number) => {
    const timer = { ms, fn, cancelled: false, fired: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  const fireNext = () => {
    const timer = timers.find((candidate) => !candidate.cancelled && !candidate.fired);
    assert.ok(timer, 'expected a pending timer');
    timer.fired = true;
    timer.fn();
  };
  return { timers, schedule, fireNext };
}

function recorder(failFor: (runId: string) => boolean = () => false) {
  const started: string[] = [];
  return {
    started,
    host: {
      start: (runId: string) => {
        started.push(runId);
        return !failFor(runId);
      },
    },
  };
}

function optionsWith(schedule: ReturnType<typeof fakeSchedule>['schedule']): RunResyncQueueOptions {
  return { maxConcurrent: 2, maxBusyRetries: 2, busyRetryMs: 250, schedule };
}

test('queue caps concurrency, dedupes, prioritizes and pumps on done', () => {
  const { host, started } = recorder();
  const timers = fakeSchedule();
  const queue = new RunResyncQueue(host, optionsWith(timers.schedule));
  queue.request('a');
  queue.request('b');
  queue.request('a');
  queue.request('b');
  queue.request('c');
  queue.request('d');
  assert.deepEqual(started, ['a', 'b']);

  // A priority request moves an already queued run to the front.
  queue.request('d', { priority: true });
  queue.done('a');
  assert.deepEqual(started, ['a', 'b', 'd']);
  queue.done('b');
  assert.deepEqual(started, ['a', 'b', 'd', 'c']);

  // A new priority request jumps ahead of queued work while slots are full.
  queue.request('e');
  queue.request('f', { priority: true });
  assert.deepEqual(started, ['a', 'b', 'd', 'c']);
  queue.done('d');
  assert.deepEqual(started, ['a', 'b', 'd', 'c', 'f']);
  queue.done('c');
  assert.deepEqual(started, ['a', 'b', 'd', 'c', 'f', 'e']);
});

test('a failed send releases the slot and starts the next queued run', () => {
  const { host, started } = recorder((runId) => runId === 'fail');
  const timers = fakeSchedule();
  const queue = new RunResyncQueue(host, optionsWith(timers.schedule));
  queue.request('a');
  queue.request('b');
  queue.request('c');
  queue.request('fail');
  queue.request('d');
  assert.deepEqual(started, ['a', 'b']);
  queue.done('a');
  assert.deepEqual(started, ['a', 'b', 'c']);
  queue.done('b');
  assert.deepEqual(started, ['a', 'b', 'c', 'fail', 'd']);
});

test('resync_busy preserves priority across the retry timer', () => {
  const { host, started } = recorder();
  const timers = fakeSchedule();
  const queue = new RunResyncQueue(host, optionsWith(timers.schedule));
  queue.request('a', { priority: true });
  queue.request('b');
  queue.request('c');
  queue.busy('a');
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.deepEqual(
    timers.timers.map((timer) => timer.ms),
    [250],
  );
  // Retry waits for the timer; once it fires it goes ahead of a
  // non-priority run queued while the slots are full.
  timers.fireNext();
  assert.deepEqual(started, ['a', 'b', 'c']);
  queue.request('d');
  queue.done('b');
  assert.deepEqual(started, ['a', 'b', 'c', 'a']);
  queue.done('c');
  assert.deepEqual(started, ['a', 'b', 'c', 'a', 'd']);
});

test('resync_busy retries back off and stop after the retry budget', () => {
  const { host, started } = recorder();
  const timers = fakeSchedule();
  const queue = new RunResyncQueue(host, optionsWith(timers.schedule));
  queue.request('r');
  assert.deepEqual(started, ['r']);

  queue.busy('r');
  assert.deepEqual(
    timers.timers.map((timer) => timer.ms),
    [250],
  );
  timers.fireNext();
  assert.deepEqual(started, ['r', 'r']);

  queue.busy('r');
  assert.deepEqual(
    timers.timers.map((timer) => timer.ms),
    [250, 500],
  );
  timers.fireNext();
  assert.deepEqual(started, ['r', 'r', 'r']);

  // Third busy is past the retry budget: the run is dropped, no new timer.
  queue.busy('r');
  assert.equal(timers.timers.length, 2);
  assert.deepEqual(started, ['r', 'r', 'r']);
});

test('a priority request upgrades a queued run waiting for a busy retry', () => {
  const { host, started } = recorder();
  const timers = fakeSchedule();
  const queue = new RunResyncQueue(host, optionsWith(timers.schedule));
  queue.request('low');
  queue.request('other');
  queue.request('waiting');
  queue.busy('low');
  queue.request('low', { priority: true });
  assert.deepEqual(started, ['low', 'other', 'waiting']);
  timers.fireNext();
  // Both active slots are held; the upgraded retry must be ahead of any
  // non-priority pending run.
  queue.request('later');
  queue.done('other');
  assert.deepEqual(started, ['low', 'other', 'waiting', 'low']);
  // The retry was not duplicated by the priority request.
  assert.equal(started.filter((runId) => runId === 'low').length, 2);
});

test('clear cancels retries, active and queued work without pumping', () => {
  const { host, started } = recorder();
  const timers = fakeSchedule();
  const queue = new RunResyncQueue(host, optionsWith(timers.schedule));
  queue.request('a');
  queue.request('b');
  queue.request('c');
  queue.busy('a');
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.equal(timers.timers.length, 1);

  queue.clear();
  assert.equal(timers.timers[0]!.cancelled, true);
  // A stale done after clear must not start the old queued work.
  queue.done('b');
  queue.done('c');
  assert.deepEqual(started, ['a', 'b', 'c']);

  // A fresh request on the cleared queue starts immediately with full slots.
  queue.request('new');
  assert.deepEqual(started, ['a', 'b', 'c', 'new']);
});

test('hello targets only viewed-session and local non-idle runs, session null guards drafts', () => {
  const runs = [
    { runId: 'other-draft', sessionId: null, status: 'running' as const },
    { runId: 'my-draft', sessionId: null, status: 'requires_action' as const },
    { runId: 'idle-draft', sessionId: null, status: 'idle' as const },
    { runId: 'viewed', sessionId: 'session-1', status: 'running' as const },
    { runId: 'other-session', sessionId: 'session-2', status: 'running' as const },
  ];
  assert.deepEqual(
    helloRunResyncTargets(runs, null, (runId) => runId === 'my-draft'),
    [{ runId: 'my-draft', priority: false }],
  );
  // Priority targets come first even when the local run appears earlier in
  // the snapshot list, so the viewed run claims a slot before background work.
  assert.deepEqual(
    helloRunResyncTargets(runs, 'session-1', (runId) => runId === 'my-draft'),
    [
      { runId: 'viewed', priority: true },
      { runId: 'my-draft', priority: false },
    ],
  );
  assert.deepEqual(
    snapshotRunResyncTargets([
      { runId: 'a', sessionId: 's', status: 'running' },
      { runId: 'b', sessionId: 's', status: 'idle' },
      { runId: 'c', sessionId: null, status: 'requires_action' },
    ]),
    [
      { runId: 'a', priority: true },
      { runId: 'c', priority: true },
    ],
  );
});

test('hello targets start viewed-session runs before local runs under the concurrency cap', () => {
  const started: string[] = [];
  const queue = new RunResyncQueue(
    {
      start: (runId) => {
        started.push(runId);
        return true;
      },
    },
    { maxConcurrent: 2 },
  );
  const targets = helloRunResyncTargets(
    [
      { runId: 'local-1', sessionId: null, status: 'running' },
      { runId: 'local-2', sessionId: null, status: 'running' },
      { runId: 'viewed', sessionId: 's', status: 'running' },
    ],
    's',
    (runId) => runId.startsWith('local-'),
  );
  for (const target of targets) queue.request(target.runId, { priority: target.priority });
  assert.deepEqual(started, ['viewed', 'local-1']);
  queue.done('local-1');
  assert.deepEqual(started, ['viewed', 'local-1', 'local-2']);
  queue.clear();
});
