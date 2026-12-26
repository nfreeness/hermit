import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import type { SessionDetail } from '@hermit/protocol';
import { detailEtagFor } from './detail-etag.js';
import type { TranscriptDynamicSnapshot } from './detail-merge.js';
import { InteractiveCanceledError, InteractivePool } from './interactive-pool.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-interactive-stream-'));

test.after(() => rmSync(root, { recursive: true, force: true }));

function snapshot(): TranscriptDynamicSnapshot {
  return {
    state: {},
    external: null,
    run: { isWorking: false, isRunning: false, runStartedAt: null, sessionActivity: null, taskSnapshot: null },
    promptBinding: null,
    liveActivity: null,
    taskInventory: null,
    projectionListed: true,
    originSummary: null,
    live: false,
    ownerStartedAt: null,
    recordedBackend: null,
    backgroundOwned: false,
  };
}

function writeSession(id: string, turns: number): string {
  const file = path.join(root, `${id}.jsonl`);
  const rows: Record<string, unknown>[] = [];
  let parent: string | null = null;
  for (let i = 0; i < turns; i += 1) {
    const user = `u-${i}`;
    const assistant = `a-${i}`;
    rows.push({
      type: 'user',
      uuid: user,
      parentUuid: parent,
      timestamp: new Date(Date.parse('2026-01-01T00:00:00Z') + i * 2000).toISOString(),
      message: { role: 'user', content: `question ${i} ${'q'.repeat(160)}` },
    });
    rows.push({
      type: 'assistant',
      uuid: assistant,
      parentUuid: user,
      timestamp: new Date(Date.parse('2026-01-01T00:00:01Z') + i * 2000).toISOString(),
      message: {
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: `answer ${i} ${'a'.repeat(160)}` }],
      },
    });
    parent = assistant;
  }
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function writeCodexSession(id: string, text: string): string {
  const file = path.join(root, `${id}.jsonl`);
  const t0 = '2026-01-02T03:04:05.000Z';
  const t1 = '2026-01-02T03:04:06.000Z';
  const t2 = '2026-01-02T03:04:07.000Z';
  const t3 = '2026-01-02T03:04:08.000Z';
  const rows = [
    {
      timestamp: t0,
      type: 'session_meta',
      payload: {
        id,
        cwd: '/work/codex-stream',
        timestamp: t0,
        cli_version: '0.172.0',
        originator: 'cli',
        model_provider: 'provider',
        base_instructions: { text: 'be helpful' },
      },
    },
    {
      timestamp: t1,
      type: 'turn_context',
      payload: {
        turn_id: 'turn-1',
        cwd: '/work/codex-stream',
        model: 'gpt-test',
        approval_policy: 'on-request',
        sandbox_policy: { mode: 'workspace-write' },
        collaboration_mode: { settings: { reasoning_effort: 'medium' } },
      },
    },
    {
      timestamp: t1,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1', started_at: 1767323046, model_context_window: 200_000 },
    },
    {
      timestamp: t2,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: id,
        turn_id: 'turn-1',
        item: { type: 'UserMessage', id: 'item-user', content: [{ type: 'text', text }] },
      },
    },
    {
      timestamp: t3,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: id,
        turn_id: 'turn-1',
        item: { type: 'AgentMessage', id: 'item-agent', text: '好的' },
      },
    },
    {
      timestamp: t3,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: '好的', duration_ms: 10 },
    },
  ];
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

async function withBudget<T>(bytes: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.DETAIL_CACHE_BYTES;
  const prevWorkers = process.env.HERMIT_INTERACTIVE_WORKERS;
  process.env.DETAIL_CACHE_BYTES = bytes;
  process.env.HERMIT_INTERACTIVE_WORKERS = '1';
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.DETAIL_CACHE_BYTES;
    else process.env.DETAIL_CACHE_BYTES = previous;
    if (prevWorkers === undefined) delete process.env.HERMIT_INTERACTIVE_WORKERS;
    else process.env.HERMIT_INTERACTIVE_WORKERS = prevWorkers;
  }
}

