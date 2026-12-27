import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatSessionReferenceMention, renderSessionReferenceContext } from '@hermit/protocol/session-reference';
import { buildViewGraph, invalidateSession, isPromptRow, parseForIndex, parseSessionFile } from './parser.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-claude-reference-filter-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-reference-filter');
fs.mkdirSync(projectDir, { recursive: true });
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const ENVELOPE = renderSessionReferenceContext('{"entries":[{"secret":"SECRET_SNAPSHOT"}]}');
const HOOK_ENVELOPE = renderSessionReferenceContext('{"entries":[{"secret":"SECRET_HOOK"}]}');
const MENTION = formatSessionReferenceMention({ sessionId: 's1', label: 'S1' });

let seq = 0;
function stamp(): string {
  seq += 1;
  return `2026-11-01T10:${String(Math.floor(seq / 60)).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}.000Z`;
}

function base(type: string, uuid: string, parentUuid?: string, extra: Record<string, unknown> = {}) {
  return {
    type,
    uuid,
    sessionId: 'ref-filter',
    cwd: '/tmp/ref-filter',
    timestamp: stamp(),
    ...(parentUuid ? { parentUuid } : {}),
    ...extra,
  };
}

function user(uuid: string, content: unknown, parentUuid?: string, extra: Record<string, unknown> = {}) {
  return base('user', uuid, parentUuid, {
    promptId: `p-${uuid}`,
    message: { role: 'user', content },
    ...extra,
  });
}

function assistant(uuid: string, text: string, parentUuid?: string) {
  return base('assistant', uuid, parentUuid, {
    message: {
      id: `m-${uuid}`,
      model: 'claude-sonnet-5-6',
      content: [{ type: 'text', text }],
    },
  });
}

