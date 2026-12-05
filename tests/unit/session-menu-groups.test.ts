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
  rename: true,
  fork: true,
  archive: true,
  delete: true,
};

const phone: SessionMenuCapabilities = {
  sheet: true,
  archived: false,
  unread: true,
  find: true,
  reveal: false,
  moveTargets: true,
  moveSteps: true,
  rename: true,
  fork: true,
  archive: true,
  delete: true,
};

test('a runtime that cannot fork keeps the group only while export needs it', () => {
  // Forking writes a branch into the conversation's own transcript, so a
  // runtime without that feature must not offer the row; the desktop keeps the
  // group for export, the phone sheet drops it entirely.
  assert.deepEqual(
    buildSessionMenuGroups({ ...desktop, fork: false }).find((group) => group.key === 'derive'),
    { key: 'derive', actions: ['export'] },
  );
  assert.equal(
    buildSessionMenuGroups({ ...phone, fork: false }).some((group) => group.key === 'derive'),
    false,
  );
});

test('the desktop sidebar menu keeps the four fixed groups', () => {
  assert.deepEqual(buildSessionMenuGroups(desktop), [
    { key: 'session', actions: ['pin', 'rename', 'move-targets', 'unread'] },
    { key: 'open', actions: ['copy-id', 'reveal', 'new-window'] },
    { key: 'derive', actions: ['fork', 'export'] },
    { key: 'lifecycle', actions: ['archive', 'delete'] },
  ]);
});

test('the title bar drops container moves without reordering the rest', () => {
  assert.deepEqual(buildSessionMenuGroups({ ...desktop, moveTargets: false }), [
    { key: 'session', actions: ['pin', 'rename', 'unread'] },
    { key: 'open', actions: ['copy-id', 'reveal', 'new-window'] },
    { key: 'derive', actions: ['fork', 'export'] },
    { key: 'lifecycle', actions: ['archive', 'delete'] },
  ]);
});

test('the phone sheet adds find and steps, and drops desktop-only rows', () => {
  assert.deepEqual(buildSessionMenuGroups(phone), [
    { key: 'session', actions: ['pin', 'rename', 'move-up', 'move-down', 'move-targets', 'unread'] },
    { key: 'open', actions: ['find', 'copy-id'] },
    { key: 'derive', actions: ['fork'] },
    { key: 'lifecycle', actions: ['archive', 'delete'] },
  ]);
});

test('a backend without lifecycle or session features hides those rows', () => {
  // Conservative declaration: rename, fork, archive and delete all false, so
  // only the actions that do not touch the transcript remain.
  const groups = buildSessionMenuGroups({
    ...desktop,
    rename: false,
    fork: false,
    archive: false,
    delete: false,
  });
  assert.deepEqual(groups, [
    { key: 'session', actions: ['pin', 'move-targets', 'unread'] },
    { key: 'open', actions: ['copy-id', 'reveal', 'new-window'] },
    { key: 'derive', actions: ['export'] },
  ]);
});

test('an archived conversation keeps only the actions that still apply', () => {
  const groups = buildSessionMenuGroups({ ...desktop, archived: true, moveTargets: false });
  assert.deepEqual(groups, [
    { key: 'session', actions: ['rename'] },
    { key: 'open', actions: ['copy-id', 'reveal', 'new-window'] },
    { key: 'derive', actions: ['fork', 'export'] },
    { key: 'lifecycle', actions: ['archive', 'delete'] },
  ]);
});
