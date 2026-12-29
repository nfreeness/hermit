import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { Item, RunResyncPayload, RunSnapshot, ServerMsg, UserQuestion } from '@hermit/protocol';
import {
  RUN_RESYNC_MAX_PAYLOAD_BYTES,
  applyRunResyncFrame,
  base64ToBytes,
  bytesToBase64,
  emptyRunResyncAssembly,
  runResyncTimedOut,
  sha256Hex,
} from '@hermit/protocol';
import { RunLiveAccumulator } from '../../server/src/agent/run-transition.ts';
import { emptyRuns, runsReducer, type RunsState } from '../../web/src/state/runs.ts';

function snapshot(runId = 'r1'): RunSnapshot {
  return {
    runId,
    sessionId: 's1',
    cwd: '/tmp',
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    events: [],
    seq: 0,
  };
}

function encodePayload(
  payload: RunResyncPayload,
  chunkBytes = 16,
): {
  bytes: Uint8Array;
  chunks: Uint8Array[];
  sha: string;
} {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    chunks.push(bytes.slice(offset, offset + chunkBytes));
  }
  return { bytes, chunks, sha: sha256Hex(bytes) };
}

function startFrame(resyncId: string, runId: string, bytes: Uint8Array, chunkBytes: number, totalChunks: number) {
  return {
    type: 'run_resync_start' as const,
    resyncId,
    runId,
    sessionId: 's1',
    seq: 0,
    totalBytes: bytes.length,
    totalChunks,
    sha256: sha256Hex(bytes),
    chunkBytes,
  };
}

test('portable base64 and sha256 match Node primitives', () => {
  for (const length of [0, 1, 2, 3, 4, 5, 16, 257]) {
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) bytes[i] = (i * 37 + 11) & 255;
    const buffer = Buffer.from(bytes);
    assert.equal(bytesToBase64(bytes), buffer.toString('base64'));
    assert.deepEqual(base64ToBytes(buffer.toString('base64')), bytes);
    assert.equal(sha256Hex(bytes), createHash('sha256').update(buffer).digest('hex'));
  }
  assert.throws(() => base64ToBytes('abc'));
  assert.throws(() => base64ToBytes('!!!!'));
});

test('resync assembly accepts ordered chunks and commits the parsed payload', () => {
  const payload: RunResyncPayload = {
    version: 1,
    run: snapshot(),
    items: [{ kind: 'user', id: 'u1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' }],
  };
  const { bytes, chunks, sha } = encodePayload(payload, 11);
  let state = emptyRunResyncAssembly();
  const start = applyRunResyncFrame(state, startFrame('rs1', 'r1', bytes, 11, chunks.length), 1000);
  assert.equal(start.ok, true);
  state = start.state;
  assert.equal(state.status, 'receiving');
  for (let index = 0; index < chunks.length; index += 1) {
    const next = applyRunResyncFrame(state, {
      type: 'run_resync_chunk',
      resyncId: 'rs1',
      runId: 'r1',
      index,
      data: bytesToBase64(chunks[index]!),
    });
    assert.equal(next.ok, true);
    state = next.state;
  }
  const commit = applyRunResyncFrame(state, {
    type: 'run_resync_commit',
    resyncId: 'rs1',
    runId: 'r1',
    seq: 0,
    totalBytes: bytes.length,
    totalChunks: chunks.length,
    sha256: sha,
  });
  assert.equal(commit.ok, true);
  assert.equal(commit.state.status, 'committed');
  assert.deepEqual(commit.payload, payload);
  assert.equal(runResyncTimedOut(commit.state, 999_999), false);
});

test('a resync payload carrying the optional truncated marker still validates and commits', () => {
  const payload: RunResyncPayload = {
    version: 1,
    run: { ...snapshot(), truncated: true },
    items: [{ kind: 'user', id: 'u1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' }],
  };
  const { bytes, chunks, sha } = encodePayload(payload, 17);
  let state = emptyRunResyncAssembly();
  const start = applyRunResyncFrame(state, startFrame('rs-trunc', 'r1', bytes, 17, chunks.length), 1000);
  assert.equal(start.ok, true);
  state = start.state;
  for (let index = 0; index < chunks.length; index += 1) {
    const next = applyRunResyncFrame(state, {
      type: 'run_resync_chunk',
      resyncId: 'rs-trunc',
      runId: 'r1',
      index,
      data: bytesToBase64(chunks[index]!),
    });
    assert.equal(next.ok, true);
    state = next.state;
  }
  const commit = applyRunResyncFrame(state, {
    type: 'run_resync_commit',
    resyncId: 'rs-trunc',
    runId: 'r1',
    seq: 0,
    totalBytes: bytes.length,
    totalChunks: chunks.length,
    sha256: sha,
  });
  assert.equal(commit.ok, true);
  assert.equal(commit.state.status, 'committed');
  assert.deepEqual(commit.payload, payload);
  const next = runsReducer(emptyRuns, { type: 'run-resync', payload: payload });
  assert.deepEqual(next.runs.r1?.items, payload.items);
});

