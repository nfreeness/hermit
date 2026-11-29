import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A conversation's permission mode has two possible records in the transcript:
 * the `permission-mode` row the CLI writes when the mode is switched mid-session,
 * and the `permissionMode` field every prompt row carries. A session that only
 * ever ran under the mode it was launched with has no switch row at all, so
 * without the prompt field its summary reported null and the UI fell back to
 * the default mode for a session that had been bypassing permissions all along.
 *
 * `store.ts` reads CLAUDE_CONFIG_DIR at import time, so the env has to be set
 * before the module graph loads.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-mode-test-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-mode');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseSessionFile } = await import('./store.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function row(session: string, value: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: session,
    cwd: '/private/tmp/hermit-mode',
    isSidechain: false,
    isMeta: false,
    ...value,
  });
}

function prompt(session: string, uuid: string, text: string, permissionMode: string, parent?: string): string {
  return row(session, {
    type: 'user',
    uuid,
    ...(parent ? { parentUuid: parent } : {}),
    promptId: `prompt-${uuid}`,
    timestamp: '2026-01-01T10:00:00.000Z',
    permissionMode,
    message: { role: 'user', content: text },
  });
}

function answer(session: string, uuid: string, parent: string): string {
  return row(session, {
    type: 'assistant',
    uuid,
    parentUuid: parent,
    timestamp: '2026-01-01T10:00:05.000Z',
    message: {
      id: `msg_${uuid}`,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'ok' }],
    },
  });
}

function parse(session: string, lines: string[]) {
  const file = path.join(projectDir, `${session}.jsonl`);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return parseSessionFile(file, session, false).summary;
}

test('a session that never switched modes takes the mode from its prompts', () => {
  const session = 'mode-from-prompt';
  const summary = parse(session, [prompt(session, 'u1', 'hello', 'bypassPermissions'), answer(session, 'a1', 'u1')]);
  assert.equal(summary.permissionMode, 'bypassPermissions');
});

test('an explicit switch row wins over the prompt it follows', () => {
  const session = 'mode-switched';
  const summary = parse(session, [
    prompt(session, 'u1', 'hello', 'bypassPermissions'),
    answer(session, 'a1', 'u1'),
    row(session, { type: 'permission-mode', permissionMode: 'acceptEdits' }),
    prompt(session, 'u2', 'again', 'acceptEdits'),
    answer(session, 'a2', 'u2'),
  ]);
  assert.equal(summary.permissionMode, 'acceptEdits');
});

test('a transcript with no mode anywhere still reports null', () => {
  const session = 'mode-unknown';
  const summary = parse(session, [
    row(session, {
      type: 'user',
      uuid: 'u1',
      promptId: 'p1',
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: 'hello' },
    }),
    answer(session, 'a1', 'u1'),
  ]);
  assert.equal(summary.permissionMode, null);
});

test('entering plan records the base and leaving it clears the base', () => {
  const session = 'mode-plan-base';
  const summary = parse(session, [
    prompt(session, 'u1', 'hello', 'acceptEdits'),
    answer(session, 'a1', 'u1'),
    prompt(session, 'u2', 'plan this', 'plan', 'a1'),
    answer(session, 'a2', 'u2'),
    prompt(session, 'u3', 'do it', 'auto', 'a2'),
    answer(session, 'a3', 'u3'),
  ]);
  assert.equal(summary.permissionMode, 'auto');
  assert.equal(summary.planBaseMode, null);
});

test('the summary keeps the base from while plan was active', () => {
  const session = 'mode-plan-open';
  const summary = parse(session, [
    prompt(session, 'u1', 'hello', 'auto'),
    answer(session, 'a1', 'u1'),
    prompt(session, 'u2', 'plan this', 'plan', 'a1'),
    answer(session, 'a2', 'u2'),
  ]);
  assert.equal(summary.permissionMode, 'plan');
  assert.equal(summary.planBaseMode, 'auto');
});

test('a plan entered after bypass keeps the session bypass fact', () => {
  const session = 'mode-plan-bypass';
  const summary = parse(session, [
    prompt(session, 'u1', 'hello', 'bypassPermissions'),
    answer(session, 'a1', 'u1'),
    prompt(session, 'u2', 'plan this', 'plan', 'a1'),
    answer(session, 'a2', 'u2'),
  ]);
  assert.equal(summary.permissionMode, 'plan');
  assert.equal(summary.planBaseMode, 'bypassPermissions');
  assert.equal(summary.bypassAvailable, true);
});

test('bypass stays a session fact after the mode moves on', () => {
  const session = 'mode-bypass-history';
  const summary = parse(session, [
    prompt(session, 'u1', 'hello', 'bypassPermissions'),
    answer(session, 'a1', 'u1'),
    prompt(session, 'u2', 'again', 'default', 'a1'),
    answer(session, 'a2', 'u2'),
  ]);
  assert.equal(summary.permissionMode, 'default');
  assert.equal(summary.bypassAvailable, true);
});

test('a non-prompt row cannot overwrite the observed mode', () => {
  const session = 'mode-injected';
  const summary = parse(session, [
    prompt(session, 'u1', 'hello', 'auto'),
    answer(session, 'a1', 'u1'),
    row(session, {
      type: 'user',
      uuid: 'u2',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:06.000Z',
      permissionMode: 'plan',
      isMeta: true,
      message: { role: 'user', content: '<command-name>/compact</command-name>' },
    }),
  ]);
  assert.equal(summary.permissionMode, 'auto');
  assert.equal(summary.planBaseMode, null);
});
