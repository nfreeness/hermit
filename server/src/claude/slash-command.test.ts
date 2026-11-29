import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Skill commands reach the model as one user row whose tags are written in a
 * different order than a terminal command: `<command-message>` first. The
 * reader must treat both orders as the reader's own prompt: the session title
 * and the list's last-activity clock depend on it.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-slash-command-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-slash');
fs.mkdirSync(projectDir, { recursive: true });

const { parseSessionFile, isPromptRow } = await import('./parser.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const base = { sessionId: 's', cwd: '/tmp/slash' };

function write(id: string, rows: Record<string, unknown>[]): string {
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function commandRow(content: string): Record<string, unknown> {
  return {
    ...base,
    type: 'user',
    uuid: 'u1',
    timestamp: '2026-01-01T10:05:00.000Z',
    message: { role: 'user', content },
  };
}

const messageFirst =
  '<command-message>humanizer</command-message>\n<command-name>/humanizer</command-name>\n<command-args>看看设置界面</command-args>';

test('a skill command written message-first titles the session', () => {
  const file = write('skill-row', [
    commandRow(messageFirst),
    {
      ...base,
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T10:05:05.000Z',
      message: {
        id: 'm1',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: '好' }],
      },
    },
  ]);
  const parsed = parseSessionFile(file, 'skill-row', true, false);
  assert.equal(parsed.summary.title, '/humanizer 看看设置界面');
  assert.equal(parsed.summary.messageCount, 2);
  assert.equal(parsed.substantive, true);
  const user = parsed.items.find((item) => item.kind === 'user');
  assert.equal(user?.kind === 'user' ? user.text : undefined, '/humanizer 看看设置界面');
});

test('a command row advances the list clock', () => {
  // Without the command the only timestamps are the CLI's own init rows, so the
  // fallback is the file's creation time; the prompt must win.
  const file = write('clock', [
    {
      ...base,
      type: 'system',
      subtype: 'init',
      uuid: 'sys',
      timestamp: '2026-01-01T10:00:00.000Z',
    },
    commandRow(messageFirst),
  ]);
  const parsed = parseSessionFile(file, 'clock', false, false);
  assert.equal(parsed.summary.updatedAt, '2026-01-01T10:05:00.000Z');
});

test('both command row orders are prompts; injected rows are not', () => {
  assert.equal(isPromptRow(commandRow(messageFirst)), true);
  assert.equal(
    isPromptRow(commandRow('<command-name>/model</command-name>  <command-message>model</command-message>')),
    true,
  );
  // The CLI's own output and skill bodies are not the reader's message.
  assert.equal(isPromptRow(commandRow('<local-command-stdout>Set model</local-command-stdout>')), false);
  assert.equal(isPromptRow(commandRow('<command-message>no name</command-message>')), false);
});

test('the skill body row does not add a second message', () => {
  // The real shape: the command row, an isMeta skill body, then the reply.
  // The body is CLI-provided context, not something the reader sent.
  const file = write('skill-body', [
    commandRow(messageFirst),
    {
      ...base,
      type: 'user',
      uuid: 'u2',
      parentUuid: 'u1',
      isMeta: true,
      timestamp: '2026-01-01T10:05:00.500Z',
      message: { role: 'user', content: 'Base directory for this skill: …' },
    },
    {
      ...base,
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u2',
      timestamp: '2026-01-01T10:05:05.000Z',
      message: {
        id: 'm1',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: '好' }],
      },
    },
  ]);
  const parsed = parseSessionFile(file, 'skill-body', true, false);
  assert.equal(parsed.summary.messageCount, 2);
  assert.equal(parsed.summary.title, '/humanizer 看看设置界面');
});

test('a command with no reply is not yet a conversation', () => {
  // The read model drops non-substantive transcripts (a `/model` or `/usage`
  // session must not appear in the sidebar). A command-first session therefore
  // becomes listable when the model answers, not when the row is written.
  const file = write('command-only', [commandRow(messageFirst)]);
  const parsed = parseSessionFile(file, 'command-only', false, false);
  assert.equal(parsed.summary.messageCount, 1);
  assert.equal(parsed.substantive, false);
  assert.equal(parsed.summary.title, '/humanizer 看看设置界面');
});
