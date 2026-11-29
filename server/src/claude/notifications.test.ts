import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A background task's wake-up row is addressed to the model, not typed by the
 * user. Rendered as-is it becomes a raw `<task-notification>` bubble and a turn
 * of its own — and the CLI's "No response requested." repair row becomes the
 * reply. Both must stay out of the conversation; the real answer that follows
 * belongs to the prompt that started the work.
 *
 * `store.ts` reads CLAUDE_CONFIG_DIR at import time, so the env has to be set
 * before the module graph loads.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-notifications-test-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-notifications');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseSessionFile } = await import('./store.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const SESSION = 'notification-fixture-0001';
const PROMPT_ID = 'prompt-1';

function row(value: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: SESSION,
    cwd: '/private/tmp/hermit-notifications',
    isSidechain: false,
    isMeta: false,
    ...value,
  });
}

const NOTIFICATION = [
  '<task-notification>',
  '<task-id>a6bc5c80aae5ac8ad</task-id>',
  '<status>completed</status>',
  '<summary>reviewed the server</summary>',
  '</task-notification>',
].join('\n');

const lines = [
  row({
    type: 'user',
    uuid: 'u1',
    parentUuid: 'root-1',
    promptId: PROMPT_ID,
    timestamp: '2026-01-01T10:00:00.000Z',
    message: { role: 'user', content: '让三个 agent 并行审查' },
  }),
  row({
    type: 'assistant',
    uuid: 'a1',
    parentUuid: 'u1',
    timestamp: '2026-01-01T10:00:05.000Z',
    message: {
      id: 'msg_1',
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: '三个审查 agent 已在后台运行' }],
    },
  }),
  // A notification the CLI absorbs mid-turn: it arrives as a queued command,
  // not as a user row, and must be filtered the same way.
  row({
    type: 'attachment',
    uuid: 'q1',
    parentUuid: 'a1',
    timestamp: '2026-01-01T10:04:00.000Z',
    attachment: {
      type: 'queued_command',
      prompt: NOTIFICATION,
      source_uuid: 'queued-notification-1',
      delivery_id: 'delivery-1',
    },
  }),
  // The CLI's wake-up row: model-addressed, not user input.
  row({
    type: 'user',
    uuid: 'n1',
    parentUuid: 'a1',
    promptId: 'notification-prompt',
    timestamp: '2026-01-01T10:05:00.000Z',
    origin: { kind: 'task-notification' },
    promptSource: 'system',
    queueTranscriptOnly: true,
    message: { role: 'user', content: NOTIFICATION },
  }), // The repair row a notification-only turn leaves behind.
  row({
    type: 'assistant',
    uuid: 's1',
    parentUuid: 'n1',
    timestamp: '2026-01-01T10:05:20.000Z',
    message: {
      id: 'msg_synthetic',
      model: '<synthetic>',
      content: [{ type: 'text', text: 'No response requested.' }],
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  }),
  // The model's real follow-up after the agent finished.
  row({
    type: 'assistant',
    uuid: 'a2',
    parentUuid: 's1',
    timestamp: '2026-01-01T10:05:30.000Z',
    message: {
      id: 'msg_2',
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: '三个 agent 都完成了' }],
    },
  }),
];

const file = path.join(projectDir, `${SESSION}.jsonl`);
fs.writeFileSync(file, lines.join('\n') + '\n');

test('a task notification is not a user turn', () => {
  const parsed = parseSessionFile(file, SESSION, true);
  const users = parsed.items.filter((item) => item.kind === 'user');
  assert.equal(users.length, 1);
  assert.equal(users[0]?.kind === 'user' ? users[0].text : '', '让三个 agent 并行审查');
  assert.equal(parsed.turns.length, 1, 'the notification must not open a turn');
  assert.equal(parsed.turns[0]?.id, 'u1');
  // Neither the direct row nor the mid-turn queued command counts as a prompt.
  assert.equal(parsed.summary.messageCount, 3);
});

test('the repair row is not rendered as an answer', () => {
  const parsed = parseSessionFile(file, SESSION, true);
  const texts = parsed.items.flatMap((item) =>
    item.kind === 'assistant' ? item.blocks.flatMap((block) => (block.kind === 'text' ? [block.text] : [])) : [],
  );
  assert.ok(!texts.some((text) => text.includes('No response requested.')));
  assert.equal(parsed.summary.model, 'claude-sonnet-5-5');
});

test("the follow-up answer stays in the prompt's turn", () => {
  const parsed = parseSessionFile(file, SESSION, true);
  const followUp = parsed.items.find(
    (item) =>
      item.kind === 'assistant' &&
      item.blocks.some((block) => block.kind === 'text' && block.text === '三个 agent 都完成了'),
  );
  assert.ok(followUp);
  assert.equal(followUp.turnId, 'u1');
});
