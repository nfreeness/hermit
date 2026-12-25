import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Cost ledger page-cache settings, covering window index and query budget
 * counters. The synthetic ledger keeps the test independent of transcripts.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-read-budget-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });

const {
  COST_JOURNAL_SIZE_LIMIT_BYTES,
  COST_MMAP_SIZE_BYTES,
  COST_READER_CACHE_KIB,
  COST_WAL_AUTOCHECKPOINT_PAGES,
  COST_WRITER_CACHE_KIB,
  openReader,
  openWriter,
} = await import('./schema.js');
const {
  COST_QUERY_DAY_SPAN_MAX,
  COST_QUERY_WINDOW_MAX_MS,
  COST_SUMMARY_LIMIT_MAX,
  __resetCostQueryStatsForTests,
  costQueryStats,
  readCostSummary,
} = await import('./read.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const coverage = {
  filesComplete: true,
  pricingStale: false,
  indexing: false,
  pendingFiles: 0,
  pendingSessions: 0,
  oldestPendingMtime: null,
  rollupSeq: 1,
  summaryPending: false,
  summaryError: false,
  ledgerVersion: 1,
};

function seedLedger(): void {
  const writer = openWriter();
  try {
    const now = Date.now();
    writer.prepare('BEGIN').run();
    writer
      .prepare(
        `INSERT INTO sessions (source, conversation_id, project_key, title, item_first_ms, item_last_ms, pricing_version, rollup_version, computed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('claude-code', 'conv-1', '/tmp/project', 'Session 1', now - 1000, now, 'v1', 1, new Date(now).toISOString());
    writer
      .prepare(
        `INSERT INTO session_day (zone, day, source, conversation_id, cost_usd, input, output, cache_read, cache_write, cache_write_1h,
          item_input, item_output, item_cache_read, item_cache_write, item_cache_write_1h, user_messages, assistant_messages,
          non_user_messages, tool_calls, first_at, last_at, first_ms, last_ms, has_unknown)
         VALUES ('utc', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date(now).toISOString().slice(0, 10),
        'claude-code',
        'conv-1',
        1.5,
        10,
        20,
        30,
        40,
        0,
        10,
        20,
        30,
        40,
        0,
        1,
        2,
        2,
        1,
        new Date(now - 1000).toISOString(),
        new Date(now).toISOString(),
        now - 1000,
        now,
        0,
      );
    const insertEvent = writer.prepare(
      `INSERT INTO session_events (source, event_id, conversation_id, at_ms, cost_usd) VALUES (?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 500; index += 1) {
      insertEvent.run('claude-code', `event-${index}`, `conv-${index % 10}`, now - index * 1000, 0.01);
    }
    writer.prepare('COMMIT').run();
  } finally {
    writer.close();
  }
}

function pragma(db: ReturnType<typeof openReader>, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
  return Object.values(row)[0];
}

test('the ledger connection settings keep cache, mmap and WAL bounded', () => {
  seedLedger();
  const writer = openWriter();
  try {
    assert.equal(pragma(writer, 'cache_size'), -COST_WRITER_CACHE_KIB);
    const writerMmap = Number(pragma(writer, 'mmap_size'));
    assert.ok(writerMmap > 1_000_000_000 && writerMmap <= COST_MMAP_SIZE_BYTES);
    assert.equal(pragma(writer, 'wal_autocheckpoint'), COST_WAL_AUTOCHECKPOINT_PAGES);
    assert.equal(pragma(writer, 'journal_size_limit'), COST_JOURNAL_SIZE_LIMIT_BYTES);
    assert.equal(pragma(writer, 'journal_mode'), 'wal');
  } finally {
    writer.close();
  }
  const reader = openReader();
  try {
    assert.equal(pragma(reader, 'cache_size'), -COST_READER_CACHE_KIB);
    const readerMmap = Number(pragma(reader, 'mmap_size'));
    assert.ok(readerMmap > 1_000_000_000 && readerMmap <= COST_MMAP_SIZE_BYTES);
    const plan = reader
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT source, conversation_id, at_ms, cost_usd FROM session_events
         WHERE at_ms >= ? AND at_ms < ?`,
      )
      .all(0, Date.now()) as Array<{ detail: string }>;
    const details = plan.map((row) => row.detail).join('\n');
    assert.match(details, /COVERING INDEX session_events_at/);
    assert.doesNotMatch(details, /SCAN session_events/);
  } finally {
    reader.close();
  }
});

test('summary queries stay bounded and record timing/window counters', () => {
  __resetCostQueryStatsForTests();
  const reader = openReader();
  try {
    const summary = readCostSummary(reader, {
      kind: 'all',
      timeZone: 'UTC',
      limit: 5000,
      coverage,
      sourceInfo: [],
    });
    assert.ok(summary.sessions.length <= COST_SUMMARY_LIMIT_MAX);
    assert.ok(summary.sessions.length >= 1);
    const stats = costQueryStats();
    assert.equal(stats.queries, 1);
    assert.ok(stats.lastMs >= 0 && stats.maxMs >= stats.lastMs);
    assert.ok(stats.lastWindowRows > 0);
    assert.ok(stats.maxWindowRows <= 500);
  } finally {
    reader.close();
  }
  assert.equal(COST_QUERY_DAY_SPAN_MAX, 7300);
  assert.equal(COST_QUERY_WINDOW_MAX_MS, 70 * 3_600_000);
});
