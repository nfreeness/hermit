import assert from 'node:assert/strict';
import test from 'node:test';
import type { FrameChunkMsg, ServerMsg } from '@hermit/protocol';
import {
  FRAME_CHUNK_ENVELOPE_BYTES,
  MAX_FRAME_PAYLOAD_CHARS,
  applyFrameChunkFrame,
  emptyFrameChunkAssembly,
} from '@hermit/protocol';
import {
  DEFAULT_WS_OUTBOUND_LIMITS,
  FragmentBufferBudget,
  MAX_BUFFERED_FRAGMENTED_FRAMES,
  MAX_WAITING_FRAGMENTED_BYTES,
  WsOutboundQueue,
  chunkBudgetFor,
  frameChunkMaxChars,
  isFragmentableFrame,
  type WsOutboundSink,
  type WsOutboundStats,
} from './outbound.js';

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

const SMALL_LIMITS = {
  highWaterBytes: 4096,
  lowWaterBytes: 2048,
  hardLimitBytes: 64 * 1024,
  maxFrames: 100,
};

function drainChunks(
  sent: string[],
  release: (error?: Error) => void,
  onBeforeRelease?: (frame: FrameChunkMsg, wire: string) => void,
): FrameChunkMsg[] {
  const frames: FrameChunkMsg[] = [];
  while (sent.length > 0) {
    const wire = sent.shift()!;
    const parsed = JSON.parse(wire) as FrameChunkMsg;
    assert.equal(parsed.type, 'frame_chunk');
    onBeforeRelease?.(parsed, wire);
    frames.push(parsed);
    release();
  }
  return frames;
}

function reassembleChunks(frames: FrameChunkMsg[]): string {
  let state = emptyFrameChunkAssembly();
  let payload: string | undefined;
  for (const frame of frames) {
    const result = applyFrameChunkFrame(state, frame);
    assert.equal(result.ok, true, result.ok ? '' : result.code);
    state = result.state;
    if (result.payload !== undefined) payload = result.payload;
  }
  assert.ok(payload !== undefined);
  return payload;
}

test('capable clients receive an oversized frame as bounded ordered chunks, then the next entry', () => {
  const { sink, sent, release } = controlledSink();
  const budget = new FragmentBufferBudget();
  const queue = new WsOutboundQueue(sink, SMALL_LIMITS, { canFragment: () => true, budget });
  const text = 'x'.repeat(100 * 1024);
  const message = notice('r1', 'big', text);
  const payload = JSON.stringify(message);
  assert.ok(Buffer.byteLength(payload) > SMALL_LIMITS.hardLimitBytes);
  const chunkBudget = chunkBudgetFor(SMALL_LIMITS)!;
  let sentCallbacks = 0;
  const acks: string[] = [];
  queue.enqueue(message, payload, () => {
    sentCallbacks += 1;
    acks.push('big');
  });
  queue.enqueue(notice('r1', 'after'), JSON.stringify(notice('r1', 'after')), () => acks.push('after'));

  const frames: FrameChunkMsg[] = [];
  let expectedCount: number | undefined;
  while (expectedCount === undefined || frames.length < expectedCount) {
    const wire = sent.shift()!;
    assert.ok(Buffer.byteLength(wire) <= chunkBudget, `chunk wire was ${Buffer.byteLength(wire)} bytes`);
    assert.ok(Buffer.byteLength(wire) < SMALL_LIMITS.hardLimitBytes);
    const frame = JSON.parse(wire) as FrameChunkMsg;
    assert.equal(frame.type, 'frame_chunk');
    expectedCount = frame.count;
    assert.equal(frame.index, frames.length);
    assert.equal(frame.id, frames[0]?.id ?? frame.id);
    frames.push(frame);
    assert.equal(sentCallbacks, 0, 'onSent waits for the whole logical frame');
    release();
  }
  assert.equal(sentCallbacks, 1);
  assert.equal(acks[0], 'big');
  const assembled = reassembleChunks(frames);
  assert.equal(assembled, payload);
  assert.deepEqual(JSON.parse(assembled), message);
  assert.equal(sent.length, 1, 'the next entry starts only after every chunk callback');
  const after = JSON.parse(sent.shift()!) as ServerMsg;
  assert.equal(after.type, 'notice');
  release();
  assert.equal(acks[1], 'after');
  assert.equal(queue.stats().queuedFrames, 0);
  assert.equal(queue.stats().queuedBytes, 0);
  assert.deepEqual(budget.stats(), { entries: 0, waitingBytes: 0 });
});