test('resync state machine rejects out-of-order, duplicate, overflow, incomplete, corrupt and oversize frames', () => {
  const payload: RunResyncPayload = { version: 1, run: snapshot(), items: [] };
  const { bytes, chunks, sha } = encodePayload(payload, 5);
  const start = startFrame('rs1', 'r1', bytes, 5, chunks.length);
  const receiving = applyRunResyncFrame(emptyRunResyncAssembly(), start, 1000).state;

  // Duplicate start with the same id and a different id.
  assert.equal(applyRunResyncFrame(receiving, start).ok, false);
  assert.equal((applyRunResyncFrame(receiving, start) as { code: string }).code, 'resync_duplicate');
  const other = applyRunResyncFrame(receiving, { ...start, resyncId: 'rs2' });
  assert.equal(other.ok, false);
  assert.equal(other.ok ? '' : other.code, 'resync_out_of_order');

  // Chunk out of order / duplicate / unknown resync.
  const first = {
    type: 'run_resync_chunk' as const,
    resyncId: 'rs1',
    runId: 'r1',
    index: 0,
    data: bytesToBase64(chunks[0]!),
  };
  const outOfOrder = applyRunResyncFrame(receiving, { ...first, index: 1 });
  assert.equal(outOfOrder.ok ? '' : outOfOrder.code, 'resync_out_of_order');
  const afterFirst = applyRunResyncFrame(receiving, first);
  assert.equal(afterFirst.ok, true);
  const duplicate = applyRunResyncFrame(afterFirst.state, first);
  assert.equal(duplicate.ok ? '' : duplicate.code, 'resync_duplicate');

  // Commit before all chunks arrive.
  const incomplete = applyRunResyncFrame(afterFirst.state, {
    type: 'run_resync_commit',
    resyncId: 'rs1',
    runId: 'r1',
    seq: 0,
    totalBytes: bytes.length,
    totalChunks: chunks.length,
    sha256: sha,
  });
  assert.equal(incomplete.ok ? '' : incomplete.code, 'resync_incomplete');

  // Extra chunk beyond totalChunks.
  let state = receiving;
  for (const chunk of chunks) {
    state = applyRunResyncFrame(state, {
      type: 'run_resync_chunk',
      resyncId: 'rs1',
      runId: 'r1',
      index: state.nextIndex,
      data: bytesToBase64(chunk),
    }).state;
  }
  const overflow = applyRunResyncFrame(state, { ...first, index: state.nextIndex });
  assert.equal(overflow.ok ? '' : overflow.code, 'resync_overflow');

  // Checksum mismatch at commit.
  const badCommit = applyRunResyncFrame(state, {
    type: 'run_resync_commit',
    resyncId: 'rs1',
    runId: 'r1',
    seq: 0,
    totalBytes: bytes.length,
    totalChunks: chunks.length,
    sha256: '0'.repeat(64),
  });
  assert.equal(badCommit.ok ? '' : badCommit.code, 'resync_checksum');

  // Oversize start.
  const oversize = applyRunResyncFrame(emptyRunResyncAssembly(), {
    ...start,
    totalBytes: RUN_RESYNC_MAX_PAYLOAD_BYTES + 1,
    totalChunks: 1,
    chunkBytes: RUN_RESYNC_MAX_PAYLOAD_BYTES + 1,
  });
  assert.equal(oversize.ok ? '' : oversize.code, 'resync_oversize');

  // Invalid JSON payload with matching checksum.
  const junk = new TextEncoder().encode('not json');
  const junkStart = applyRunResyncFrame(emptyRunResyncAssembly(), {
    type: 'run_resync_start',
    resyncId: 'rs3',
    runId: 'r1',
    sessionId: 's1',
    seq: 0,
    totalBytes: junk.length,
    totalChunks: 1,
    sha256: sha256Hex(junk),
    chunkBytes: junk.length,
  });
  assert.equal(junkStart.ok, true);
  const junkChunk = applyRunResyncFrame(junkStart.state, {
    type: 'run_resync_chunk',
    resyncId: 'rs3',
    runId: 'r1',
    index: 0,
    data: bytesToBase64(junk),
  });
  assert.equal(junkChunk.ok, true);
  const junkCommit = applyRunResyncFrame(junkChunk.state, {
    type: 'run_resync_commit',
    resyncId: 'rs3',
    runId: 'r1',
    seq: 0,
    totalBytes: junk.length,
    totalChunks: 1,
    sha256: sha256Hex(junk),
  });
  assert.equal(junkCommit.ok ? '' : junkCommit.code, 'resync_invalid_payload');

  // Error frame for another resync leaves the assembly untouched.
  const mismatched = applyRunResyncFrame(receiving, {
    type: 'run_resync_error',
    resyncId: 'rs-other',
    runId: 'r1',
    code: 'resync_canceled',
  });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.state.status, 'receiving');
  const matched = applyRunResyncFrame(receiving, {
    type: 'run_resync_error',
    resyncId: 'rs1',
    runId: 'r1',
    code: 'resync_timeout',
  });
  assert.equal(matched.ok, false);
  assert.equal(matched.state.status, 'error');
  assert.equal(runResyncTimedOut(receiving, 1000 + 30_001), true);
  assert.equal(runResyncTimedOut(receiving, 1000 + 29_999), false);
});