test('compact worker detail matches the full worker for summary, pages, around and delta', async () => {
  const file = writeSession('compact-equivalence', 60);
  const fullPool = await withBudget(String(64 * 1024 * 1024), async () => {
    const pool = new InteractivePool({ workerCount: 1, idleMs: 1000 });
    await pool.ping();
    return pool;
  });
  // 128 KiB total: 64 KiB normal share + 64 KiB central oversized allowance,
  // enough for the compact index (including fork analysis) while the full
  // parse (~149 KiB) is over budget.
  const compactPool = await withBudget('131072', async () => {
    const pool = new InteractivePool({ workerCount: 1, idleMs: 1000 });
    await pool.ping();
    return pool;
  });
  try {
    const base = { sessionId: 'compact-equivalence', file, backend: 'claude-code', snapshot: snapshot() };
    const full = (await fullPool.detail({ ...base, query: {} })) as SessionDetail;
    const page = (await compactPool.detail({ ...base, query: { limit: '5' } })) as SessionDetail;
    assert.ok(page.items.length >= 5);
    assert.equal(page.hasMoreBefore, true);
    const target = full.items.find((item, index) => index >= 4 && item.kind === 'assistant')!.id;
    const around = (await compactPool.detail({ ...base, query: { around: target, limit: '3' } })) as SessionDetail;
    assert.ok(around.items.some((item) => item.id === target));
    const before = (await compactPool.detail({ ...base, query: { before: target, limit: '2' } })) as SessionDetail;
    assert.ok(before.items.length > 0);

    const fullPage = (await fullPool.detail({ ...base, query: { limit: '5' } })) as SessionDetail;
    const fullAround = (await fullPool.detail({ ...base, query: { around: target, limit: '3' } })) as SessionDetail;
    const fullBefore = (await fullPool.detail({ ...base, query: { before: target, limit: '2' } })) as SessionDetail;
    assert.deepEqual(page, fullPage);
    assert.deepEqual(around, fullAround);
    assert.deepEqual(before, fullBefore);

    const delta = await compactPool.detail({ ...base, query: { after: target } });
    const fullDelta = await fullPool.detail({ ...base, query: { after: target } });
    assert.deepEqual(delta, fullDelta);

    const line = await compactPool.line({ sessionId: 'compact-equivalence', file, line: 0 });
    const fullLine = await fullPool.line({ sessionId: 'compact-equivalence', file, line: 0 });
    assert.deepEqual(line, fullLine);

    const stats = compactPool.statsSnapshot().jobs;
    assert.ok(stats.compactEntries >= 1);
    assert.ok(stats.compactBytes > 0);
  } finally {
    await fullPool.close();
    await compactPool.close();
  }
});

