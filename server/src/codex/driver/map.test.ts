import assert from 'node:assert/strict';
import test from 'node:test';
import {
  completedTextOf,
  contextUsageOf,
  deltaOf,
  effortForRuntime,
  outputDeltaOf,
  planItem,
  toolResultOf,
  turnIdOf,
  usageOfTurn,
} from './map.js';

test('a command becomes a Bash tool block with its command and cwd', () => {
  assert.deepEqual(planItem({ type: 'commandExecution', id: 'i1', command: 'pnpm test', cwd: '/repo' }), {
    kind: 'tool',
    name: 'Bash',
    input: { command: 'pnpm test', cwd: '/repo' },
  });
  // Shell calls may spell the command as an argv array.
  assert.deepEqual(planItem({ type: 'commandExecution', id: 'i2', command: ['pnpm', 'test'] }), {
    kind: 'tool',
    name: 'Bash',
    input: { command: 'pnpm test' },
  });
});

test('a file change becomes an Edit tool block that keeps its patches', () => {
  const changes = [{ path: 'src/a.ts', kind: { type: 'update' }, diff: '@@' }];
  assert.deepEqual(planItem({ type: 'fileChange', id: 'i2', changes }), {
    kind: 'tool',
    name: 'Edit',
    input: { changes },
  });
});

test('an MCP call is named the way the tool list names it', () => {
  const plan = planItem({
    type: 'mcpToolCall',
    id: 'i3',
    server: 'github',
    tool: 'list_issues',
    arguments: { q: 'x' },
  });
  assert.equal(plan.kind, 'tool');
  if (plan.kind !== 'tool') return;
  assert.equal(plan.name, 'mcp__github__list_issues');
  assert.deepEqual(plan.input, { q: 'x' });
});

test('messages and reasoning map to text and thinking blocks', () => {
  assert.deepEqual(planItem({ type: 'agentMessage', id: 'm', text: 'hello' }), { kind: 'text', text: 'hello' });
  assert.deepEqual(
    planItem({ type: 'reasoning', id: 'r', summary: [{ text: 'first' }, 'second'], content: [{ text: 'third' }] }),
    { kind: 'thinking', text: 'first\nsecond\nthird' },
  );
});

test('an error item is a notice; bookkeeping items are ignored', () => {
  assert.deepEqual(planItem({ type: 'error', id: 'e', message: 'boom' }), {
    kind: 'notice',
    level: 'error',
    text: 'boom',
  });
  assert.deepEqual(planItem({ type: 'userMessage', id: 'u' }), { kind: 'ignore' });
  assert.deepEqual(planItem({ type: 'contextCompaction', id: 'c' }), { kind: 'ignore' });
});

test('completed tools report their output and failure state', () => {
  assert.deepEqual(
    toolResultOf({ type: 'commandExecution', id: 'i', status: 'completed', aggregatedOutput: 'ok', exitCode: 0 }, ''),
    { result: 'ok', isError: false },
  );
  assert.deepEqual(toolResultOf({ type: 'commandExecution', id: 'i', status: 'completed', exitCode: 2 }, 'built'), {
    result: 'built',
    isError: true,
  });
  assert.deepEqual(
    toolResultOf(
      { type: 'fileChange', id: 'f', status: 'completed', changes: [{ path: 'a.ts', kind: { type: 'add' } }] },
      '',
    ),
    { result: 'add a.ts', isError: false },
  );
  const mcp = toolResultOf({ type: 'mcpToolCall', id: 'm', status: 'failed', error: { message: 'denied' } });
  assert.deepEqual(mcp, { result: 'denied', isError: true });
});

test('text deltas and tool output go to different buffers', () => {
  assert.deepEqual(deltaOf('item/agentMessage/delta', { itemId: 'm', delta: 'hi' }), {
    itemId: 'm',
    channel: 'text',
    text: 'hi',
  });
  assert.deepEqual(deltaOf('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'hmm' }), {
    itemId: 'r',
    channel: 'thinking',
    text: 'hmm',
  });
  assert.equal(deltaOf('item/commandExecution/outputDelta', { itemId: 'c', delta: 'out' }), null);
  assert.deepEqual(outputDeltaOf('item/commandExecution/outputDelta', { itemId: 'c', delta: 'out' }), {
    itemId: 'c',
    text: 'out',
  });
});

test('a completed message reports the text a streaming view has not seen', () => {
  assert.equal(completedTextOf({ type: 'agentMessage', id: 'm', text: 'done' }), 'done');
  assert.equal(completedTextOf({ type: 'userMessage', id: 'u' }), null);
});

test('usage notifications become context usage, preferring the last request', () => {
  const usage = contextUsageOf({
    tokenUsage: {
      last: { inputTokens: 600, outputTokens: 400, totalTokens: 1000 },
      total: { totalTokens: 9000 },
      modelContextWindow: 10_000,
    },
  });
  assert.equal(usage?.usedTokens, 1000);
  assert.equal(usage?.maxTokens, 10_000);
  assert.equal(usage?.percentage, 10);
  assert.equal(usage?.source, 'sdk');
  assert.equal(contextUsageOf({ tokenUsage: { last: { totalTokens: 1 } } }), null);
});

test('a completed turn can carry its own usage and window', () => {
  const usage = usageOfTurn({ usage: { inputTokens: 10, outputTokens: 5 }, model: 'm' }, 100);
  assert.equal(usage?.usedTokens, 15);
  assert.equal(usage?.percentage, 15);
});

test('the runtime turn id is read from either notification shape', () => {
  assert.equal(turnIdOf({ turnId: 't1' }), 't1');
  assert.equal(turnIdOf({ turn: { id: 't2' } }), 't2');
});

test('effort passes through in the runtime vocabulary', () => {
  assert.equal(effortForRuntime('max'), 'max');
  assert.equal(effortForRuntime('ultra'), 'ultra');
  assert.equal(effortForRuntime('low'), 'low');
  assert.equal(effortForRuntime(null), undefined);
  assert.equal(effortForRuntime('not a level'), undefined);
});