const QUESTIONS: UserQuestion[] = [
  {
    question: 'Pick one?',
    header: 'Choice',
    multiSelect: false,
    options: [
      { label: 'A', description: 'first' },
      { label: 'B', description: 'second' },
    ],
  },
];

function transitionEvents(runId: string): ServerMsg[] {
  return [
    {
      type: 'user_item',
      runId,
      item: { kind: 'user', id: 'u1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
    },
    {
      type: 'user_item',
      runId,
      item: { kind: 'user', id: 'u1', turnId: 't1', text: 'duplicate', timestamp: '2026-01-01T00:00:00.000Z' },
    },
    { type: 'assistant_started', runId, itemId: 'a1', timestamp: '2026-01-01T00:00:01.000Z', turnId: 't1' },
    { type: 'assistant_started', runId, itemId: 'a1', timestamp: '2026-01-01T00:00:01.000Z', turnId: 't1' },
    { type: 'block_started', runId, itemId: 'a1', blockId: 'a1:0', block: { kind: 'text', text: '' } },
    { type: 'block_started', runId, itemId: 'a1', blockId: 'a1:0', block: { kind: 'text', text: 'ignored' } },
    { type: 'block_delta', runId, itemId: 'a1', blockId: 'a1:0', channel: 'text', text: 'hel' },
    { type: 'block_delta', runId, itemId: 'a1', blockId: 'a1:0', channel: 'text', text: 'lo' },
    { type: 'block_delta', runId, itemId: 'a1', blockId: 'a1:9', channel: 'text', text: 'missing' },
    {
      type: 'block_started',
      runId,
      itemId: 'a1',
      blockId: 'a1:2',
      block: { kind: 'thinking', text: '', done: false },
    },
    { type: 'block_delta', runId, itemId: 'a1', blockId: 'a1:2', channel: 'thinking', text: 'think' },
    {
      type: 'block_started',
      runId,
      itemId: 'a1',
      blockId: 'a1:3',
      block: { kind: 'tool', id: 'a1:3', name: 'Read', input: {}, running: true },
    },
    { type: 'tool_input', runId, itemId: 'a1', blockId: 'a1:3', input: { path: '/tmp/a' } },
    { type: 'tool_result', runId, itemId: 'a1', blockId: 'a1:3', result: 'ok', isError: false },
    {
      type: 'notice',
      runId,
      item: { kind: 'notice', id: 'n1', timestamp: '2026-01-01T00:00:02.000Z', text: 'note', level: 'info' },
    },
    { type: 'question_request', runId, requestId: 'req1', toolUseId: 'tu1', questions: QUESTIONS },
    { type: 'question_resolved', runId, requestId: 'req1', answers: { 'Pick one?': 'A' } },
    { type: 'question_request', runId, requestId: 'req2', toolUseId: 'tu2', questions: QUESTIONS },
    { type: 'question_resolved', runId, requestId: 'req2', rejected: true },
  ];
}

function normalizeItems(items: Item[]): unknown[] {
  return items.map((item) => {
    if (item.kind === 'question') return { ...item, timestamp: '<now>' };
    return item;
  });
}

test('server accumulator and web reducer produce identical items for the same event stream', () => {
  const runId = 'r-shared';
  let state: RunsState = emptyRuns;
  const acc = new RunLiveAccumulator({
    runId,
    sessionId: 's1',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  for (const event of transitionEvents(runId)) {
    acc.apply(event);
    state = runsReducer(state, { type: 'event', message: event });
    const run = state.runs[runId]!;
    assert.deepEqual(normalizeItems(run.items), normalizeItems(acc.snapshotItems()));
  }
  const run = state.runs[runId]!;
  assert.deepEqual(run.questions, []);
  assert.deepEqual(acc.pendingQuestions(), []);
  const assistant = run.items.find((item) => item.id === 'a1');
  assert.equal(assistant?.kind, 'assistant');
  if (assistant?.kind === 'assistant') {
    assert.equal(assistant.blocks.length, 4);
    const text = assistant.blocks[0];
    assert.equal(text?.kind, 'text');
    if (text?.kind === 'text') assert.equal(text.text, 'hello');
    const filler = assistant.blocks[1];
    assert.equal(filler?.kind, 'text');
    if (filler?.kind === 'text') assert.equal(filler.text, '');
    const thinking = assistant.blocks[2];
    assert.equal(thinking?.kind, 'thinking');
    if (thinking?.kind === 'thinking') assert.equal(thinking.text, 'think');
    const tool = assistant.blocks[3];
    assert.equal(tool?.kind, 'tool');
    if (tool?.kind === 'tool') {
      assert.deepEqual(tool.input, { path: '/tmp/a' });
      assert.equal(tool.result, 'ok');
      assert.equal(tool.running, false);
    }
  }
  const resolved = run.items.find((item) => item.id === 'question-live-req1');
  assert.equal(resolved?.kind, 'question');
  if (resolved?.kind === 'question') {
    assert.deepEqual(resolved.questions, QUESTIONS);
    assert.deepEqual(resolved.answers, { 'Pick one?': 'A' });
    assert.equal(resolved.toolUseId, 'tu1');
  }
  const skipped = run.items.find((item) => item.id === 'question-live-req2');
  assert.equal(skipped?.kind, 'question');
  if (skipped?.kind === 'question') assert.equal(skipped.rejected, true);
});

test('question_resolved without a pending question is a no-op and empty answers are normalized', () => {
  const runId = 'r-q-empty';
  const ghost: ServerMsg = { type: 'question_resolved', runId, requestId: 'ghost', answers: {} };
  const acc = new RunLiveAccumulator({
    runId,
    sessionId: 's1',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  acc.apply(ghost);
  const afterGhost = runsReducer(emptyRuns, { type: 'event', message: ghost });
  assert.equal(acc.snapshotItems().length, 0);
  assert.deepEqual(afterGhost.runs[runId]?.items ?? [], []);

  const request: ServerMsg = {
    type: 'question_request',
    runId,
    requestId: 'req-empty',
    toolUseId: 'tu-empty',
    questions: QUESTIONS,
  };
  const resolved: ServerMsg = { type: 'question_resolved', runId, requestId: 'req-empty', answers: {} };
  acc.apply(request);
  acc.apply(resolved);
  let state = runsReducer(emptyRuns, { type: 'event', message: request });
  state = runsReducer(state, { type: 'event', message: resolved });
  assert.deepEqual(normalizeItems(state.runs[runId]!.items), normalizeItems(acc.snapshotItems()));
  const item = state.runs[runId]!.items.find((entry) => entry.id === 'question-live-req-empty');
  assert.equal(item?.kind, 'question');
  if (item?.kind === 'question') {
    assert.equal(item.answers, undefined);
    assert.equal(item.annotations, undefined);
    assert.equal(item.skipped, true);
  }
  assert.deepEqual(acc.pendingQuestions(), []);
});

test('pending question state matches between server accumulator and web reducer', () => {
  const runId = 'r-q';
  const request: ServerMsg = {
    type: 'question_request',
    runId,
    requestId: 'req',
    toolUseId: 'tu',
    questions: QUESTIONS,
  };
  const acc = new RunLiveAccumulator({
    runId,
    sessionId: 's1',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  acc.apply(request);
  const state = runsReducer(emptyRuns, { type: 'event', message: request });
  assert.deepEqual(acc.pendingQuestions(), [['req', { questions: QUESTIONS, toolUseId: 'tu' }]]);
  assert.equal(state.runs[runId]?.questions.length, 1);
  assert.deepEqual(state.runs[runId]?.questions[0]?.questions, QUESTIONS);
});

test('run-resync reducer atomically replaces items and state while keeping local flags', () => {
  const runId = 'r1';
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId,
    uuid: 'u1',
    sessionId: 's1',
    cwd: '/tmp',
    text: 'old',
    images: [],
    permissionMode: 'default',
  });
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'assistant_started', runId, itemId: 'a-old', timestamp: '2026-01-01T00:00:01.000Z' },
  });
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'run_status', runId, sessionId: 's1', state: 'running' },
  });
  const payload: RunResyncPayload = {
    version: 1,
    run: {
      ...snapshot(runId),
      status: 'running',
      paused: false,
      permissionMode: 'plan',
      model: 'm1',
      effort: 'high',
      costUsd: 0.5,
      durationMs: 1200,
      turnActiveMs: 900,
      context: { usedTokens: 10, maxTokens: 100, percentage: 10 },
      goal: { active: true, condition: 'done' },
      events: [],
    },
    items: [
      { kind: 'user', id: 'u-new', turnId: 't1', text: 'new', timestamp: '2026-01-01T00:00:00.000Z' },
      { kind: 'notice', id: 'n-new', timestamp: '2026-01-01T00:00:02.000Z', text: 'note', level: 'info' },
    ],
  };
  state = runsReducer(state, { type: 'run-resync', payload });
  const run = state.runs[runId]!;
  assert.equal(run.local, true);
  assert.equal(run.streaming, true);
  assert.deepEqual(run.items, payload.items);
  assert.equal(run.paused, false);
  assert.equal(run.ended, false);
  assert.equal(run.permissionMode, 'plan');
  assert.equal(run.model, 'm1');
  assert.equal(run.effort, 'high');
  assert.equal(run.costUsd, 0.5);
  assert.equal(run.durationMs, 1200);
  assert.equal(run.turnActiveMs, 900);
  assert.equal(typeof run.turnActiveAt, 'number');
  assert.deepEqual(state.goals.s1, { active: true, condition: 'done' });
  assert.deepEqual(state.contexts.s1, { usedTokens: 10, maxTokens: 100, percentage: 10 });
  assert.equal(state.order.includes(runId), true);
  assert.equal(state.order.filter((id) => id === runId).length, 1);

  const ended: RunResyncPayload = {
    version: 1,
    run: {
      ...snapshot(runId),
      status: 'idle',
      error: 'failed',
      errorCode: 'run_resource_limit',
      errorDetail: 'spool_limit',
      tasks: [
        {
          taskId: 'task-1',
          taskType: 'local_agent',
          description: 'work',
          status: 'running',
        },
      ],
      events: [],
    },
    items: [],
  };
  state = runsReducer(state, { type: 'run-resync', payload: ended });
  const done = state.runs[runId]!;
  assert.equal(done.ended, true);
  assert.equal(done.status, 'idle');
  assert.equal(done.error, 'failed');
  assert.equal(done.errorCode, 'run_resource_limit');
  assert.equal(done.errorDetail, 'spool_limit');
  assert.equal(done.tasks[0]?.status, 'running');
  assert.equal(done.backgroundTasks, 1);
  assert.equal(done.local, true);
});

