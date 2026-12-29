import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block, Item } from '@hermit/protocol';
import { mergeAssistantItem } from '../../web/src/state/runs.ts';

type AssistantItem = Extract<Item, { kind: 'assistant' }>;

function assistant(blocks: Block[], id = 'a1'): AssistantItem {
  return { kind: 'assistant', id, timestamp: null, blocks };
}

function tool(id: string, extra: Partial<Extract<Block, { kind: 'tool' }>> = {}): Block {
  return { kind: 'tool', id, name: 'Write', input: { file_path: '/tmp/a' }, ...extra };
}

test('a persisted tool result wins over a stale live running flag', () => {
  const detail = assistant([tool('t1', { result: 'ok', running: false })]);
  const live = assistant([tool('t1', { input: {}, running: true })]);
  const merged = mergeAssistantItem(detail, live, new Set());
  const block = merged.blocks[0];
  assert.equal(block?.kind, 'tool');
  if (block?.kind === 'tool') {
    assert.equal(block.result, 'ok');
    assert.equal(block.running, false);
    assert.deepEqual(block.input, { file_path: '/tmp/a' });
  }
});

test('an unmatched live tool block never joins a persisted assistant item', () => {
  const detail = assistant([tool('t1', { result: 'ok', running: false })]);
  // A ghost block from an interrupted stream: no persisted counterpart.
  const live = assistant([tool('t2', { input: {}, running: true })]);
  const merged = mergeAssistantItem(detail, live, new Set());
  assert.equal(merged.blocks.length, 1);
  assert.equal(merged.blocks[0]?.kind, 'tool');
  if (merged.blocks[0]?.kind === 'tool') assert.equal(merged.blocks[0].id, 't1');
});

test('a live running tool still shows running until its result is persisted', () => {
  const detail = assistant([tool('t1', { running: false })]);
  const live = assistant([tool('t1', { input: { file_path: '/tmp/live' }, running: true })]);
  const merged = mergeAssistantItem(detail, live, new Set());
  const block = merged.blocks[0];
  assert.equal(block?.kind, 'tool');
  if (block?.kind === 'tool') {
    assert.equal(block.running, true);
    assert.deepEqual(block.input, { file_path: '/tmp/live' });
  }
});

test('a live result settles the tool when detail had not recorded it yet', () => {
  const detail = assistant([tool('t1', { running: true })]);
  const live = assistant([tool('t1', { result: 'done', isError: false, running: false })]);
  const merged = mergeAssistantItem(detail, live, new Set());
  const block = merged.blocks[0];
  assert.equal(block?.kind, 'tool');
  if (block?.kind === 'tool') {
    assert.equal(block.result, 'done');
    assert.equal(block.running, false);
  }
});
