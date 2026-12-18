import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, ServerMsg } from '@hermit/protocol';
import { RunLiveAccumulator } from './run-transition.js';

function accumulator(): RunLiveAccumulator {
  return new RunLiveAccumulator({
    runId: 'r1',
    sessionId: 's1',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
}

function applyEvents(acc: RunLiveAccumulator): void {
  const events: ServerMsg[] = [
    {
      type: 'user_item',
      runId: 'r1',
      item: { kind: 'user', id: 'u1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
    },
    { type: 'assistant_started', runId: 'r1', itemId: 'a1', timestamp: '2026-01-01T00:00:01.000Z', turnId: 't1' },
    {
      type: 'block_started',
      runId: 'r1',
      itemId: 'a1',
      blockId: 'a1:0',
      block: { kind: 'text', text: '' },
    },
    { type: 'block_delta', runId: 'r1', itemId: 'a1', blockId: 'a1:0', channel: 'text', text: 'hi ' },
    { type: 'block_delta', runId: 'r1', itemId: 'a1', blockId: 'a1:0', channel: 'text', text: 'there' },
    {
      type: 'block_started',
      runId: 'r1',
      itemId: 'a1',
      blockId: 'a1:1',
      block: { kind: 'tool', id: 'a1:1', name: 'Read', input: {}, running: true },
    },
    { type: 'tool_input', runId: 'r1', itemId: 'a1', blockId: 'a1:1', input: { path: '/tmp/a' } },
    { type: 'tool_result', runId: 'r1', itemId: 'a1', blockId: 'a1:1', result: 'ok', isError: false },
    {
      type: 'notice',
      runId: 'r1',
      item: { kind: 'notice', id: 'n1', timestamp: '2026-01-01T00:00:02.000Z', text: 'note', level: 'info' },
    },
  ];
  for (const event of events) acc.apply(event);
}

test('live accumulator applies run events incrementally and materializes the complete item state', () => {
  const acc = accumulator();
  applyEvents(acc);
  const items = acc.snapshotItems();
  assert.equal(items.length, 3);
  const assistant = items[1];
  assert.equal(assistant?.kind, 'assistant');
  if (assistant?.kind !== 'assistant') return;
  assert.equal(assistant.blocks.length, 2);
  assert.equal(assistant.blocks[0]?.kind, 'text');
  assert.equal(assistant.blocks[0]?.text, 'hi there');
  const tool = assistant.blocks[1];
  assert.equal(tool?.kind, 'tool');
  if (tool?.kind !== 'tool') return;
  assert.deepEqual(tool.input, { path: '/tmp/a' });
  assert.equal(tool.result, 'ok');
  assert.equal(tool.running, false);

  // Delta update copies only the affected item, not earlier items.
  const before = acc.snapshotItems();
  acc.apply({
    type: 'block_delta',
    runId: 'r1',
    itemId: 'a1',
    blockId: 'a1:0',
    channel: 'text',
    text: '!',
  } as unknown as ServerMsg);
  const after = acc.snapshotItems();
  assert.equal(after[0], before[0]);
  assert.notEqual(after[1], before[1]);
  assert.equal(acc.lastSeq, 10);
});

test('liveGap reports unpersisted live items, clears when aligned, and tracks transcript version', () => {
  const acc = accumulator();
  applyEvents(acc);
  const missingAssistant = acc.liveGap({
    transcriptVersion: 'v1',
    itemIds: new Set(['u1', 'n1']),
  });
  assert.equal(missingAssistant.liveGap, true);
  assert.equal(missingAssistant.liveItems, 1);
  assert.deepEqual(missingAssistant.missingItemIds, ['a1']);
  assert.equal(missingAssistant.transcriptVersion, 'v1');
  assert.equal(missingAssistant.flushWatermark, 0);

  acc.markFlushed(acc.lastSeq, 'v2');
  const allPersisted = acc.liveGap({
    transcriptVersion: 'v2',
    itemIds: new Set(['u1', 'a1', 'n1']),
  });
  assert.equal(allPersisted.liveGap, false);
  assert.equal(allPersisted.liveItems, 0);
  assert.equal(allPersisted.persistedLiveItems, 3);
  assert.equal(allPersisted.flushWatermark, acc.lastSeq);
  assert.equal(acc.snapshot().transcriptVersion, 'v2');

  // Empty/external writer materialization has no live gap.
  const empty = accumulator();
  const noGap = empty.liveGap({ transcriptVersion: null, itemIds: new Set() });
  assert.equal(noGap.liveGap, false);
  assert.equal(noGap.liveItems, 0);
});

test('clear releases live items and resets watermarks', () => {
  const acc = accumulator();
  applyEvents(acc);
  acc.markFlushed(5, 'v1');
  assert.ok(acc.weightBytes > 0);
  acc.clear();
  assert.equal(acc.itemCount, 0);
  assert.equal(acc.weightBytes, 0);
  assert.equal(acc.lastSeq, 0);
  assert.equal(acc.snapshot().flushWatermark, 0);
  assert.equal(acc.liveGap({ transcriptVersion: 'v1', itemIds: new Set() }).liveGap, false);
});

function expectedWeight(items: Item[]): number {
  let total = 0;
  for (const item of items) {
    if (item.kind === 'assistant') {
      total += 128 + item.blocks.length * 64;
      for (const block of item.blocks) {
        if (block.kind === 'text' || block.kind === 'thinking') total += block.text.length * 2;
        else total += JSON.stringify(block).length * 2;
      }
    } else if (item.kind === 'user') total += 128 + item.text.length * 2;
    else total += 160;
  }
  return total;
}

test('incremental weight matches full recomputation across item and block updates', () => {
  const acc = accumulator();
  applyEvents(acc);
  assert.equal(acc.weightBytes, expectedWeight(acc.snapshotItems()));
  const extra: ServerMsg[] = [
    { type: 'block_delta', runId: 'r1', itemId: 'a1', blockId: 'a1:0', channel: 'text', text: ' more' },
    { type: 'tool_input', runId: 'r1', itemId: 'a1', blockId: 'a1:1', input: { path: '/tmp/a', nested: { x: 1 } } },
    { type: 'tool_result', runId: 'r1', itemId: 'a1', blockId: 'a1:1', result: 'a longer result', isError: false },
    { type: 'assistant_started', runId: 'r1', itemId: 'a2', timestamp: '2026-01-01T00:00:03.000Z', turnId: 't1' },
    { type: 'block_started', runId: 'r1', itemId: 'a2', blockId: 'a2:2', block: { kind: 'text', text: '' } },
    { type: 'block_delta', runId: 'r1', itemId: 'a2', blockId: 'a2:2', channel: 'text', text: 'tail' },
  ];
  for (const message of extra) {
    acc.apply(message);
    assert.equal(acc.weightBytes, expectedWeight(acc.snapshotItems()));
  }
  acc.clear();
  assert.equal(acc.weightBytes, 0);
});

test('a delta costs the same with 20 or 10k historical items (O(delta), not O(N))', () => {
  function withItems(count: number): RunLiveAccumulator {
    const acc = accumulator();
    acc.apply({
      type: 'assistant_started',
      runId: 'r1',
      itemId: 'a-main',
      timestamp: '2026-01-01T00:00:01.000Z',
      turnId: 't1',
    });
    acc.apply({
      type: 'block_started',
      runId: 'r1',
      itemId: 'a-main',
      blockId: 'a-main:0',
      block: { kind: 'text', text: '' },
    });
    for (let i = 0; i < count; i += 1) {
      acc.apply({
        type: 'user_item',
        runId: 'r1',
        item: {
          kind: 'user',
          id: `u-${i}`,
          turnId: 't1',
          text: `message ${i} ${'y'.repeat(40)}`,
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      });
    }
    return acc;
  }
  function measure(acc: RunLiveAccumulator): number {
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 300; i += 1) {
        acc.apply({
          type: 'block_delta',
          runId: 'r1',
          itemId: 'a-main',
          blockId: 'a-main:0',
          channel: 'text',
          text: 'w',
        });
      }
      const started = performance.now();
      for (let i = 0; i < 3000; i += 1) {
        acc.apply({
          type: 'block_delta',
          runId: 'r1',
          itemId: 'a-main',
          blockId: 'a-main:0',
          channel: 'text',
          text: 'd',
        });
      }
      best = Math.min(best, performance.now() - started);
    }
    return best;
  }
  const small = withItems(20);
  const large = withItems(10_000);
  const smallMs = measure(small);
  const largeMs = measure(large);
  assert.equal(small.weightBytes, expectedWeight(small.snapshotItems()));
  assert.equal(large.weightBytes, expectedWeight(large.snapshotItems()));
  assert.ok(largeMs < smallMs * 4 + 20, `10k-item delta ${largeMs.toFixed(2)}ms vs 20-item ${smallMs.toFixed(2)}ms`);
});
