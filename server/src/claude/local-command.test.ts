import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Local command output is not a model reply. The CLI writes it to the
 * transcript as `system/local_command` (newer shape) or as a tagged event on
 * the live channel; the UI shows it as a notice so opening a transcript after
 * a local command does not drop the output.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-local-command-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-local-command');
fs.mkdirSync(projectDir, { recursive: true });

const { parseSessionFile } = await import('./parser.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const base = { sessionId: 's', cwd: '/tmp/local-command' };

function write(id: string, rows: Record<string, unknown>[]): string {
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function prompt(uuid: string, timestamp: string, text = '/code-review feat/example'): Record<string, unknown> {
  return {
    ...base,
    type: 'user',
    uuid,
    timestamp,
    message: { role: 'user', content: text },
  };
}

function localCommand(
  uuid: string,
  parentUuid: string,
  timestamp: string,
  content: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...base,
    type: 'system',
    subtype: 'local_command',
    uuid,
    parentUuid,
    timestamp,
    level: 'info',
    content,
    ...extra,
  };
}

test('persisted local_command stdout becomes a notice on the prompt turn', () => {
  const text = '15 findings (11 Important, 4 Nit):\n\n1. first\n2. second';
  const file = write('stdout', [
    prompt('u1', '2026-01-01T10:00:00.000Z'),
    localCommand('s1', 'u1', '2026-01-01T10:05:00.000Z', `<local-command-stdout>${text}</local-command-stdout>`),
  ]);
  const parsed = parseSessionFile(file, 'stdout', true);
  assert.equal(parsed.summary.messageCount, 1);
  assert.equal(parsed.substantive, true);
  const user = parsed.items.find((item) => item.kind === 'user');
  const notice = parsed.items.find((item) => item.kind === 'notice');
  assert.ok(user?.kind === 'user');
  assert.ok(notice?.kind === 'notice');
  assert.equal(notice.text, text);
  assert.equal(notice.level, 'info');
  assert.equal(notice.timestamp, '2026-01-01T10:05:00.000Z');
  assert.equal(notice.turnId, user.turnId);
});

test('persisted local_command stderr becomes an error notice', () => {
  const file = write('stderr', [
    prompt('u1', '2026-01-01T10:00:00.000Z'),
    localCommand(
      's1',
      'u1',
      '2026-01-01T10:05:00.000Z',
      '<local-command-stderr>Error: No messages to compact</local-command-stderr>',
    ),
  ]);
  const parsed = parseSessionFile(file, 'stderr', true);
  const notice = parsed.items.find((item) => item.kind === 'notice');
  assert.ok(notice?.kind === 'notice');
  assert.equal(notice.text, 'Error: No messages to compact');
  assert.equal(notice.level, 'error');
});

test('local_command command records are not rendered as output', () => {
  const file = write('record', [
    prompt('u1', '2026-01-01T10:00:00.000Z'),
    localCommand(
      's1',
      'u1',
      '2026-01-01T10:01:00.000Z',
      '<command-name>/model</command-name>\n            <command-message>model</command-message>',
    ),
    localCommand('s2', 'u1', '2026-01-01T10:02:00.000Z', '/plan'),
    localCommand('s3', 'u1', '2026-01-01T10:03:00.000Z', '<local-command-stdout>   </local-command-stdout>'),
  ]);
  const parsed = parseSessionFile(file, 'record', true);
  assert.equal(
    parsed.items.some((item) => item.kind === 'notice'),
    false,
  );
  assert.equal(
    parsed.items.some((item) => item.kind === 'user' && item.text === '/model'),
    false,
  );
});

test('a /context local_command still feeds the context snapshot, not a notice', () => {
  const file = write('context', [
    prompt('u1', '2026-01-01T10:00:00.000Z'),
    localCommand(
      's1',
      'u1',
      '2026-01-01T10:01:00.000Z',
      '<local-command-stdout>## Context Usage\n\n**Tokens:** 7.5k / 200k (4%)</local-command-stdout>',
      {
        contextUsage: {
          model: 'claude-sonnet-4-6',
          total_tokens: 7_500,
          raw_max_tokens: 272_000,
          percentage: 3,
          categories: [{ name: 'System tools', tokens: 5_000, kind: 'used' }],
        },
      },
    ),
  ]);
  const parsed = parseSessionFile(file, 'context', true);
  assert.ok(parsed.summary.context);
  assert.equal(
    parsed.items.some((item) => item.kind === 'notice'),
    false,
  );
});

test('live local_command_output keeps its output and unwraps tags when present', () => {
  const file = write('live', [
    prompt('u1', '2026-01-01T10:00:00.000Z'),
    {
      ...base,
      type: 'system',
      subtype: 'local_command_output',
      uuid: 's1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T10:01:00.000Z',
      content: 'plain cost output',
    },
    {
      ...base,
      type: 'system',
      subtype: 'local_command_output',
      uuid: 's2',
      parentUuid: 'u1',
      timestamp: '2026-01-01T10:02:00.000Z',
      content: '<local-command-stderr>command failed</local-command-stderr>',
    },
  ]);
  const parsed = parseSessionFile(file, 'live', true);
  const notices = parsed.items.filter((item) => item.kind === 'notice');
  assert.equal(notices.length, 2);
  assert.ok(notices[0]?.kind === 'notice' && notices[1]?.kind === 'notice');
  assert.deepEqual(
    notices.map((item) => (item.kind === 'notice' ? [item.text, item.level] : null)),
    [
      ['plain cost output', 'info'],
      ['command failed', 'error'],
    ],
  );
});
