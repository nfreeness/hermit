import assert from 'node:assert/strict';
import test from 'node:test';

import { buildSessionMenuGroups, type SessionMenuCapabilities } from '../../web/src/components/sessionMenuGroups.ts';

const desktop: SessionMenuCapabilities = {
  sheet: false,
  archived: false,
  unread: true,
  find: false,
  reveal: true,
  moveTargets: true,
  moveSteps: false,
};

const phone: SessionMenuCapabilities = {
  sheet: true,
  archived: false,
  unread: true,
  find: true,
  reveal: false,
  moveTargets: true,
  moveSteps: true,
};

test('the desktop sidebar menu keeps the four fixed groups', () => {
  assert.deepEqual(buildSessionMenuGroups(desktop), [
    { key: 'session', actions: ['rename', 'pin', 'move-targets', 'unread'] },
    { key: 'open', actions: ['new-window', 'reveal', 'copy-id'] },
    { key: 'derive', actions: ['fork', 'export'] },
    { key: 'lifecycle', actions: ['archive', 'delete'] },
  ]);
});

test('the title bar drops container moves without reordering the rest', () => {
  assert.deepEqual(buildSessionMenuGroups({ ...desktop, moveTargets: false }), [
    { key: 'session', actions: ['rename', 'pin', 'unread'] },
    { key: 'open', actions: ['new-window', 'reveal', 'copy-id'] },
    { key: 'derive', actions: ['fork', 'export'] },
    { key: 'lifecycle', actions: ['archive', 'delete'] },
  ]);
});

test('the phone sheet adds find and steps, and drops desktop-only rows', () => {
  assert.deepEqual(buildSessionMenuGroups(phone), [
    { key: 'session', actions: ['rename', 'pin', 'move-up', 'move-down', 'move-targets', 'unread'] },
    { key: 'open', actions: ['find', 'copy-id'] },
    { key: 'derive', actions: ['fork'] },
    { key: 'lifecycle', actions: ['archive', 'delete'] },
  ]);
});

test('an archived conversation keeps only the actions that still apply', () => {
  const groups = buildSessionMenuGroups({ ...desktop, archived: true, moveTargets: false });
  assert.deepEqual(groups, [
    { key: 'session', actions: ['rename'] },
    { key: 'open', actions: ['new-window', 'reveal', 'copy-id'] },
    { key: 'derive', actions: ['fork', 'export'] },
    { key: 'lifecycle', actions: ['archive', 'delete'] },
  ]);
});
