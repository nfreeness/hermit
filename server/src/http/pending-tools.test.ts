import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block, Item } from '@hermit/protocol';
import { markPendingToolsRunning } from './pending-tools.js';

function assistant(id: string, turnId: string, blocks: Block[]): Item {
  return { kind: 'assistant', id, timestamp: null, blocks, turnId };
}

function tool(id: string, extra: Partial<Extract<Block, { kind: 'tool' }>> = {}) {
  return { kind: 'tool' as const, id, name: 'Read', input: {}, running: false, ...extra };
}

test('a tool with no result in the open turn is running', () => {
  const items: Item[] = [
    { kind: 'user', id: 'u1', text: 'go', timestamp: null, turnId: 't1' },
    assistant('a1', 't1', [tool('x1')]),
  ];
  const next = markPendingToolsRunning(items);
  const block = (next[1] as Extract<Item, { kind: 'assistant' }>).blocks[0];
  assert.equal(block?.kind === 'tool' && block.running, true);
});

test('a resolved tool stays resolved even when its result is empty', () => {
  const items: Item[] = [assistant('a1', 't1', [tool('x1', { result: '' })])];
  const next = markPendingToolsRunning(items);
  assert.equal(next, items);
});

test('only the open turn is touched', () => {
  const items: Item[] = [
    assistant('a1', 't1', [tool('x1')]),
    { kind: 'user', id: 'u2', text: 'again', timestamp: null, turnId: 't2' },
    assistant('a2', 't2', [tool('x2')]),
  ];
  const next = markPendingToolsRunning(items);
  const first = (next[0] as Extract<Item, { kind: 'assistant' }>).blocks[0];
  const last = (next[2] as Extract<Item, { kind: 'assistant' }>).blocks[0];
  assert.equal(first?.kind === 'tool' && first.running, false);
  assert.equal(last?.kind === 'tool' && last.running, true);
});

test('an already resolved turn is returned untouched', () => {
  const items: Item[] = [
    { kind: 'user', id: 'u1', text: 'go', timestamp: null, turnId: 't1' },
    assistant('a1', 't1', [tool('x1', { result: 'ok' })]),
  ];
  assert.equal(markPendingToolsRunning(items), items);
});

test('items without a turn are left alone', () => {
  const items: Item[] = [assistant('a1', undefined as unknown as string, [tool('x1')])];
  assert.equal(markPendingToolsRunning(items), items);
});

test('a pending tool next to a finished one only marks the pending one', () => {
  const items: Item[] = [assistant('a1', 't1', [tool('x1', { result: 'ok' }), tool('x2')])];
  const next = markPendingToolsRunning(items);
  const blocks = (next[0] as Extract<Item, { kind: 'assistant' }>).blocks;
  assert.equal(blocks[0]?.kind === 'tool' && blocks[0].running, false);
  assert.equal(blocks[1]?.kind === 'tool' && blocks[1].running, true);
});