test('local_output is a local notice and survives resync without duplicating', () => {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'r1',
    uuid: 'u1',
    sessionId: 's1',
    cwd: '/tmp',
    text: 'hello',
    images: [],
    permissionMode: 'default',
  });
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'local_output', runId: 'r1', sessionId: 's1', output: '/help output' },
  });
  const notice = state.runs.r1?.items.find((item) => item.kind === 'notice');
  assert.equal(notice?.kind, 'notice');
  if (notice?.kind !== 'notice') return;
  assert.equal(notice.local, true);
  assert.equal(notice.text, '/help output');

  const payload: RunResyncPayload = {
    version: 1,
    run: { ...snapshot('r1'), status: 'running', events: [] },
    items: [{ kind: 'user', id: 'u-resync', turnId: 't2', text: 'hello', timestamp: '2026-01-01T00:00:01.000Z' }],
  };
  state = runsReducer(state, { type: 'run-resync', payload });
  const after = state.runs.r1;
  assert.equal(after?.items.length, 2);
  assert.equal(after?.items[0]?.id, 'u-resync');
  assert.equal(after?.items[1]?.id, notice.id, 'local notice stays after payload items');

  // A second resync keeps the same single copy.
  state = runsReducer(state, { type: 'run-resync', payload });
  assert.equal(state.runs.r1?.items.length, 2);

  // A payload that already carries the notice (same id/content) does not duplicate it.
  state = runsReducer(state, {
    type: 'run-resync',
    payload: { version: 1, run: { ...snapshot('r1'), events: [] }, items: [notice] },
  });
  const notices = state.runs.r1?.items.filter((item) => item.kind === 'notice' && item.text === '/help output') ?? [];
  assert.equal(notices.length, 1);
});