test('worst-case JSON escaping still keeps every chunk under the budget', () => {
  const { sink, sent, release } = controlledSink();
  const queue = new WsOutboundQueue(sink, SMALL_LIMITS, { canFragment: () => true });
  const text = '\u0000\ud800'.repeat(12_000);
  const message = notice('r1', 'escaped', text);
  const payload = JSON.stringify(message);
  assert.ok(Buffer.byteLength(payload) > SMALL_LIMITS.hardLimitBytes);
  const chunkBudget = chunkBudgetFor(SMALL_LIMITS)!;
  queue.enqueue(message, payload);
  const frames: FrameChunkMsg[] = [];
  let maxWire = 0;
  while (sent.length > 0) {
    const wire = sent.shift()!;
    maxWire = Math.max(maxWire, Buffer.byteLength(wire));
    assert.ok(Buffer.byteLength(wire) <= chunkBudget, `chunk wire was ${Buffer.byteLength(wire)} bytes`);
    frames.push(JSON.parse(wire) as FrameChunkMsg);
    release();
  }
  assert.ok(frames.length > 1);
  assert.ok(maxWire <= chunkBudget);
  assert.equal(reassembleChunks(frames), payload);
});

test('legacy and too-small-limit connections keep the existing single-frame hard close', () => {
  const legacy = controlledSink();
  const queue = new WsOutboundQueue(legacy.sink, SMALL_LIMITS);
  const message = notice('r1', 'big', 'x'.repeat(80 * 1024));
  queue.enqueue(message, JSON.stringify(message));
  assert.deepEqual(legacy.closes, ['bytes']);
  assert.equal(queue.isClosed, true);

  const tinyLimits = { ...SMALL_LIMITS, hardLimitBytes: 4096 };
  assert.equal(chunkBudgetFor(tinyLimits), null);
  assert.equal(isFragmentableFrame(tinyLimits, 10_000, true), false);
  const tiny = controlledSink();
  const tinyQueue = new WsOutboundQueue(tiny.sink, tinyLimits, { canFragment: () => true });
  tinyQueue.enqueue(message, JSON.stringify(message));
  assert.deepEqual(tiny.closes, ['bytes']);
});

test('fragmentation has no fixed logical frame cap and count stays a safe integer', () => {
  const budget = chunkBudgetFor(DEFAULT_WS_OUTBOUND_LIMITS)!;
  assert.equal(budget, 256 * 1024);
  const maxChars = frameChunkMaxChars(budget);
  assert.equal(maxChars * 6 + FRAME_CHUNK_ENVELOPE_BYTES <= budget, true);
  const maxCount = Math.ceil(MAX_FRAME_PAYLOAD_CHARS / maxChars);
  assert.equal(Number.isSafeInteger(maxCount), true);
  const envelope = Buffer.byteLength(
    JSON.stringify({ type: 'frame_chunk', id: 'f123456', index: maxCount - 1, count: maxCount, data: '' }),
  );
  assert.ok(envelope <= FRAME_CHUNK_ENVELOPE_BYTES);
  assert.equal(isFragmentableFrame(DEFAULT_WS_OUTBOUND_LIMITS, 100 * 1024 * 1024, true), true);
  assert.equal(isFragmentableFrame(DEFAULT_WS_OUTBOUND_LIMITS, MAX_FRAME_PAYLOAD_CHARS * 6, true), true);
  assert.equal(isFragmentableFrame(DEFAULT_WS_OUTBOUND_LIMITS, 1024, true), false);
  assert.equal(isFragmentableFrame(DEFAULT_WS_OUTBOUND_LIMITS, 100 * 1024 * 1024, false), false);
});

