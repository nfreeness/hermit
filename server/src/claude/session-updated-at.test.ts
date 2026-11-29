import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * `SessionSummary.updatedAt` is the sidebar's "last updated" key. It must be
 * the latest human prompt, so a resume that only rewrites bookkeeping rows
 * cannot pull an old conversation back to the top.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-updated-at-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-updated');
fs.mkdirSync(projectDir, { recursive: true });

const { parseSessionFile } = await import('./parser.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

type Row = Record<string, unknown>;

function prompt(uuid: string, timestamp: string, text: string, extra: Row = {}): Row {
  return {
    type: 'user',
    uuid,
    timestamp,
    isSidechain: false,
    userType: 'external',
    cwd: '/tmp/updated',
    message: { role: 'user', content: text },
    ...extra,
  };
}

function reply(uuid: string, parentUuid: string, timestamp: string): Row {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp,
    isSidechain: false,
    cwd: '/tmp/updated',
    message: {
      id: `msg-${uuid}`,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'done' }],
    },
  };
}

function bookkeeping(): Row {
  return { type: 'cost-state', sessionId: 'ignored', totalCostUSD: 0 };
}

function write(id: string, rows: Row[], mtime?: string): string {
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  if (mtime) fs.utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

test('bookkeeping rows and a fresh mtime do not move the last prompt', () => {
  const file = write(
    'resumed',
    [
      prompt('u1', '2026-11-05T13:14:58.000Z', 'ship the docs'),
      reply('a1', 'u1', '2026-11-05T13:15:14.000Z'),
      bookkeeping(),
    ],
    // The CLI rewrote session state without adding a message.
    '2026-11-14T15:07:00.000Z',
  );

  const summary = parseSessionFile(file, 'resumed').summary;
  assert.equal(summary.updatedAt, '2026-11-05T13:14:58.000Z');
  assert.equal(summary.updatedAt, summary.createdAt);
});

test('assistant replies and tool results are not prompts', () => {
  const file = write('replies-only', [
    prompt('u1', '2026-11-05T13:00:00.000Z', 'hello'),
    {
      type: 'user',
      uuid: 'tool-result',
      parentUuid: 'a1',
      timestamp: '2026-11-05T13:05:00.000Z',
      isSidechain: false,
      userType: 'external',
      cwd: '/tmp/updated',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      },
    },
    reply('a1', 'u1', '2026-11-05T13:06:00.000Z'),
  ]);

  const summary = parseSessionFile(file, 'replies-only').summary;
  assert.equal(summary.updatedAt, '2026-11-05T13:00:00.000Z');
});

test('a sidechain prompt belongs to the subagent, not the parent list', () => {
  const file = write('sidechain', [
    prompt('u1', '2026-11-05T13:00:00.000Z', 'parent prompt'),
    prompt('sub', '2026-11-05T14:00:00.000Z', 'subagent prompt', { isSidechain: true }),
  ]);

  const summary = parseSessionFile(file, 'sidechain').summary;
  assert.equal(summary.updatedAt, '2026-11-05T13:00:00.000Z');
});

test('a transcript without a human prompt falls back to creation time', () => {
  const file = write(
    'no-prompt',
    [reply('a1', '', '2026-11-05T13:00:00.000Z'), bookkeeping()],
    '2026-11-14T15:07:00.000Z',
  );

  const summary = parseSessionFile(file, 'no-prompt').summary;
  assert.equal(summary.createdAt, '2026-11-05T13:00:00.000Z');
  assert.equal(summary.updatedAt, '2026-11-05T13:00:00.000Z');
});

test('an append advances only when it carries a new prompt', () => {
  const file = write('append', [prompt('u1', '2026-11-05T13:00:00.000Z', 'first')]);
  assert.equal(parseSessionFile(file, 'append').summary.updatedAt, '2026-11-05T13:00:00.000Z');

  // Resume-style append: no timestamp, fresh mtime. The cached parse path
  // sees the size change but must keep the old ranking.
  fs.appendFileSync(file, `${JSON.stringify(bookkeeping())}\n`);
  fs.utimesSync(file, new Date('2026-11-14T15:07:00.000Z'), new Date('2026-11-14T15:07:00.000Z'));
  assert.equal(parseSessionFile(file, 'append').summary.updatedAt, '2026-11-05T13:00:00.000Z');

  fs.appendFileSync(file, `${JSON.stringify(prompt('u2', '2026-11-14T16:00:00.000Z', 'second'))}\n`);
  assert.equal(parseSessionFile(file, 'append').summary.updatedAt, '2026-11-14T16:00:00.000Z');
});
