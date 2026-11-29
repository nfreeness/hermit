import assert from 'node:assert/strict';
import test from 'node:test';
import { watchTarget } from './watch-policy.js';

test('an idle session write reaches the read model', () => {
  assert.equal(watchTarget({ running: false, subagentFile: false, listed: true }), 'session');
});

test('a listed live run keeps its own refresh schedule', () => {
  assert.equal(watchTarget({ running: true, subagentFile: false, listed: true }), 'skip');
});

test('a live run the projection does not list yet still reaches the read model', () => {
  // This is the first substantive row of a new conversation: without the write
  // the sidebar stays empty until `turn_end`.
  assert.equal(watchTarget({ running: true, subagentFile: false, listed: false }), 'session');
});

test('a subagent file wakes the agent list, never the parent transcript', () => {
  assert.equal(watchTarget({ running: false, subagentFile: true, listed: true }), 'subagent');
  assert.equal(watchTarget({ running: false, subagentFile: true, listed: false }), 'subagent');
});

test('a live run’s subagent writes stay with the run', () => {
  assert.equal(watchTarget({ running: true, subagentFile: true, listed: false }), 'skip');
});
