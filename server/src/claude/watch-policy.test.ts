import assert from 'node:assert/strict';
import test from 'node:test';
import { watchTarget } from './watch-policy.js';

test('an idle session write reaches the read model', () => {
  assert.equal(watchTarget({ running: false, subagentFile: false }), 'session');
});

test('a live run is still observed for appended title rows', () => {
  // The run refreshes its own content, but it cannot report a title the CLI
  // appends on its own; the read model judges the append and skips the parse.
  assert.equal(watchTarget({ running: true, subagentFile: false }), 'session');
});

test('a subagent file wakes the agent list, never the parent transcript', () => {
  assert.equal(watchTarget({ running: false, subagentFile: true }), 'subagent');
});

test('a live run’s subagent writes stay with the run', () => {
  assert.equal(watchTarget({ running: true, subagentFile: true }), 'skip');
});
