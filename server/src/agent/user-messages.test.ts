import assert from 'node:assert/strict';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import test from 'node:test';
import { InputQueue, buildUserMessage, buildUserMessageSync } from './user-messages.js';

function message(uuid: string): Promise<SDKUserMessage> {
  return buildUserMessage('hi', [], null, uuid);
}

test('a held input queue delivers only after release', async () => {
  const queue = new InputQueue();
  queue.push(await message('m-1'));
  queue.hold();
  const iterator = queue[Symbol.asyncIterator]();
  let settled = false;
  const next = iterator.next().then((result) => {
    settled = true;
    return result;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  queue.release();
  const result = await next;
  assert.equal(result.done, false);
  assert.equal(result.value?.uuid, 'm-1');
});

test('a closed input queue never hands out its queued prompt, release included', async () => {
  const queue = new InputQueue();
  queue.push(await message('m-2'));
  queue.hold();
  const iterator = queue[Symbol.asyncIterator]();
  const pending = iterator.next();
  queue.close();
  const result = await pending;
  assert.equal(result.done, true);
  assert.equal(result.value, undefined);
  // A later release must not revive the closed queue.
  queue.release();
  const after = await iterator.next();
  assert.equal(after.done, true);
  assert.equal(after.value, undefined);
});

test('a closed input queue with an unread prompt stays empty', async () => {
  const queue = new InputQueue();
  queue.hold();
  queue.push(await message('m-3'));
  queue.close();
  const iterator = queue[Symbol.asyncIterator]();
  const result = await iterator.next();
  assert.equal(result.done, true);
  assert.equal(result.value, undefined);
});

test('the reference snapshot travels as a separate text block after the user text', () => {
  const message = buildUserMessageSync('看看这个会话', [], 's1', 'u1', 'now', '## Referenced sessions\n\nsnapshot');
  assert.ok(message);
  const content = (message.message as { content: Array<{ type: string; text?: string }> }).content;
  assert.deepEqual(content, [
    { type: 'text', text: '看看这个会话' },
    { type: 'text', text: '## Referenced sessions\n\nsnapshot' },
  ]);
});
