import assert from 'node:assert/strict';
import test from 'node:test';
import type { ServerMsg } from '@hermit/protocol';
import {
  applyStepEvent,
  createRunStepState,
  currentStepActivity,
  sameSessionActivity,
  type RunStepState,
} from './run-activity.js';

function applyAll(state: RunStepState, events: ServerMsg[]): void {
  for (const event of events) applyStepEvent(state, event);
}

const toolStart = (blockId: string, name: string, input: unknown = {}): ServerMsg => ({
  type: 'block_started',
  runId: 'run-1',
  itemId: 'item-1',
  blockId,
  block: { kind: 'tool', id: blockId, name, input, running: true },
});

test('a running tool names the step and its later input replaces the empty start', () => {
  const state = createRunStepState();
  applyAll(state, [
    toolStart('b1', 'Bash', {}),
    {
      type: 'tool_input',
      runId: 'run-1',
      itemId: 'item-1',
      blockId: 'b1',
      input: { command: 'ls', description: '查看文件' },
    },
  ]);
  assert.deepEqual(currentStepActivity(state), {
    kind: 'tool',
    name: 'Bash',
    input: { command: 'ls', description: '查看文件' },
  });
  applyStepEvent(state, {
    type: 'tool_result',
    runId: 'run-1',
    itemId: 'item-1',
    blockId: 'b1',
    result: 'ok',
    isError: false,
  });
  assert.equal(currentStepActivity(state), null, 'a settled tool waits for the model');
});

test('parallel tools fall back in start order and a newer one wins', () => {
  const state = createRunStepState();
  applyAll(state, [toolStart('b1', 'Read', { file_path: '/a' }), toolStart('b2', 'Bash', { command: 'pwd' })]);
  assert.equal((currentStepActivity(state) as { name?: string }).name, 'Bash');
  applyStepEvent(state, {
    type: 'tool_result',
    runId: 'run-1',
    itemId: 'item-1',
    blockId: 'b2',
    result: 'ok',
    isError: false,
  });
  assert.equal((currentStepActivity(state) as { name?: string }).name, 'Read');
});

test('streamed reply and thinking become the concrete step, and an empty stream waits', () => {
  const state = createRunStepState();
  applyStepEvent(state, {
    type: 'block_started',
    runId: 'run-1',
    itemId: 'item-1',
    blockId: 'b1',
    block: { kind: 'thinking', text: '' },
  });
  assert.equal(currentStepActivity(state), null);
  applyStepEvent(state, {
    type: 'block_delta',
    runId: 'run-1',
    itemId: 'item-1',
    blockId: 'b1',
    channel: 'thinking',
    text: '先看调用方',
  });
  assert.deepEqual(currentStepActivity(state), { kind: 'thinking', text: '先看调用方' });

  applyStepEvent(state, {
    type: 'block_started',
    runId: 'run-1',
    itemId: 'item-1',
    blockId: 'b2',
    block: { kind: 'text', text: '' },
  });
  assert.equal(currentStepActivity(state), null);
  applyStepEvent(state, {
    type: 'block_delta',
    runId: 'run-1',
    itemId: 'item-1',
    blockId: 'b2',
    channel: 'text',
    text: '完成',
  });
  assert.deepEqual(currentStepActivity(state), { kind: 'reply', text: '完成' });
});

test('a tool without a label falls back to the last concrete step until it settles', () => {
  const state = createRunStepState();
  applyAll(state, [
    {
      type: 'block_started',
      runId: 'run-1',
      itemId: 'item-1',
      blockId: 'b1',
      block: { kind: 'text', text: '先说明一下' },
    },
    toolStart('b2', 'AskUserQuestion', { questions: [] }),
  ]);
  assert.deepEqual(currentStepActivity(state), { kind: 'reply', text: '先说明一下' });
  applyStepEvent(state, {
    type: 'tool_result',
    runId: 'run-1',
    itemId: 'item-1',
    blockId: 'b2',
    result: 'answered',
    isError: false,
  });
  assert.equal(currentStepActivity(state), null, 'a settled tool is the wait, even when it has no label');
});

test('a new turn clears the previous turn step', () => {
  const state = createRunStepState();
  applyStepEvent(state, {
    type: 'block_started',
    runId: 'run-1',
    itemId: 'item-1',
    blockId: 'b1',
    block: { kind: 'text', text: '旧的一轮' },
  });
  applyStepEvent(state, {
    type: 'user_item',
    runId: 'run-1',
    item: { kind: 'user', id: 'u2', turnId: 'turn-2', text: '下一轮', timestamp: null },
  });
  assert.equal(currentStepActivity(state), null);
  applyStepEvent(state, {
    type: 'assistant_started',
    runId: 'run-1',
    itemId: 'item-2',
    turnId: 'turn-2',
    timestamp: null,
  });
  assert.equal(currentStepActivity(state), null);
});

test('activity equality compares waiting reasons and tool inputs structurally', () => {
  assert.equal(sameSessionActivity({ kind: 'waiting', reason: 'user' }, { kind: 'waiting', reason: 'user' }), true);
  assert.equal(sameSessionActivity({ kind: 'waiting', reason: 'user' }, { kind: 'waiting', reason: 'model' }), false);
  assert.equal(
    sameSessionActivity(
      { kind: 'tool', name: 'Read', input: { file_path: '/a', offset: '1' } },
      { kind: 'tool', name: 'Read', input: { offset: '1', file_path: '/a' } },
    ),
    true,
  );
  assert.equal(
    sameSessionActivity(
      { kind: 'tool', name: 'Read', input: { file_path: '/a' } },
      { kind: 'tool', name: 'Bash', input: { file_path: '/a' } },
    ),
    false,
  );
  assert.equal(sameSessionActivity(null, undefined), false);
  assert.equal(sameSessionActivity(null, null), true);
});
