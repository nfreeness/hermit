import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * An appended transcript must produce exactly what a full parse of the same
 * bytes produces. The incremental path keeps parser state alive between calls,
 * so a drift here would silently corrupt history rather than fail loudly.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-incremental-test-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-incremental');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseSessionFile, __transcriptWeightForTests } = await import('./store.js');
const { configureParserCache } = await import('./parser.js');
configureParserCache({ bytes: 128 * 1024 * 1024, transcriptEntries: 8, detailEntries: 8, summaryEntries: 400 });

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const CWD = '/private/tmp/hermit-incremental';

function row(session: string, value: Record<string, unknown>): string {
  return `${JSON.stringify({
    sessionId: session,
    cwd: CWD,
    isSidechain: false,
    isMeta: false,
    ...value,
  })}\n`;
}

function user(
  session: string,
  uuid: string,
  promptId: string,
  text: string,
  timestamp: string,
  parent?: string,
): string {
  return row(session, {
    type: 'user',
    uuid,
    ...(promptId ? { promptId } : {}),
    ...(parent ? { parentUuid: parent } : {}),
    timestamp,
    message: { role: 'user', content: text },
  });
}

function assistant(
  session: string,
  uuid: string,
  messageId: string,
  content: unknown[],
  timestamp: string,
  parent: string,
): string {
  return row(session, {
    type: 'assistant',
    uuid,
    parentUuid: parent,
    timestamp,
    message: { id: messageId, model: 'claude-sonnet-5-5', content },
  });
}

function toolResult(
  session: string,
  uuid: string,
  toolUseId: string,
  text: string,
  timestamp: string,
  parent: string,
): string {
  return row(session, {
    type: 'user',
    uuid,
    parentUuid: parent,
    timestamp,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }],
    },
  });
}

function stamp(session: string, uuid: string, leafUuid: string): string {
  return row(session, { type: 'last-prompt', uuid, leafUuid });
}

function write(file: string, value: string): void {
  fs.writeFileSync(file, value);
}

function append(file: string, value: string): void {
  fs.appendFileSync(file, value);
}

const ROUND_ONE =
  user('s', 'u1', 'p1', '第一轮问题', '2026-01-01T00:00:00.000Z') +
  assistant(
    's',
    'a1',
    'msg_1',
    [
      { type: 'text', text: '先看一下。' },
      { type: 'tool_use', id: 'tool_1', name: 'Read', input: { path: '/tmp/x' } },
    ],
    '2026-01-01T00:00:01.000Z',
    'u1',
  ) +
  toolResult('s', 'r1', 'tool_1', '文件内容', '2026-01-01T00:00:02.000Z', 'a1') +
  assistant('s', 'a2', 'msg_2', [{ type: 'text', text: '读完了。' }], '2026-01-01T00:00:03.000Z', 'r1') +
  stamp('s', 'stamp1', 'a2');

const ROUND_TWO =
  user('s', 'u2', 'p2', '第二轮问题', '2026-01-01T00:01:00.000Z', 'a2') +
  assistant(
    's',
    'a3',
    'msg_3',
    [
      {
        type: 'tool_use',
        id: 'ask_1',
        name: 'AskUserQuestion',
        input: { questions: [{ question: '选哪个？', options: ['A', 'B'] }] },
      },
    ],
    '2026-01-01T00:01:01.000Z',
    'u2',
  ) +
  toolResult('s', 'r2', 'ask_1', 'A', '2026-01-01T00:01:02.000Z', 'a3') +
  assistant('s', 'a4', 'msg_4', [{ type: 'text', text: '收到 A。' }], '2026-01-01T00:01:03.000Z', 'r2') +
  stamp('s', 'stamp2', 'a4') +
  row('s', {
    type: 'system',
    subtype: 'turn_duration',
    uuid: 'd1',
    timestamp: '2026-01-01T00:01:04.000Z',
    durationMs: 4000,
  });

function fixture(name: string): string {
  const file = path.join(projectDir, `${name}.jsonl`);
  write(file, ROUND_ONE);
  return file;
}

function parse(file: string, id: string) {
  return parseSessionFile(file, id, true);
}

test('appending a turn matches a full parse of the same bytes', () => {
  const full = path.join(projectDir, 'full.jsonl');
  write(full, ROUND_ONE + ROUND_TWO);
  const expected = parse(full, 'full-session');

  const incremental = fixture('incremental');
  parse(incremental, 'incremental-session');
  append(incremental, ROUND_TWO);
  const actual = parse(incremental, 'incremental-session');

  assert.deepEqual(actual.items, expected.items);
  assert.deepEqual(actual.turns, expected.turns);
  assert.equal(actual.summary.messageCount, expected.summary.messageCount);
  assert.equal(actual.summary.title, expected.summary.title);
  assert.equal(actual.summary.model, expected.summary.model);
});

test('a rewind falls back to a full read', () => {
  const rewind = stamp('s', 'stamp-rewind', 'u1');
  const full = path.join(projectDir, 'rewind-full.jsonl');
  write(full, ROUND_ONE + ROUND_TWO + rewind);
  const expected = parse(full, 'rewind-full-session');

  const file = fixture('rewind');
  parse(file, 'rewind-session');
  append(file, ROUND_TWO);
  parse(file, 'rewind-session');
  append(file, rewind);
  const actual = parse(file, 'rewind-session');

  assert.deepEqual(actual.items, expected.items);
  assert.deepEqual(actual.turns, expected.turns);
  assert.equal(actual.summary.messageCount, expected.summary.messageCount);
});

