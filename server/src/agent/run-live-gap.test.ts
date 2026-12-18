import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ServerMsg } from '@hermit/protocol';
import { configureParserCache, loadCooperativeDetail, parseSessionFile } from '../claude/parser.js';
import { readCodexRollout } from '../codex/rollout/view.js';
import { collectExportIdentity, finalizePrepareExport, parseExportQuery } from '../http/session-export.js';
import { RunLiveAccumulator } from './run-transition.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-live-gap-'));
test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function userRow(uuid: string, text: string): Record<string, unknown> {
  return {
    type: 'user',
    uuid,
    parentUuid: null,
    sessionId: 's-live',
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'user', content: text },
  };
}

function assistantRow(
  uuid: string,
  messageId: string,
  content: unknown[],
  parentUuid = 'u-1',
): Record<string, unknown> {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    sessionId: 's-live',
    timestamp: '2026-01-01T00:00:01.000Z',
    message: { id: messageId, role: 'assistant', model: 'claude-sonnet-5', content },
  };
}

function toolResultRow(uuid: string, toolUseId: string, content: string): Record<string, unknown> {
  return {
    type: 'user',
    uuid,
    parentUuid: 'a-1',
    sessionId: 's-live',
    timestamp: '2026-01-01T00:00:02.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
  };
}

