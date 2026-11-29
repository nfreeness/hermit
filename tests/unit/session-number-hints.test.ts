import assert from 'node:assert/strict';
import test from 'node:test';

import { effectiveShortcuts } from '../../web/src/shortcuts/registry.ts';
import { sessionNumberHints } from '../../web/src/shortcuts/hints.ts';

test('chats on the primary row hints the platform modifier and 1–9', () => {
  const darwin = sessionNumberHints('chats', 'darwin', effectiveShortcuts({}, 'darwin'));
  assert.equal(darwin.modifier, 'meta');
  assert.deepEqual(darwin.labels.slice(0, 3), ['⌘1', '⌘2', '⌘3']);
  assert.equal(darwin.labels.length, 9);

  const win32 = sessionNumberHints('chats', 'win32', effectiveShortcuts({}, 'win32'));
  assert.equal(win32.modifier, 'ctrl');
  assert.deepEqual(win32.labels.slice(0, 3), ['Ctrl+1', 'Ctrl+2', 'Ctrl+3']);
});

test('chats on the secondary row hints that row instead', () => {
  const darwin = sessionNumberHints('tabs', 'darwin', effectiveShortcuts({}, 'darwin'));
  assert.equal(darwin.modifier, 'ctrl');
  assert.deepEqual(darwin.labels.slice(0, 3), ['⌃1', '⌃2', '⌃3']);

  const win32 = sessionNumberHints('tabs', 'win32', effectiveShortcuts({}, 'win32'));
  assert.equal(win32.modifier, 'alt');
  assert.deepEqual(win32.labels.slice(0, 3), ['Alt+1', 'Alt+2', 'Alt+3']);
});

test('an unbound slot has no hint, and a rebinding changes the label', () => {
  const overrides = {
    'switch-session-2': null,
    'switch-session-3': {
      code: 'KeyY',
      meta: true,
      ctrl: false,
      alt: true,
      shift: false,
    },
  };
  const hints = sessionNumberHints('chats', 'darwin', effectiveShortcuts(overrides, 'darwin'));
  assert.equal(hints.modifier, 'meta');
  assert.equal(hints.labels[1], '');
  assert.equal(hints.labels[2], '⌥⌘Y');
});

test('one slot under another modifier does not blank the rest', () => {
  const overrides = {
    'switch-session-1': {
      code: 'Digit1',
      meta: false,
      ctrl: true,
      alt: false,
      shift: false,
    },
  };
  const hints = sessionNumberHints('chats', 'darwin', effectiveShortcuts(overrides, 'darwin'));
  assert.equal(hints.modifier, 'meta');
  assert.equal(hints.labels[0], '');
  assert.equal(hints.labels[1], '⌘2');
});