test('recorded durations overlay both compact and full paths and stream with a matching ETag', async () => {
  const file = writeSession('compact-durations', 30);
  const fullPool = await withBudget(String(64 * 1024 * 1024), async () => {
    const pool = new InteractivePool({ workerCount: 1, idleMs: 1000 });
    await pool.ping();
    return pool;
  });
  const compactPool = await withBudget('131072', async () => {
    const pool = new InteractivePool({ workerCount: 1, idleMs: 1000 });
    await pool.ping();
    return pool;
  });
  try {
    const base = { sessionId: 'compact-durations', file, backend: 'claude-code', snapshot: snapshot() };
    const turnDurations = { 'u-0': 35_000, 'u-1': 28_000 };
    const full = (await fullPool.detail({ ...base, query: {}, turnDurations })) as SessionDetail;
    const compact = (await compactPool.detail({ ...base, query: {}, turnDurations })) as SessionDetail;
    assert.equal(full.turns?.find((turn) => turn.id === 'u-0')?.durationMs, 35_000);
    assert.equal(full.turns?.find((turn) => turn.id === 'u-1')?.durationMs, 28_000);
    assert.equal(compact.turns?.find((turn) => turn.id === 'u-0')?.durationMs, 35_000);
    assert.equal(compact.turns?.find((turn) => turn.id === 'u-1')?.durationMs, 28_000);
    assert.deepEqual(compact.turns, full.turns);

    const paged = (await compactPool.detail({ ...base, query: { limit: '5' }, turnDurations })) as SessionDetail;
    assert.equal(paged.turns?.find((turn) => turn.id === 'u-0')?.durationMs, 35_000);
    assert.ok(compactPool.statsSnapshot().jobs.compactEntries >= 1);

    const input = { ...base, turnDurations };
    let meta: { etag: string } | null = null;
    const chunks: Buffer[] = [];
    await compactPool.detailStream(input, {
      onMeta: async (value) => {
        meta = value;
        return { gzip: false };
      },
      onChunk: async (chunk) => {
        chunks.push(Buffer.from(chunk));
      },
    });
    assert.ok(meta);
    assert.equal((meta! as { etag: string }).etag, detailEtagFor(input));
    assert.notEqual(detailEtagFor(input), detailEtagFor(base), 'the record moves the stream ETag');
    const streamed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SessionDetail;
    assert.equal(streamed.turns?.find((turn) => turn.id === 'u-0')?.durationMs, 35_000);

    const unrecorded = (await compactPool.detail({ ...base, query: {} })) as SessionDetail;
    assert.equal(unrecorded.turns?.find((turn) => turn.id === 'u-0')?.durationMs, undefined);
  } finally {
    await fullPool.close();
    await compactPool.close();
  }
});

test('Codex detail and streams apply displayTitle without touching items or turns', async () => {
  const id = 'codex-display-title';
  const file = writeCodexSession(id, 'codex base title');
  const pool = await withBudget(
    String(64 * 1024 * 1024),
    async () => new InteractivePool({ workerCount: 1, idleMs: 1000 }),
  );
  try {
    const base = { sessionId: id, file, backend: 'codex', snapshot: snapshot() };
    const plain = (await pool.detail({ ...base, query: {} })) as SessionDetail;
    assert.equal(plain.summary.title, 'codex base title');
    const titledInput = { ...base, displayTitle: '覆盖后的标题' };
    const overridden = (await pool.detail({ ...titledInput, query: {} })) as SessionDetail;
    assert.equal(overridden.summary.title, '覆盖后的标题');
    assert.deepEqual(overridden.items, plain.items);
    assert.deepEqual(overridden.turns, plain.turns);
    assert.notEqual(detailEtagFor(titledInput), detailEtagFor(base));

    let meta: { etag: string } | null = null;
    const chunks: Buffer[] = [];
    await pool.detailStream(titledInput, {
      onMeta: async (value) => {
        meta = value;
        return { gzip: false };
      },
      onChunk: async (chunk) => {
        chunks.push(Buffer.from(chunk));
      },
    });
    assert.ok(meta);
    assert.equal((meta! as { etag: string }).etag, detailEtagFor(titledInput));
    const streamed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SessionDetail;
    assert.equal(streamed.summary.title, '覆盖后的标题');
    assert.deepEqual(streamed.items, plain.items);

    const gzipChunks: Buffer[] = [];
    await pool.detailStream(titledInput, {
      onMeta: async () => ({ gzip: true }),
      onChunk: async (chunk) => {
        gzipChunks.push(Buffer.from(chunk));
      },
    });
    const gzipped = JSON.parse(gunzipSync(Buffer.concat(gzipChunks)).toString('utf8')) as SessionDetail;
    assert.equal(gzipped.summary.title, '覆盖后的标题');

    const emptyBase = { summary: { ...plain.summary, title: 'origin title' }, items: [], turns: [] };
    const empty = (await pool.detail({
      sessionId: 'codex-empty',
      file: null,
      backend: 'codex',
      snapshot: snapshot(),
      query: {},
      emptyBase,
      displayTitle: '空基覆盖',
    })) as SessionDetail;
    assert.equal(empty.summary.title, '空基覆盖');
    assert.deepEqual(empty.items, []);
  } finally {
    await pool.close();
  }
});

