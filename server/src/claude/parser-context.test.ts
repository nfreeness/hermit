import assert from 'node:assert/strict';
import test from 'node:test';
import { TOOL_RESULT_OMISSION_MARKER } from '@hermit/protocol';
import { clipMiddle } from './parser-context.js';

test('a result within the cap is untouched', () => {
  const text = 'short output';
  assert.equal(clipMiddle(text, 20), text);
});

test('a long result keeps both ends around the omission mark', () => {
  const head = 'H'.repeat(60);
  const middle = 'M'.repeat(400);
  const tail = 'T'.repeat(60);
  const clipped = clipMiddle(head + middle + tail, 120);
  assert.ok(clipped.length <= 120, `length ${clipped.length}`);
  assert.ok(clipped.startsWith(head.slice(0, 20)), clipped.slice(0, 30));
  assert.ok(clipped.endsWith(tail.slice(-20)), clipped.slice(-30));
  assert.ok(clipped.includes(TOOL_RESULT_OMISSION_MARKER));
  assert.equal(clipped.includes(middle.slice(0, 20)), false);
});

test('the omission keeps a failing command’s last lines', () => {
  const output = ['start', ...Array.from({ length: 500 }, (_, i) => `line ${i}`), 'Error: exit code 1'].join('\n');
  const clipped = clipMiddle(output, 200);
  assert.ok(clipped.endsWith('Error: exit code 1'));
});

test('a cut never splits a surrogate pair', () => {
  const emoji = '😀';
  const clipped = clipMiddle(emoji.repeat(100), 41);
  assert.equal(clipped.includes('�'), false);
  assert.equal(
    [...clipped].some((char) => char === emoji),
    true,
  );
});

test('both cuts land on a line break, not mid-line', () => {
  const output = Array.from({ length: 400 }, (_, i) => `line ${i} of the transcript`).join('\n');
  const clipped = clipMiddle(output, 400);
  const [head, tail] = clipped.split(TOOL_RESULT_OMISSION_MARKER);
  assert.match(head, /^line 0 of the transcript\n[\s\S]*\n$/);
  assert.match(tail, /^line \d+ of the transcript\n[\s\S]*line 399 of the transcript$/);
  assert.ok(clipped.length <= 400, `length ${clipped.length}`);
});
