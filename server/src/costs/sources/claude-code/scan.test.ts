import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { SourceBatch, SourceFileRef } from '../../types.js';

/**
 * `config.ts` resolves the projects directory at import time, so the sandbox
 * is installed before the module graph loads.
 */
const root = mkdtempSync(path.join(tmpdir(), 'hermit-scan-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const { claudeCodeSource } = await import('./index.js');

const PROJECT_DIR = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-repo-alpha');
mkdirSync(PROJECT_DIR, { recursive: true });

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

let seq = 0;

function writeSession(rows: unknown[], options: { sessionId?: string; subagent?: boolean } = {}): string {
  seq += 1;
  const sessionId = options.sessionId ?? `session-${seq}`;
  const file = options.subagent
    ? path.join(PROJECT_DIR, sessionId, 'subagents', `agent-${seq}.jsonl`)
    : path.join(PROJECT_DIR, `${sessionId}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function ref(file: string): SourceFileRef {
  return { path: file, mtimeMs: 0, size: 0 };
}

async function parse(rows: unknown[], options: { sessionId?: string; subagent?: boolean } = {}): Promise<SourceBatch> {
  const batch = await claudeCodeSource.parseFile(ref(writeSession(rows, options)));
  assert.ok(batch, 'the transcript parses');
  return batch;
}

function user(text: string): unknown {
  return {
    type: 'user',
    uuid: `user-${seq}-${text}`,
    timestamp: '2026-01-05T10:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

function aiTitle(aiTitle: string): unknown {
  return { type: 'ai-title', aiTitle };
}

function customTitle(customTitle: string): unknown {
  return { type: 'custom-title', customTitle };
}

function titleOf(rows: unknown[]): Promise<string> {
  return parse(rows).then((batch) => batch.conversations[0]?.title ?? '');
}

function assistant(over: Record<string, unknown> = {}): unknown {
  return {
    type: 'assistant',
    uuid: 'row-uuid',
    timestamp: '2026-01-05T10:00:05.000Z',
    message: {
      id: 'msg_1',
      model: 'claude-sonnet-5-5',
      usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 56 },
      content: [{ type: 'text', text: '好的' }],
      ...over,
    },
  };
}

test('a relocated row re-homes the conversation to the latest target', async () => {
  const batch = await parse([
    { ...(user('hello') as object), cwd: '/repo/a' },
    { type: 'relocated', relocatedCwd: '/repo/b' },
    { ...(user('next') as object), cwd: '/repo/b' },
  ]);
  const conversation = batch.conversations[0];
  assert.equal(conversation?.projectPath, '/repo/b');
  assert.equal(conversation?.projectRelocated, true);
});

test('ordinary cwd rows do not mark the conversation as explicitly relocated', async () => {
  const batch = await parse([{ ...(user('hello') as object), cwd: '/repo/a' }]);
  const conversation = batch.conversations[0];
  assert.equal(conversation?.projectPath, '/repo/a');
  assert.equal(conversation?.projectRelocated, undefined);
});

test('an appended relocated row carries the new target and the explicit flag', async () => {
  const file = writeSession([{ ...(user('hello') as object), cwd: '/repo/a' }]);
  const initialRef = ref(file);
  const initial = await claudeCodeSource.parseFile(initialRef);
  assert.ok(initial);
  appendFileSync(
    file,
    `${JSON.stringify({ type: 'relocated', relocatedCwd: '/repo/b' })}\n${JSON.stringify({
      ...(user('next') as object),
      cwd: '/repo/b',
    })}\n`,
  );
  const suffix = await claudeCodeSource.parseFile(ref(file), {
    startOffset: initial.consumedBytes,
    eventBase: initial.events.length,
    expectedPrefixHash: initial.prefixHash,
  });
  assert.ok(suffix);
  assert.equal(suffix.conversations[0]?.projectPath, '/repo/b');
  assert.equal(suffix.conversations[0]?.projectRelocated, true);
});

test('ai-title wins over the first user message even when it is appended later', async () => {
  // Reproduces 750d7f1f: Claude Code appends `ai-title` after the first turn.
  const title = await titleOf([
    user('费用模块的按会话费用明细里，会话的标题能不能读取 hermit 的自定义标题'),
    aiTitle('费用明细读取 hermit 自定义标题'),
  ]);
  assert.equal(title, '费用明细读取 hermit 自定义标题');
});

test('custom-title wins over ai-title', async () => {
  const title = await titleOf([user('首条用户消息'), aiTitle('AI 标题'), customTitle('自定义标题')]);
  assert.equal(title, '自定义标题');
});

test('an ai-title appended after custom-title does not override it', async () => {
  const title = await titleOf([customTitle('自定义标题'), aiTitle('AI 标题'), user('首条用户消息')]);
  assert.equal(title, '自定义标题');
});

test('the last custom-title wins, because renames append', async () => {
  const title = await titleOf([user('首条用户消息'), customTitle('第一次重命名'), customTitle('第二次重命名')]);
  assert.equal(title, '第二次重命名');
});

test('the first user message is the fallback when no title row exists', async () => {
  const title = await titleOf([user('第一条消息'), user('第二条消息')]);
  assert.equal(title, '第一条消息');
});

test('an empty custom-title does not block ai-title', async () => {
  const title = await titleOf([user('首条用户消息'), customTitle('   '), aiTitle('AI 标题')]);
  assert.equal(title, 'AI 标题');
});

test('usage splits 5-minute and 1-hour cache writes the way the price table reads them', async () => {
  const batch = await parse([
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-01-05T10:00:00.000Z',
      message: {
        id: 'msg_split',
        model: 'claude-sonnet-5-5',
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 100,
          cache_creation: {
            ephemeral_5m_input_tokens: 40,
            ephemeral_1h_input_tokens: 60,
          },
        },
        content: [],
      },
    },
  ]);
  const event = batch.events[0];
  assert.ok(event);
  // The aggregate of `cache_creation_input_tokens` must not double-count the
  // 1-hour part once the split is present.
  assert.equal(event.tokens.cacheWrite, 40);
  assert.equal(event.tokens.cacheWrite1h, 60);
});

test('an older row without the split bills the whole aggregate at the 5-minute rate', async () => {
  // Pre-split rows only carry the aggregate; the 1-hour part cannot be
  // recovered from them, so it stays zero rather than being guessed.
  const batch = await parse([
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-01-05T10:00:00.000Z',
      message: {
        id: 'msg_old',
        model: 'claude-sonnet-5-5',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 100,
          cache_creation_1h_input_tokens: 25,
        },
        content: [],
      },
    },
  ]);
  assert.equal(batch.events[0]?.tokens.cacheWrite, 100);
  assert.equal(batch.events[0]?.tokens.cacheWrite1h, 0);
});

test('a synthetic reply has no model, no tokens and is still an assistant row', async () => {
  const batch = await parse([
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-01-05T10:00:00.000Z',
      message: { id: 'msg_syn', model: '<synthetic>', usage: { input_tokens: 3 }, content: [] },
    },
  ]);
  const event = batch.events[0];
  assert.ok(event);
  assert.equal(event.assistant, false);
  assert.equal(event.model, null);
  assert.equal(event.tokens.input, 0);
});

test('rows before the last cost-state are covered; later rows are in flight', async () => {
  const batch = await parse([
    user('先做这个'),
    assistant(),
    { type: 'cost-state', startTime: 1000, totalCostUSD: 0.5, modelUsage: {} },
    { ...(assistant() as Record<string, unknown>), uuid: 'after' },
  ]);
  assert.equal(batch.events.length, 3);
  assert.equal(batch.events[0]?.covered, true);
  assert.equal(batch.events[1]?.covered, true);
  assert.equal(batch.events[2]?.covered, false);
});

test('a dropped tool-result row still extends firstAt/lastAt', async () => {
  const batch = await parse([
    {
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-01-05T10:00:00.000Z',
      message: { content: [{ type: 'text', text: '开始' }] },
    },
    {
      type: 'user',
      uuid: 'u2',
      timestamp: '2026-01-05T10:05:00.000Z',
      message: { content: [{ type: 'tool_result', content: 'ok' }] },
    },
  ]);
  assert.equal(batch.events.length, 1);
  const conversation = batch.conversations[0];
  assert.equal(conversation?.firstAt, '2026-01-05T10:00:00.000Z');
  assert.equal(conversation?.lastAt, '2026-01-05T10:05:00.000Z');
});

test('the conversation carries cwd, project dir and a bucket hint', async () => {
  const batch = await parse([
    { ...(user('你好') as Record<string, unknown>), cwd: '/repo/alpha' },
    assistant(),
    { type: 'cost-state', startTime: 1000, totalCostUSD: 0.5, modelUsage: {} },
  ]);
  const conversation = batch.conversations[0];
  assert.equal(conversation?.projectPath, '/repo/alpha');
  assert.equal(conversation?.projectDir, '-repo-alpha');
  // The last row before the final cost-state.
  assert.equal(conversation?.coveredUntil, '2026-01-05T10:00:05.000Z');
  assert.equal(conversation?.hasCostState, true);
});

test('a subagent file belongs to the parent conversation and reports no cost fact', async () => {
  const file = writeSession(
    [
      assistant(),
      // A cost-state row inside a subagent transcript still feeds the covered
      // flag, but must never become a fact of its own.
      { type: 'cost-state', startTime: 1000, totalCostUSD: 0.5, modelUsage: {} },
    ],
    { sessionId: 'parent', subagent: true },
  );
  const batch = await claudeCodeSource.parseFile(ref(file));
  assert.ok(batch);
  assert.equal(batch.events[0]?.conversationId, 'parent');
  assert.equal(batch.events[0]?.subagent, true);
  assert.equal(batch.events[0]?.covered, true);
  assert.equal(batch.conversations[0]?.id, 'parent');
  assert.equal(batch.conversations[0]?.subagent, true);
  assert.equal(batch.conversations[0]?.hasCostState, true);
  // The parent's cost-state covers this transcript; this file's own row is not
  // a second budget.
  assert.deepEqual(batch.sessionCosts, []);
});

test('event ids keep their namespace so a uuid and a request id cannot merge', async () => {
  const batch = await parse([
    assistant(),
    {
      type: 'assistant',
      uuid: 'uuid-2',
      requestRef: 'req-1',
      timestamp: '2026-01-05T10:00:06.000Z',
      message: {
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 1 },
        content: [],
      },
    },
    {
      type: 'assistant',
      uuid: 'uuid-3',
      timestamp: '2026-01-05T10:00:07.000Z',
      message: {
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 1 },
        content: [],
      },
    },
    {
      type: 'user',
      uuid: 'uuid-only',
      message: { content: [{ type: 'text', text: 'hi' }] },
    },
  ]);
  assert.equal(batch.events[0]?.id, 'id:msg_1');
  assert.equal(batch.events[1]?.id, 'req:req-1');
  assert.equal(batch.events[2]?.id, 'uuid:uuid-3');
  // User rows have no message id, so their uuid owns the `id:` namespace.
  assert.equal(batch.events[3]?.id, 'id:uuid-only');
});

test('discover lists main and subagent transcripts and follows the folder layout', async () => {
  const main = writeSession([assistant()], { sessionId: 'discover-me' });
  const sub = writeSession([assistant()], { sessionId: 'discover-me', subagent: true });
  const found = claudeCodeSource.discover().files;
  const paths = found.map((entry) => entry.path);
  assert.ok(paths.includes(main));
  assert.ok(paths.includes(sub));
});

test('a row with no message id, request id or uuid falls back to a file-scoped id', async () => {
  const batch = await parse([
    {
      type: 'assistant',
      timestamp: '2026-01-05T10:00:00.000Z',
      message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 1 }, content: [] },
    },
  ]);
  assert.match(batch.events[0]?.id ?? '', /^row:.*:0$/);
});

test('two rows sharing a requestRef and no message id get one identity', async () => {
  const row = (uuid: string) => ({
    type: 'assistant',
    uuid,
    requestRef: 'req-dup',
    timestamp: '2026-01-05T10:00:00.000Z',
    message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 1 }, content: [] },
  });
  const batch = await parse([row('uuid-a'), row('uuid-b')]);
  assert.equal(batch.events[0]?.id, 'req:req-dup');
  assert.equal(batch.events[1]?.id, 'req:req-dup');
});

test('meta and compact-summary rows are not conversational', async () => {
  const batch = await parse([
    {
      type: 'user',
      uuid: 'meta',
      isMeta: true,
      timestamp: '2026-01-05T10:00:00.000Z',
      message: { content: [{ type: 'text', text: '系统提示' }] },
    },
    {
      type: 'user',
      uuid: 'compact',
      isCompactSummary: true,
      timestamp: '2026-01-05T10:01:00.000Z',
      message: { content: [{ type: 'text', text: '压缩摘要' }] },
    },
  ]);
  assert.deepEqual(batch.events, []);
  // Their timestamps still place the conversation in time.
  assert.equal(batch.conversations[0]?.firstAt, '2026-01-05T10:00:00.000Z');
  assert.equal(batch.conversations[0]?.lastAt, '2026-01-05T10:01:00.000Z');
});

test('without a cwd row the project falls back to the encoded directory name', async () => {
  const batch = await parse([
    {
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-01-05T10:00:00.000Z',
      message: { content: [{ type: 'text', text: '你好' }] },
    },
  ]);
  assert.equal(batch.conversations[0]?.projectPath, null);
  assert.equal(batch.conversations[0]?.projectDir, '-repo-alpha');
});

test('a resumed parse starts at the stored offset and keeps absolute row indexes', async () => {
  const file = writeSession([user('第一条消息'), assistant()]);
  const first = await claudeCodeSource.parseFile(ref(file));
  assert.ok(first?.prefixHash);
  const offset = statSync(file).size;

  appendFileSync(
    file,
    `${JSON.stringify({
      type: 'assistant',
      timestamp: '2026-01-05T10:00:10.000Z',
      message: {
        model: 'claude-haiku-4-5',
        usage: { input_tokens: 7, output_tokens: 1 },
        content: [{ type: 'text', text: 'resumed' }],
      },
    })}\n`,
  );

  const resumed = await claudeCodeSource.parseFile(ref(file), {
    startOffset: offset,
    eventBase: first.events.length,
    expectedPrefixHash: first.prefixHash,
  });
  assert.ok(resumed);
  assert.equal(
    resumed.resumed,
    true,
    `${first.prefixHash} vs ${resumed.prefixHash} offset ${offset} size ${statSync(file).size}`,
  );
  assert.equal(resumed.events.length, 1);
  assert.equal(resumed.events[0]?.id, `row:${file}:${first.events.length}`);
  assert.equal(resumed.consumedBytes, statSync(file).size);
  assert.equal(resumed.conversations[0]?.firstAt, '2026-01-05T10:00:10.000Z');
  assert.equal(resumed.conversations[0]?.title, '');
});

test('a changed prefix makes the adapter fall back to a full parse', async () => {
  const file = writeSession([assistant()]);
  const first = await claudeCodeSource.parseFile(ref(file));
  assert.ok(first?.prefixHash);
  const offset = statSync(file).size;

  writeFileSync(file, `${JSON.stringify(assistant({ id: 'msg_changed' }))}\n`);
  const next = await claudeCodeSource.parseFile(ref(file), {
    startOffset: offset,
    eventBase: first.events.length,
    expectedPrefixHash: first.prefixHash,
  });
  assert.ok(next);
  assert.equal(next.resumed, false);
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0]?.id, 'id:msg_changed');
});

test('every append below the prefix cap keeps resuming from the checkpoint', async () => {
  const file = writeSession([user('start'), assistant()]);
  let batch = await claudeCodeSource.parseFile(ref(file));
  assert.ok(batch);
  let eventCount = batch.events.length;

  for (let index = 0; index < 4; index += 1) {
    const previous = batch;
    appendFileSync(file, `${JSON.stringify(assistant({ id: `msg_resume_${index}` }))}\n`);
    const next = await claudeCodeSource.parseFile(ref(file), {
      startOffset: previous.consumedBytes,
      eventBase: eventCount,
      expectedPrefixHash: previous.prefixHash,
    });
    assert.ok(next);
    assert.equal(next.resumed, true, `append ${index} did not resume`);
    assert.equal(next.events.length, 1);
    assert.equal(next.events[0]?.id, `id:msg_resume_${index}`);
    eventCount += next.events.length;
    batch = next;
  }
  assert.equal(statSync(file).size < 64 * 1024, true);
});

test('a checkpoint after a trailing partial line hashes only the consumed bytes', async () => {
  const file = writeSession([user('start'), assistant()]);
  const first = await claudeCodeSource.parseFile(ref(file));
  assert.ok(first);

  const middle = JSON.stringify(assistant({ id: 'msg_middle' }));
  const tail = JSON.stringify(assistant({ id: 'msg_tail' }));
  // One complete line advances the checkpoint; the next line is incomplete
  // and must not become part of the hash.
  appendFileSync(file, `${middle}\n${tail.slice(0, -2)}`);
  const partial = await claudeCodeSource.parseFile(ref(file), {
    startOffset: first.consumedBytes,
    eventBase: first.events.length,
    expectedPrefixHash: first.prefixHash,
  });
  assert.ok(partial);
  assert.equal(partial.resumed, true);
  assert.equal(partial.events.length, 1);
  assert.equal(partial.events[0]?.id, 'id:msg_middle');
  const consumed = partial.consumedBytes;
  assert.ok(consumed !== undefined);
  assert.ok(consumed < statSync(file).size);

  appendFileSync(file, `${tail.slice(-2)}\n`);
  const rest = await claudeCodeSource.parseFile(ref(file), {
    startOffset: consumed,
    eventBase: first.events.length + partial.events.length,
    expectedPrefixHash: partial.prefixHash,
  });
  assert.ok(rest);
  assert.equal(rest.resumed, true, 'the completed line continues from the checkpoint');
  assert.equal(rest.events.length, 1);
  assert.equal(rest.events[0]?.id, 'id:msg_tail');
});
