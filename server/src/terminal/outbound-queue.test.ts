import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TERMINAL_OUTBOUND_LIMITS,
  OutboundQueue,
  type OutboundHooks,
  type OutboundLimits,
  type OutboundSink,
} from './outbound-queue.js';

interface FakeSink extends OutboundSink {
  sent: string[];
  callbacks: Array<(error?: Error) => void>;
  slowClosed: number;
  open: boolean;
}

function fakeSink(): FakeSink {
  const sink: FakeSink = {
    sent: [],
    callbacks: [],
    slowClosed: 0,
    open: true,
    isOpen: () => sink.open,
    send(payload, callback) {
      sink.sent.push(payload);
      sink.callbacks.push(callback);
    },
    closeSlow() {
      sink.slowClosed += 1;
      sink.open = false;
    },
  };
  return sink;
}

function recorder(): OutboundHooks & { paused: string[]; resumed: string[]; hard: number; errors: number } {
  const record = {
    paused: [] as string[],
    resumed: [] as string[],
    hard: 0,
    errors: 0,
    onPause(key: string) {
      record.paused.push(key);
    },
    onResume(key: string) {
      record.resumed.push(key);
    },
    onHardLimit() {
      record.hard += 1;
    },
    onSendError() {
      record.errors += 1;
    },
  };
  return record;
}

const LIMITS: OutboundLimits = { highWaterBytes: 10, lowWaterBytes: 4, hardLimitBytes: 20 };

test('sends one frame at a time and waits for each callback', () => {
  const sink = fakeSink();
  const hooks = recorder();
  const queue = new OutboundQueue(sink, LIMITS, hooks);
  queue.enqueue('aa', 't1');
  queue.enqueue('bb', 't1');
  assert.deepEqual(sink.sent, ['aa']);
  assert.equal(queue.stats().queuedFrames, 2);
  assert.equal(queue.stats().queuedBytes, 4);

  sink.callbacks.shift()!();
  assert.deepEqual(sink.sent, ['aa', 'bb']);
  sink.callbacks.shift()!();
  assert.equal(queue.stats().queuedFrames, 0);
  assert.equal(queue.stats().queuedBytes, 0);
});

test('crossing high water pauses the terminal and draining to low water resumes it', () => {
  const sink = fakeSink();
  const hooks = recorder();
  const queue = new OutboundQueue(sink, LIMITS, hooks);
  queue.enqueue('0123', 't1'); // in flight, 4 bytes
  queue.enqueue('456789', 't1'); // 10 queued bytes -> pause
  assert.deepEqual(hooks.paused, ['t1']);
  assert.equal(queue.stats().pausedKeys, 1);

  sink.callbacks.shift()!(); // 6 bytes queued, above low water (4)
  assert.deepEqual(hooks.resumed, []);
  sink.callbacks.shift()!(); // 0 bytes queued -> resume
  assert.deepEqual(hooks.resumed, ['t1']);
  assert.equal(queue.stats().pausedKeys, 0);
});

test('control frames without a key do not pause any terminal', () => {
  const sink = fakeSink();
  const hooks = recorder();
  const queue = new OutboundQueue(sink, LIMITS, hooks);
  queue.enqueue('0123456789');
  queue.enqueue('0123456789');
  assert.deepEqual(hooks.paused, []);
  assert.equal(queue.stats().pausedKeys, 0);
});

test('crossing the hard limit closes the slow connection and resumes paused terminals', () => {
  const sink = fakeSink();
  const hooks = recorder();
  const queue = new OutboundQueue(sink, LIMITS, hooks);
  queue.enqueue('0123456789', 't1');
  queue.enqueue('0123456789', 't1');
  assert.equal(sink.slowClosed, 0);
  queue.enqueue('x', 't1'); // 21 bytes > hard limit 20
  assert.equal(sink.slowClosed, 1);
  assert.equal(hooks.hard, 1);
  assert.deepEqual(hooks.resumed, ['t1']);
  assert.equal(queue.stats().closed, true);
  assert.equal(queue.stats().queuedBytes, 0);
  queue.enqueue('more', 't1');
  assert.equal(sink.sent.length, 1, 'closed queue drops further frames');
});

test('a send error closes the queue and releases paused terminals', () => {
  const sink = fakeSink();
  const hooks = recorder();
  const queue = new OutboundQueue(sink, LIMITS, hooks);
  queue.enqueue('0123456789', 't1');
  queue.enqueue('ab', 't1');
  sink.callbacks.shift()!(new Error('broken pipe'));
  assert.equal(hooks.errors, 1);
  assert.equal(queue.stats().closed, true);
  assert.deepEqual(hooks.resumed, ['t1']);
});

test('close discards queued frames and resumes paused terminals; defaults are bounded', () => {
  const sink = fakeSink();
  const hooks = recorder();
  const queue = new OutboundQueue(sink, LIMITS, hooks);
  queue.enqueue('0123456789', 't1');
  queue.enqueue('0123456789', 't1');
  queue.close();
  assert.equal(queue.stats().closed, true);
  assert.equal(queue.stats().queuedFrames, 0);
  assert.deepEqual(hooks.resumed, ['t1']);
  assert.ok(DEFAULT_TERMINAL_OUTBOUND_LIMITS.lowWaterBytes < DEFAULT_TERMINAL_OUTBOUND_LIMITS.highWaterBytes);
  assert.ok(DEFAULT_TERMINAL_OUTBOUND_LIMITS.highWaterBytes < DEFAULT_TERMINAL_OUTBOUND_LIMITS.hardLimitBytes);
  assert.ok(DEFAULT_TERMINAL_OUTBOUND_LIMITS.hardLimitBytes <= 8 * 1024 * 1024);
});
