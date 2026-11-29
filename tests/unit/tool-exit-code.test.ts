import assert from 'node:assert/strict';
import test from 'node:test';
import { toolExitCode } from '../../web/src/utils/tools.ts';

test('a failed Bash result names its exit status on the first line', () => {
  assert.equal(toolExitCode('Bash', 'Exit code 1\nnode:internal/modules: error'), 1);
  assert.equal(toolExitCode('Bash', 'Exit code 137'), 137);
  assert.equal(toolExitCode('Bash', 'Exit code -1\n'), -1);
});

test('only the first line counts as the exit status', () => {
  assert.equal(toolExitCode('Bash', 'building...\nExit code 2'), null);
  assert.equal(toolExitCode('Bash', 'Exit code 1: see the log'), null);
});

test('tools without a shell exit status have none', () => {
  assert.equal(toolExitCode('Read', 'Exit code 1'), null);
  assert.equal(toolExitCode('Edit', '<tool_use_error>No changes to make.</tool_use_error>'), null);
});

test('a missing or unrelated result has no exit status', () => {
  assert.equal(toolExitCode('Bash', undefined), null);
  assert.equal(toolExitCode('Bash', ''), null);
  assert.equal(toolExitCode('Bash', 'Exit code'), null);
});
