import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPOSER_TYPING_IDLE_MS,
  clearComposerTyping,
  isComposerTypingRecently,
  markComposerTyping,
} from '../../web/src/utils/composerTyping.ts';

test('a keystroke keeps the composer in its typing window', () => {
  clearComposerTyping();
  markComposerTyping(1_000);
  assert.equal(isComposerTypingRecently(1_000 + COMPOSER_TYPING_IDLE_MS - 1), true);
  assert.equal(isComposerTypingRecently(1_000 + COMPOSER_TYPING_IDLE_MS), false);
});

test('sending ends the window immediately', () => {
  markComposerTyping(1_000);
  clearComposerTyping();
  assert.equal(isComposerTypingRecently(1_001), false);
});
