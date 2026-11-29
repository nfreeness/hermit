import assert from 'node:assert/strict';
import test from 'node:test';
import {
  loadActivitySections,
  loadCustomCollapsed,
  loadExpanded,
  loadPhoneOpen,
  loadSections,
  SIDEBAR_STATE_KEYS,
} from '../../web/src/components/sidebar/persistence.ts';
import { fakeStorage } from './fakeStorage.ts';

const key = SIDEBAR_STATE_KEYS;

test('expanded prefers the window value and falls back to the device default', () => {
  const shared = fakeStorage({ [key.expanded]: JSON.stringify(['/a']) });
  assert.deepEqual([...loadExpanded(null, shared)], ['/a']);
  assert.deepEqual([...loadExpanded(fakeStorage(), shared)], ['/a']);

  const live = fakeStorage({ [key.expanded]: JSON.stringify(['/b']) });
  assert.deepEqual([...loadExpanded(live, shared)], ['/b']);
  assert.deepEqual([...loadExpanded(fakeStorage(), fakeStorage())], []);
});

test('expanded drops non-string entries so one bad value cannot break the set', () => {
  const live = fakeStorage({ [key.expanded]: JSON.stringify(['/a', 1, null, '/b']) });
  assert.deepEqual([...loadExpanded(live, null)], ['/a', '/b']);
});

test('section heads default open and only an explicit false collapses them', () => {
  assert.deepEqual(loadSections(null, null), { pinned: true, projects: true });

  const shared = fakeStorage({ [key.sections]: JSON.stringify({ pinned: false }) });
  assert.deepEqual(loadSections(null, shared), { pinned: false, projects: true });

  const live = fakeStorage({ [key.sections]: JSON.stringify({ projects: false }) });
  assert.deepEqual(loadSections(live, shared), { pinned: true, projects: false });
});

test('custom section collapse falls back to the device default', () => {
  const shared = fakeStorage({ [key.customCollapsed]: JSON.stringify(['todo']) });
  assert.deepEqual([...loadCustomCollapsed(fakeStorage(), shared)], ['todo']);
  assert.deepEqual([...loadCustomCollapsed(null, null)], []);
});

test('activity groups default open and persist a collapsed bucket', () => {
  assert.deepEqual(loadActivitySections(null, null), {
    running: true,
    today: true,
    yesterday: true,
    week: true,
  });

  const shared = fakeStorage({ [key.activity]: JSON.stringify({ yesterday: false }) });
  assert.deepEqual(loadActivitySections(null, shared), {
    running: true,
    today: true,
    yesterday: false,
    week: true,
  });
});

test('phone accordion tells "never chosen" apart from an explicit all-collapsed choice', () => {
  assert.deepEqual(loadPhoneOpen(fakeStorage(), fakeStorage()), { present: false, value: null });

  const collapsed = fakeStorage({ [key.phoneOpen]: 'null' });
  assert.deepEqual(loadPhoneOpen(collapsed, fakeStorage()), { present: true, value: null });

  const shared = fakeStorage({ [key.phoneOpen]: JSON.stringify('/p') });
  assert.deepEqual(loadPhoneOpen(fakeStorage(), shared), { present: true, value: '/p' });

  const live = fakeStorage({ [key.phoneOpen]: JSON.stringify('/q') });
  assert.deepEqual(loadPhoneOpen(live, shared), { present: true, value: '/q' });

  // This window's explicit collapse wins over another window's default.
  assert.deepEqual(loadPhoneOpen(collapsed, shared), { present: true, value: null });
});