test('the shared fragment budget allows one arbitrary frame and bounds waiting frames', () => {
  assert.equal(MAX_BUFFERED_FRAGMENTED_FRAMES, 2);
  assert.equal(MAX_WAITING_FRAGMENTED_BYTES, 64 * 1024 * 1024);
  const budget = new FragmentBufferBudget();
  const first = budget.admit(MAX_WAITING_FRAGMENTED_BYTES + 1);
  assert.ok(first, 'entries=0 allows one arbitrary-size frame');
  assert.equal(budget.admit(1) !== null, false, 'a waiting frame above the cap beside an active one is refused');
  first!.markStarted();
  assert.deepEqual(budget.stats(), { entries: 1, waitingBytes: 0 });
  const second = budget.admit(MAX_WAITING_FRAGMENTED_BYTES);
  assert.ok(second);
  assert.deepEqual(budget.stats(), { entries: 2, waitingBytes: MAX_WAITING_FRAGMENTED_BYTES });
  assert.equal(budget.admit(0), null, 'entry cap is two');
  second!.release();
  assert.deepEqual(budget.stats(), { entries: 1, waitingBytes: 0 });
  first!.release();
  first!.release();
  second!.markStarted();
  assert.deepEqual(budget.stats(), { entries: 0, waitingBytes: 0 });

  const small = new FragmentBufferBudget(2, 100);
  const active = small.admit(10)!;
  active.markStarted();
  assert.ok(small.admit(100));
  assert.equal(small.admit(1), null);
});

test('budget admission refuses a second large frame immediately and releases on close and send error', () => {
  const limits = SMALL_LIMITS;
  const reject = controlledSink();
  const rejectBudget = new FragmentBufferBudget(2, 120 * 1024);
  const rejecting = new WsOutboundQueue(reject.sink, limits, { canFragment: () => true, budget: rejectBudget });
  const firstMessage = notice('r1', 'first', 'a'.repeat(100 * 1024));
  const secondMessage = notice('r1', 'second', 'b'.repeat(100 * 1024));
  const thirdMessage = notice('r1', 'third', 'c'.repeat(100 * 1024));
  rejecting.enqueue(firstMessage, JSON.stringify(firstMessage));
  // The first chunk is in flight; its bytes no longer count as waiting.
  assert.deepEqual(rejectBudget.stats(), { entries: 1, waitingBytes: 0 });
  rejecting.enqueue(secondMessage, JSON.stringify(secondMessage));
  assert.deepEqual(rejectBudget.stats(), {
    entries: 2,
    waitingBytes: Buffer.byteLength(JSON.stringify(secondMessage)),
  });
  rejecting.enqueue(thirdMessage, JSON.stringify(thirdMessage));
  assert.deepEqual(reject.closes, ['bytes']);
  assert.equal(rejecting.isClosed, true);
  assert.deepEqual(rejectBudget.stats(), { entries: 0, waitingBytes: 0 });

  const closing = controlledSink();
  const closingBudget = new FragmentBufferBudget();
  const closingQueue = new WsOutboundQueue(closing.sink, limits, {
    canFragment: () => true,
    budget: closingBudget,
  });
  closingQueue.enqueue(firstMessage, JSON.stringify(firstMessage));
  closingQueue.enqueue(secondMessage, JSON.stringify(secondMessage));
  assert.equal(closingBudget.stats().entries, 2);
  closingQueue.close();
  assert.deepEqual(closingBudget.stats(), { entries: 0, waitingBytes: 0 });
  assert.equal(closingQueue.stats().queuedFrames, 0);

  const failing = controlledSink();
  const failingBudget = new FragmentBufferBudget();
  const failingQueue = new WsOutboundQueue(failing.sink, limits, {
    canFragment: () => true,
    budget: failingBudget,
  });
  failingQueue.enqueue(firstMessage, JSON.stringify(firstMessage));
  failingQueue.enqueue(secondMessage, JSON.stringify(secondMessage));
  assert.equal(failingBudget.stats().entries, 2);
  failing.release(new Error('write failed'));
  assert.deepEqual(failing.closes, ['bytes']);
  assert.deepEqual(failingBudget.stats(), { entries: 0, waitingBytes: 0 });
  assert.equal(failingQueue.isClosed, true);

  // A fresh queue using the same budget starts clean and can send again.
  const reopened = controlledSink();
  const reopenedQueue = new WsOutboundQueue(reopened.sink, limits, {
    canFragment: () => true,
    budget: failingBudget,
  });
  reopenedQueue.enqueue(firstMessage, JSON.stringify(firstMessage));
  assert.equal(failingBudget.stats().entries, 1);
  const frames = drainChunks(reopened.sent, reopened.release);
  assert.equal(reassembleChunks(frames), JSON.stringify(firstMessage));
  assert.deepEqual(failingBudget.stats(), { entries: 0, waitingBytes: 0 });
});

