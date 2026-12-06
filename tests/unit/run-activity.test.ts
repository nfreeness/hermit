import assert from 'node:assert/strict';
import test from 'node:test';
import { activityIsWork, sessionActivity } from '../../web/src/utils/runActivity.ts';

test('a local turn that is generating wins over any external claim', () => {
  assert.equal(sessionActivity({ hasRun: true, paused: false, external: { running: true } }), 'generating');
});

test('a run paused on background work is not idle', () => {
  assert.equal(sessionActivity({ hasRun: true, paused: true }), 'waiting-background');
  assert.equal(sessionActivity({ hasRun: true, paused: true, external: null }), 'waiting-background');
});

test('another writer generating means external, not paused', () => {
  assert.equal(sessionActivity({ hasRun: false, paused: false, external: { running: true } }), 'external');
});

test('another writer blocked on a prompt is held, and still external', () => {
  // The CLI is not generating but its turn is open: resuming here would start
  // a second writer, so this must not read as idle.
  assert.equal(sessionActivity({ hasRun: false, paused: false, external: { running: false, held: true } }), 'external');
});

test('no run and no external hold is idle', () => {
  assert.equal(sessionActivity({ hasRun: false, paused: false }), 'idle');
  assert.equal(sessionActivity({ hasRun: false, paused: false, external: {} }), 'idle');
  assert.equal(sessionActivity({ hasRun: false, paused: false, external: { running: false, held: false } }), 'idle');
});

test('only idle rests; the other three states are work', () => {
  assert.equal(activityIsWork('generating'), true);
  assert.equal(activityIsWork('waiting-background'), true);
  assert.equal(activityIsWork('external'), true);
  assert.equal(activityIsWork('idle'), false);
});