function writeTranscript(id: string, rows: unknown[]): string {
  invalidateSession(id);
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function userTexts(items: ReturnType<typeof parseSessionFile>['items']): string[] {
  return items.filter((item) => item.kind === 'user').map((item) => (item as { text: string }).text);
}

test('string and block user messages strip the complete envelope before items, titles and search', () => {
  const id = 'filter-basic';
  const file = writeTranscript(id, [user('u1', `看下 ${MENTION}\n${ENVELOPE}`), assistant('a1', '回复内容', 'u1')]);
  const detail = parseSessionFile(file, id, true);
  assert.deepEqual(userTexts(detail.items), [`看下 ${MENTION}`]);
  assert.ok(!JSON.stringify(detail).includes('SECRET_SNAPSHOT'));
  assert.equal(detail.summary.title, `看下 @S1`);
  const index = parseForIndex(file, id, true);
  assert.ok(!(index.units ?? []).some((unit) => unit.text.includes('SECRET_SNAPSHOT')));
  assert.ok((index.units ?? []).some((unit) => unit.text.includes('看下 @S1')));

  const blockId = 'filter-blocks';
  const blockFile = writeTranscript(blockId, [
    user('b1', [
      { type: 'text', text: `继续 ${ENVELOPE}` },
      { type: 'text', text: ENVELOPE },
    ]),
    user(
      'b2',
      [
        { type: 'text', text: '第二问' },
        { type: 'text', text: ENVELOPE },
      ],
      'b1',
    ),
    assistant('b3', '收到', 'b2'),
  ]);
  const blockDetail = parseSessionFile(blockFile, blockId, true);
  assert.deepEqual(userTexts(blockDetail.items), ['继续', '第二问']);
  assert.ok(!JSON.stringify(blockDetail).includes('SECRET_SNAPSHOT'));
  assert.equal(blockDetail.summary.title, '继续');
});

test('graph preview filters top-level text without scanning tool_result contents', () => {
  const top = renderSessionReferenceContext('{"secret":"TOP_SECRET"}');
  const tool = renderSessionReferenceContext('{"visible":"TOOL_SECRET"}');
  const graph = buildViewGraph([
    {
      line: 1,
      row: base('user', 'u-preview', undefined, {
        message: {
          role: 'user',
          content: [
            { type: 'text', text: `hello\n${top}` },
            { type: 'tool_result', tool_use_id: 't1', content: `TOOL_SECRET visible\n${tool}` },
          ],
        },
      }),
    },
  ]);
  const row = graph.rows.get('u-preview') as { preview?: string } | undefined;
  assert.ok(row);
  assert.ok(row.preview?.includes('hello'));
  assert.ok(row.preview?.includes('TOOL_SECRET'), 'tool_result visible text stays visible');
  assert.equal(row.preview?.includes('TOP_SECRET'), false);
});

test('isPromptRow strips top-level envelopes and still treats tool results as non-prompts', () => {
  const row = (content: unknown) => ({
    type: 'user',
    message: { role: 'user', content },
  });
  assert.equal(isPromptRow(row(ENVELOPE)), false);
  assert.equal(isPromptRow(row(`${ENVELOPE}\nhello`)), true);
  assert.equal(isPromptRow(row([{ type: 'text', text: ENVELOPE }])), false);
  assert.equal(isPromptRow(row([{ type: 'text', text: `${ENVELOPE}\nhello` }])), true);
  assert.equal(
    isPromptRow(
      row([
        { type: 'text', text: 'hello' },
        { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
      ]),
    ),
    false,
  );
});

test('queued_command prompts strip envelopes, drop envelope-only commands and keep user text', () => {
  const id = 'filter-queued';
  const rows = [
    user('u1', 'hello'),
    assistant('a1', 'reply', 'u1'),
    base('attachment', 'q1', 'a1', {
      attachment: {
        type: 'queued_command',
        source_uuid: 'steer-1',
        prompt: [
          { type: 'text', text: `queued text\n${ENVELOPE}` },
          { type: 'text', text: ENVELOPE },
        ],
      },
    }),
    base('attachment', 'q2', 'q1', {
      attachment: {
        type: 'queued_command',
        source_uuid: 'steer-2',
        prompt: ENVELOPE,
      },
    }),
    base('attachment', 'q3', 'q2', {
      attachment: {
        type: 'queued_command',
        source_uuid: 'steer-3',
        prompt: [ENVELOPE],
      },
    }),
  ];
  const file = writeTranscript(id, rows);
  const detail = parseSessionFile(file, id, true);
  assert.deepEqual(userTexts(detail.items), ['hello', 'queued text']);
  assert.ok(!JSON.stringify(detail).includes('SECRET_SNAPSHOT'));
  const graph = buildViewGraph(rows.map((row, index) => ({ line: index + 1, row })));
  for (const uuid of ['q1', 'q2', 'q3']) {
    const graphRow = graph.rows.get(uuid) as { preview?: string; isPrompt?: boolean } | undefined;
    assert.ok(graphRow);
    assert.equal(graphRow.preview?.includes('SECRET_SNAPSHOT'), false);
  }
  assert.equal((graph.rows.get('q2') as { isPrompt?: boolean }).isPrompt, false);
});

test('legacy hook_additional_context attachments do not become items, previews or search text', () => {
  const id = 'filter-legacy-hook';
  const rows = [
    user('u1', 'hello'),
    assistant('a1', 'reply', 'u1'),
    base('attachment', 'legacy-hook', 'a1', {
      attachment: { type: 'hook_additional_context', content: [HOOK_ENVELOPE] },
    }),
  ];
  const file = writeTranscript(id, rows);
  const detail = parseSessionFile(file, id, true);
  assert.ok(!JSON.stringify(detail).includes('SECRET_HOOK'));
  const index = parseForIndex(file, id, true);
  assert.ok(!(index.units ?? []).some((unit) => unit.text.includes('SECRET_HOOK')));
  const graph = buildViewGraph(rows.map((row, index) => ({ line: index + 1, row })));
  assert.equal((graph.rows.get('legacy-hook') as { preview?: string }).preview, '');
});

test('an ai-title before any envelope is accepted even after a later referenced queued message', () => {
  const id = 'title-before-envelope';
  const file = writeTranscript(id, [
    user('u1', '普通问题'),
    base('ai-title', 't1', 'u1', { aiTitle: '运行时标题' }),
    assistant('a1', 'reply', 'u1'),
    base('attachment', 'q1', 'a1', {
      attachment: {
        type: 'queued_command',
        source_uuid: 'steer-1',
        prompt: `补充 ${MENTION}\n${ENVELOPE}`,
      },
    }),
    base('ai-title', 't2', 'q1', { aiTitle: '后来的标题' }),
  ]);
  const detail = parseSessionFile(file, id, true);
  assert.equal(detail.summary.title, '运行时标题');
});

test('an ai-title after a first prompt with a reference envelope is accepted and the first one wins', () => {
  const id = 'title-after-envelope';
  const file = writeTranscript(id, [
    user('u1', `真实问题\n${ENVELOPE}`),
    base('ai-title', 't1', 'u1', { aiTitle: 'AI 标题' }),
    base('ai-title', 't2', 'u1', { aiTitle: 'AI 标题二' }),
    assistant('a1', 'reply', 'u1'),
  ]);
  const detail = parseSessionFile(file, id, true);
  assert.equal(detail.summary.title, 'AI 标题');
  assert.ok(!JSON.stringify(detail).includes('SECRET_SNAPSHOT'));
});

test('custom-title still overrides envelope fallback and ai-title', () => {
  const id = 'title-custom';
  const file = writeTranscript(id, [
    user('u1', `真实问题\n${ENVELOPE}`),
    base('ai-title', 't1', 'u1', { aiTitle: 'AI 标题' }),
    base('custom-title', 't2', 'u1', { customTitle: '用户改名' }),
    assistant('a1', 'reply', 'u1'),
  ]);
  assert.equal(parseSessionFile(file, id, true).summary.title, '用户改名');
});

test('incremental append with a later referenced message keeps the accepted title', () => {
  const id = 'title-incremental';
  const file = writeTranscript(id, [
    user('u1', '普通问题'),
    base('ai-title', 't1', 'u1', { aiTitle: '首条标题' }),
    assistant('a1', 'reply', 'u1'),
  ]);
  const first = parseSessionFile(file, id, true);
  assert.equal(first.summary.title, '首条标题');
  const queued = base('attachment', 'q1', 'a1', {
    attachment: {
      type: 'queued_command',
      source_uuid: 'steer-incremental',
      prompt: `追加 ${MENTION}\n${ENVELOPE}`,
    },
  });
  fs.appendFileSync(file, `${JSON.stringify(queued)}\n`);
  const second = parseSessionFile(file, id, true);
  assert.equal(second.summary.title, '首条标题');
  assert.equal(JSON.stringify(second).includes('SECRET_SNAPSHOT'), false);
});
