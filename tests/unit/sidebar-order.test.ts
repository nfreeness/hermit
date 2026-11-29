import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SIDEBAR_BLOCK_PINNED,
  SIDEBAR_BLOCK_PROJECTS,
  SIDEBAR_LIMITS,
  mergeProjectOrder,
  mergeSectionOrder,
  normalizeProjectSessionOrder,
  normalizeSessionSortMode,
  normalizeSidebarBlockOrder,
  normalizeSidebarLayout,
  normalizeSidebarSections,
  reorderSubsequence,
} from '@hermit/protocol';
import { insertAtAnchor } from '../../web/src/components/sidebar/order.ts';
import { projectForPath } from '../../web/src/utils/projectPaths.ts';
import type { ProjectInfo } from '@hermit/protocol';

test('insertAtAnchor places a row from another container next to the anchor', () => {
  assert.deepEqual(insertAtAnchor(['a', 'b', 'c'], 'x', 'b', false), ['a', 'x', 'b', 'c']);
  assert.deepEqual(insertAtAnchor(['a', 'b', 'c'], 'x', 'b', true), ['a', 'b', 'x', 'c']);
});

test('insertAtAnchor handles the top and aborts on a vanished anchor', () => {
  assert.deepEqual(insertAtAnchor(['a', 'b'], 'x', null, false), ['x', 'a', 'b']);
  // The row the insertion line was drawn against disappeared mid-drag; the
  // drop must be a no-op rather than silently moving the row to the end.
  assert.equal(insertAtAnchor(['a', 'b'], 'x', 'gone', true), null);
});

test('insertAtAnchor never duplicates an id that is already in the target order', () => {
  assert.deepEqual(insertAtAnchor(['a', 'b', 'c'], 'c', 'a', false), ['c', 'a', 'b']);
});

test('a merged source belongs to the project group that renders it', () => {
  const projects = [
    {
      id: 'p1',
      path: '/target',
      name: 'Target',
      sessionCount: 0,
      lastActiveAt: null,
      paths: ['/target', '/source'],
      mergedSources: ['/source'],
    },
  ] as ProjectInfo[];
  // The drag gate compares the row's project group, not the transcript cwd.
  assert.equal(projectForPath(projects, '/source')?.path, '/target');
  assert.equal(projectForPath(projects, '/other'), null);
});

test('mergeProjectOrder reorders visible slots without moving invisible members', () => {
  // `pinned` is on screen elsewhere; `b` keeps its slot even though the
  // client only submitted the visible a/c ids.
  assert.deepEqual(mergeProjectOrder(['a', 'pinned', 'b', 'c'], ['c', 'a']), ['c', 'pinned', 'b', 'a']);
});

test('mergeProjectOrder inserts new ids before their next existing anchor', () => {
  assert.deepEqual(mergeProjectOrder(['a', 'b', 'c'], ['a', 'new', 'b', 'c']), ['a', 'new', 'b', 'c']);
  // The invisible `b` keeps its slot, so a new id placed before `c` lands
  // after `b`, not before it.
  assert.deepEqual(mergeProjectOrder(['a', 'b', 'c'], ['a', 'new', 'c']), ['a', 'b', 'new', 'c']);
});

test('mergeProjectOrder appends new ids with no following anchor', () => {
  assert.deepEqual(mergeProjectOrder(['a', 'b'], ['a', 'b', 'new']), ['a', 'b', 'new']);
});

test('mergeProjectOrder keeps current-only ids in place', () => {
  // The submitted view lost `b` (for example an archived transcript) and must
  // not delete it just by reordering.
  assert.deepEqual(mergeProjectOrder(['a', 'b', 'c'], ['c']), ['a', 'b', 'c']);
});

test('mergeProjectOrder ignores duplicates', () => {
  assert.deepEqual(mergeProjectOrder(['a', 'b'], ['b', 'a', 'a', 'new', 'new']), ['b', 'a', 'new']);
});

test('mergeSectionOrder drops stale submissions but keeps current members', () => {
  // `gone` was removed on another client; `hidden` is a current member the
  // submitting client did not render.
  assert.deepEqual(mergeSectionOrder(['a', 'hidden', 'b', 'c'], ['c', 'gone', 'a']), ['c', 'hidden', 'b', 'a']);
});

test('reorderSubsequence only moves the slots of visible ids', () => {
  assert.deepEqual(reorderSubsequence(['a', 'pinned', 'b', 'c', 'hidden'], ['c', 'a', 'b']), [
    'c',
    'pinned',
    'a',
    'b',
    'hidden',
  ]);
});

