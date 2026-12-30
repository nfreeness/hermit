import assert from 'node:assert/strict';
import test from 'node:test';
import { type AccountPreferences, SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS } from '@hermit/protocol';
import {
  deleteSidebarSectionOptimistic,
  insertSidebarSectionOptimistic,
  moveSessionToSectionOptimistic,
  removeSessionFromSectionsOptimistic,
  renameSidebarSectionOptimistic,
  setSessionSortModeOptimistic,
} from '../../web/src/utils/sidebarOptimistic.ts';

test('a new section lands after the last section and before projects', () => {
  const current: AccountPreferences = {
    sidebarSections: [{ id: 'one', name: 'One', sessionIds: [] }],
    sidebarBlockOrder: [SIDEBAR_BLOCK_PINNED, 'one', SIDEBAR_BLOCK_PROJECTS],
  };
  const next = insertSidebarSectionOptimistic(current, { id: 'two', name: 'Two' });
  assert.deepEqual(next.sidebarBlockOrder, [SIDEBAR_BLOCK_PINNED, 'one', 'two', SIDEBAR_BLOCK_PROJECTS]);
  assert.deepEqual(
    next.sidebarSections?.map((section) => section.id),
    ['one', 'two'],
  );
});

test('with only projects, the new section lands before projects', () => {
  const next = insertSidebarSectionOptimistic(
    { sidebarBlockOrder: [SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS] },
    { id: 'new', name: 'New' },
  );
  assert.deepEqual(next.sidebarBlockOrder, [SIDEBAR_BLOCK_PINNED, 'new', SIDEBAR_BLOCK_PROJECTS]);
  assert.deepEqual(next.sidebarSections, [{ id: 'new', name: 'New', sessionIds: [] }]);
});

test('projects dragged to the top still puts the new section after existing sections', () => {
  const current: AccountPreferences = {
    sidebarSections: [
      { id: 'one', name: 'One', sessionIds: [] },
      { id: 'two', name: 'Two', sessionIds: [] },
    ],
    sidebarBlockOrder: [SIDEBAR_BLOCK_PROJECTS, SIDEBAR_BLOCK_PINNED, 'one', 'two'],
  };
  const next = insertSidebarSectionOptimistic(current, { id: 'three', name: 'Three' });
  assert.deepEqual(next.sidebarBlockOrder, [SIDEBAR_BLOCK_PROJECTS, SIDEBAR_BLOCK_PINNED, 'one', 'two', 'three']);
  assert.deepEqual(
    next.sidebarSections?.map((section) => section.id),
    ['one', 'two', 'three'],
  );
});

test('missing @pinned and unknown block ids are normalized like the server', () => {
  const current: AccountPreferences = {
    sidebarSections: [{ id: 'one', name: 'One', sessionIds: [] }],
    sidebarBlockOrder: ['ghost', SIDEBAR_BLOCK_PROJECTS],
  };
  const next = insertSidebarSectionOptimistic(current, { id: 'two', name: 'Two' });
  assert.deepEqual(next.sidebarBlockOrder, [SIDEBAR_BLOCK_PINNED, 'one', 'two', SIDEBAR_BLOCK_PROJECTS]);
  assert.deepEqual(
    next.sidebarSections?.map((section) => section.id),
    ['one', 'two'],
  );
});

test('rename, delete and sort mode update only the intended fields', () => {
  const current: AccountPreferences = {
    sessionSortMode: 'updated',
    sidebarSections: [{ id: 'one', name: 'One', sessionIds: ['s1'] }],
    sidebarBlockOrder: [SIDEBAR_BLOCK_PINNED, 'one', SIDEBAR_BLOCK_PROJECTS],
    pinnedBackends: ['claude-code'],
  };
  const renamed = renameSidebarSectionOptimistic(current, 'one', 'Renamed');
  assert.equal(renamed.sidebarSections?.[0]?.name, 'Renamed');
  assert.deepEqual(renamed.sidebarSections?.[0]?.sessionIds, ['s1']);
  assert.deepEqual(renamed.pinnedBackends, ['claude-code']);
  const deleted = deleteSidebarSectionOptimistic(current, 'one');
  assert.deepEqual(deleted.sidebarSections, []);
  assert.deepEqual(deleted.sidebarBlockOrder, [SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS]);
  assert.equal(setSessionSortModeOptimistic(current, 'manual').sessionSortMode, 'manual');
  assert.equal(current.sessionSortMode, 'updated');
});

test('creating a section with a session detaches it from older sections and keeps pin state', () => {
  const current: AccountPreferences = {
    pinnedOrder: ['s1'],
    sidebarSections: [
      { id: 'one', name: 'One', sessionIds: ['s1', 's2'] },
      { id: 'two', name: 'Two', sessionIds: ['s1'] },
    ],
    sidebarBlockOrder: [SIDEBAR_BLOCK_PINNED, 'one', 'two', SIDEBAR_BLOCK_PROJECTS],
  };
  const next = insertSidebarSectionOptimistic(current, { id: 'three', name: 'Three', sessionId: 's1' });
  assert.deepEqual(next.sidebarBlockOrder, [SIDEBAR_BLOCK_PINNED, 'one', 'two', 'three', SIDEBAR_BLOCK_PROJECTS]);
  assert.deepEqual(
    next.sidebarSections?.map((section) => [section.id, section.sessionIds]),
    [
      ['one', ['s2']],
      ['two', []],
      ['three', ['s1']],
    ],
  );
  assert.deepEqual(next.pinnedOrder, ['s1']);
});

test('moving and removing section membership leave pinnedOrder untouched', () => {
  const current: AccountPreferences = {
    pinnedOrder: ['s1'],
    sidebarSections: [
      { id: 'one', name: 'One', sessionIds: ['s1'] },
      { id: 'two', name: 'Two', sessionIds: ['s2'] },
    ],
  };
  const moved = moveSessionToSectionOptimistic(current, 's1', 'two');
  assert.deepEqual(
    moved.sidebarSections?.map((section) => section.sessionIds),
    [[], ['s1', 's2']],
  );
  assert.deepEqual(moved.pinnedOrder, ['s1']);
  const removed = removeSessionFromSectionsOptimistic(moved, 's1');
  assert.deepEqual(
    removed.sidebarSections?.map((section) => section.sessionIds),
    [[], ['s2']],
  );
  assert.deepEqual(removed.pinnedOrder, ['s1']);
});