function writeRows(file: string, rows: Record<string, unknown>[]): void {
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function applyLiveQuestionAndTool(acc: RunLiveAccumulator): void {
  const events: ServerMsg[] = [
    {
      type: 'user_item',
      runId: 'r1',
      item: { kind: 'user', id: 'u-1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
    },
    { type: 'assistant_started', runId: 'r1', itemId: 'msg-1', timestamp: '2026-01-01T00:00:01.000Z', turnId: 't1' },
    {
      type: 'block_started',
      runId: 'r1',
      itemId: 'msg-1',
      blockId: 'msg-1:0',
      block: { kind: 'text', text: '' },
    },
    { type: 'block_delta', runId: 'r1', itemId: 'msg-1', blockId: 'msg-1:0', channel: 'text', text: 'answer' },
    {
      type: 'block_started',
      runId: 'r1',
      itemId: 'msg-1',
      blockId: 'msg-1:1',
      block: { kind: 'tool', id: 'tool-1', name: 'Read', input: {}, running: true },
    },
    { type: 'tool_input', runId: 'r1', itemId: 'msg-1', blockId: 'msg-1:1', input: { file_path: '/tmp/a' } },
    { type: 'tool_result', runId: 'r1', itemId: 'msg-1', blockId: 'msg-1:1', result: 'file body', isError: false },
    {
      type: 'question_request',
      runId: 'r1',
      requestId: 'req-1',
      toolUseId: 'tool-q1',
      questions: [
        { question: 'Pick one?', header: 'Pick', options: [{ label: 'A', description: 'a' }], multiSelect: false },
      ],
    },
    { type: 'question_resolved', runId: 'r1', requestId: 'req-1', answers: { 'Pick one?': 'A' } },
  ];
  for (const event of events) acc.apply(event);
}

test('liveGap aligns parser identities for question and tool items and advances the flush watermark', () => {
  const file = path.join(root, 's-live.jsonl');
  writeRows(file, [userRow('u-1', 'hello')]);
  const first = parseSessionFile(file, 's-live', true);
  const acc = new RunLiveAccumulator({
    runId: 'r1',
    sessionId: 's-live',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  applyLiveQuestionAndTool(acc);
  assert.equal(acc.itemCount, 3);
  assert.ok(acc.snapshotItems().some((item) => item.kind === 'question' && item.toolUseId === 'tool-q1'));

  const query = parseExportQuery({ format: 'markdown', locale: 'en' })!;
  const runManager = {
    liveRunGap: (_id: string, snapshot: Parameters<RunLiveAccumulator['liveGap']>[0]) => acc.liveGap(snapshot),
    markLiveRunFlushed: (_id: string, seq: number, version: string | null) => acc.markFlushed(seq, version),
  };
  const before = finalizePrepareExport({ runManager }, 's-live', query, {
    transcriptVersion: 'v1',
    filename: 'x.md',
    identity: collectExportIdentity(first.items),
  });
  assert.equal(before.liveGap, true);
  assert.equal(before.liveItems, 2);
  assert.equal(acc.snapshot().flushWatermark, 0);

  // Persist the assistant tool call and the AskUserQuestion item. The live
  // question id (`question-live-req-1`) differs from the parser id, and the
  // assistant id may differ from the parser duplicate suffix; identity maps
  // through messageId/toolUseId.
  const persistedRows = [
    userRow('u-1', 'hello'),
    assistantRow('a-1', 'msg-1', [
      { type: 'text', text: 'answer' },
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/a' } },
    ]),
    toolResultRow('u-2', 'tool-1', 'file body'),
    assistantRow(
      'a-2',
      'msg-2',
      [
        {
          type: 'tool_use',
          id: 'tool-q1',
          name: 'AskUserQuestion',
          input: { questions: [{ question: 'Pick one?', header: 'Pick', options: [{ label: 'A' }] }] },
        },
      ],
      'u-2',
    ),
  ];
  writeRows(file, persistedRows);
  const second = parseSessionFile(file, 's-live', true);
  const question = second.items.find((item) => item.kind === 'question');
  assert.ok(question && question.kind === 'question');
  assert.notEqual(question.id, 'question-live-req-1');
  assert.equal(question.toolUseId, 'tool-q1');
  const identity = collectExportIdentity(second.items);
  assert.equal(identity.messageIds?.includes('msg-1'), true);
  assert.equal(identity.toolUseIds?.includes('tool-q1'), true);

  const after = finalizePrepareExport({ runManager }, 's-live', query, {
    transcriptVersion: 'v2',
    filename: 'x.md',
    identity,
  });
  assert.equal(after.liveGap, false);
  assert.equal(after.liveItems, 0);
  assert.equal(after.transcriptVersion, 'v2');
  assert.equal(acc.snapshot().flushWatermark, acc.lastSeq);
  assert.equal(acc.snapshot().transcriptVersion, 'v2');

  // Once the watermark matches the snapshot version, a lightweight snapshot
  // without identity sets still covers every item flushed through that seq.
  const watermarkOnly = finalizePrepareExport({ runManager }, 's-live', query, {
    transcriptVersion: 'v2',
    filename: 'x.md',
    identity: { itemIds: ['u-1'] },
  });
  assert.equal(watermarkOnly.liveGap, false);
  assert.equal(watermarkOnly.liveItems, 0);

  // A later mutation moves the item past the watermark, so it needs a new
  // flush (or identity) again.
  acc.apply({
    type: 'block_delta',
    runId: 'r1',
    itemId: 'msg-1',
    blockId: 'msg-1:0',
    channel: 'text',
    text: '!',
  });
  const stale = finalizePrepareExport({ runManager }, 's-live', query, {
    transcriptVersion: 'v2',
    filename: 'x.md',
    identity: { itemIds: ['u-1'] },
  });
  assert.equal(stale.liveGap, true);
  assert.equal(stale.liveItems, 1);

  // Full identity still matches the persisted snapshot and advances the watermark.
  const refilled = finalizePrepareExport({ runManager }, 's-live', query, {
    transcriptVersion: 'v2',
    filename: 'x.md',
    identity,
  });
  assert.equal(refilled.liveGap, false);
  assert.equal(acc.snapshot().flushWatermark, acc.lastSeq);
});

test('markFlushed keeps the max within one transcript version and resets on a new version', () => {
  const acc = new RunLiveAccumulator({
    runId: 'r1',
    sessionId: 's1',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  acc.apply({
    type: 'user_item',
    runId: 'r1',
    item: { kind: 'user', id: 'u-1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
  });
  acc.markFlushed(5, 'v1');
  acc.markFlushed(2, 'v1');
  assert.equal(acc.snapshot().flushWatermark, 5);
  acc.markFlushed(1, 'v2');
  assert.equal(acc.snapshot().flushWatermark, 1);
  assert.equal(acc.snapshot().transcriptVersion, 'v2');
  // Item seq 1 is covered by v2's watermark; nothing is missing.
  const covered = acc.liveGap({ transcriptVersion: 'v2', itemIds: new Set() });
  assert.equal(covered.liveGap, false);
  acc.clear();
  assert.equal(acc.snapshot().flushWatermark, 0);
  assert.equal(acc.snapshot().transcriptVersion, null);

  // A restarted run gets a fresh accumulator and does not inherit the old watermark.
  const restarted = new RunLiveAccumulator({
    runId: 'r1',
    sessionId: 's1',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  restarted.apply({
    type: 'user_item',
    runId: 'r1',
    item: { kind: 'user', id: 'u-1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(restarted.liveGap({ transcriptVersion: 'v2', itemIds: new Set() }).liveGap, true);
});

function runManagerFor(acc: RunLiveAccumulator) {
  return {
    liveRunGap: (_id: string, snapshot: Parameters<RunLiveAccumulator['liveGap']>[0]) => acc.liveGap(snapshot),
    markLiveRunFlushed: (_id: string, seq: number, version: string | null) => acc.markFlushed(seq, version),
  };
}

function pureQuestionRow(uuid: string, messageId: string, toolUseId: string): Record<string, unknown> {
  return assistantRow(
    uuid,
    messageId,
    [
      {
        type: 'tool_use',
        id: toolUseId,
        name: 'AskUserQuestion',
        input: { questions: [{ question: 'Pick one?', header: 'Pick', options: [{ label: 'A' }] }] },
      },
    ],
    'u-1',
  );
}

/** Real Claude runner event order for a message that is only AskUserQuestion. */
function applyLivePureQuestion(acc: RunLiveAccumulator, messageId = 'msg-q', toolUseId = 'tool-q1'): void {
  const events: ServerMsg[] = [
    {
      type: 'user_item',
      runId: 'r1',
      item: { kind: 'user', id: 'u-1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
    },
    { type: 'assistant_started', runId: 'r1', itemId: messageId, timestamp: '2026-01-01T00:00:01.000Z', turnId: 't1' },
    {
      type: 'block_started',
      runId: 'r1',
      itemId: messageId,
      blockId: `${messageId}:0`,
      block: { kind: 'tool', id: toolUseId, name: 'AskUserQuestion', input: {}, running: true },
    },
    {
      type: 'tool_input',
      runId: 'r1',
      itemId: messageId,
      blockId: `${messageId}:0`,
      input: { questions: [{ question: 'Pick one?', header: 'Pick', options: [{ label: 'A' }] }] },
    },
    {
      type: 'question_request',
      runId: 'r1',
      requestId: 'req-q',
      toolUseId,
      questions: [
        { question: 'Pick one?', header: 'Pick', options: [{ label: 'A', description: 'a' }], multiSelect: false },
      ],
    },
    { type: 'question_resolved', runId: 'r1', requestId: 'req-q', answers: { 'Pick one?': 'A' } },
  ];
  for (const event of events) acc.apply(event);
}

test('Claude pure AskUserQuestion message aligns identities and advances the flush watermark', () => {
  const file = path.join(root, 's-pure-question.jsonl');
  writeRows(file, [userRow('u-1', 'hello')]);
  const beforeParse = parseSessionFile(file, 's-pure-question', true);
  const acc = new RunLiveAccumulator({
    runId: 'r1',
    sessionId: 's-pure-question',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  applyLivePureQuestion(acc);
  const liveItems = acc.snapshotItems();
  assert.equal(liveItems.length, 3);
  const liveAssistant = liveItems.find((item) => item.kind === 'assistant');
  assert.ok(liveAssistant && liveAssistant.kind === 'assistant' && liveAssistant.messageId === 'msg-q');
  const liveQuestion = liveItems.find((item) => item.kind === 'question');
  assert.ok(liveQuestion && liveQuestion.kind === 'question' && liveQuestion.toolUseId === 'tool-q1');

  const query = parseExportQuery({ format: 'markdown', locale: 'en' })!;
  const runManager = runManagerFor(acc);
  const before = finalizePrepareExport({ runManager }, 's-pure-question', query, {
    transcriptVersion: 'v1',
    filename: 'x.md',
    identity: collectExportIdentity(beforeParse.items),
  });
  assert.equal(before.liveGap, true);
  assert.equal(before.liveItems, 2);
  assert.equal(acc.snapshot().flushWatermark, 0);

  // The parser emits only the question item for a pure AskUserQuestion row.
  // Its messageId must still identify the live assistant item.
  writeRows(file, [userRow('u-1', 'hello'), pureQuestionRow('a-q', 'msg-q', 'tool-q1')]);
  const parsed = parseSessionFile(file, 's-pure-question', true);
  assert.equal(
    parsed.items.some((item) => item.kind === 'assistant'),
    false,
  );
  const question = parsed.items.find((item) => item.kind === 'question');
  assert.ok(question && question.kind === 'question');
  assert.equal(question.messageId, 'msg-q');
  assert.equal(question.toolUseId, 'tool-q1');
  const identity = collectExportIdentity(parsed.items);
  assert.equal(identity.messageIds?.includes('msg-q'), true);
  assert.equal(identity.toolUseIds?.includes('tool-q1'), true);

  const after = finalizePrepareExport({ runManager }, 's-pure-question', query, {
    transcriptVersion: 'v2',
    filename: 'x.md',
    identity,
  });
  assert.equal(after.liveGap, false);
  assert.equal(after.liveItems, 0);
  assert.equal(acc.snapshot().flushWatermark, acc.lastSeq);
  assert.equal(acc.snapshot().transcriptVersion, 'v2');

  // The answer message that follows is a new unpersisted item again.
  acc.apply({ type: 'assistant_started', runId: 'r1', itemId: 'msg-2', timestamp: '2026-01-01T00:00:03.000Z' });
  acc.apply({
    type: 'block_started',
    runId: 'r1',
    itemId: 'msg-2',
    blockId: 'msg-2:0',
    block: { kind: 'text', text: '' },
  });
  acc.apply({
    type: 'block_delta',
    runId: 'r1',
    itemId: 'msg-2',
    blockId: 'msg-2:0',
    channel: 'text',
    text: 'A',
  });
  const pending = finalizePrepareExport({ runManager }, 's-pure-question', query, {
    transcriptVersion: 'v2',
    filename: 'x.md',
    identity,
  });
  assert.equal(pending.liveGap, true);
  assert.equal(pending.liveItems, 1);
  assert.equal(acc.liveGap({ transcriptVersion: 'v2', itemIds: new Set(identity.itemIds) }).missingItemIds[0], 'msg-2');

  writeRows(file, [
    userRow('u-1', 'hello'),
    pureQuestionRow('a-q', 'msg-q', 'tool-q1'),
    assistantRow('a-2', 'msg-2', [{ type: 'text', text: 'A' }], 'a-q'),
  ]);
  const answered = parseSessionFile(file, 's-pure-question', true);
  const done = finalizePrepareExport({ runManager }, 's-pure-question', query, {
    transcriptVersion: 'v3',
    filename: 'x.md',
    identity: collectExportIdentity(answered.items),
  });
  assert.equal(done.liveGap, false);
  assert.equal(done.liveItems, 0);
  assert.equal(acc.snapshot().flushWatermark, acc.lastSeq);
  assert.equal(acc.snapshot().transcriptVersion, 'v3');
});

test('compact itemRefs keep the question messageId for live-gap identity', async () => {
  const file = path.join(root, 's-pure-question-compact.jsonl');
  writeRows(file, [userRow('u-1', 'hello'), pureQuestionRow('a-q', 'msg-q', 'tool-q1')]);
  configureParserCache({
    bytes: 1024,
    transcriptEntries: 8,
    detailEntries: 8,
    summaryEntries: 64,
    compactHardMaxBytes: 64 * 1024 * 1024,
    oversizedCompactBytes: 64 * 1024 * 1024,
  });
  const result = await loadCooperativeDetail(file, 's-pure-question-compact', false, {}, true);
  configureParserCache({ bytes: 0 });
  assert.equal(result.kind, 'compact');
  if (result.kind !== 'compact') return;
  const refs = result.compact.itemRefs;
  const questionRef = refs.find((ref) => ref.kind === 'question');
  assert.ok(questionRef);
  assert.equal(questionRef.messageId, 'msg-q');
  assert.equal(questionRef.toolUseId, 'tool-q1');
  const messageIds = refs.flatMap((ref) => (ref.messageId ? [ref.messageId] : []));
  const toolUseIds = refs.flatMap((ref) => (ref.toolUseId ? [ref.toolUseId] : []));

  const acc = new RunLiveAccumulator({
    runId: 'r1',
    sessionId: 's-pure-question-compact',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  applyLivePureQuestion(acc);
  const report = acc.liveGap({
    transcriptVersion: 'v1',
    itemIds: new Set(refs.map((ref) => ref.id)),
    messageIds: new Set(messageIds),
    toolUseIds: new Set(toolUseIds),
  });
  assert.equal(report.liveGap, false);
  assert.equal(report.liveItems, 0);
});

test('codex local-only notices stay in live items but never hold liveGap or the watermark', () => {
  const acc = new RunLiveAccumulator({
    runId: 'r-codex',
    sessionId: 's-codex',
    backend: 'codex',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  const events: ServerMsg[] = [
    {
      type: 'user_item',
      runId: 'r-codex',
      item: { kind: 'user', id: 'u-1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
    },
    { type: 'assistant_started', runId: 'r-codex', itemId: 'msg-1', timestamp: '2026-01-01T00:00:01.000Z' },
    {
      type: 'block_started',
      runId: 'r-codex',
      itemId: 'msg-1',
      blockId: 'msg-1:0',
      block: { kind: 'text', text: 'answer' },
    },
    {
      type: 'notice',
      runId: 'r-codex',
      item: {
        kind: 'notice',
        id: 'notice-error',
        timestamp: '2026-01-01T00:00:02.000Z',
        text: 'stream error',
        level: 'error',
        local: true,
      },
    },
    {
      type: 'notice',
      runId: 'r-codex',
      item: {
        kind: 'notice',
        id: 'notice-hook',
        timestamp: '2026-01-01T00:00:03.000Z',
        text: 'hook prompt',
        level: 'info',
        local: true,
      },
    },
  ];
  for (const event of events) acc.apply(event);
  assert.equal(acc.itemCount, 4);
  assert.equal(acc.snapshotItems().filter((item) => item.kind === 'notice' && item.local).length, 2);

  const query = parseExportQuery({ format: 'markdown', locale: 'en' })!;
  const runManager = runManagerFor(acc);
  const persisted = { itemIds: ['u-1', 'msg-1'], messageIds: ['msg-1'] };
  const clean = finalizePrepareExport({ runManager }, 's-codex', query, {
    transcriptVersion: 'v1',
    filename: 'x.md',
    identity: persisted,
  });
  assert.equal(clean.liveGap, false);
  assert.equal(clean.liveItems, 0);
  assert.equal(acc.snapshot().flushWatermark, acc.lastSeq);
  assert.equal(acc.snapshot().transcriptVersion, 'v1');

  // A persisted notice (no local flag) still counts as a gap until it lands.
  acc.apply({
    type: 'notice',
    runId: 'r-codex',
    item: {
      kind: 'notice',
      id: 'notice-goal',
      timestamp: '2026-01-01T00:00:04.000Z',
      text: 'goal met',
      level: 'success',
    },
  });
  const pending = finalizePrepareExport({ runManager }, 's-codex', query, {
    transcriptVersion: 'v1',
    filename: 'x.md',
    identity: persisted,
  });
  assert.equal(pending.liveGap, true);
  assert.equal(pending.liveItems, 1);
  assert.equal(
    acc.liveGap({ transcriptVersion: 'v1', itemIds: new Set(persisted.itemIds) }).missingItemIds[0],
    'notice-goal',
  );

  // Local notices mixed with a genuinely unpersisted assistant item only
  // report the assistant item as missing.
  acc.apply({ type: 'assistant_started', runId: 'r-codex', itemId: 'msg-2', timestamp: '2026-01-01T00:00:05.000Z' });
  acc.apply({
    type: 'block_started',
    runId: 'r-codex',
    itemId: 'msg-2',
    blockId: 'msg-2:0',
    block: { kind: 'text', text: 'next' },
  });
  acc.apply({
    type: 'notice',
    runId: 'r-codex',
    item: {
      kind: 'notice',
      id: 'notice-review',
      timestamp: '2026-01-01T00:00:06.000Z',
      text: 'entered review',
      level: 'info',
      local: true,
    },
  });
  const partial = finalizePrepareExport({ runManager }, 's-codex', query, {
    transcriptVersion: 'v2',
    filename: 'x.md',
    identity: { itemIds: [...persisted.itemIds, 'notice-goal'], messageIds: ['msg-1'] },
  });
  assert.equal(partial.liveGap, true);
  assert.equal(partial.liveItems, 1);
  // The v2 snapshot does not match the v1 watermark, and the gap keeps the
  // watermark from advancing.
  assert.equal(acc.snapshot().flushWatermark, 5);

  const flushed = finalizePrepareExport({ runManager }, 's-codex', query, {
    transcriptVersion: 'v2',
    filename: 'x.md',
    identity: { itemIds: [...persisted.itemIds, 'notice-goal', 'msg-2'], messageIds: ['msg-1', 'msg-2'] },
  });
  assert.equal(flushed.liveGap, false);
  assert.equal(flushed.liveItems, 0);
  assert.equal(acc.snapshot().flushWatermark, acc.lastSeq);
  assert.equal(acc.snapshot().transcriptVersion, 'v2');
});

test('concurrent runs keep independent liveGap state and watermarks', () => {
  const first = new RunLiveAccumulator({
    runId: 'r1',
    sessionId: 's1',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  const second = new RunLiveAccumulator({
    runId: 'r2',
    sessionId: 's2',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  const userEvent = (runId: string, id: string): ServerMsg => ({
    type: 'user_item',
    runId,
    item: { kind: 'user', id, turnId: 't1', text: 'hi', timestamp: '2026-01-01T00:00:00.000Z' },
  });
  first.apply(userEvent('r1', 'u-1'));
  second.apply(userEvent('r2', 'u-2'));

  const query = parseExportQuery({ format: 'markdown', locale: 'en' })!;
  const flushedFirst = finalizePrepareExport({ runManager: runManagerFor(first) }, 's1', query, {
    transcriptVersion: 'v1',
    filename: 'x.md',
    identity: { itemIds: ['u-1'] },
  });
  assert.equal(flushedFirst.liveGap, false);
  assert.equal(first.snapshot().flushWatermark, 1);
  assert.equal(first.snapshot().transcriptVersion, 'v1');
  assert.equal(second.snapshot().flushWatermark, 0);
  assert.equal(second.liveGap({ transcriptVersion: 'v1', itemIds: new Set(['u-1']) }).liveGap, true);
});

function codexGoalRollout(file: string, threadId: string, assistants: { id: string; text: string }[]): void {
  const rows = [
    {
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: threadId, timestamp: '2026-01-01T00:00:00.000Z', cwd: '/work/app' },
    },
    {
      timestamp: '2026-01-01T00:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'thread_goal_updated', goal: { threadId, objective: 'finish the task', status: 'active' } },
    },
    {
      timestamp: '2026-01-01T00:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'msg-goal',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<codex_internal_context source="user_goal">\nUser set the goal: "finish the task"\n</codex_internal_context>',
          },
        ],
      },
    },
    ...assistants.map((assistant, index) => ({
      timestamp: `2026-01-01T00:00:${String(3 + index).padStart(2, '0')}.000Z`,
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'agentMessage', id: assistant.id, text: assistant.text } },
    })),
  ];
  writeRows(file, rows);
}

test('codex native goal seed is live-only and never holds liveGap or the watermark', () => {
  const threadId = '0199a000-0000-7000-8000-000000000001';
  const file = path.join(root, `rollout-${threadId}.jsonl`);
  codexGoalRollout(file, threadId, [{ id: 'msg-1', text: 'working on it' }]);
  const parsed = readCodexRollout(file, threadId);
  assert.ok(parsed);
  // The runtime consumes `/goal <condition>` through thread/goal/set and
  // writes no user row; only the assistant turn is in the rollout.
  assert.equal(
    parsed.items.some((item) => item.kind === 'user'),
    false,
  );
  assert.equal(
    parsed.items.some((item) => item.kind === 'assistant'),
    true,
  );

  const turnUuid = '11111111-1111-4111-8111-111111111111';
  const acc = new RunLiveAccumulator({
    runId: 'r-goal',
    sessionId: threadId,
    backend: 'codex',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  acc.apply({
    type: 'user_item',
    runId: 'r-goal',
    item: {
      kind: 'user',
      id: turnUuid,
      turnId: turnUuid,
      text: '/goal finish the task',
      timestamp: '2026-01-01T00:00:00.000Z',
      local: true,
    },
  });
  acc.apply({ type: 'assistant_started', runId: 'r-goal', itemId: 'msg-1', timestamp: '2026-01-01T00:00:03.000Z' });
  acc.apply({
    type: 'block_started',
    runId: 'r-goal',
    itemId: 'msg-1',
    blockId: 'msg-1:0',
    block: { kind: 'text', text: 'working on it' },
  });
  // The goal bubble stays in the live materialization for display.
  assert.equal(acc.itemCount, 2);
  const liveSeed = acc.snapshotItems().find((item) => item.id === turnUuid);
  assert.ok(liveSeed && liveSeed.kind === 'user' && liveSeed.local === true);

  const query = parseExportQuery({ format: 'markdown', locale: 'en' })!;
  const runManager = runManagerFor(acc);
  const prepared = finalizePrepareExport({ runManager }, threadId, query, {
    transcriptVersion: 'v1',
    filename: 'x.md',
    identity: collectExportIdentity(parsed.items),
  });
  assert.equal(prepared.liveGap, false);
  assert.equal(prepared.liveItems, 0);
  assert.equal(acc.snapshot().flushWatermark, acc.lastSeq);
  assert.equal(acc.snapshot().transcriptVersion, 'v1');

  // A steered `/goal <condition>` during the loop is live-only too: it has no
  // row, so only the new assistant turn is missing until it lands.
  acc.apply({
    type: 'user_item',
    runId: 'r-goal',
    item: {
      kind: 'user',
      id: 'steer-goal',
      turnId: 't2',
      text: '/goal second condition',
      timestamp: '2026-01-01T00:00:05.000Z',
      local: true,
    },
  });
  acc.apply({ type: 'assistant_started', runId: 'r-goal', itemId: 'msg-2', timestamp: '2026-01-01T00:00:06.000Z' });
  acc.apply({
    type: 'block_started',
    runId: 'r-goal',
    itemId: 'msg-2',
    blockId: 'msg-2:0',
    block: { kind: 'text', text: 'second' },
  });
  const pending = finalizePrepareExport({ runManager }, threadId, query, {
    transcriptVersion: 'v1',
    filename: 'x.md',
    identity: collectExportIdentity(parsed.items),
  });
  assert.equal(pending.liveGap, true);
  assert.equal(pending.liveItems, 1);
  const identity = collectExportIdentity(parsed.items);
  assert.deepEqual(
    acc.liveGap({
      transcriptVersion: 'v1',
      itemIds: new Set(identity.itemIds),
      messageIds: new Set(identity.messageIds),
    }).missingItemIds,
    ['msg-2'],
  );

  codexGoalRollout(file, threadId, [
    { id: 'msg-1', text: 'working on it' },
    { id: 'msg-2', text: 'second' },
  ]);
  const second = readCodexRollout(file, threadId);
  assert.ok(second);
  const landed = finalizePrepareExport({ runManager }, threadId, query, {
    transcriptVersion: 'v2',
    filename: 'x.md',
    identity: collectExportIdentity(second.items),
  });
  assert.equal(landed.liveGap, false);
  assert.equal(landed.liveItems, 0);
  assert.equal(acc.snapshot().flushWatermark, acc.lastSeq);
  assert.equal(acc.snapshot().transcriptVersion, 'v2');

  // Stopping the goal run releases the live materialization: the seed is gone
  // with the run, and nothing reports a gap afterwards.
  acc.clear();
  assert.equal(acc.itemCount, 0);
  assert.equal(acc.liveGap({ transcriptVersion: 'v2', itemIds: new Set() }).liveGap, false);
  assert.equal(acc.snapshot().flushWatermark, 0);
});

test('an unmarked live user item still reports a gap next to a local goal seed', () => {
  const acc = new RunLiveAccumulator({
    runId: 'r-goal-neg',
    sessionId: 's-goal-neg',
    backend: 'codex',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  acc.apply({
    type: 'user_item',
    runId: 'r-goal-neg',
    item: {
      kind: 'user',
      id: 'seed-local',
      turnId: 't1',
      text: '/goal finish',
      timestamp: '2026-01-01T00:00:00.000Z',
      local: true,
    },
  });
  acc.apply({
    type: 'user_item',
    runId: 'r-goal-neg',
    item: {
      kind: 'user',
      id: 'u-normal',
      turnId: 't1',
      text: 'normal prompt',
      timestamp: '2026-01-01T00:00:01.000Z',
    },
  });
  const report = acc.liveGap({ transcriptVersion: 'v1', itemIds: new Set() });
  assert.equal(report.liveGap, true);
  assert.deepEqual(report.missingItemIds, ['u-normal']);

  // Two runs keep their own local seed and watermark state.
  const other = new RunLiveAccumulator({
    runId: 'r-other',
    sessionId: 's-other',
    backend: 'codex',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  other.apply({
    type: 'user_item',
    runId: 'r-other',
    item: {
      kind: 'user',
      id: 'seed-other',
      turnId: 't2',
      text: '/goal other',
      timestamp: '2026-01-01T00:00:02.000Z',
      local: true,
    },
  });
  const flushed = finalizePrepareExport(
    { runManager: runManagerFor(acc) },
    's-goal-neg',
    parseExportQuery({ format: 'markdown', locale: 'en' })!,
    {
      transcriptVersion: 'v1',
      filename: 'x.md',
      identity: { itemIds: ['u-normal'] },
    },
  );
  assert.equal(flushed.liveGap, false);
  assert.equal(other.snapshot().flushWatermark, 0);
  assert.equal(other.liveGap({ transcriptVersion: 'v1', itemIds: new Set() }).liveGap, false);
});

test('prompts that only start with /compact are ordinary items and hold liveGap', () => {
  for (const text of ['/compact继续', '/compact。', '/compact,', '/compact!', '/compact(', '/compact/foo']) {
    const acc = new RunLiveAccumulator({
      runId: 'r-compact-prefix',
      sessionId: 's-compact-prefix',
      backend: 'codex',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    // The manager leaves these unmarked: the driver sends them as prompts and
    // the runtime writes a user row, so they are a real gap until they land.
    acc.apply({
      type: 'user_item',
      runId: 'r-compact-prefix',
      item: {
        kind: 'user',
        id: 'u-compact-prefix',
        turnId: 't1',
        text,
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    });
    const report = acc.liveGap({ transcriptVersion: 'v1', itemIds: new Set() });
    assert.equal(report.liveGap, true, text);
    assert.deepEqual(report.missingItemIds, ['u-compact-prefix']);
    const prepared = finalizePrepareExport(
      { runManager: runManagerFor(acc) },
      's-compact-prefix',
      parseExportQuery({ format: 'markdown', locale: 'en' })!,
      { transcriptVersion: 'v1', filename: 'x.md', identity: { itemIds: [] } },
    );
    assert.equal(prepared.liveGap, true, text);
    assert.equal(prepared.liveItems, 1, text);

    // A real native `/compact` echo is live-only and never holds the gap.
    const local = new RunLiveAccumulator({
      runId: 'r-compact-local',
      sessionId: 's-compact-local',
      backend: 'codex',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    local.apply({
      type: 'user_item',
      runId: 'r-compact-local',
      item: {
        kind: 'user',
        id: 'u-compact-local',
        turnId: 't1',
        text: '/compact 保留接口',
        timestamp: '2026-01-01T00:00:00.000Z',
        local: true,
      },
    });
    assert.equal(local.liveGap({ transcriptVersion: 'v1', itemIds: new Set() }).liveGap, false);
  }
});
