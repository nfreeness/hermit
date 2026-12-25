import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dayKey, SERVER_TIME_ZONE } from '../time.js';

/**
 * `config.ts` reads the transcript and state directories at import time, so the
 * sandbox is installed before the module graph loads. The indexer runs in its
 * own worker and inherits these variables.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-index-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const { getCostSummary, getCostStatus, notifyCostsChanged, shutdownCosts } = await import('./index.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeTranscript(
  name: string,
  timestamp: string,
  inputTokens: number,
  dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-tmp-cost-floor'),
): string {
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    { type: 'user', uuid: `${name}-u`, timestamp, message: { content: 'hi' } },
    {
      type: 'assistant',
      uuid: `${name}-a`,
      timestamp,
      message: {
        id: `msg_${name}`,
        model: 'claude-haiku-4-5',
        usage: { input_tokens: inputTokens, output_tokens: 0 },
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const at = new Date(timestamp);
  fs.utimesSync(file, at, at);
  return file;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function waitSummary(query: Parameters<typeof getCostSummary>[0]) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const summary = await getCostSummary(query);
    if (!summary.coverage.summaryPending && !summary.coverage.summaryError) return summary;
    if (Date.now() >= deadline) {
      assert.fail(`summary stayed pending: ${JSON.stringify(summary.coverage)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('concurrent identical queries share one run', async () => {
  const first = getCostSummary({ kind: 'today' });
  const second = getCostSummary({ kind: 'today' });
  assert.equal(second, first);

  const otherPeriod = getCostSummary({ kind: 'week' });
  assert.notEqual(otherPeriod, first);

  const forced = getCostSummary({ kind: 'today', force: true });
  assert.notEqual(forced, first);

  await Promise.all([first, otherPeriod, forced]);
  await tick();

  // Once the shared run settles it leaves the map, so the next request runs.
  const next = getCostSummary({ kind: 'today' });
  assert.notEqual(next, first);
  await next;
});

test('the mtime floor agrees with the period bounds it mirrors', async () => {
  const today = dayKey(new Date());
  const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
  writeTranscript('today', new Date().toISOString(), 1_000_000);
  writeTranscript('old', tenDaysAgo.toISOString(), 2_000_000);

  const todaySummary = await getCostSummary({ kind: 'today', force: true });
  assert.equal(todaySummary.totalCostUsd, 1);
  // `indexedFiles` counts indexed files in the mtime floor, not parse work.
  // The ten-day-old file cannot hold a message from today, so it is skipped.
  assert.equal(todaySummary.indexedFiles, 1);
  assert.equal(todaySummary.coverage.filesComplete, true);

  const all = await getCostSummary({ kind: 'all', force: true });
  assert.equal(all.totalCostUsd, 3);
  assert.equal(all.indexedFiles, 2);

  // A half-valid range falls back to the last 30 days; it must not narrow the
  // scan to the one day that happens to be valid.
  const fallback = await getCostSummary({
    kind: 'custom',
    customStart: today,
    customEnd: 'not-a-day',
    force: true,
  });
  assert.equal(fallback.totalCostUsd, 3);
});

test('a day column only supports the server zone and UTC', async () => {
  writeTranscript('zone-row', '2026-01-05T01:00:00.000Z', 1_000_000);
  const file = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-tmp-cost-floor', 'zone-row.jsonl');
  const now = new Date();
  fs.utimesSync(file, now, now);

  const utc = await getCostSummary({
    kind: 'custom',
    customStart: '2026-01-05',
    customEnd: '2026-01-05',
    timeZone: 'UTC',
    force: true,
  });
  assert.equal(utc.timeZone, 'UTC');
  assert.equal(utc.totalCostUsd, 1);

  // Arbitrary zones would need another materialized rollup; the API rejects
  // them instead of silently labeling server-zone days with another zone.
  await assert.rejects(
    getCostSummary({
      kind: 'custom',
      customStart: '2026-01-05',
      customEnd: '2026-01-05',
      timeZone: 'Pacific/Pago_Pago',
    }),
    /unsupported time zone/,
  );
});

test('a forced sync reports complete coverage and indexed file counts', async () => {
  await getCostSummary({ kind: 'all', force: true });
  const status = await getCostStatus();
  assert.equal(status.state, 'idle');
  assert.equal(status.files.pending, 0);
  assert.equal(status.sessions.pending, 0);
  assert.equal(status.files.indexed, status.files.total);
  assert.ok(status.files.total >= 3);
  assert.ok(status.db.rollupSeq > 0);
});

test('sessions are paginated while totals stay whole', async () => {
  const all = await getCostSummary({ kind: 'all', force: true });
  assert.ok(all.totalSessions >= 3);
  const first = await waitSummary({ kind: 'all', limit: 1, offset: 0 });
  const second = await waitSummary({ kind: 'all', limit: 1, offset: 1 });
  assert.equal(first.sessions.length, 1);
  assert.equal(second.sessions.length, 1);
  assert.notEqual(first.sessions[0]?.sessionId, second.sessions[0]?.sessionId);
  assert.equal(first.totalSessions, all.totalSessions);
  assert.equal(first.totalCostUsd, all.totalCostUsd);
});

test('sessions with the same lastAt keep a stable page order', async () => {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-tmp-cost-tie');
  const timestamp = '2026-03-01T12:00:00.000Z';
  writeTranscript('tie-b', timestamp, 1_000_000, dir);
  writeTranscript('tie-a', timestamp, 1_000_000, dir);
  await getCostSummary({ kind: 'all', force: true });

  const first = await waitSummary({ kind: 'all', limit: 500 });
  const second = await waitSummary({ kind: 'all', limit: 500 });
  assert.deepEqual(
    first.sessions.map((session) => session.sessionId),
    second.sessions.map((session) => session.sessionId),
  );
  const tied = first.sessions.filter((session) => session.sessionId === 'tie-a' || session.sessionId === 'tie-b');
  assert.deepEqual(
    tied.map((session) => session.sessionId),
    ['tie-a', 'tie-b'],
  );
});

test('session sort ranks the whole period before paging', async () => {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-tmp-cost-sort');
  writeTranscript('sort-a', '2026-03-02T12:00:00.000Z', 100_000, dir);
  writeTranscript('sort-b', '2026-03-03T12:00:00.000Z', 300_000, dir);
  writeTranscript('sort-c', '2026-03-04T12:00:00.000Z', 200_000, dir);
  await getCostSummary({ kind: 'all', force: true });

  const mine = (summary: Awaited<ReturnType<typeof getCostSummary>>) =>
    summary.sessions.filter((session) => session.sessionId.startsWith('sort-')).map((session) => session.sessionId);

  const desc = await waitSummary({ kind: 'all', sessionSort: 'costUsd', sessionOrder: 'desc' });
  const asc = await waitSummary({ kind: 'all', sessionSort: 'costUsd', sessionOrder: 'asc' });
  assert.deepEqual(mine(desc), ['sort-b', 'sort-c', 'sort-a']);
  assert.deepEqual(mine(asc), ['sort-a', 'sort-c', 'sort-b']);

  // The first page must be the top of the ranking, not a sorted slice of the
  // default (last-active) page.
  const firstPage = await waitSummary({ kind: 'all', limit: 1, sessionSort: 'costUsd', sessionOrder: 'desc' });
  assert.equal(firstPage.sessions[0]?.sessionId, desc.sessions[0]?.sessionId);
});

test('a deleted transcript is removed from the ledger', async () => {
  const file = writeTranscript('doomed', new Date().toISOString(), 1_000_000);
  const withFile = await getCostSummary({ kind: 'today', force: true });

  fs.rmSync(file);
  const after = await getCostSummary({ kind: 'today', force: true });
  assert.equal(after.totalSessions, withFile.totalSessions - 1);
  assert.ok(
    Math.abs(withFile.totalCostUsd - after.totalCostUsd - 1) < 1e-9,
    `${withFile.totalCostUsd} -> ${after.totalCostUsd}`,
  );
});

test('deleting the winning copy moves the event to the remaining file', async () => {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-tmp-cost-winner');
  fs.mkdirSync(dir, { recursive: true });
  const assistantRow = (tokens: number) => ({
    type: 'assistant',
    uuid: 'a1',
    timestamp: new Date().toISOString(),
    cwd: '/tmp/cost-winner',
    message: {
      id: 'msg_shared',
      model: 'claude-haiku-4-5',
      usage: { input_tokens: tokens, output_tokens: 0 },
      content: [{ type: 'text', text: 'ok' }],
    },
  });
  const big = path.join(dir, 'big.jsonl');
  const small = path.join(dir, 'small.jsonl');
  const base = await getCostSummary({ kind: 'today', force: true });
  fs.writeFileSync(big, `${JSON.stringify(assistantRow(2_000_000))}\n`);
  fs.writeFileSync(small, `${JSON.stringify(assistantRow(1_000_000))}\n`);

  const before = await getCostSummary({ kind: 'today', force: true });
  // Both files carry the same message id; the larger token count wins.
  assert.ok(Math.abs(before.totalCostUsd - base.totalCostUsd - 2) < 1e-9, `before ${before.totalCostUsd}`);

  fs.rmSync(big);
  const after = await getCostSummary({ kind: 'today', force: true });
  assert.ok(Math.abs(after.totalCostUsd - before.totalCostUsd + 1) < 1e-9, `after ${after.totalCostUsd}`);
});

test('a price override re-bills the existing ledger', async () => {
  const free = await import('./pricing.js');
  const before = await getCostSummary({ kind: 'today', force: true });
  assert.ok(before.totalCostUsd > 0);

  free.savePricingOverrides([
    {
      model: 'claude-haiku-4-5',
      inputPerMillion: 0,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
    },
  ]);
  const after = await getCostSummary({ kind: 'today', force: true });
  assert.equal(after.totalCostUsd, 0);
  assert.equal(after.coverage.pricingStale, false);
});

test('a project folder containing a colon is discovered', async () => {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-tmp-cost:colon');
  writeTranscript('colon', new Date().toISOString(), 1_000_000, dir);

  const before = await getCostSummary({ kind: 'today', force: true });
  const first = await getCostSummary({ kind: 'today' });
  // A colon is legal in a folder name; the fact keys by the whole path.
  assert.ok(Math.abs(first.totalCostUsd - before.totalCostUsd) < 1e-9);
  assert.equal(first.coverage.indexing, false);
  assert.equal(first.coverage.filesComplete, true);
});

test('an appended transcript row is visible without a restart', async () => {
  const file = writeTranscript('append', new Date().toISOString(), 1_000_000);
  const before = await getCostSummary({ kind: 'all', force: true });

  fs.appendFileSync(
    file,
    `${JSON.stringify({
      type: 'assistant',
      uuid: 'append-a',
      timestamp: new Date().toISOString(),
      cwd: '/tmp/cost-append',
      message: {
        id: 'msg_append_extra',
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
        content: [{ type: 'text', text: 'appended' }],
      },
    })}\n`,
  );
  notifyCostsChanged();
  // The production path debounces the notification by 300 ms.
  await new Promise((resolve) => setTimeout(resolve, 350));

  const after = await getCostSummary({ kind: 'all', force: true });
  assert.equal(after.totalMessages, before.totalMessages + 1);
  assert.ok(after.totalCostUsd > before.totalCostUsd, `${before.totalCostUsd} -> ${after.totalCostUsd}`);
});

test('an interrupted pricing rebuild finishes after a restart', async () => {
  await getCostSummary({ kind: 'all', force: true });
  await shutdownCosts();

  const { getMeta, openReader, openWriter, setMeta } = await import('./store/schema.js');
  const pricing = await import('./pricing.js');
  // The previous force stamped the sessions with the old prices.
  const oldFingerprint = pricing.getPricingFingerprint();
  pricing.savePricingOverrides([
    {
      model: 'claude-haiku-4-5',
      inputPerMillion: 3,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
    },
  ]);
  const newFingerprint = pricing.getPricingFingerprint();
  assert.notEqual(newFingerprint, oldFingerprint);

  const db = openWriter();
  try {
    // The state a crash leaves: the new target is persisted, the applied
    // version is not, and the in-memory flag is gone. No dirty rows exist:
    // the restart has to notice the version gap itself.
    setMeta(db, 'pricing_target', newFingerprint);
    setMeta(db, 'pricing_version', oldFingerprint);
    db.exec('DELETE FROM dirty_sessions');
  } finally {
    db.close();
  }

  const summary = await getCostSummary({ kind: 'all', force: true });
  assert.equal(summary.coverage.pricingStale, false);

  const reader = openReader();
  try {
    assert.equal(getMeta(reader, 'pricing_version'), newFingerprint);
    assert.equal(getMeta(reader, 'pricing_target'), newFingerprint);
    const session = reader.prepare('SELECT pricing_version FROM sessions LIMIT 1').get() as
      | { pricing_version?: string }
      | undefined;
    assert.equal(session?.pricing_version, newFingerprint, 'the rollups were not rebuilt');
  } finally {
    reader.close();
  }

  pricing.savePricingOverrides([]);
  await getCostSummary({ kind: 'all', force: true });
});

test('a pricing edit reports stale until the worker applies it', async () => {
  const pricing = await import('./pricing.js');
  pricing.savePricingOverrides([
    {
      model: 'claude-haiku-4-5',
      inputPerMillion: 2,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
    },
  ]);

  const stale = await getCostSummary({ kind: 'all' });
  assert.equal(stale.coverage.pricingStale, true);

  const settled = await getCostSummary({ kind: 'all', force: true });
  assert.equal(settled.coverage.pricingStale, false);

  pricing.savePricingOverrides([]);
  await getCostSummary({ kind: 'all', force: true });
});

test('an unreadable transcript keeps the period incomplete until it is readable again', async () => {
  const file = writeTranscript('unreadable', new Date().toISOString(), 1_000_000);
  await getCostSummary({ kind: 'today', force: true });

  try {
    fs.chmodSync(file, 0o000);
    const touched = new Date(Date.now() + 1_000);
    fs.utimesSync(file, touched, touched);
    const pending = await getCostSummary({ kind: 'today', force: true });
    assert.equal(pending.coverage.filesComplete, false);
    assert.ok(pending.coverage.pendingFiles >= 1, `pending ${pending.coverage.pendingFiles}`);
  } finally {
    fs.chmodSync(file, 0o644);
  }

  const recovered = await getCostSummary({ kind: 'today', force: true });
  assert.equal(recovered.coverage.filesComplete, true);
  assert.equal(recovered.coverage.pendingFiles, 0);
});

test('a local zone change rebuilds the local rollups', async () => {
  const before = await getCostSummary({ kind: 'all', force: true });
  await shutdownCosts();

  const { getMeta, openReader, openWriter, setMeta } = await import('./store/schema.js');
  const db = openWriter();
  try {
    const row = db.prepare(`SELECT day, source, conversation_id FROM session_day WHERE zone = 'local' LIMIT 1`).get() as
      | { day: string; source: string; conversation_id: string }
      | undefined;
    assert.ok(row, 'the ledger has a local rollup row');
    db.prepare(
      `UPDATE session_day SET day = '1900-01-01'
       WHERE zone = 'local' AND day = ? AND source = ? AND conversation_id = ?`,
    ).run(row.day, row.source, row.conversation_id);
    setMeta(db, 'local_zone', 'Old/Zone');
  } finally {
    db.close();
  }

  const after = await getCostSummary({ kind: 'all', force: true });
  assert.ok(Math.abs(after.totalCostUsd - before.totalCostUsd) < 1e-9);

  const reader = openReader();
  try {
    assert.equal(getMeta(reader, 'local_zone'), SERVER_TIME_ZONE);
    const corrupted = reader
      .prepare(`SELECT COUNT(*) AS n FROM session_day WHERE zone = 'local' AND day = '1900-01-01'`)
      .get() as { n: number };
    assert.equal(Number(corrupted.n), 0);
  } finally {
    reader.close();
  }
});