test('enqueueAdmitted transfers an admission without rechecking and releases when closed', () => {
  const { sink, sent, release } = controlledSink();
  const budget = new FragmentBufferBudget(2, 100);
  const queue = new WsOutboundQueue(sink, SMALL_LIMITS, { canFragment: () => true, budget });
  const message = notice('r1', 'admitted', 'q'.repeat(100 * 1024));
  const payload = JSON.stringify(message);
  const admission = budget.admit(Buffer.byteLength(payload));
  assert.ok(admission);
  queue.enqueueAdmitted(message, payload, admission);
  assert.deepEqual(budget.stats(), { entries: 1, waitingBytes: 0 });
  const frames = drainChunks(sent, release);
  assert.equal(reassembleChunks(frames), payload);
  assert.deepEqual(budget.stats(), { entries: 0, waitingBytes: 0 });

  const orphan = budget.admit(Buffer.byteLength(payload))!;
  queue.close();
  queue.enqueueAdmitted(message, payload, orphan);
  assert.deepEqual(budget.stats(), { entries: 0, waitingBytes: 0 });
});

test('block_delta never merges into a large frame and a large delta is fragmented separately', () => {
  const { sink, sent, release } = controlledSink();
  const limits = { highWaterBytes: 0, lowWaterBytes: 0, hardLimitBytes: 64 * 1024, maxFrames: 100 };
  const queue = new WsOutboundQueue(sink, limits, { canFragment: () => true });
  const head = notice('r1', 'head');
  queue.enqueue(head, JSON.stringify(head));
  const largeDelta = delta('r1', 'a1:0', 'L'.repeat(100 * 1024));
  const largePayload = JSON.stringify(largeDelta);
  queue.enqueue(largeDelta, largePayload);
  const smallDelta = delta('r1', 'a1:0', 'after');
  queue.enqueue(smallDelta, JSON.stringify(smallDelta));

  const chunks: FrameChunkMsg[] = [];
  const trailing: ServerMsg[] = [];
  while (sent.length > 0) {
    const wire = sent.shift()!;
    const parsed = JSON.parse(wire) as ServerMsg | FrameChunkMsg;
    if (parsed.type === 'frame_chunk') {
      chunks.push(parsed as FrameChunkMsg);
    } else {
      trailing.push(parsed as ServerMsg);
    }
    release();
  }
  assert.equal(trailing.length, 2, 'head and small delta stay separate logical frames');
  assert.equal(trailing[0]!.type, 'notice');
  assert.equal(trailing[1]!.type, 'block_delta');
  assert.equal((trailing[1] as Extract<ServerMsg, { type: 'block_delta' }>).text, 'after');
  assert.equal(reassembleChunks(chunks), largePayload);
  assert.equal(queue.stats().coalescedFrames, 0);
});
