import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyWaiting, externalWaitingEpisode, isInteractiveWaiting } from './waiting.js';

test('classifies the reasons Claude Code writes', () => {
  assert.equal(classifyWaiting('input needed'), 'input');
  assert.equal(classifyWaiting('permission prompt'), 'approval');
  assert.equal(classifyWaiting('sandbox request'), 'approval');
  assert.equal(classifyWaiting('worker request'), 'approval');
  assert.equal(classifyWaiting('goal proposal'), 'approval');
  assert.equal(classifyWaiting('dialog open'), 'dialog');
});

test('an unknown reason has no class', () => {
  // Notifying on a reason we do not understand would announce states the user
  // cannot act on.
  assert.equal(classifyWaiting('something new'), null);
  assert.equal(classifyWaiting(null), null);
});

test('an episode is stable across registry heartbeats', () => {
  // `updatedAt` moves every few seconds while the CLI sits on a prompt;
  // acknowledging with it would make the reminder return without a new ask.
  const first = externalWaitingEpisode({
    pid: 42,
    statusUpdatedAt: 1_000,
    waitingFor: 'permission prompt',
  });
  const heartbeat = externalWaitingEpisode({
    pid: 42,
    statusUpdatedAt: 1_000,
    waitingFor: 'permission prompt',
  });
  assert.equal(first, heartbeat);
});

test('a new prompt, a changed status, or a new process is a new episode', () => {
  const base = { pid: 42, statusUpdatedAt: 1_000, waitingFor: 'permission prompt' };
  const episode = externalWaitingEpisode(base);
  assert.notEqual(episode, externalWaitingEpisode({ ...base, waitingFor: 'input needed' }));
  assert.notEqual(episode, externalWaitingEpisode({ ...base, statusUpdatedAt: 2_000 }));
  assert.notEqual(episode, externalWaitingEpisode({ ...base, pid: 43 }));
});

test('only an interactive writer blocked on the reader is waiting', () => {
  assert.equal(isInteractiveWaiting({ source: 'terminal', held: true, busy: false }), true);
  assert.equal(isInteractiveWaiting({ source: 'desktop', held: true, busy: false }), true);
  // Generating is not waiting, even though the turn is held.
  assert.equal(isInteractiveWaiting({ source: 'terminal', held: true, busy: true }), false);
  assert.equal(isInteractiveWaiting({ source: 'terminal', held: false, busy: false }), false);
  // Hermit itself is an SDK app; a generic external row proves nothing.
  assert.equal(isInteractiveWaiting({ source: 'external', held: true, busy: false }), false);
  assert.equal(isInteractiveWaiting(undefined), false);
});