test('legacy full detail streams one-pass serialization and matches the full payload', async () => {
  const file = writeSession('stream-full', 100);
  const pool = await withBudget(
    String(64 * 1024 * 1024),
    async () => new InteractivePool({ workerCount: 1, idleMs: 1000 }),
  );
  try {
    const input = { sessionId: 'stream-full', file, backend: 'claude-code', snapshot: snapshot() };
    const full = (await pool.detail(input)) as SessionDetail;
    const expected = JSON.stringify(full);
    const etag = detailEtagFor(input);

    let meta: { etag: string; bytes: number; chars: number } | null = null;
    const chunks: Buffer[] = [];
    await pool.detailStream(input, {
      onMeta: async (value) => {
        meta = value;
        return { gzip: false };
      },
      onChunk: async (chunk) => {
        chunks.push(Buffer.from(chunk));
      },
    });
    assert.ok(meta);
    const metaValue = meta! as { etag: string; bytes: number; chars: number };
    assert.equal(metaValue.etag, etag);
    const bytes = Buffer.concat(chunks);
    assert.equal(bytes.toString('utf8'), expected);
    assert.ok(chunks.length > 1);

    const gzipChunks: Buffer[] = [];
    await pool.detailStream(input, {
      onMeta: async () => ({ gzip: true }),
      onChunk: async (chunk) => {
        gzipChunks.push(Buffer.from(chunk));
      },
    });
    assert.equal(gunzipSync(Buffer.concat(gzipChunks)).toString('utf8'), expected);

    const stats = pool.statsSnapshot();
    assert.equal(stats.streamCount, 2);
    assert.equal(stats.streamsActive, 0);
    assert.equal(stats.streamHighWaterBytes <= Math.max(512 * 1024, bytes.length), true);
    assert.ok(stats.streamBytesTotal >= bytes.length);
  } finally {
    await pool.close();
  }
});

test('detail stream recomputes the ETag from the parsed snapshot after a concurrent append', async () => {
  const file = writeSession('stream-etag-race', 30);
  const pool = await withBudget(
    String(64 * 1024 * 1024),
    async () => new InteractivePool({ workerCount: 1, idleMs: 1000 }),
  );
  try {
    const input = { sessionId: 'stream-etag-race', file, backend: 'claude-code', snapshot: snapshot() };
    const stale = detailEtagFor(input);
    appendFileSync(
      file,
      `${JSON.stringify({
        type: 'user',
        uuid: 'u-appended',
        timestamp: '2026-01-01T00:05:00.000Z',
        message: { role: 'user', content: 'APPENDED_ETAG_MARKER' },
      })}\n`,
    );
    let meta: { etag: string; bytes: number; chars: number } | null = null;
    const chunks: Buffer[] = [];
    await pool.detailStream(
      { ...input, etag: stale },
      {
        onMeta: async (value) => {
          meta = value;
          return { gzip: false };
        },
        onChunk: async (chunk) => {
          chunks.push(Buffer.from(chunk));
        },
      },
    );
    const fresh = detailEtagFor(input);
    assert.notEqual(fresh, stale);
    assert.equal((meta! as { etag: string }).etag, fresh);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    assert.match(bodyText, /APPENDED_ETAG_MARKER/);
    assert.ok((JSON.parse(bodyText) as SessionDetail).items.length > 0);
  } finally {
    await pool.close();
  }
});

