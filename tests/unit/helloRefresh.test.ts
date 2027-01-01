import assert from 'node:assert/strict';
import test from 'node:test';
import { helloNeedsListRefresh, helloNeedsSystemPromptRefresh } from '../../web/src/state/helloRefresh.ts';

const idle = {
  completedRevision: 5,
  helloRevision: 5,
  hasInFlight: false,
  hasPendingDelta: false,
  hasPendingChanges: false,
};

test('a hello at or below the completed list revision reuses the snapshot', () => {
  assert.equal(helloNeedsListRefresh(idle), false);
  assert.equal(helloNeedsListRefresh({ ...idle, completedRevision: 6 }), false);
});

test('a hello ahead of the completed revision or without one refetches the list', () => {
  assert.equal(helloNeedsListRefresh({ ...idle, helloRevision: 6 }), true);
  assert.equal(helloNeedsListRefresh({ ...idle, completedRevision: null }), true);
  assert.equal(helloNeedsListRefresh({ ...idle, helloRevision: undefined }), true);
});

test('an in-flight or dirty list still joins or refetches on hello', () => {
  assert.equal(helloNeedsListRefresh({ ...idle, hasInFlight: true }), true);
  assert.equal(helloNeedsListRefresh({ ...idle, hasPendingDelta: true }), true);
  assert.equal(helloNeedsListRefresh({ ...idle, hasPendingChanges: true }), true);
});

test('only the first hello reuses the mount-time prompt read unless it failed', () => {
  assert.equal(helloNeedsSystemPromptRefresh(1, 'pending'), false);
  assert.equal(helloNeedsSystemPromptRefresh(1, 'done'), false);
  assert.equal(helloNeedsSystemPromptRefresh(1, 'idle'), true);
  assert.equal(helloNeedsSystemPromptRefresh(2, 'done'), true);
  assert.equal(helloNeedsSystemPromptRefresh(2, 'pending'), true);
});
