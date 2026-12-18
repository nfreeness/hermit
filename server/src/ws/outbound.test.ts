import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerMsg } from '@hermit/protocol';
import { WsOutboundQueue, type WsOutboundSink, type WsOutboundStats } from './outbound.js';

function controlledSink() {
  const sent: string[] = [];
  const pending: Array<(error?: Error) => void> = [];
  let open = true;
  const closes: Array<'bytes' | 'frames'> = [];
  const sink: WsOutboundSink = {
    isOpen: () => open,
    send: (payload, callback) => {
      sent.push(payload);
      pending.push(callback);
    },
    closeSlow: (reason) => {
      open = false;
      closes.push(reason);
    },
  };
  return {
    sink,
    sent,
    closes,
    release: (error?: Error) => {
      const callback = pending.shift();
      assert.ok(callback, 'expected an in-flight send');
      callback(error);
    },
    closeOpen: () => {
      open = false;
    },
  };
}

function delta(runId: string, blockId: string, text: string): ServerMsg {
  return {
    type: 'block_delta',
    runId,
    itemId: blockId.slice(0, blockId.lastIndexOf(':')),
    blockId,
    channel: 'text',
    text,
  };
}

function notice(runId: string, id: string, text = 'note'): ServerMsg {
  return {
    type: 'notice',
    runId,
    item: { kind: 'notice', id, timestamp: '2026-01-01T00:00:00.000Z', text, level: 'info' },
  };
}

test('sends one frame at a time and keeps queued bytes/frames bounded', () => {
  const { sink, sent, release } = controlledSink();
  const queue = new WsOutboundQueue(sink, {
    highWaterBytes: 1000,
    lowWaterBytes: 500,
    hardLimitBytes: 10_000,
    maxFrames: 100,
  });
  queue.enqueue(delta('r1', 'a1:0', 'one'), JSON.stringify(delta('r1', 'a1:0', 'one')));
  assert.equal(sent.length, 1);
  queue.enqueue(notice('r1', 'n1'), JSON.stringify(notice('r1', 'n1')));
  queue.enqueue(notice('r1', 'n2'), JSON.stringify(notice('r1', 'n2')));
  assert.equal(sent.length, 1, 'second frame waits for the first callback');
  const stats = queue.stats();
  assert.equal(stats.queuedFrames, 3);
  assert.ok(stats.queuedBytes > 0);
  release();
  assert.equal(sent.length, 2);
  release();
  assert.equal(sent.length, 3);
  release();
  assert.equal(queue.stats().queuedFrames, 0);
  assert.equal(queue.stats().queuedBytes, 0);
});

test('coalesces consecutive deltas of the same block above the high-water mark without reordering', () => {
  const { sink, sent, release } = controlledSink();
  const queue = new WsOutboundQueue(sink, {
    highWaterBytes: 10,
    lowWaterBytes: 5,
    hardLimitBytes: 10_000,
    maxFrames: 100,
  });
  const push = (message: ServerMsg) => queue.enqueue(message, JSON.stringify(message));
  push(delta('r1', 'a1:0', 'a'));
  // The first frame is in flight; the next two coalesce in the queue.
  push(delta('r1', 'a1:0', 'b'));
  push(delta('r1', 'a1:0', 'c'));
  // A different block is a separate run.
  push(delta('r1', 'a2:0', 'X'));
  push(delta('r1', 'a1:0', 'd'));
  // A structural frame breaks the run.
  push(notice('r1', 'n1'));
  push(delta('r1', 'a1:0', 'e'));
  const stats: WsOutboundStats = queue.stats();
  assert.equal(stats.coalescedFrames, 1);
  assert.ok(stats.queuedFrames < 7);
  const frames: ServerMsg[] = [];
  for (;;) {
    if (sent.length === 0) break;
    const next = sent.shift()!;
    frames.push(JSON.parse(next) as ServerMsg);
    release();
  }
  assert.deepEqual(
    frames.map((frame) => (frame.type === 'block_delta' ? frame.text : frame.type)),
    ['a', 'bc', 'X', 'd', 'notice', 'e'],
  );
});

test('hard byte limit closes the slow connection and reports bytes', () => {
  const { sink, sent, closes } = controlledSink();
  const queue = new WsOutboundQueue(sink, {
    highWaterBytes: 20,
    lowWaterBytes: 10,
    hardLimitBytes: 400,
    maxFrames: 100,
  });
  const payload = JSON.stringify(notice('r1', 'n1', 'x'.repeat(80)));
  queue.enqueue(notice('r1', 'n1', 'x'.repeat(80)), payload);
  queue.enqueue(notice('r1', 'n2', 'y'.repeat(80)), JSON.stringify(notice('r1', 'n2', 'y'.repeat(80))));
  queue.enqueue(notice('r1', 'n3', 'z'.repeat(80)), JSON.stringify(notice('r1', 'n3', 'z'.repeat(80))));
  assert.deepEqual(closes, ['bytes']);
  assert.equal(queue.isClosed, true);
  assert.equal(queue.stats().queuedBytes, 0);
  assert.equal(sent.length, 1);
});

test('hard frame limit closes the slow connection and reports frames', () => {
  const { sink, closes } = controlledSink();
  const queue = new WsOutboundQueue(sink, {
    highWaterBytes: 1000,
    lowWaterBytes: 500,
    hardLimitBytes: 100_000,
    maxFrames: 3,
  });
  for (let i = 0; i < 4; i += 1) {
    const message = notice('r1', `n${i}`);
    queue.enqueue(message, JSON.stringify(message));
  }
  assert.deepEqual(closes, ['frames']);
  assert.equal(queue.isClosed, true);
});

test('a socket send error closes the queue and the onSent hook only fires after the frame leaves', () => {
  const { sink, sent, release, closes } = controlledSink();
  const queue = new WsOutboundQueue(sink, {
    highWaterBytes: 1000,
    lowWaterBytes: 500,
    hardLimitBytes: 10_000,
    maxFrames: 100,
  });
  const acked: string[] = [];
  const message = notice('r1', 'n1');
  queue.enqueue(message, JSON.stringify(message), () => acked.push('n1'));
  queue.enqueue(notice('r1', 'n2'), JSON.stringify(notice('r1', 'n2')), () => acked.push('n2'));
  assert.deepEqual(acked, []);
  release();
  assert.deepEqual(acked, ['n1']);
  assert.equal(sent.length, 2);
  release(new Error('write failed'));
  assert.deepEqual(closes, ['bytes']);
  assert.equal(queue.isClosed, true);
  assert.deepEqual(acked, ['n1']);
});

test('close discards queued frames and ignores later sends', () => {
  const { sink, sent } = controlledSink();
  const queue = new WsOutboundQueue(sink, {
    highWaterBytes: 1000,
    lowWaterBytes: 500,
    hardLimitBytes: 10_000,
    maxFrames: 100,
  });
  queue.enqueue(notice('r1', 'n1'), JSON.stringify(notice('r1', 'n1')));
  queue.enqueue(notice('r1', 'n2'), JSON.stringify(notice('r1', 'n2')));
  queue.close();
  assert.equal(queue.stats().queuedFrames, 0);
  queue.enqueue(notice('r1', 'n3'), JSON.stringify(notice('r1', 'n3')));
  assert.equal(sent.length, 1);
});
