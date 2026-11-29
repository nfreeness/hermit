import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The runner module resolves config at import time; a temp state dir keeps the
// test from touching the real instance.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-runner-prompt-test-'));
process.env.HERMIT_STATE_DIR = stateDir;

const { toSdkSystemPrompt } = await import('./claude-runner.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('the Claude Code preset stays the CLI preset', () => {
  assert.deepEqual(toSdkSystemPrompt({ kind: 'preset' }), { type: 'preset', preset: 'claude_code' });
});

test('the minimal prompt sends no systemPrompt at all', () => {
  // Omitting the field is what the CLI does; an empty string is a different
  // request and would change the cached prefix.
  assert.equal(toSdkSystemPrompt({ kind: 'none' }), undefined);
});

test('a custom prompt replaces the default verbatim', () => {
  assert.deepEqual(toSdkSystemPrompt({ kind: 'custom', text: 'exact bytes\n' }), {
    type: 'custom',
    prompt: 'exact bytes\n',
  });
});

test('append keeps the preset and adds the text', () => {
  assert.deepEqual(toSdkSystemPrompt({ kind: 'append', text: 'extra' }), {
    type: 'preset',
    preset: 'claude_code',
    append: 'extra',
  });
});