test('an append weighs what a full read of the same bytes weighs', () => {
  // Both appends fill in objects that already existed: the second row of a
  // split assistant message pushes blocks onto the item from the first row,
  // and a tool result lands on a tool block created a batch earlier. Weighing
  // only the new items would undercount those bytes and let the cache grow
  // past its budget.
  const toolUse =
    user('s', 'u1', 'p1', '看一下', '2026-01-01T00:00:00.000Z') +
    assistant(
      's',
      'a1',
      'msg_1',
      [
        { type: 'thinking', thinking: '先想想' },
        { type: 'tool_use', id: 'tool_9', name: 'Read', input: { path: '/tmp/x' } },
      ],
      '2026-01-01T00:00:01.000Z',
      'u1',
    ) +
    stamp('s', 'stamp1', 'a1');
  const splitTail =
    assistant('s', 'a2', 'msg_1', [{ type: 'text', text: 'x'.repeat(4000) }], '2026-01-01T00:00:02.000Z', 'a1') +
    stamp('s', 'stamp2', 'a2');
  const result =
    toolResult('s', 'r1', 'tool_9', 'y'.repeat(8000), '2026-01-01T00:00:03.000Z', 'a2') + stamp('s', 'stamp3', 'r1');
  // One batch that creates a tool block and fills it in: the item is weighed
  // whole, so its result must not also arrive as a delta.
  const sameBatch =
    assistant(
      's',
      'a3',
      'msg_2',
      [{ type: 'tool_use', id: 'tool_8', name: 'Read', input: { path: '/tmp/y' } }],
      '2026-01-01T00:00:04.000Z',
      'r1',
    ) +
    toolResult('s', 'r2', 'tool_8', 'z'.repeat(3000), '2026-01-01T00:00:05.000Z', 'a3') +
    stamp('s', 'stamp4', 'r2');
  // The same batch creates a block inside an item from an earlier append (one
  // message split across rows) and fills it: the item's delta already carries
  // the block, so the block's own delta must not be added on top.
  const splitToolHead =
    assistant('s', 'a4', 'msg_3', [{ type: 'thinking', thinking: '再想想' }], '2026-01-01T00:00:06.000Z', 'r2') +
    stamp('s', 'stamp5', 'a4');
  const splitToolUse =
    assistant(
      's',
      'a5',
      'msg_3',
      [{ type: 'tool_use', id: 'tool_7', name: 'Read', input: { path: '/tmp/z' } }],
      '2026-01-01T00:00:07.000Z',
      'a4',
    ) +
    toolResult('s', 'r3', 'tool_7', 'w'.repeat(5000), '2026-01-01T00:00:08.000Z', 'a5') +
    stamp('s', 'stamp6', 'r3');

  const full = path.join(projectDir, 'weigh-full.jsonl');
  write(full, toolUse + splitTail + result + sameBatch + splitToolHead + splitToolUse);
  parse(full, 'weigh-full-session');
  const expected = __transcriptWeightForTests(full);
  assert.ok(expected && expected > 0);

  const file = path.join(projectDir, 'weigh.jsonl');
  write(file, toolUse);
  parse(file, 'weigh-session');
  append(file, splitTail);
  parse(file, 'weigh-session');
  append(file, result);
  parse(file, 'weigh-session');
  append(file, sameBatch);
  parse(file, 'weigh-session');
  append(file, splitToolHead);
  parse(file, 'weigh-session');
  append(file, splitToolUse);
  parse(file, 'weigh-session');

  assert.equal(__transcriptWeightForTests(file), expected);
});

test('settling an interrupted turn keeps the incremental weight exact', () => {
  const turn =
    user('s', 'u1', 'p1', '改一下', '2026-01-01T00:00:00.000Z') +
    assistant(
      's',
      'a1',
      'msg_1',
      [{ type: 'tool_use', id: 'tool_1', name: 'Edit', input: {} }],
      '2026-01-01T00:00:00.500Z',
      'u1',
    ) +
    row('s', {
      type: 'user',
      uuid: 'r1',
      parentUuid: 'a1',
      promptId: 'p1',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'ok' }],
      },
      toolUseResult: {
        filePath: `${CWD}/edited.txt`,
        structuredPatch: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+x'] }],
      },
    });
  const interrupt =
    row('s', {
      type: 'user',
      uuid: 'u2',
      parentUuid: 'r1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'user', content: '[Request interrupted by user]' },
    }) + stamp('s', 'stamp1', 'u2');

  const full = path.join(projectDir, 'abort-full.jsonl');
  write(full, turn + interrupt);
  const expected = parse(full, 'abort-full-session');
  const expectedWeight = __transcriptWeightForTests(full);
  assert.deepEqual(expected.turns[0]?.changes?.partial, ['interrupted']);

  const file = path.join(projectDir, 'abort.jsonl');
  write(file, turn);
  parse(file, 'abort-session');
  append(file, interrupt);
  const actual = parse(file, 'abort-session');

  assert.deepEqual(actual.turns, expected.turns);
  assert.equal(__transcriptWeightForTests(file), expectedWeight);
});

test('a file without a trailing newline is re-read in full next time', () => {
  const partial = ROUND_ONE.trimEnd();
  const full = path.join(projectDir, 'partial-full.jsonl');
  write(full, `${partial}\n${ROUND_TWO}`);
  const expected = parse(full, 'partial-full-session');

  const file = path.join(projectDir, 'partial.jsonl');
  write(file, partial);
  parse(file, 'partial-session');
  append(file, `\n${ROUND_TWO}`);
  const actual = parse(file, 'partial-session');

  assert.deepEqual(actual.items, expected.items);
  assert.deepEqual(actual.turns, expected.turns);
});
