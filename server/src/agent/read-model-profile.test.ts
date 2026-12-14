import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * The two builtin runtimes must declare the read behavior they actually have.
 * These values are what the watcher, the index worker and the external-turn
 * tracker consume; a mismatch here is a real behavior change, not a comment.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-profile-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.CODEX_HOME = path.join(root, 'codex');

const { readModelProfileFor } = await import('./registry.js');
const { parseIndexForBackend } = await import('./index-parse.js');
await import('../claude/backend.js');
await import('../codex/backend.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('Claude Code declares an appended title row and a native resume', () => {
  assert.deepEqual(readModelProfileFor('claude-code'), {
    transcript: 'native-jsonl',
    history: 'native',
    title: { source: 'appended-line', lineTypes: ['custom-title', 'ai-title'] },
    externalSessions: true,
    resume: 'native',
  });
});

test('Codex declares a first-message title, no registry and an adapter resume', () => {
  assert.deepEqual(readModelProfileFor('codex'), {
    transcript: 'rollout',
    history: 'native',
    title: { source: 'first-user-message' },
    externalSessions: false,
    resume: 'adapter',
    // The rollout keeps whole turns, so a message-level fork cuts at a turn id.
    forkCut: 'turnId',
  });
});

test('an undeclared runtime falls back to the Claude baseline, not a guess', () => {
  assert.equal(readModelProfileFor(null).transcript, 'native-jsonl');
  assert.equal(readModelProfileFor('not-registered' as never).title.source, 'appended-line');
});

test('an unimplemented transcript format is refused instead of parsed as jsonl', async () => {
  const profile = { ...readModelProfileFor('claude-code'), transcript: 'hermit-log' as const };
  assert.equal(await parseIndexForBackend(profile, path.join(root, 'missing.jsonl'), 'x', false), null);
});
