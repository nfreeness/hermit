import assert from 'node:assert/strict';
import test from 'node:test';
import { type AccountPreferences, SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS } from '@hermit/protocol';
import {
  deleteSidebarSectionOptimistic,
  insertSidebarSectionOptimistic,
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