test('a new assistant message settles the previous message open blocks without touching another turn', () => {
  const runId = 'r-settle-open';
  const events: ServerMsg[] = [
    { type: 'assistant_started', runId, itemId: 'a1', timestamp: '2026-01-01T00:00:01.000Z', turnId: 't1' },
    {
      type: 'block_started',
      runId,
      itemId: 'a1',
      blockId: 'a1:0',
      block: { kind: 'thinking', text: 'plan', done: false },
    },
    {
      type: 'block_started',
      runId,
      itemId: 'a1',
      blockId: 'a1:1',
      block: { kind: 'tool', id: 'ghost', name: 'Write', input: {}, running: true },
    },
    // Next message in the same turn: the stream moved on, so a1's open
    // thinking and ghost tool are resolved residue.
    { type: 'assistant_started', runId, itemId: 'a2', timestamp: '2026-01-01T00:00:02.000Z', turnId: 't1' },
    {
      type: 'block_started',
      runId,
      itemId: 'a2',
      blockId: 'a2:0',
      block: { kind: 'tool', id: 'live', name: 'Bash', input: {}, running: true },
    },
  ];
  const acc = new RunLiveAccumulator({
    runId,
    sessionId: 's1',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  let state: RunsState = emptyRuns;
  for (const event of events) {
    acc.apply(event);
    state = runsReducer(state, { type: 'event', message: event });
    assert.deepEqual(normalizeItems(state.runs[runId]!.items), normalizeItems(acc.snapshotItems()));
  }
  const items = state.runs[runId]!.items;
  const a1 = items.find((item) => item.id === 'a1');
  assert.equal(a1?.kind, 'assistant');
  if (a1?.kind === 'assistant') {
    assert.equal(a1.blocks[0]?.kind === 'thinking' ? a1.blocks[0].done : undefined, true);
    const ghost = a1.blocks[1];
    assert.equal(ghost?.kind === 'tool' ? ghost.running : undefined, false);
  }
  const a2 = items.find((item) => item.id === 'a2');
  assert.equal(a2?.kind, 'assistant');
  if (a2?.kind === 'assistant') {
    const live = a2.blocks[0];
    assert.equal(live?.kind === 'tool' ? live.running : undefined, true);
  }

  // A late message from an older turn must not settle the current turn's tool.
  const stale: ServerMsg = {
    type: 'assistant_started',
    runId,
    itemId: 'a-old',
    timestamp: '2026-01-01T00:00:00.500Z',
    turnId: 't0',
    currentTurnId: 't1',
  };
  acc.apply(stale);
  state = runsReducer(state, { type: 'event', message: stale });
  assert.deepEqual(normalizeItems(state.runs[runId]!.items), normalizeItems(acc.snapshotItems()));
  const after = state.runs[runId]!.items.find((item) => item.id === 'a2');
  assert.equal(after?.kind, 'assistant');
  if (after?.kind === 'assistant') {
    const live = after.blocks[0];
    assert.equal(live?.kind === 'tool' ? live.running : undefined, true);
  }
});
