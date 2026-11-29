import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeSessionLayouts } from '../../web/src/state/layout.ts';

test('window-level layout fields are dropped from stored conversations', () => {
  const layouts = sanitizeSessionLayouts({
    conversation: {
      sidebarOpen: false,
      sidebarWidth: 220,
      rightWidth: 434.1328125,
      rightOpen: true,
      rightMaximized: false,
      terminalOpen: true,
      terminalHeight: 300,
    },
    'window-only': { sidebarOpen: false, sidebarWidth: 220, rightWidth: 300 },
  });
  assert.deepEqual(layouts.conversation, {
    rightOpen: true,
    rightMaximized: false,
    terminalOpen: true,
    terminalHeight: 300,
  });
  assert.equal(layouts['window-only'], undefined);
});

test('session geometry is clamped and maximizing implies an open workbench', () => {
  const layouts = sanitizeSessionLayouts({
    terminal: { terminalHeight: 9999 },
    maximized: { rightMaximized: true },
  });
  assert.deepEqual(layouts.terminal, { terminalHeight: 640 });
  assert.deepEqual(layouts.maximized, { rightOpen: true, rightMaximized: true });
});
