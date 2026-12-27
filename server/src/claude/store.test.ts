import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The count read resolves the file through the read model, so point the
// process at a throwaway corpus before importing anything that binds paths.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-store-count-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-count');
fs.mkdirSync(projectDir, { recursive: true });

const { readSessionMessageCount, resolveForkPoint, claudeTranscript } = await import('./store.js');
// Transcript files resolve through the harness registry, as at server boot.
await import('./backend.js');
const { replaceSnapshot, resetSnapshot } = await import('../read-model/model.js');
const { shutdownScanPool } = await import('../costs/worker-pool.js');
const { __seedSessionIndexForTests } = await import('../read-model/session-index.js');

test.after(async () => {
  // Parked workers are unref'd, but terminate them so the runner exits clean.
  await shutdownScanPool();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeIndexedTranscript(id: string, content: string): void {
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, content);
  __seedSessionIndexForTests([{ backend: 'claude-code', id, file }]);
}

function transcript(id: string): void {
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: 'how many messages are here' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-10-31T10:00:05.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'two' }],
      },
    },
  ];
  writeIndexedTranscript(id, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

/**
 * Two turns, then a compaction that keeps only the second turn in the model's
 * context. The first reply stays in the transcript (history) but is no longer
 * on the current era's chain — the shape that used to render a fork button the
 * server refused.
 */
function compactedTranscript(id: string, options: { summaryFirst?: boolean } = {}): void {
  const summary = options.summaryFirst === true;
  const rows: Array<Record<string, unknown>> = [
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'cu1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: 'first question' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'ca1',
      parentUuid: 'cu1',
      timestamp: '2026-10-31T10:00:05.000Z',
      message: {
        id: 'msg_c1',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'first answer' }],
      },
    },
  ];
  if (!summary) {
    rows.push(
      {
        type: 'user',
        sessionId: id,
        cwd: '/tmp/count',
        uuid: 'cu2',
        parentUuid: 'ca1',
        timestamp: '2026-10-31T10:00:30.000Z',
        message: { role: 'user', content: 'second question' },
      },
      {
        type: 'assistant',
        sessionId: id,
        cwd: '/tmp/count',
        uuid: 'ca2',
        parentUuid: 'cu2',
        timestamp: '2026-10-31T10:00:35.000Z',
        message: {
          id: 'msg_c2',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'second answer' }],
        },
      },
    );
  }
  // `anchorUuid` is the first row of the new era: the preserved segment is
  // spliced after it, which is what cuts the first turn out of the chain.
  rows.push({
    type: 'system',
    sessionId: id,
    cwd: '/tmp/count',
    uuid: 'cc1',
    subtype: 'compact_boundary',
    compactMetadata: {
      preservedSegment: summary
        ? { headUuid: 'cu1', anchorUuid: 'cs1', tailUuid: 'ca1' }
        : { headUuid: 'cu2', anchorUuid: 'cu3', tailUuid: 'ca2' },
      preservedMessages: { uuids: summary ? ['cu1', 'ca1'] : ['cu2', 'ca2'] },
    },
  });
  if (summary) {
    // The new era opens with the compact summary and continues into a reply;
    // there is no prompt row between the seam and the second answer.
    rows.push(
      {
        type: 'user',
        sessionId: id,
        cwd: '/tmp/count',
        uuid: 'cs1',
        parentUuid: 'cc1',
        timestamp: '2026-10-31T10:00:40.000Z',
        isCompactSummary: true,
        message: { role: 'user', content: 'summary of the first turn' },
      },
      {
        type: 'assistant',
        sessionId: id,
        cwd: '/tmp/count',
        uuid: 'ca2',
        parentUuid: 'cs1',
        timestamp: '2026-10-31T10:00:45.000Z',
        message: {
          id: 'msg_c2',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'second answer' }],
        },
      },
    );
  } else {
    rows.push(
      {
        type: 'user',
        sessionId: id,
        cwd: '/tmp/count',
        uuid: 'cu3',
        parentUuid: 'cc1',
        timestamp: '2026-10-31T10:01:00.000Z',
        message: { role: 'user', content: 'third question' },
      },
      {
        type: 'assistant',
        sessionId: id,
        cwd: '/tmp/count',
        uuid: 'ca3',
        parentUuid: 'cu3',
        timestamp: '2026-10-31T10:01:05.000Z',
        message: {
          id: 'msg_c3',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'third answer' }],
        },
      },
    );
  }
  rows.push({ type: 'last-prompt', sessionId: id, leafUuid: summary ? 'ca2' : 'ca3' });
  writeIndexedTranscript(id, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

/** The reader rewound to the first reply and asked again: a sibling branch. */
function rewoundTranscript(id: string): void {
  const rows = [
    { type: 'user', sessionId: id, cwd: '/tmp/count', uuid: 'ru1', message: { role: 'user', content: 'first' } },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'ra1',
      parentUuid: 'ru1',
      message: { id: 'msg_r1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'answer one' }] },
    },
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'ru2',
      parentUuid: 'ra1',
      message: { role: 'user', content: 'abandoned question' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'ra2',
      parentUuid: 'ru2',
      message: { id: 'msg_r2', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'abandoned answer' }] },
    },
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'ru3',
      parentUuid: 'ra1',
      message: { role: 'user', content: 'new question' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'ra3',
      parentUuid: 'ru3',
      message: { id: 'msg_r3', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'new answer' }] },
    },
    { type: 'last-prompt', sessionId: id, leafUuid: 'ra3' },
  ];
  writeIndexedTranscript(id, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

/** A turn that ends on a tool result, with no reply after it. */
function toolTailTranscript(id: string): void {
  const rows = [
    { type: 'user', sessionId: id, cwd: '/tmp/count', uuid: 'tu1', message: { role: 'user', content: 'read it' } },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'ta1',
      parentUuid: 'tu1',
      message: {
        id: 'msg_t1',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/x' } }],
      },
    },
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/count',
      uuid: 'tt1',
      parentUuid: 'ta1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
      },
    },
    { type: 'last-prompt', sessionId: id, leafUuid: 'tt1' },
  ];
  writeIndexedTranscript(id, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

test('message count comes from the worker parse', async () => {
  transcript('count-1');
  assert.equal(await readSessionMessageCount('count-1'), 2);
});

test('a reply from before the last compaction is still a fork point', () => {
  compactedTranscript('fork-compacted');
  // The transcript renders the first turn, so the UI offers a fork button on
  // it. The model's context no longer contains it, but the copied prefix still
  // ends on that reply — the button and the server must agree.
  assert.equal(resolveForkPoint('fork-compacted', 'ca1'), 'ca1');
  assert.equal(resolveForkPoint('fork-compacted', 'ca2'), 'ca2');
  assert.equal(resolveForkPoint('fork-compacted', 'ca3'), 'ca3');
  assert.equal(resolveForkPoint('fork-compacted', 'abandoned'), undefined);
});

test('a rewound sibling is not a fork point', () => {
  rewoundTranscript('fork-rewind');
  // Only the branch the reader is on is rendered, so only it can be forked.
  assert.equal(resolveForkPoint('fork-rewind', 'ra1'), 'ra1');
  assert.equal(resolveForkPoint('fork-rewind', 'ra3'), 'ra3');
  assert.equal(resolveForkPoint('fork-rewind', 'ra2'), undefined);
});

test('the cut moves past the turn’s tool results', () => {
  toolTailTranscript('fork-tools');
  // Cutting at the assistant row would leave a dangling tool_use in the fork.
  assert.equal(resolveForkPoint('fork-tools', 'ta1'), 'tt1');
});

test('the fork cut never crosses the compaction seam', () => {
  // The new era opens with the compact summary (a synthetic user row, not a
  // prompt) and continues into an assistant row. Without the seam guard the
  // walk from the first reply would keep advancing and cut at the second era.
  compactedTranscript('fork-seam', { summaryFirst: true });
  assert.equal(resolveForkPoint('fork-seam', 'ca1'), 'ca1');
});

test('a session without a transcript has no count', async () => {
  assert.equal(await readSessionMessageCount('missing-count'), null);
});

test('a disabled pool does not fall back to a main-thread summary parse', async () => {
  // Main-thread parsing is gone: a pool that gave up returns no count and the
  // caller retries when it is available again. Keep this last: shutting the
  // pool down is permanent.
  await shutdownScanPool();
  assert.equal(await readSessionMessageCount('count-1'), null);
});

test('mode facts are read only from a Claude-owned session, never another runtime', () => {
  // The file is Claude-shaped on purpose: a Codex session id that happens to
  // point at it must still be answered by Codex's read side, not by parsing a
  // rollout with this parser.
  const id = 'codex-owned-mode';
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      type: 'permission-mode',
      sessionId: id,
      cwd: '/tmp/count',
      permissionMode: 'acceptEdits',
      timestamp: '2026-10-31T10:00:00.000Z',
    })}\n`,
  );
  __seedSessionIndexForTests([{ backend: 'claude-code', id, file }]);
  const summary = {
    id,
    projectId: 'tmp-count',
    projectPath: '/tmp/count',
    title: 'mode',
    createdAt: '2026-10-31T10:00:00.000Z',
    updatedAt: '2026-10-31T10:00:00.000Z',
    messageCount: 0,
    model: null,
    permissionMode: 'acceptEdits',
    costUsd: null,
    size: 1,
  };
  const snapshot = (backend: 'claude-code' | 'codex') => ({
    sessions: new Map([
      [id, { id, backend, file, key: '1:1', parserVersion: backend === 'codex' ? 3 : 2, summary, substantive: true }],
    ]),
    discoveredPaths: new Set<string>(),
    builtAt: null,
  });

  replaceSnapshot(snapshot('codex'));
  assert.equal(claudeTranscript.readSessionModeInfo(id), null);

  replaceSnapshot(snapshot('claude-code'));
  assert.equal(claudeTranscript.readSessionModeInfo(id)?.mode, 'acceptEdits');
  resetSnapshot();
});
