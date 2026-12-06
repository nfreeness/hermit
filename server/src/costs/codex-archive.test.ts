import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';

/**
 * Archiving a Codex thread replaces its rollout with a `.jsonl.zst`. The
 * compressed copy is a real source of facts, not a tombstone: it must be read,
 * the plain path must be cleaned up, and a deleted archive must disappear.
 *
 * The real indexer runs in a worker; these variables are set before the module
 * graph (and the worker) loads.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-archive-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');
process.env.CODEX_HOME = path.join(root, 'codex');

const SESSIONS = path.join(process.env.CODEX_HOME, 'sessions', '2026', '01', '05');
const ARCHIVED = path.join(process.env.CODEX_HOME, 'archived_sessions');
fs.mkdirSync(SESSIONS, { recursive: true });

const { getCostSummary, shutdownCosts } = await import('./index.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

const KEPT = '01a22b1d-75d7-7d52-a501-cd8356ebf101';
const GONE = '01a22b1d-75d7-7d52-a501-cd8356ebf102';
const AT = '2026-01-05T10:00:00.000Z';

function rows(id: string, responseId: string): Record<string, unknown>[] {
  return [
    { timestamp: AT, type: 'session_meta', payload: { id, cwd: '/repo/codex-archive' } },
    {
      timestamp: AT,
      type: 'turn_context',
      payload: { turn_id: 't1', model: 'gpt-5-codex', cwd: '/repo/codex-archive' },
    },
    {
      timestamp: AT,
      type: 'response_item',
      payload: {
        type: 'message',
        id: `msg-${responseId}`,
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
      },
    },
    {
      timestamp: AT,
      type: 'token_usage_record',
      payload: { turn_id: 't1', response_id: responseId, usage: { input_tokens: 100, output_tokens: 10 } },
    },
  ];
}

function rollout(id: string, responseId: string): string {
  const file = path.join(SESSIONS, `rollout-2026-01-05T10-00-00-${id}.jsonl`);
  fs.writeFileSync(
    file,
    `${rows(id, responseId)
      .map((row) => JSON.stringify(row))
      .join('\n')}\n`,
  );
  return file;
}

function archive(id: string, content: string): string {
  fs.mkdirSync(ARCHIVED, { recursive: true });
  const file = path.join(ARCHIVED, `rollout-2026-01-05T10-00-00-${id}.jsonl.zst`);
  fs.writeFileSync(file, zstdCompressSync(Buffer.from(content)));
  return file;
}

async function totalSessions(): Promise<number> {
  const summary = await getCostSummary({ kind: 'all', force: true });
  return summary.totalSessions;
}

async function until(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`${label} (totalSessions ${await totalSessions()})`);
}

test('an archived thread is read from its compressed rollout', async () => {
  const keptFile = rollout(KEPT, 'resp-kept');
  const goneFile = rollout(GONE, 'resp-gone');
  await until(async () => (await totalSessions()) === 2, 'both rollouts were never indexed');

  const content = `${rows(KEPT, 'resp-kept')
    .map((row) => JSON.stringify(row))
    .join('\n')}\n`;
  const compressed = archive(KEPT, content);
  fs.rmSync(keptFile);
  fs.rmSync(goneFile);

  // The archived thread must remain a session with its tokens, and the deleted
  // one must be cleaned up.
  await until(async () => {
    const summary = await getCostSummary({ kind: 'all', force: true });
    return (
      summary.totalSessions === 1 && summary.sessions[0]?.sessionId === KEPT && summary.sessions[0]?.inputTokens === 100
    );
  }, 'the archived thread was not read from its compressed file');

  fs.rmSync(compressed);
  await until(async () => (await totalSessions()) === 0, 'the deleted archive survived');
});

const PARENT = '01a22b1d-75d7-7d52-a501-cd8356ebf201';
const CHILD = '01a22b1d-75d7-7d52-a501-cd8356ebf202';

function childRows(): Record<string, unknown>[] {
  return [
    {
      timestamp: AT,
      type: 'session_meta',
      payload: { id: CHILD, cwd: '/repo/codex-archive', parent_thread_id: PARENT },
    },
    {
      timestamp: AT,
      type: 'turn_context',
      payload: { turn_id: 'c1', model: 'gpt-5-codex', cwd: '/repo/codex-archive' },
    },
    {
      timestamp: AT,
      type: 'token_usage_record',
      payload: { turn_id: 'c1', response_id: 'resp-child', usage: { input_tokens: 40, output_tokens: 4 } },
    },
  ];
}

test('archiving a child keeps its usage under the parent', async () => {
  const parentFile = rollout(PARENT, 'resp-parent');
  const childFile = path.join(SESSIONS, `rollout-2026-01-05T10-02-00-${CHILD}.jsonl`);
  const childContent = `${childRows()
    .map((row) => JSON.stringify(row))
    .join('\n')}\n`;
  fs.writeFileSync(childFile, childContent);
  // The child does not add a conversation (its facts join the parent), so wait
  // for its tokens instead of the session count.
  await until(async () => {
    const summary = await getCostSummary({ kind: 'all', force: true });
    return summary.sessions[0]?.sessionId === PARENT && summary.sessions[0]?.inputTokens === 140;
  }, 'the parent and child were never indexed');

  const compressed = archive(CHILD, childContent);
  fs.rmSync(childFile);

  await until(async () => {
    const summary = await getCostSummary({ kind: 'all', force: true });
    return summary.totalSessions === 1 && summary.sessions[0]?.inputTokens === 140;
  }, 'the archived child lost its usage');
  assert.equal(compressed.endsWith('.jsonl.zst'), true);
  fs.rmSync(compressed);
  fs.rmSync(parentFile);
  await until(async () => (await totalSessions()) === 0, 'the archived child survived');
});

const DAMAGED = '01a22b1d-75d7-7d52-a501-cd8356ebf301';

test('a damaged compressed replacement keeps the plain facts', async () => {
  const plain = rollout(DAMAGED, 'resp-damaged');
  await until(async () => (await totalSessions()) === 1, 'the plain rollout was never indexed');

  // The archive replaces the plain file but cannot be decompressed. The old
  // facts must survive: a failed replacement is not a deletion.
  fs.mkdirSync(ARCHIVED, { recursive: true });
  const damaged = path.join(ARCHIVED, `rollout-2026-01-05T10-00-00-${DAMAGED}.jsonl.zst`);
  fs.writeFileSync(damaged, Buffer.from('not a zstd frame'));
  fs.rmSync(plain);

  await until(async () => {
    const summary = await getCostSummary({ kind: 'all', force: true });
    return summary.sessions[0]?.sessionId === DAMAGED && summary.sessions[0]?.inputTokens === 100;
  }, 'the damaged replacement dropped the plain facts');

  fs.rmSync(damaged);
  await until(async () => (await totalSessions()) === 0, 'the damaged archive survived');
});