test('reorderSubsequence ignores ids that left the container mid-drag', () => {
  // `x` was archived on another device while the drag was in flight; it must
  // not shift the remaining rows: `c` and `a` fill the slots of `a` and `c`,
  // leaving `b` between them.
  assert.deepEqual(reorderSubsequence(['a', 'b', 'c'], ['c', 'x', 'a']), ['c', 'b', 'a']);
});

test('normalizeSessionSortMode only accepts the two known modes', () => {
  assert.equal(normalizeSessionSortMode('manual'), 'manual');
  assert.equal(normalizeSessionSortMode('updated'), 'updated');
  assert.equal(normalizeSessionSortMode('recent'), 'updated');
  assert.equal(normalizeSessionSortMode(undefined), 'updated');
});

test('normalizeProjectSessionOrder drops dangerous keys and duplicates', () => {
  const value = JSON.parse('{"__proto__":["bad"],"constructor":["bad"],"/work/a":["one","one","","two"]}') as unknown;
  const normalized = normalizeProjectSessionOrder(value);
  assert.deepEqual(normalized['/work/a'], ['one', 'two']);
  assert.equal(Object.hasOwn(normalized, '__proto__'), false);
  assert.equal(Object.hasOwn(normalized, 'constructor'), false);
});

test('normalizeSidebarSections validates ids, names and membership', () => {
  const normalized = normalizeSidebarSections([
    { id: 'todo', name: '  Todo  ', sessionIds: ['a', 'a', 'b'] },
    { id: 'bad id', name: 'Bad', sessionIds: [] },
    { id: 'empty', name: '   ', sessionIds: [] },
    { id: 'todo', name: 'Duplicate', sessionIds: [] },
    null,
  ]);
  assert.deepEqual(normalized, [{ id: 'todo', name: 'Todo', sessionIds: ['a', 'b'] }]);
});

test('normalizeSidebarBlockOrder defaults to 置顶, sections, then 项目', () => {
  const sections = [
    { id: 'todo', name: 'Todo', sessionIds: [] },
    { id: 'review', name: 'Review', sessionIds: [] },
  ];
  assert.deepEqual(normalizeSidebarBlockOrder(undefined, sections), [
    SIDEBAR_BLOCK_PINNED,
    'todo',
    'review',
    SIDEBAR_BLOCK_PROJECTS,
  ]);
});

test('normalizeSidebarBlockOrder keeps a valid saved order', () => {
  const sections = [
    { id: 'todo', name: 'Todo', sessionIds: [] },
    { id: 'review', name: 'Review', sessionIds: [] },
  ];
  assert.deepEqual(normalizeSidebarBlockOrder(['@projects', '@pinned', 'review', 'todo'], sections), [
    SIDEBAR_BLOCK_PROJECTS,
    SIDEBAR_BLOCK_PINNED,
    'review',
    'todo',
  ]);
});

test('normalizeSidebarBlockOrder drops unknown ids and duplicates', () => {
  const sections = [{ id: 'todo', name: 'Todo', sessionIds: [] }];
  assert.deepEqual(normalizeSidebarBlockOrder(['todo', 'gone', 'todo', '@pinned'], sections), [
    'todo',
    SIDEBAR_BLOCK_PINNED,
    SIDEBAR_BLOCK_PROJECTS,
  ]);
});

test('normalizeSidebarBlockOrder inserts a section missing from an old order above 项目', () => {
  // Another device created `new` while this client still had an older order.
  const sections = [
    { id: 'todo', name: 'Todo', sessionIds: [] },
    { id: 'new', name: 'New', sessionIds: [] },
  ];
  assert.deepEqual(normalizeSidebarBlockOrder(['@projects', '@pinned', 'todo'], sections), [
    'new',
    SIDEBAR_BLOCK_PROJECTS,
    SIDEBAR_BLOCK_PINNED,
    'todo',
  ]);
});

test('normalizeSidebarLayout spends the total budget on sections first', () => {
  const ids = Array.from({ length: SIDEBAR_LIMITS.sectionSessions }, (_, index) => `s${index}`);
  const sections = Array.from({ length: 5 }, (_, index) => ({
    id: `sec${index}`,
    name: `Section ${index}`,
    sessionIds: ids.map((id) => `${index}-${id}`),
  }));
  const { sidebarSections, projectSessionOrder } = normalizeSidebarLayout({
    sidebarSections: sections,
    projectSessionOrder: { '/work/a': ['extra'] },
  });
  // 20k total budget / 5k per section: four sections fit whole, the fifth is
  // emptied, and no project rank survives.
  assert.deepEqual(
    sidebarSections.map((section) => section.sessionIds.length),
    [5000, 5000, 5000, 5000, 0],
  );
  assert.deepEqual(projectSessionOrder, {});
});