test('stream chunks are delivered one at a time with backpressure and aborting mid-body cancels the worker', async () => {
  const file = writeSession('stream-pressure', 160);
  const pool = await withBudget(
    String(64 * 1024 * 1024),
    async () => new InteractivePool({ workerCount: 1, idleMs: 1000 }),
  );
  try {
    const input = { sessionId: 'stream-pressure', file, backend: 'claude-code', snapshot: snapshot() };
    let inHandler = 0;
    let maxInHandler = 0;
    let chunks = 0;
    let totalBytes = 0;
    let maxChunkBytes = 0;
    let pendingDuringFirst = 0;
    let chunksWhileFirstPending = 0;
    await pool.detailStream(input, {
      onMeta: async () => ({ gzip: false }),
      onChunk: async (chunk) => {
        inHandler += 1;
        maxInHandler = Math.max(maxInHandler, inHandler);
        chunks += 1;
        totalBytes += chunk.length;
        maxChunkBytes = Math.max(maxChunkBytes, chunk.length);
        if (chunks === 1) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          pendingDuringFirst = pool.statsSnapshot().streamHighWaterBytes;
          chunksWhileFirstPending = chunks;
        }
        inHandler -= 1;
      },
    });
    assert.ok(chunks > 1, 'fixture should produce multiple chunks');
    assert.equal(maxInHandler, 1, 'chunk handlers must not overlap');
    assert.equal(chunksWhileFirstPending, 1, 'the next chunk must wait for the previous ack');
    assert.ok(pendingDuringFirst >= maxChunkBytes, 'high-water reflects the pending chunk');
    assert.equal(pendingDuringFirst, maxChunkBytes);
    const stats = pool.statsSnapshot();
    assert.equal(stats.streamHighWaterBytes, maxChunkBytes);
    assert.equal(stats.streamBytesTotal, totalBytes);
    assert.equal(stats.streamsActive, 0);

    const controller = new AbortController();
    let bodyChunks = 0;
    await assert.rejects(
      pool.detailStream(
        { ...input, signal: controller.signal },
        {
          onMeta: async () => ({ gzip: false }),
          onChunk: async () => {
            bodyChunks += 1;
            controller.abort();
          },
        },
      ),
      InteractiveCanceledError,
    );
    assert.equal(bodyChunks, 1);
    assert.equal(pool.statsSnapshot().streamsActive, 0);
  } finally {
    await pool.close();
  }
});

test('streaming is bounded by the concurrency semaphore and honors cancellation', async () => {
  const file = writeSession('stream-concurrency', 30);
  const pool = await withBudget(
    String(64 * 1024 * 1024),
    async () => new InteractivePool({ workerCount: 1, idleMs: 1000, maxStreams: 1 }),
  );
  try {
    const input = { sessionId: 'stream-concurrency', file, backend: 'claude-code', snapshot: snapshot() };
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstMeta = false;
    const first = pool.detailStream(input, {
      onMeta: async () => {
        firstMeta = true;
        await gate;
        return { gzip: false };
      },
      onChunk: async () => {},
    });
    while (!firstMeta) await new Promise((resolve) => setImmediate(resolve));
    const second = pool.detailStream(input, {
      onMeta: async () => ({ gzip: false }),
      onChunk: async () => {},
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pool.statsSnapshot().streamsActive, 1);
    assert.equal(pool.statsSnapshot().streamsQueued, 1);
    release();
    await Promise.all([first, second]);
    const done = pool.statsSnapshot();
    assert.equal(done.streamsActive, 0);
    assert.equal(done.streamsQueued, 0);
    assert.equal(done.streamCount, 2);
    assert.ok(done.streamHighWaterBytes > 0);

    const controller = new AbortController();
    let sawMeta = false;
    const canceled = pool.detailStream(
      { ...input, signal: controller.signal },
      {
        onMeta: async () => {
          sawMeta = true;
          controller.abort();
          return { gzip: false };
        },
        onChunk: async () => {},
      },
    );
    await assert.rejects(canceled, InteractiveCanceledError);
    assert.equal(sawMeta, true);
    assert.equal(pool.statsSnapshot().streamsActive, 0);
  } finally {
    await pool.close();
  }
});
