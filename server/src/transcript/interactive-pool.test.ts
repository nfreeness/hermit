import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import express from 'express';
import type { SessionDetail, SessionDetailDelta } from '@hermit/protocol';
import type { TranscriptDynamicSnapshot } from './detail-merge.js';
import {
  InteractiveCanceledError,
  InteractivePool,
  InteractivePoolUnavailableError,
  InteractiveQueueFullError,
} from './interactive-pool.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-interactive-pool-'));

function sessionFile(id: string, rows: Record<string, unknown>[]): string {
  const file = path.join(root, `${id}.jsonl`);
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function basicRows(count: number, text = 'hello'): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  let parentUuid: string | null = null;
  for (let i = 0; i < count; i += 2) {
    const userUuid = `u${i}`;
    const assistantUuid = `a${i + 1}`;
    rows.push({
      type: 'user',
      uuid: userUuid,
      parentUuid,
      timestamp: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}Z`,
      message: { role: 'user', content: `${text} ${i}` },
    });
    rows.push({
      type: 'assistant',
      uuid: assistantUuid,
      parentUuid: userUuid,
      timestamp: `2026-01-01T00:00:${String((i + 1) % 60).padStart(2, '0')}Z`,
      message: { role: 'assistant', content: [{ type: 'text', text: `reply ${i}` }] },
    });
    parentUuid = assistantUuid;
  }
  return rows;
}

function largeSessionFile(id: string, sizeBytes: number): string {
  const file = path.join(root, `${id}.jsonl`);
  const chunk = 'x'.repeat(900);
  const parts: string[] = [];
  let bytes = 0;
  let i = 0;
  let parentUuid: string | null = null;
  while (bytes < sizeBytes) {
    const uuid = i % 2 === 0 ? `u${i}` : `a${i}`;
    const row =
      i % 2 === 0
        ? {
            type: 'user',
            uuid,
            parentUuid,
            timestamp: `2026-01-01T00:00:00Z`,
            message: { role: 'user', content: `${i} ${chunk}` },
          }
        : {
            type: 'assistant',
            uuid,
            parentUuid,
            timestamp: `2026-01-01T00:00:01Z`,
            message: { role: 'assistant', content: [{ type: 'text', text: `reply ${i} ${chunk}` }] },
          };
    parentUuid = uuid;
    const line = JSON.stringify(row);
    parts.push(line);
    bytes += line.length + 1;
    i += 1;
  }
  writeFileSync(file, `${parts.join('\n')}\n`);
  return file;
}

function snapshot(overrides: Partial<TranscriptDynamicSnapshot> = {}): TranscriptDynamicSnapshot {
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
    ...overrides,
  };
}

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

test('detail worker merges the dynamic snapshot and pages on the complete transformed list', async () => {
  const file = sessionFile('detail-session', basicRows(10));
  const pool = new InteractivePool({ workerCount: 2, idleMs: 1000 });
  try {
    const tasks = [
      {
        taskId: 't1',
        status: 'running' as const,
        description: 'agent',
        taskType: 'local_agent',
        startedAt: '2026-01-01T00:00:00Z',
      },
    ];
    const res = await pool.detail({
      sessionId: 'detail-session',
      file,
      backend: 'claude-code',
      snapshot: snapshot({
        state: { pinnedAt: '2026-01-03T00:00:00.000Z', unreadAt: '2026-01-04T00:00:00.000Z' },
        taskInventory: { tasks, updatedAt: '2026-01-01T00:00:00Z' },
      }),
      query: { limit: '4' },
    });
    assert.ok(res && 'items' in res);
    const page = res as SessionDetail;
    assert.equal(page.summary.pinnedAt, '2026-01-03T00:00:00.000Z');
    assert.equal(page.summary.unreadAt, '2026-01-04T00:00:00.000Z');
    assert.ok(page.items.length >= 4 && page.items.length <= 8);
    assert.equal(page.hasMoreBefore, true);
    assert.ok(page.tasks?.some((task) => task.taskId === 't1' && task.status === 'unknown'));
    assert.equal(page.tasksStale, true);

    const target = page.items[1]!.id;
    const around = (await pool.detail({
      sessionId: 'detail-session',
      file,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { around: target, limit: '3' },
    })) as SessionDetail;
    assert.ok(around && 'items' in around);
    assert.ok(around.items.some((item) => item.id === target));

    const delta = (await pool.detail({
      sessionId: 'detail-session',
      file,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { after: target },
    })) as SessionDetailDelta;
    assert.ok(delta && 'after' in delta);
    assert.equal(delta.after, target);
    assert.ok(delta.items[0]?.id === target);

    const reset = (await pool.detail({
      sessionId: 'detail-session',
      file,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { after: 'gone' },
    })) as SessionDetailDelta;
    assert.ok(reset && 'reset' in reset && reset.reset === true);
    assert.equal(reset.after, null);
    assert.deepEqual(reset.branches, []);
  } finally {
    await pool.close();
  }
});

test('forced same-worker routing keeps a small detail wait bounded during a large parse', async () => {
  const bigFile = largeSessionFile('big-session', 14 * 1024 * 1024);
  const smallFile = sessionFile('small-session', basicRows(4));
  const pool = new InteractivePool({
    workerCount: 2,
    route: () => 0,
    maxActivePerWorker: 2,
    jobTimeoutMs: 30_000,
  });
  try {
    assert.equal(pool.routeOf('big-session'), 0);
    assert.equal(pool.routeOf('small-session'), 0);
    const big = pool.detail({
      sessionId: 'big-session',
      file: bigFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '500' },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const started = performance.now();
    const small = await pool.detail({
      sessionId: 'small-session',
      file: smallFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '50' },
    });
    const latency = performance.now() - started;
    assert.ok(small && 'items' in small);
    assert.ok(small.items.length > 0);
    assert.ok(latency < 4000, `small detail latency ${latency}ms`);
    const bigRes = await big;
    assert.ok(bigRes && 'items' in bigRes);
    assert.equal(bigRes.summary.id, 'big-session');
  } finally {
    await pool.close();
  }
});

test('two sessions route to isolated workers', async () => {
  const a = sessionFile('iso-a', basicRows(2));
  const b = sessionFile('iso-b', basicRows(2));
  const pool = new InteractivePool({ workerCount: 2, route: (id) => (id === 'iso-a' ? 0 : 1), idleMs: 1000 });
  try {
    const [ra, rb] = await Promise.all([
      pool.detail({
        sessionId: 'iso-a',
        file: a,
        backend: 'claude-code',
        snapshot: snapshot(),
        query: { limit: '10' },
      }),
      pool.detail({
        sessionId: 'iso-b',
        file: b,
        backend: 'claude-code',
        snapshot: snapshot(),
        query: { limit: '10' },
      }),
    ]);
    assert.ok(ra && 'items' in ra);
    assert.ok(rb && 'items' in rb);
    assert.equal(pool.statsSnapshot().workers, 2);
    assert.equal(pool.routeOf('iso-a'), 0);
    assert.equal(pool.routeOf('iso-b'), 1);
  } finally {
    await pool.close();
  }
});

test('cancelSession cancels in-flight and queued jobs at the next quota boundary', async () => {
  const bigFile = largeSessionFile('cancel-big', 16 * 1024 * 1024);
  const smallFile = sessionFile('cancel-small', basicRows(2));
  const pool = new InteractivePool({ workerCount: 1, maxActivePerWorker: 1, route: () => 0, jobTimeoutMs: 60_000 });
  try {
    const active = pool.detail({
      sessionId: 'cancel-big',
      file: bigFile,
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    const queued = pool.detail({
      sessionId: 'cancel-big',
      file: smallFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '1' },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const started = performance.now();
    pool.cancelSession('cancel-big');
    const activeResult = active.catch((error) => error);
    const queuedResult = queued.catch((error) => error);
    const both = await Promise.all([activeResult, queuedResult]);
    assert.ok(both.every((error) => error instanceof InteractiveCanceledError));
    assert.ok(performance.now() - started < 5000);
  } finally {
    await pool.close();
  }
});

test('poolDisabled rejects instead of falling back to main-thread parsing', async () => {
  const file = sessionFile('disabled-session', basicRows(2));
  const previous = process.env.HERMIT_INTERACTIVE_POOL_DISABLED;
  process.env.HERMIT_INTERACTIVE_POOL_DISABLED = '1';
  const pool = new InteractivePool({ workerCount: 2 });
  try {
    await assert.rejects(
      pool.detail({ sessionId: 'disabled-session', file, backend: 'claude-code', snapshot: snapshot() }),
      (error) => error instanceof InteractivePoolUnavailableError && error.retryable,
    );
    assert.equal(pool.statsSnapshot().workers, 0);
  } finally {
    await pool.close();
    if (previous === undefined) delete process.env.HERMIT_INTERACTIVE_POOL_DISABLED;
    else process.env.HERMIT_INTERACTIVE_POOL_DISABLED = previous;
  }
});

test('bounded queue rejects overflow and idle workers are reclaimed', async () => {
  const file = largeSessionFile('queue-big', 8 * 1024 * 1024);
  const pool = new InteractivePool({
    workerCount: 1,
    maxActivePerWorker: 1,
    maxQueuePerWorker: 1,
    route: () => 0,
    idleMs: 40,
  });
  try {
    const first = pool.detail({ sessionId: 'queue-big', file, backend: 'claude-code', snapshot: snapshot() });
    const second = pool.detail({
      sessionId: 'queue-big',
      file,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '1' },
    });
    await assert.rejects(
      pool.detail({
        sessionId: 'queue-big',
        file,
        backend: 'claude-code',
        snapshot: snapshot(),
        query: { limit: '2' },
      }),
      (error) => error instanceof InteractiveQueueFullError && error.retryable,
    );
    await Promise.allSettled([first, second]);
    await pool.close();
    const idle = new InteractivePool({ workerCount: 1, idleMs: 20, keepWarmWorkers: 0, route: () => 0 });
    try {
      await idle.detail({
        sessionId: 'queue-big',
        file,
        backend: 'claude-code',
        snapshot: snapshot(),
        query: { limit: '1' },
      });
      assert.equal(idle.statsSnapshot().workers, 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(idle.statsSnapshot().workers, 0);
    } finally {
      await idle.close();
    }
  } finally {
    await pool.close();
  }
});

test('meta and line jobs use the worker cache and valid-line predicate', async () => {
  const file = sessionFile('meta-session', [
    { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hi' } },
    {
      type: 'user',
      uuid: 'u2',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: 'again' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u2',
      timestamp: '2026-01-01T00:00:01Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'yo' }] },
    },
  ]);
  const pool = new InteractivePool({ workerCount: 2, idleMs: 1000 });
  try {
    const meta = await pool.meta({ sessionId: 'meta-session', file, backend: 'claude-code' });
    assert.equal(meta?.summary.id, 'meta-session');
    const line = await pool.line({ sessionId: 'meta-session', file, line: 1 });
    assert.ok(line?.raw.includes('"type": "user"'));
    const missing = await pool.line({ sessionId: 'meta-session', file, line: 99 });
    assert.equal(missing, null);
    assert.ok(pool.statsSnapshot().jobs.count >= 2);
  } finally {
    await pool.close();
  }
});

function weightedRows(turns: number, textSize = 240): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let parent: string | null = null;
  for (let i = 0; i < turns; i += 1) {
    const userUuid = `wu-${i}`;
    const assistantUuid = `wa-${i}`;
    out.push({
      type: 'user',
      uuid: userUuid,
      parentUuid: parent,
      timestamp: new Date(Date.parse('2026-01-01T00:00:00.000Z') + i * 2000).toISOString(),
      message: { role: 'user', content: `question ${i} ${'q'.repeat(textSize)}` },
    });
    out.push({
      type: 'assistant',
      uuid: assistantUuid,
      parentUuid: userUuid,
      timestamp: new Date(Date.parse('2026-01-01T00:00:01.000Z') + i * 2000).toISOString(),
      message: {
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [
          { type: 'text', text: `answer ${i} ${'a'.repeat(textSize)}` },
          { type: 'tool_use', id: `tool-${i}`, name: 'Read', input: { file_path: `/tmp/${i}.txt` } },
        ],
      },
    });
    parent = assistantUuid;
  }
  return out;
}

function fakeWorkerModule(name: string): URL {
  const file = path.join(root, `${name}.mjs`);
  writeFileSync(
    file,
    `import { parentPort } from 'node:worker_threads';
let counter = 0;
const timers = new Map();
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (m) => {
  if (m.type === 'cancel') {
    if (m.id !== undefined) {
      const entry = timers.get(m.id);
      if (entry) {
        clearTimeout(entry);
        timers.delete(m.id);
        parentPort.postMessage({ type: 'result', id: m.id, ok: false, code: 'canceled', error: 'canceled' });
      }
    }
    return;
  }
  if (m.type !== 'run') return;
  counter += 1;
  const count = counter;
  const finish = () => {
    const data = {
      tag: m.sessionId,
      file: m.file ?? null,
      backend: m.backend ?? null,
      snapshotPinned: m.snapshot?.state?.pinnedAt ?? null,
      displayTitle: m.displayTitle ?? null,
      count,
      summary: {
        id: m.sessionId,
        projectPath: '/repo/fake',
        backend: m.backend ?? 'claude-code',
        title: m.file ?? 'no-file',
      },
    };
    parentPort.postMessage({
      type: 'result',
      id: m.id,
      ok: true,
      data,
      stats: {
        ms: 1,
        heapUsedMB: 1,
        rssMB: 2,
        peakHeapUsedMB: m.sessionId === 'peak' ? 45 : 10,
        peakRssMB: 20,
        cache: {
          transcript: { entries: 1, bytes: 100 },
          compact: { entries: 1, bytes: 50, oversized: 1 },
        },
      },
    });
    if (m.sessionId === 'peak') {
      setTimeout(() => {
        parentPort.postMessage({
          type: 'stats',
          heapUsedMB: 1,
          rssMB: 2,
          peakHeapUsedMB: 45,
          peakRssMB: 20,
          cache: { transcript: { entries: 1, bytes: 100 }, compact: { entries: 1, bytes: 50, oversized: 1 } },
        });
      }, 5);
    }
  };
  if (m.sessionId === 'slow' || m.sessionId.startsWith('meta-')) {
    const timer = setTimeout(() => {
      timers.delete(m.id);
      finish();
    }, 150);
    timers.set(m.id, timer);
  } else {
    finish();
  }
});
`,
  );
  return pathToFileURL(file);
}

function lateCancelWorkerModule(name: string): URL {
  const file = path.join(root, `${name}.mjs`);
  writeFileSync(
    file,
    `import { parentPort } from 'node:worker_threads';
let counter = 0;
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (m) => {
  if (m.type === 'cancel') return;
  if (m.type !== 'run') return;
  counter += 1;
  const seq = counter;
  const isSlow = m.sessionId === 'slow';
  const oldSlow = isSlow && seq === 1;
  const delay = oldSlow ? 150 : 10;
  setTimeout(() => {
    parentPort.postMessage({
      type: 'result',
      id: m.id,
      ok: true,
      data: { tag: isSlow ? (oldSlow ? 'old' : 'fresh') : m.sessionId, seq },
      stats: {
        ms: delay,
        heapUsedMB: 1,
        rssMB: 2,
        peakHeapUsedMB: 10,
        peakRssMB: 20,
        cache: { transcript: { entries: 1, bytes: 100 }, compact: { entries: 0, bytes: 0, oversized: 0 } },
      },
    });
  }, delay);
});
`,
  );
  return pathToFileURL(file);
}

test('dedupe keys include dynamic snapshot, backend and file content', async () => {
  const pool = new InteractivePool({ workerCount: 1, route: () => 0, workerModule: fakeWorkerModule('dedupe-worker') });
  try {
    const [sameA, sameB] = await Promise.all([
      pool.meta({ sessionId: 'meta-dup', file: '/a.jsonl', backend: 'claude-code' }),
      pool.meta({ sessionId: 'meta-dup', file: '/a.jsonl', backend: 'claude-code' }),
    ]);
    const sameAValue = sameA as unknown as { count: number };
    const sameBValue = sameB as unknown as { count: number };
    assert.equal(sameAValue.count, sameBValue.count, 'identical concurrent meta requests share one job');

    const [diffFile, diffBackend] = await Promise.all([
      pool.meta({ sessionId: 'meta-dup', file: '/b.jsonl', backend: 'claude-code' }),
      pool.meta({ sessionId: 'meta-dup', file: '/a.jsonl', backend: 'codex' }),
    ]);
    assert.equal((diffFile as unknown as { file: string }).file, '/b.jsonl');
    assert.equal((diffBackend as unknown as { backend: string }).backend, 'codex');
    assert.notEqual(
      (diffFile as unknown as { count: number }).count,
      (diffBackend as unknown as { count: number }).count,
    );

    const [detailA, detailB] = await Promise.all([
      pool.detail({
        sessionId: 'meta-detail',
        file: '/a.jsonl',
        backend: 'claude-code',
        snapshot: snapshot({ state: { pinnedAt: '2026-01-01T00:00:00.000Z' } }),
      }),
      pool.detail({
        sessionId: 'meta-detail',
        file: '/a.jsonl',
        backend: 'claude-code',
        snapshot: snapshot({ state: { pinnedAt: '2026-01-02T00:00:00.000Z' } }),
      }),
    ]);
    assert.equal((detailA as unknown as { snapshotPinned: string }).snapshotPinned, '2026-01-01T00:00:00.000Z');
    assert.equal((detailB as unknown as { snapshotPinned: string }).snapshotPinned, '2026-01-02T00:00:00.000Z');
  } finally {
    await pool.close();
  }
});

test('detail dedupe keys include the recorded duration digest', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    workerModule: fakeWorkerModule('duration-worker'),
  });
  try {
    const run = (sessionId: string, turnDurations?: Record<string, number>) =>
      pool.detail({
        sessionId,
        file: `/${sessionId}.jsonl`,
        backend: 'claude-code',
        snapshot: snapshot(),
        ...(turnDurations ? { turnDurations } : {}),
      });

    const [sameA, sameB] = await Promise.all([
      run('meta-duration-same-1', { 'turn-1': 35_000 }),
      run('meta-duration-same-1', { 'turn-1': 35_000 }),
    ]);
    assert.equal(
      (sameA as unknown as { count: number }).count,
      (sameB as unknown as { count: number }).count,
      'identical records share one job',
    );

    const [orderedA, orderedB] = await Promise.all([
      run('meta-duration-order', { a: 1, b: 2 }),
      run('meta-duration-order', { b: 2, a: 1 }),
    ]);
    assert.equal(
      (orderedA as unknown as { count: number }).count,
      (orderedB as unknown as { count: number }).count,
      'records with the same content in another key order share one job',
    );

    const [emptyA, emptyB] = await Promise.all([run('meta-duration-empty'), run('meta-duration-empty', {})]);
    assert.equal(
      (emptyA as unknown as { count: number }).count,
      (emptyB as unknown as { count: number }).count,
      'an absent and an empty record are the same projection',
    );

    const [oldRecord, newRecord] = await Promise.all([
      run('meta-duration-changed', { 'turn-1': 35_000 }),
      run('meta-duration-changed', { 'turn-1': 28_000 }),
    ]);
    assert.notEqual(
      (oldRecord as unknown as { count: number }).count,
      (newRecord as unknown as { count: number }).count,
      'a changed record never reuses the job started before the write',
    );

    const [emptyRecord, nonEmptyRecord] = await Promise.all([
      run('meta-duration-mixed', {}),
      run('meta-duration-mixed', { 'turn-1': 1_000 }),
    ]);
    assert.notEqual(
      (emptyRecord as unknown as { count: number }).count,
      (nonEmptyRecord as unknown as { count: number }).count,
      'empty and non-empty records never share a job',
    );
  } finally {
    await pool.close();
  }
});

test('detail dedupe keys include displayTitle and forward it to the worker', async () => {
  const pool = new InteractivePool({ workerCount: 1, route: () => 0, workerModule: fakeWorkerModule('title-worker') });
  try {
    const base = {
      sessionId: 'meta-title',
      file: '/title.jsonl',
      backend: 'codex',
      snapshot: snapshot(),
    };
    const [first, second] = await Promise.all([
      pool.detail({ ...base, displayTitle: '覆盖标题一' }),
      pool.detail({ ...base, displayTitle: '覆盖标题二' }),
    ]);
    const firstValue = first as unknown as { count: number; displayTitle: string | null };
    const secondValue = second as unknown as { count: number; displayTitle: string | null };
    assert.equal(firstValue.displayTitle, '覆盖标题一');
    assert.equal(secondValue.displayTitle, '覆盖标题二');
    assert.notEqual(firstValue.count, secondValue.count, 'a different displayTitle never shares one job');

    const [sameA, sameB] = await Promise.all([
      pool.detail({ ...base, displayTitle: '同名标题' }),
      pool.detail({ ...base, displayTitle: '同名标题' }),
    ]);
    assert.equal((sameA as unknown as { count: number }).count, (sameB as unknown as { count: number }).count);

    const [absent, explicitUndefined] = await Promise.all([
      pool.detail(base),
      pool.detail({ ...base, displayTitle: undefined }),
    ]);
    assert.equal(
      (absent as unknown as { count: number }).count,
      (explicitUndefined as unknown as { count: number }).count,
      'an omitted and an undefined displayTitle are the same projection',
    );
  } finally {
    await pool.close();
  }
});

test('aborting one subscriber does not cancel the shared job; the last abort cancels it once', async () => {
  const pool = new InteractivePool({ workerCount: 1, route: () => 0, workerModule: fakeWorkerModule('abort-worker') });
  try {
    const input = {
      sessionId: 'slow',
      file: '/slow.jsonl',
      backend: 'claude-code',
      snapshot: snapshot({ state: { pinnedAt: 'shared' } }),
      query: { limit: '2' },
    };
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const first = pool.detail({ ...input, signal: controllerA.signal });
    const second = pool.detail({ ...input, signal: controllerB.signal });
    await new Promise((resolve) => setTimeout(resolve, 30));
    controllerA.abort();
    await assert.rejects(first, (error) => error instanceof InteractiveCanceledError && error.reason === 'client');
    assert.equal(pool.statsSnapshot().jobs.canceled, 0, 'first subscriber abort leaves the job running');
    const result = (await second) as unknown as { snapshotPinned: string };
    assert.equal(result.snapshotPinned, 'shared');

    const canceledBefore = pool.statsSnapshot().jobs.canceled;
    const controllerC = new AbortController();
    const controllerD = new AbortController();
    const third = pool.detail({
      ...input,
      snapshot: snapshot({ state: { pinnedAt: 'cancel' } }),
      signal: controllerC.signal,
    });
    const fourth = pool.detail({
      ...input,
      snapshot: snapshot({ state: { pinnedAt: 'cancel' } }),
      signal: controllerD.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    controllerC.abort();
    controllerD.abort();
    const errors = await Promise.all([third.catch((error) => error), fourth.catch((error) => error)]);
    assert.ok(errors.every((error) => error instanceof InteractiveCanceledError && error.reason === 'client'));
    assert.equal(
      pool.statsSnapshot().jobs.canceled,
      canceledBefore + 1,
      'underlying job canceled once when last subscriber aborts',
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = (await pool.detail({
      sessionId: 'slow',
      file: '/slow.jsonl',
      backend: 'claude-code',
      snapshot: snapshot({ state: { pinnedAt: 'after' } }),
      query: { limit: '1' },
    })) as unknown as { snapshotPinned: string };
    assert.equal(after.snapshotPinned, 'after');
  } finally {
    await pool.close();
  }
});

test('pool reports worker peak heap, heartbeat cache stats and the legal queue bound', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    maxQueuePerWorker: 7,
    workerModule: fakeWorkerModule('peak-worker'),
  });
  try {
    assert.equal(pool.statsSnapshot().maxQueued, 7);
    await pool.detail({
      sessionId: 'peak',
      file: '/peak.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const stats = pool.statsSnapshot();
    assert.equal(stats.workers, 1);
    assert.equal(stats.jobs.peakHeapUsedMB, 45);
    assert.deepEqual(stats.workerHeapMB, [45]);
    assert.ok(stats.jobs.cacheBytes > 0);
    assert.ok(stats.jobs.cacheEntries > 0);
  } finally {
    await pool.close();
  }
});

test('pool aggregates live cache residency across workers and keeps oversized compact within global budget', async () => {
  const previous = process.env.DETAIL_CACHE_BYTES;
  const prevWorkers = process.env.HERMIT_INTERACTIVE_WORKERS;
  // 64 KiB global: reserve 32 KiB for worker 0's oversized entry, each worker
  // gets 16 KiB normal share. Full 12-turn parse (~29 KiB) is over share; its
  // compact index (with fork analysis) fits worker 0's 16+32 KiB cap. The
  // small session fits worker 1's normal share.
  process.env.DETAIL_CACHE_BYTES = '65536';
  process.env.HERMIT_INTERACTIVE_WORKERS = '2';
  const compactFile = sessionFile('agg-compact', weightedRows(12));
  const smallFile = sessionFile('agg-small', basicRows(2));
  const pool = new InteractivePool({
    workerCount: 2,
    route: (id) => (id.startsWith('agg-compact') ? 0 : 1),
    // Keep worker 0's cache from being reclaimed while worker 1 starts up
    // under load; the test asserts aggregate residency, not idle reclaim.
    idleMs: 60_000,
  });
  try {
    const compactRes = await pool.detail({
      sessionId: 'agg-compact',
      file: compactFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '2' },
    });
    assert.ok(compactRes && 'items' in compactRes);
    const afterCompact = pool.statsSnapshot();
    assert.equal(afterCompact.workers, 1);
    assert.equal(afterCompact.jobs.compactEntries, 1);
    assert.equal(afterCompact.jobs.oversizedCompact, 1);
    assert.ok(afterCompact.jobs.compactBytes > 0);
    assert.ok(afterCompact.jobs.compactBytes <= 65536);

    const smallRes = await pool.detail({
      sessionId: 'agg-small',
      file: smallFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '2' },
    });
    assert.ok(smallRes && 'items' in smallRes);
    const afterSmall = pool.statsSnapshot();
    assert.equal(afterSmall.workers, 2);
    assert.equal(afterSmall.jobs.compactEntries, 1);
    assert.equal(afterSmall.jobs.oversizedCompact, 1);
    assert.ok(afterSmall.jobs.cacheEntries >= 2, 'cache entries sum both workers');
    assert.ok(afterSmall.jobs.cacheBytes > afterCompact.jobs.cacheBytes);
    assert.equal(afterSmall.workerHeapMB.length, 2);
    assert.ok(afterSmall.workerHeapMB.every((value) => value > 0));
    assert.ok(afterSmall.jobs.peakHeapUsedMB > 0);
    assert.equal(afterSmall.maxQueued, 64 * 2);
  } finally {
    await pool.close();
    if (previous === undefined) delete process.env.DETAIL_CACHE_BYTES;
    else process.env.DETAIL_CACHE_BYTES = previous;
    if (prevWorkers === undefined) delete process.env.HERMIT_INTERACTIVE_WORKERS;
    else process.env.HERMIT_INTERACTIVE_WORKERS = prevWorkers;
  }
});

test('worker reference, forkPoint and verifyCheckpoint jobs read explicit files', async () => {
  const file = sessionFile('worker-actions', [
    { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'first' } },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    },
    {
      type: 'user',
      uuid: 'u2',
      parentUuid: 'a1',
      timestamp: '2026-01-01T00:00:02Z',
      message: { role: 'user', content: 'second' },
    },
  ]);
  const pool = new InteractivePool({ workerCount: 1, route: () => 0, idleMs: 1000 });
  try {
    const reference = await pool.reference({ sessionId: 'worker-actions', file, backend: 'claude-code' });
    assert.ok(reference);
    assert.equal(reference!.summary.id, 'worker-actions');
    assert.ok(reference!.items.some((item) => item.kind === 'user' && item.id === 'u1'));

    const fork = await pool.forkPoint({
      sessionId: 'worker-actions',
      file,
      backend: 'claude-code',
      upToMessageId: 'a1',
    });
    assert.equal(fork?.forkPoint, 'a1');

    assert.equal(
      await pool.verifyCheckpoint({
        sessionId: 'worker-actions',
        file,
        backend: 'claude-code',
        turnUuid: 'u1',
      }),
      true,
    );
    // A write after the first read invalidates the worker cache and is visible.
    writeFileSync(
      file,
      `${readFileSync(file, 'utf8')}${JSON.stringify({ type: 'user', uuid: 'u3', parentUuid: 'u2', timestamp: '2026-01-01T00:00:03Z', message: { role: 'user', content: 'third' } })}
`,
    );
    assert.equal(
      await pool.verifyCheckpoint({
        sessionId: 'worker-actions',
        file,
        backend: 'claude-code',
        turnUuid: 'u3',
      }),
      true,
    );
    assert.equal(
      await pool.verifyCheckpoint({
        sessionId: 'worker-actions',
        file,
        backend: 'claude-code',
        turnUuid: 'missing',
      }),
      false,
    );
  } finally {
    await pool.close();
  }
});

test('cancelSession leaves other sessions and requests in the new generation untouched', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    workerModule: fakeWorkerModule('generation-worker'),
  });
  try {
    const canceled = pool.detail({
      sessionId: 'slow',
      file: '/slow-a.jsonl',
      backend: 'claude-code',
      snapshot: snapshot({ state: { pinnedAt: 'old' } }),
    });
    const other = pool.detail({
      sessionId: 'other-session',
      file: '/other.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    pool.cancelSession('slow');
    await assert.rejects(canceled, (error) => error instanceof InteractiveCanceledError && error.reason === 'session');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const fresh = (await pool.detail({
      sessionId: 'slow',
      file: '/slow-b.jsonl',
      backend: 'claude-code',
      snapshot: snapshot({ state: { pinnedAt: 'new' } }),
    })) as unknown as { snapshotPinned: string };
    assert.equal(fresh.snapshotPinned, 'new');
    await assert.doesNotReject(other);
  } finally {
    await pool.close();
  }
});

test('cancelSession settles active jobs immediately so the new generation runs and counts canceled once', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    maxActivePerWorker: 1,
    maxQueuePerWorker: 8,
    idleMs: 200,
    keepWarmWorkers: 0,
    jobTimeoutMs: 5000,
    workerModule: lateCancelWorkerModule('late-cancel-worker'),
  });
  const input = {
    sessionId: 'slow',
    file: '/slow.jsonl',
    backend: 'claude-code',
    snapshot: snapshot({ state: { pinnedAt: 'same' } }),
    query: { limit: '2' },
  };
  try {
    const old = pool.detail(input);
    const other = pool.detail({
      sessionId: 'other',
      file: '/other.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    for (let i = 0; i < 200 && pool.statsSnapshot().active < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(pool.statsSnapshot().active, 1, 'old job is in flight before cancel');
    assert.equal(pool.statsSnapshot().queued, 1, 'other session is queued behind it');
    const canceledBefore = pool.statsSnapshot().jobs.canceled;
    pool.cancelSession('slow');
    await assert.rejects(old, (error) => error instanceof InteractiveCanceledError);
    assert.equal(pool.statsSnapshot().jobs.canceled, canceledBefore + 1);
    const fresh = pool.detail(input);
    const [freshRes, otherRes] = await Promise.all([fresh, other]);
    assert.equal((freshRes as unknown as { tag: string }).tag, 'fresh');
    assert.equal((freshRes as unknown as { seq: number }).seq, 3);
    assert.equal((otherRes as unknown as { tag: string }).tag, 'other');
    // The old worker reply arrives later; it must be ignored and not double-count.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(pool.statsSnapshot().jobs.canceled, canceledBefore + 1);
    assert.equal(pool.statsSnapshot().active, 0);
    assert.equal(pool.statsSnapshot().queued, 0);
    // Idle reclaim proceeds normally after the new generation finishes.
    await new Promise((resolve) => setTimeout(resolve, 240));
    assert.equal(pool.statsSnapshot().workers, 0);
    assert.equal(pool.statsSnapshot().jobs.cacheBytes, 0);
  } finally {
    await pool.close();
  }
});

test('idle reclaim clears per-worker cache stats and sums remaining workers', async () => {
  const pool = new InteractivePool({
    workerCount: 2,
    route: (id) => (id === 'slot-a' ? 0 : 1),
    idleMs: 2000,
    keepWarmWorkers: 0,
    workerModule: fakeWorkerModule('idle-cache-worker'),
  });
  const waitFor = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !predicate()) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(predicate(), 'condition reached before timeout');
  };
  try {
    await pool.detail({ sessionId: 'slot-a', file: '/a.jsonl', backend: 'claude-code', snapshot: snapshot() });
    // Stagger the idle deadlines by half the window so slot-a reclaims with
    // ample time to observe slot-b still alive even on a slow CI runner.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await pool.detail({ sessionId: 'slot-b', file: '/b.jsonl', backend: 'claude-code', snapshot: snapshot() });
    const both = pool.statsSnapshot();
    assert.equal(both.workers, 2);
    assert.equal(both.jobs.cacheBytes, 300);
    assert.equal(both.jobs.cacheEntries, 4);
    assert.equal(both.jobs.compactEntries, 2);
    assert.equal(both.jobs.compactBytes, 100);
    assert.equal(both.jobs.oversizedCompact, 2);

    await waitFor(() => pool.statsSnapshot().workers === 1);
    const partial = pool.statsSnapshot();
    assert.equal(partial.workers, 1);
    assert.equal(partial.jobs.cacheBytes, 150);
    assert.equal(partial.jobs.cacheEntries, 2);
    assert.equal(partial.jobs.compactEntries, 1);
    assert.equal(partial.jobs.compactBytes, 50);
    assert.equal(partial.jobs.oversizedCompact, 1);
    assert.equal(partial.workerHeapMB.length, 1);

    await waitFor(() => pool.statsSnapshot().workers === 0);
    const reclaimed = pool.statsSnapshot();
    assert.equal(reclaimed.workers, 0);
    assert.equal(reclaimed.jobs.cacheBytes, 0);
    assert.equal(reclaimed.jobs.cacheEntries, 0);
    assert.equal(reclaimed.jobs.compactEntries, 0);
    assert.equal(reclaimed.jobs.compactBytes, 0);
    assert.equal(reclaimed.jobs.oversizedCompact, 0);
    assert.deepEqual(reclaimed.workerHeapMB, []);
  } finally {
    await pool.close();
  }
});

interface PoolSlotView {
  worker: { emit(event: string, ...args: unknown[]): boolean } | null;
  ready: boolean;
  cache: Record<string, number>;
}

function slotOf(pool: InteractivePool, index = 0): PoolSlotView {
  const slots = (pool as unknown as { slots: PoolSlotView[] }).slots;
  return slots[index]!;
}

function staleWorkerStats() {
  return {
    type: 'stats',
    heapUsedMB: 1,
    rssMB: 2,
    peakHeapUsedMB: 99,
    peakRssMB: 99,
    cache: {
      transcript: { entries: 5, bytes: 500 },
      compact: { entries: 4, bytes: 400, oversized: 2 },
    },
  };
}

function heartbeatWorkerModule(name: string): URL {
  const file = path.join(root, `${name}.mjs`);
  writeFileSync(
    file,
    `import { parentPort } from 'node:worker_threads';
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (m) => {
  if (m.type !== 'run') return;
  parentPort.postMessage({
    type: 'result', id: m.id, ok: true, data: { ok: true },
    stats: {
      ms: 1, heapUsedMB: 1, rssMB: 2, peakHeapUsedMB: 5, peakRssMB: 10,
      cache: { transcript: { entries: 1, bytes: 100 }, compact: { entries: 1, bytes: 50, oversized: 1 } },
    },
  });
  setInterval(() => {
    parentPort.postMessage({
      type: 'stats', heapUsedMB: 1, rssMB: 2, peakHeapUsedMB: 5, peakRssMB: 10,
      cache: { transcript: { entries: 1, bytes: 100 }, compact: { entries: 1, bytes: 50, oversized: 1 } },
    });
  }, 1);
});
`,
  );
  return pathToFileURL(file);
}

test('late stats and ready from a terminated worker do not repopulate slot cache or stats', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    idleMs: 40,
    keepWarmWorkers: 0,
    workerModule: fakeWorkerModule('late-after-idle-worker'),
  });
  try {
    await pool.detail({ sessionId: 'late-idle', file: '/late.jsonl', backend: 'claude-code', snapshot: snapshot() });
    const slot = slotOf(pool);
    const oldWorker = slot.worker!;
    assert.ok(oldWorker);
    for (let i = 0; i < 100 && pool.statsSnapshot().workers > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(pool.statsSnapshot().workers, 0);
    assert.equal(slot.worker, null);

    oldWorker.emit('message', staleWorkerStats());
    oldWorker.emit('message', { type: 'ready' });

    const after = pool.statsSnapshot();
    assert.equal(slot.ready, false);
    assert.deepEqual(slot.cache, {
      cacheEntries: 0,
      cacheBytes: 0,
      compactEntries: 0,
      compactBytes: 0,
      oversizedCompact: 0,
    });
    assert.equal(after.workers, 0);
    assert.equal(after.active, 0);
    assert.equal(after.queued, 0);
    assert.equal(after.jobs.cacheEntries, 0);
    assert.equal(after.jobs.cacheBytes, 0);
    assert.equal(after.jobs.compactEntries, 0);
    assert.equal(after.jobs.compactBytes, 0);
    assert.equal(after.jobs.oversizedCompact, 0);
    assert.equal(after.jobs.peakHeapUsedMB, 10);
    assert.equal(after.jobs.peakRssMB, 20);
    assert.deepEqual(after.workerHeapMB, []);
  } finally {
    await pool.close();
  }
});

test('late messages from a replaced worker do not pollute the respawned slot', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    idleMs: 40,
    keepWarmWorkers: 0,
    workerModule: fakeWorkerModule('late-after-respawn-worker'),
  });
  try {
    await pool.detail({ sessionId: 'first', file: '/first.jsonl', backend: 'claude-code', snapshot: snapshot() });
    const slot = slotOf(pool);
    const firstWorker = slot.worker!;
    for (let i = 0; i < 100 && pool.statsSnapshot().workers > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(pool.statsSnapshot().workers, 0);

    await pool.detail({ sessionId: 'second', file: '/second.jsonl', backend: 'claude-code', snapshot: snapshot() });
    const secondWorker = slot.worker!;
    assert.ok(secondWorker);
    assert.notEqual(secondWorker, firstWorker);
    const before = pool.statsSnapshot();
    const beforeCache = { ...slot.cache };
    assert.equal(slot.ready, true);
    assert.ok(before.jobs.cacheBytes > 0);

    firstWorker.emit('message', staleWorkerStats());
    firstWorker.emit('message', { type: 'ready' });

    const after = pool.statsSnapshot();
    assert.equal(slot.worker, secondWorker);
    assert.equal(slot.ready, true);
    assert.deepEqual(slot.cache, beforeCache);
    assert.deepEqual(after.jobs, before.jobs);
    assert.deepEqual(after.workerHeapMB, before.workerHeapMB);
  } finally {
    await pool.close();
  }
});

test('late messages after close do not repopulate slot cache or stats', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    workerModule: fakeWorkerModule('late-after-close-worker'),
  });
  await pool.detail({ sessionId: 'closed', file: '/closed.jsonl', backend: 'claude-code', snapshot: snapshot() });
  const slot = slotOf(pool);
  const worker = slot.worker!;
  await pool.close();
  assert.equal(pool.statsSnapshot().workers, 0);

  worker.emit('message', staleWorkerStats());
  worker.emit('message', { type: 'ready' });

  const after = pool.statsSnapshot();
  assert.equal(slot.ready, false);
  assert.equal(slot.cache.cacheBytes, 0);
  assert.equal(slot.cache.compactEntries, 0);
  assert.equal(after.workers, 0);
  assert.equal(after.jobs.cacheBytes, 0);
  assert.equal(after.jobs.compactEntries, 0);
  assert.equal(after.jobs.oversizedCompact, 0);
  assert.equal(after.jobs.peakHeapUsedMB, 10);
  assert.deepEqual(after.workerHeapMB, []);
});

test('periodic heartbeat stats do not resurface after idle reclaim', async () => {
  for (let round = 0; round < 6; round += 1) {
    const pool = new InteractivePool({
      workerCount: 1,
      route: () => 0,
      idleMs: 40,
      keepWarmWorkers: 0,
      jobTimeoutMs: 5000,
      workerModule: heartbeatWorkerModule(`heartbeat-idle-worker-${round}`),
    });
    try {
      await pool.detail({
        sessionId: `heartbeat-${round}`,
        file: '/heartbeat.jsonl',
        backend: 'claude-code',
        snapshot: snapshot(),
      });
      for (let i = 0; i < 100 && pool.statsSnapshot().workers > 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stats = pool.statsSnapshot();
      assert.equal(stats.workers, 0, `round ${round}`);
      assert.equal(stats.jobs.cacheBytes, 0, `round ${round}`);
      assert.equal(stats.jobs.compactEntries, 0, `round ${round}`);
      assert.equal(stats.jobs.compactBytes, 0, `round ${round}`);
      assert.equal(stats.jobs.oversizedCompact, 0, `round ${round}`);
      assert.deepEqual(stats.workerHeapMB, [], `round ${round}`);
    } finally {
      await pool.close();
    }
  }
});

const exportOptions = {
  format: 'markdown' as const,
  locale: 'en' as const,
  themeFamily: 'graphite' as const,
  theme: 'light' as const,
  uiFontSize: 14,
  codeFontSize: 12,
  origin: 'http://127.0.0.1:8787',
  exportedAt: '2026-01-02T00:00:00.000Z',
};

test('export prepare and stream run in workers with lightweight identity and bounded chunks', async () => {
  const file = sessionFile('export-session', basicRows(60));
  const pool = new InteractivePool({ workerCount: 1, route: () => 0 });
  try {
    const prepared = await pool.exportPrepare({
      sessionId: 'export-session',
      file,
      backend: 'claude-code',
    });
    assert.ok(prepared);
    assert.equal(prepared.summary.id, 'export-session');
    assert.ok(prepared.itemIds.length >= 60);
    assert.equal('items' in prepared, false);

    let metaFilename: string | undefined;
    let metaContentType: string | undefined;
    const chunks: Buffer[] = [];
    await pool.exportStream(
      { sessionId: 'export-session', file, backend: 'claude-code', options: exportOptions },
      {
        onMeta: async (next) => {
          metaFilename = next.filename;
          metaContentType = next.contentType;
          return { gzip: false };
        },
        onChunk: async (chunk) => {
          chunks.push(Buffer.from(chunk));
        },
      },
    );
    assert.ok(metaFilename?.endsWith('.md'));
    assert.equal(metaContentType, 'text/markdown; charset=utf-8');
    assert.ok(chunks.length > 0);
    assert.ok(chunks.every((chunk) => chunk.length <= 128 * 1024));
    const text = Buffer.concat(chunks).toString('utf8');
    assert.match(text, /reply 0/);
    assert.match(text, /reply 58/);
  } finally {
    await pool.close();
  }
});

test('export stream inlines attachments inside the worker for HTML output', async () => {
  const dataDir = path.join(root, 'pool-export-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const previous = process.env.HERMIT_DATA_DIR;
  process.env.HERMIT_DATA_DIR = dataDir;
  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
  ]);
  const file = sessionFile('export-image', [
    {
      type: 'user',
      uuid: 'u-img',
      parentUuid: null,
      sessionId: 'export-image',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'see image' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } },
        ],
      },
    },
    {
      type: 'assistant',
      uuid: 'a-img',
      parentUuid: 'u-img',
      sessionId: 'export-image',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: {
        id: 'msg-img',
        role: 'assistant',
        model: 'claude-sonnet-5',
        content: [{ type: 'text', text: 'nice' }],
      },
    },
  ]);
  const pool = new InteractivePool({ workerCount: 1, route: () => 0 });
  try {
    let metaFilename: string | undefined;
    let metaContentType: string | undefined;
    const chunks: Buffer[] = [];
    await pool.exportStream(
      { sessionId: 'export-image', file, backend: 'claude-code', options: { ...exportOptions, format: 'html' } },
      {
        onMeta: async (next) => {
          metaFilename = next.filename;
          metaContentType = next.contentType;
          return { gzip: false };
        },
        onChunk: async (chunk) => {
          chunks.push(Buffer.from(chunk));
        },
      },
    );
    assert.ok(metaFilename?.endsWith('.html'));
    assert.equal(metaContentType, 'text/html; charset=utf-8');
    const html = Buffer.concat(chunks).toString('utf8');
    assert.match(html, /data:image\/png;base64,/);
    assert.match(html, /nice/);
  } finally {
    await pool.close();
    if (previous === undefined) delete process.env.HERMIT_DATA_DIR;
    else process.env.HERMIT_DATA_DIR = previous;
  }
});

test('export stream aborts the worker job on signal abort and disabled pools reject', async () => {
  const file = largeSessionFile('export-cancel', 6 * 1024 * 1024);
  const pool = new InteractivePool({ workerCount: 1, route: () => 0 });
  try {
    const controller = new AbortController();
    let seen = 0;
    await assert.rejects(
      () =>
        pool.exportStream(
          {
            sessionId: 'export-cancel',
            file,
            backend: 'claude-code',
            options: { ...exportOptions, format: 'html' },
            signal: controller.signal,
          },
          {
            onMeta: async () => ({ gzip: false }),
            onChunk: async () => {
              seen += 1;
              if (seen === 1) controller.abort();
            },
          },
        ),
      (error) => error instanceof InteractiveCanceledError,
    );
    assert.ok(seen >= 1);
    // The pool remains usable after cancellation.
    const after = await pool.exportPrepare({ sessionId: 'export-cancel', file, backend: 'claude-code' });
    assert.ok(after && after.summary.id === 'export-cancel');
  } finally {
    await pool.close();
  }

  const previous = process.env.HERMIT_INTERACTIVE_POOL_DISABLED;
  process.env.HERMIT_INTERACTIVE_POOL_DISABLED = '1';
  const disabled = new InteractivePool({ workerCount: 1 });
  try {
    await assert.rejects(
      () => disabled.exportPrepare({ sessionId: 'export-session', file, backend: 'claude-code' }),
      (error) => error instanceof InteractivePoolUnavailableError,
    );
    await assert.rejects(
      () =>
        disabled.exportStream(
          { sessionId: 'export-session', file, backend: 'claude-code', options: exportOptions },
          { onMeta: async () => ({ gzip: false }), onChunk: async () => {} },
        ),
      (error) => error instanceof InteractivePoolUnavailableError,
    );
  } finally {
    await disabled.close();
    if (previous === undefined) delete process.env.HERMIT_INTERACTIVE_POOL_DISABLED;
    else process.env.HERMIT_INTERACTIVE_POOL_DISABLED = previous;
  }
});

function startupFlakyWorkerModule(name: string, failFirst: number): URL {
  const file = path.join(root, `${name}.mjs`);
  const marker = path.join(root, `${name}.attempts`);
  writeFileSync(
    file,
    `import fs from 'node:fs';
import { parentPort } from 'node:worker_threads';
const marker = ${JSON.stringify(marker)};
let attempts = 0;
try { attempts = Number(fs.readFileSync(marker, 'utf8')) || 0; } catch {}
attempts += 1;
fs.writeFileSync(marker, String(attempts));
if (attempts <= ${failFirst}) throw new Error('simulated startup failure ' + attempts);
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (m) => {
  if (m.type === 'clear_caches') return;
  if (m.type !== 'run') return;
  parentPort.postMessage({
    type: 'result', id: m.id, ok: true, data: { attempts, sessionId: m.sessionId },
    stats: { ms: 1, heapUsedMB: 1, rssMB: 2, peakHeapUsedMB: 4, peakRssMB: 8 },
  });
});
`,
  );
  return pathToFileURL(file);
}

test('worker startup failures back off exponentially and recover without permanent disable', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    spawnBackoffMs: 10,
    idleMs: 5000,
    workerModule: startupFlakyWorkerModule('startup-recover-worker', 2),
  });
  try {
    await assert.rejects(
      pool.detail({ sessionId: 'flaky', file: '/flaky.jsonl', backend: 'claude-code', snapshot: snapshot() }),
      (error) => error instanceof InteractivePoolUnavailableError && error.reason === 'startup_failed',
    );
    const first = pool.statsSnapshot();
    assert.equal(first.disabled, false);
    assert.equal(first.workers, 0);
    assert.ok(first.workerSpawnFailures >= 1);
    assert.ok(first.workerSpawnBackoffs >= 1);
    // Cooldown requests fail with a retryable typed reason without spawning.
    await assert.rejects(
      pool.detail({ sessionId: 'flaky', file: '/flaky.jsonl', backend: 'claude-code', snapshot: snapshot() }),
      (error) => error instanceof InteractivePoolUnavailableError && error.reason === 'startup_failed',
    );
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && pool.statsSnapshot().workerSpawns < 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const recovered = pool.statsSnapshot();
    assert.equal(recovered.workers, 1);
    assert.ok(recovered.workerSpawns >= 1);
    assert.ok(recovered.workerSpawnFailures >= 2);
    assert.equal(recovered.workerRestarts, 0);
    assert.equal(recovered.disabled, false);
    const data = (await pool.detail({
      sessionId: 'flaky',
      file: '/flaky.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    })) as unknown as { attempts: number };
    assert.ok(data.attempts >= 3);
    const after = pool.statsSnapshot();
    assert.equal(after.workerSpawns, recovered.workerSpawns);
    assert.ok(after.workerHotRequests >= 1);
    assert.ok(after.workerSpawnMsMax > 0);
  } finally {
    await pool.close();
  }
});

test('a freshly ready worker serves consecutive requests without a post-ready preload stall', async () => {
  const file = sessionFile('ready-fast', basicRows(40));
  const pool = new InteractivePool({ workerCount: 1, route: () => 0, idleMs: 5000 });
  try {
    pool.prewarm(1);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && pool.statsSnapshot().workerSpawns < 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(pool.statsSnapshot().workerSpawns, 1);
    // Land inside the window where the old post-ready renderer preload used to
    // block the worker event loop.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const input = { sessionId: 'ready-fast', file, backend: 'claude-code', snapshot: snapshot() };
    const firstStart = performance.now();
    await pool.detail(input);
    const firstMs = performance.now() - firstStart;
    const secondStart = performance.now();
    await pool.detail({ ...input, query: {} });
    const secondMs = performance.now() - secondStart;
    assert.ok(firstMs < 150, `first request after ready took ${firstMs.toFixed(1)}ms`);
    assert.ok(secondMs < 100, `second request after ready took ${secondMs.toFixed(1)}ms`);
    assert.equal(pool.statsSnapshot().workerSpawns, 1);
    const workerSource = readFileSync(new URL('./interactive-worker.mjs', import.meta.url), 'utf8');
    assert.equal(
      /import\(\s*['"]@hermit\/export['"]\s*\)/.test(workerSource),
      false,
      'worker must not preload the export stack',
    );
    assert.equal(workerSource.includes('setTimeout'), false);
  } finally {
    await pool.close();
  }
});

function startupHangingWorkerModule(name: string, hangAttempts: number): URL {
  const file = path.join(root, `${name}.mjs`);
  const marker = path.join(root, `${name}-attempts.txt`);
  writeFileSync(
    file,
    `import { readFileSync, writeFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
const marker = ${JSON.stringify(marker)};
const hangAttempts = ${hangAttempts};
const index = process.env.HERMIT_INTERACTIVE_WORKER_INDEX ?? '0';
let attempts = 0;
try { attempts = Number(readFileSync(marker, 'utf8')); } catch {}
if (index === '0' && attempts < hangAttempts) {
  writeFileSync(marker, String(attempts + 1));
  // A stuck module evaluation: never posts ready, never throws, never exits.
  setInterval(() => {}, 1000);
} else {
  if (index === '0') writeFileSync(marker, String(attempts + 1));
  parentPort.postMessage({ type: 'ready' });
  parentPort.on('message', (m) => {
    if (m.type !== 'run') return;
    if (m.kind === 'detailStream') {
      parentPort.postMessage({ type: 'stream_meta', id: m.id, etag: 'W/"stuck"', bytes: 0, chars: 0 });
      return; // ignores cancel and never replies: a 304 must not wait for it
    }
    parentPort.postMessage({
      type: 'result', id: m.id, ok: true, data: { tag: m.sessionId },
      stats: { ms: 1, heapUsedMB: 1, rssMB: 2, peakHeapUsedMB: 4, peakRssMB: 8 },
    });
  });
}
`,
  );
  return pathToFileURL(file);
}

test('a worker that never becomes ready times out, backs off and recovers without touching healthy slots', async () => {
  const startupTimeoutMs = 1000;
  const pool = new InteractivePool({
    workerCount: 2,
    route: (sessionId) => (sessionId.startsWith('hung') ? 0 : 1),
    startupTimeoutMs,
    spawnBackoffMs: 25,
    jobTimeoutMs: 5000,
    queueTimeoutMs: 5000,
    idleMs: 5000,
    workerModule: startupHangingWorkerModule('startup-hang-worker', 1),
  });
  try {
    // Warm the healthy slot so worker boot time does not race the hung
    // slot's startup deadline on a loaded CI runner.
    await pool.detail({ sessionId: 'warm', file: '/warm.jsonl', backend: 'claude-code', snapshot: snapshot() });

    const started = performance.now();
    const hung = pool.detail({ sessionId: 'hung-a', file: '/a.jsonl', backend: 'claude-code', snapshot: snapshot() });
    const hungSecond = pool.detail({
      sessionId: 'hung-b',
      file: '/b.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    let hungSettled = false;
    for (const pending of [hung, hungSecond]) {
      pending.then(
        () => {
          hungSettled = true;
        },
        () => {
          hungSettled = true;
        },
      );
    }
    // A request hashed to the healthy slot must finish while slot 0 hangs.
    const healthy = await pool.detail({
      sessionId: 'healthy-one',
      file: '/ok.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    assert.equal((healthy as unknown as { tag: string }).tag, 'healthy-one');
    assert.equal(hungSettled, false, 'healthy slot must not wait for the hung slot');
    assert.ok(performance.now() - started < startupTimeoutMs, 'healthy slot must not wait for the hung slot');
    const [firstRes, secondRes] = await Promise.allSettled([hung, hungSecond]);
    assert.equal(firstRes.status, 'rejected');
    assert.equal(secondRes.status, 'rejected');
    for (const settled of [firstRes, secondRes]) {
      const reason = (settled as PromiseRejectedResult).reason as InteractivePoolUnavailableError;
      assert.equal(reason.code, 'transcript_pool_unavailable');
      assert.equal(reason.retryable, true);
      assert.equal(reason.reason, 'startup_failed');
    }
    assert.ok(performance.now() - started < 5000, 'queued requests must fail within the startup deadline');
    const failed = pool.statsSnapshot();
    assert.equal(failed.workerStartupTimeouts, 1);
    assert.ok(failed.workerSpawnFailures >= 1);
    assert.ok(failed.workerSpawnBackoffs >= 1);
    assert.equal(failed.workerRestarts, 0);
    assert.equal(failed.disabled, false);
    assert.equal(failed.queued, 0);

    // After the backoff the replacement starts healthy and serves traffic.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && pool.statsSnapshot().workers < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const recovered = await pool.detail({
      sessionId: 'hung-after',
      file: '/a.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    assert.equal((recovered as unknown as { tag: string }).tag, 'hung-after');
    const stats = pool.statsSnapshot();
    assert.equal(stats.workerStartupTimeouts, 1);
    assert.equal(stats.workerRestarts, 0);
    assert.equal(stats.active, 0);
  } finally {
    await pool.close();
  }
});

test('a queued job expires on its own deadline without restarting a busy healthy worker', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    maxActivePerWorker: 1,
    maxQueuePerWorker: 4,
    jobTimeoutMs: 3000,
    queueTimeoutMs: 200,
    idleMs: 5000,
    workerModule: faultInjectionWorkerModule('queue-timeout-worker', 800),
  });
  try {
    // Warm the worker first so the deadline measures a busy worker instead of
    // thread startup time on a loaded CI runner.
    await pool.detail({ sessionId: 'warm', file: '/warm.jsonl', backend: 'claude-code', snapshot: snapshot() });
    const slow = pool.detail({
      sessionId: 'sibling-slow',
      file: '/slow.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    const queued = pool.detail({
      sessionId: 'queued-ok',
      file: '/ok.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    await assert.rejects(queued, (error: unknown) => {
      assert.ok(error instanceof InteractivePoolUnavailableError);
      assert.equal(error.reason, 'timeout');
      assert.equal(error.code, 'transcript_pool_unavailable');
      assert.equal(error.retryable, true);
      return true;
    });
    const mid = pool.statsSnapshot();
    assert.equal(mid.workerQueueTimeouts, 1);
    assert.equal(mid.workerTimeouts, 1);
    assert.equal(mid.workerRestarts, 0);
    assert.equal(mid.queued, 0);
    assert.equal(mid.active, 1);
    const slowValue = await slow;
    assert.equal((slowValue as unknown as { tag: string }).tag, 'slow');
    const after = pool.statsSnapshot();
    assert.equal(after.workerRestarts, 0);
    assert.equal(after.workerSpawns, 1);
    assert.equal(after.active, 0);
  } finally {
    await pool.close();
  }
});

test('a skipped stream (304) releases its slot without waiting for a worker reply', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    maxActivePerWorker: 1,
    idleMs: 5000,
    workerModule: startupHangingWorkerModule('stream-skip-worker', 0),
  });
  try {
    await pool.detailStream(
      { sessionId: 'skip-304', file: '/skip.jsonl', backend: 'claude-code', snapshot: snapshot() },
      {
        onMeta: async () => null,
        onChunk: async () => {},
      },
    );
    assert.equal(pool.statsSnapshot().active, 0);
    const after = await pool.detail({
      sessionId: 'after-skip',
      file: '/skip.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    assert.equal((after as unknown as { tag: string }).tag, 'after-skip');
    assert.equal(pool.statsSnapshot().active, 0);
    assert.equal(pool.statsSnapshot().workerRestarts, 0);
  } finally {
    await pool.close();
  }
});

function faultInjectionWorkerModule(name: string, slowMs = 500): URL {
  const file = path.join(root, `${name}.mjs`);
  writeFileSync(
    file,
    `import { parentPort } from 'node:worker_threads';
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (m) => {
  if (m.type === 'clear_caches') return;
  if (m.type !== 'run') return;
  if (m.sessionId === 'crash') process.exit(1);
  if (m.sessionId === 'hang' || m.sessionId === 'hold') return;
  if (m.sessionId === 'sibling-slow') {
    setTimeout(() => parentPort.postMessage({
      type: 'result', id: m.id, ok: true, data: { tag: 'slow' },
      stats: { ms: 1, heapUsedMB: 1, rssMB: 2, peakHeapUsedMB: 4, peakRssMB: 8 },
    }), ${slowMs});
    return;
  }
  parentPort.postMessage({
    type: 'result', id: m.id, ok: true, data: { tag: m.sessionId },
    stats: { ms: 1, heapUsedMB: 1, rssMB: 2, peakHeapUsedMB: 4, peakRssMB: 8 },
  });
});
`,
  );
  return pathToFileURL(file);
}

test('job timeout kills only the stuck worker, fails active siblings retryably and preserves queued jobs', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    maxActivePerWorker: 2,
    maxQueuePerWorker: 4,
    jobTimeoutMs: 400,
    queueTimeoutMs: 5000,
    idleMs: 5000,
    workerModule: faultInjectionWorkerModule('timeout-worker', 1500),
  });
  try {
    // Warm the initial worker so only the stuck-job timeout is measured.
    await pool.detail({ sessionId: 'warm', file: '/warm.jsonl', backend: 'claude-code', snapshot: snapshot() });
    const hang = pool.detail({ sessionId: 'hang', file: '/hang.jsonl', backend: 'claude-code', snapshot: snapshot() });
    const sibling = pool.detail({
      sessionId: 'sibling-slow',
      file: '/slow.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    const queued = pool.detail({
      sessionId: 'queued-ok',
      file: '/ok.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    const [hangRes, siblingRes, queuedRes] = await Promise.allSettled([hang, sibling, queued]);
    assert.equal(hangRes.status, 'rejected');
    assert.ok((hangRes as PromiseRejectedResult).reason instanceof InteractivePoolUnavailableError);
    assert.equal(((hangRes as PromiseRejectedResult).reason as InteractivePoolUnavailableError).reason, 'timeout');
    assert.equal(siblingRes.status, 'rejected');
    assert.equal(((siblingRes as PromiseRejectedResult).reason as InteractivePoolUnavailableError).reason, 'restarted');
    assert.equal(queuedRes.status, 'fulfilled');
    assert.equal((queuedRes as unknown as PromiseFulfilledResult<{ tag: string }>).value.tag, 'queued-ok');
    const stats = pool.statsSnapshot();
    assert.equal(stats.workerTimeouts, 1);
    assert.equal(stats.workerRestarts, 1);
    assert.equal(stats.workerSpawns, 2);
    assert.equal(stats.active, 0);
    assert.equal(stats.queued, 0);
    // Replacement worker stays usable.
    const next = await pool.detail({
      sessionId: 'after',
      file: '/after.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    assert.equal((next as unknown as { tag: string }).tag, 'after');
  } finally {
    await pool.close();
  }
});

test('a ready worker crash fails active jobs retryably and carries queued jobs to the replacement', async () => {
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    maxActivePerWorker: 2,
    maxQueuePerWorker: 4,
    jobTimeoutMs: 5000,
    idleMs: 5000,
    spawnBackoffMs: 20,
    workerModule: faultInjectionWorkerModule('crash-worker'),
  });
  try {
    const crash = pool.detail({
      sessionId: 'crash',
      file: '/crash.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    const hold = pool.detail({ sessionId: 'hold', file: '/hold.jsonl', backend: 'claude-code', snapshot: snapshot() });
    const queued = pool.detail({
      sessionId: 'queued-ok',
      file: '/queued.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
    const [crashRes, holdRes, queuedRes] = await Promise.allSettled([crash, hold, queued]);
    assert.equal(crashRes.status, 'rejected');
    assert.equal(
      ((crashRes as PromiseRejectedResult).reason as InteractivePoolUnavailableError).reason,
      'worker_failed',
    );
    assert.equal(holdRes.status, 'rejected');
    assert.equal(
      ((holdRes as PromiseRejectedResult).reason as InteractivePoolUnavailableError).reason,
      'worker_failed',
    );
    assert.equal(queuedRes.status, 'fulfilled');
    assert.equal((queuedRes as unknown as PromiseFulfilledResult<{ tag: string }>).value.tag, 'queued-ok');
    const stats = pool.statsSnapshot();
    assert.equal(stats.workerRestarts, 1);
    assert.equal(stats.workerSpawns, 2);
    assert.equal(stats.workerSpawnFailures, 0);
    assert.equal(stats.workerCrashBackoffs, 1);
    assert.equal(stats.active, 0);
    assert.equal(stats.queued, 0);
  } finally {
    await pool.close();
  }
});

test('repeated ready-worker crashes back off exponentially and cooldown requests stay retryable', async () => {
  const marker = path.join(root, 'crash-loop-marker.txt');
  const workerFile = path.join(root, 'crash-loop-worker.mjs');
  writeFileSync(
    workerFile,
    `import { parentPort } from 'node:worker_threads';
import { readFileSync, writeFileSync } from 'node:fs';
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (m) => {
  if (m.type !== 'run') return;
  let crashes = 0;
  try { crashes = Number(readFileSync(${JSON.stringify(marker)}, 'utf8')) || 0; } catch {}
  if (crashes < 3) {
    writeFileSync(${JSON.stringify(marker)}, String(crashes + 1));
    process.exit(1);
  }
  parentPort.postMessage({
    type: 'result', id: m.id, ok: true, data: { tag: m.sessionId },
    stats: { ms: 1, heapUsedMB: 1, rssMB: 2, peakHeapUsedMB: 4, peakRssMB: 8 },
  });
});
`,
  );
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    idleMs: 5000,
    spawnBackoffMs: 30,
    workerModule: pathToFileURL(workerFile),
  });
  const request = (sessionId: string) =>
    pool.detail({ sessionId, file: `/${sessionId}.jsonl`, backend: 'claude-code', snapshot: snapshot() });
  try {
    const started = Date.now();
    const delays = [30, 60, 120];
    for (const delay of delays) {
      await assert.rejects(request(`crash-${delay}`), (error) => {
        return error instanceof InteractivePoolUnavailableError && error.reason === 'worker_failed';
      });
      // Still cooling down right after the crash: retryable typed rejection,
      // no immediate respawn loop.
      const duringBackoff = pool.statsSnapshot().workerSpawns;
      await assert.rejects(request('during-backoff'), (error) => {
        return error instanceof InteractivePoolUnavailableError && error.reason === 'restarted';
      });
      assert.equal(pool.statsSnapshot().workerSpawns, duringBackoff);
      const cooldownEnd = Date.now() + delay;
      while (Date.now() < cooldownEnd) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const recovered = (await request('healthy')) as unknown as { tag: string };
    assert.equal(recovered.tag, 'healthy');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 30 + 60 + 120 - 20, `expected exponential backoff >= 210ms, got ${elapsed}ms`);
    const stats = pool.statsSnapshot();
    assert.equal(stats.workerCrashBackoffs, 3);
    assert.equal(stats.workerRestarts, 3);
    assert.equal(stats.workerSpawnFailures, 0);
    assert.equal(stats.workerSpawnBackoffs, 0);
    assert.equal(stats.workers, 1);
    // Healthy worker resets the crash streak: one more request is hot.
    const spawns = stats.workerSpawns;
    await request('healthy-again');
    assert.equal(pool.statsSnapshot().workerSpawns, spawns);
  } finally {
    await pool.close();
  }
});

test('stream_meta does not reset crash backoff and a successful job clears the crash streak', async () => {
  const workerFile = path.join(root, 'stream-meta-crash-worker.mjs');
  writeFileSync(
    workerFile,
    `import { parentPort } from 'node:worker_threads';
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (m) => {
  if (m.type === 'stream_begin') {
    process.exit(1);
    return;
  }
  if (m.type !== 'run') return;
  if (m.kind === 'detailStream') {
    parentPort.postMessage({ type: 'stream_meta', id: m.id, etag: 'W/"crash"', bytes: 0, chars: 0 });
    return;
  }
  parentPort.postMessage({
    type: 'result', id: m.id, ok: true, data: { tag: m.sessionId },
    stats: { ms: 1, heapUsedMB: 1, rssMB: 2, peakHeapUsedMB: 4, peakRssMB: 8 },
  });
});
`,
  );
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    idleMs: 5000,
    spawnBackoffMs: 300,
    workerModule: pathToFileURL(workerFile),
  });
  const crashStream = () =>
    pool.detailStream(
      { sessionId: 'crash-after-meta', file: '/crash.jsonl', backend: 'claude-code', snapshot: snapshot() },
      { onMeta: async () => ({ gzip: false }), onChunk: async () => {} },
    );
  const healthy = () =>
    pool.detail({ sessionId: 'healthy-after-crash', file: '/ok.jsonl', backend: 'claude-code', snapshot: snapshot() });
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  try {
    await assert.rejects(
      crashStream(),
      (error) => error instanceof InteractivePoolUnavailableError && error.reason === 'worker_failed',
    );
    await sleep(60);
    await assert.rejects(
      healthy(),
      (error) => error instanceof InteractivePoolUnavailableError && error.reason === 'restarted',
    );
    // The worker did deliver stream_meta before crashing; the next crash must
    // still back off longer, not restart at the base delay.
    await sleep(280);
    await assert.rejects(
      crashStream(),
      (error) => error instanceof InteractivePoolUnavailableError && error.reason === 'worker_failed',
    );
    const secondCrashAt = Date.now();
    await sleep(380);
    assert.ok(Date.now() - secondCrashAt < 590, 'second crash cooldown must still be running');
    await assert.rejects(
      healthy(),
      (error) => error instanceof InteractivePoolUnavailableError && error.reason === 'restarted',
    );
    // Wait out the longer cooldown, then a completed job clears the streak.
    await sleep(650 - (Date.now() - secondCrashAt));
    const ok = (await healthy()) as unknown as { tag: string };
    assert.equal(ok.tag, 'healthy-after-crash');
    await assert.rejects(
      crashStream(),
      (error) => error instanceof InteractivePoolUnavailableError && error.reason === 'worker_failed',
    );
    const thirdCrashAt = Date.now();
    await sleep(330);
    assert.ok(Date.now() - thirdCrashAt >= 320);
    const afterReset = (await healthy()) as unknown as { tag: string };
    assert.equal(afterReset.tag, 'healthy-after-crash');
  } finally {
    await pool.close();
  }
});

test('a startup failure after a ready crash reports startup_failed during its own cooldown', async () => {
  const marker = path.join(root, 'ready-crash-startup-fail-marker.txt');
  const workerFile = path.join(root, 'ready-crash-startup-fail-worker.mjs');
  writeFileSync(
    workerFile,
    `import { parentPort } from 'node:worker_threads';
import { existsSync, writeFileSync } from 'node:fs';
if (!existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, 'first');
  parentPort.postMessage({ type: 'ready' });
  parentPort.on('message', (m) => {
    if (m.type === 'run') process.exit(1);
  });
} else {
  setInterval(() => {}, 1000);
}
`,
  );
  const pool = new InteractivePool({
    workerCount: 1,
    route: () => 0,
    idleMs: 5000,
    spawnBackoffMs: 120,
    startupTimeoutMs: 1000,
    workerModule: pathToFileURL(workerFile),
  });
  const request = () =>
    pool.detail({
      sessionId: 'crash-then-startup-fail',
      file: '/x.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
    });
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  try {
    await assert.rejects(
      request(),
      (error) => error instanceof InteractivePoolUnavailableError && error.reason === 'worker_failed',
    );
    await sleep(300);
    await assert.rejects(
      request(),
      (error) => error instanceof InteractivePoolUnavailableError && error.reason === 'startup_failed',
    );
    await assert.rejects(request(), (error) => {
      assert.ok(error instanceof InteractivePoolUnavailableError);
      assert.equal(error.reason, 'startup_failed');
      assert.match(error.message, /startup failure/);
      return true;
    });
  } finally {
    await pool.close();
  }
});

test('idle warm slots follow global LRU: a newer idle worker evicts the older warm one and retires on its own deadline', async () => {
  const pool = new InteractivePool({
    workerCount: 2,
    route: (id) => (id === 'slot-a' ? 0 : 1),
    idleMs: 60,
    retireMs: 400,
    keepWarmWorkers: 1,
    workerModule: fakeWorkerModule('lru-idle-worker'),
  });
  const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !predicate()) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(predicate(), 'condition reached before timeout');
  };
  try {
    await pool.detail({ sessionId: 'slot-a', file: '/a.jsonl', backend: 'claude-code', snapshot: snapshot() });
    await waitFor(() => pool.statsSnapshot().jobs.cacheEntries === 0 && pool.statsSnapshot().workers === 1);
    assert.equal(pool.statsSnapshot().workerSpawns, 1);

    // B is used later; once B idles, it is the newer warm candidate and A is
    // evicted immediately instead of lingering until A's retire timer.
    await pool.detail({ sessionId: 'slot-b', file: '/b.jsonl', backend: 'claude-code', snapshot: snapshot() });
    assert.equal(pool.statsSnapshot().workers, 2);
    await waitFor(() => pool.statsSnapshot().workers === 1 && pool.statsSnapshot().jobs.cacheEntries === 0);
    assert.equal(pool.statsSnapshot().workerSpawns, 2);

    // B stays hot while inside the warm window; no third spawn.
    const hot = (await pool.detail({
      sessionId: 'slot-b',
      file: '/b.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '1' },
    })) as unknown as { tag: string };
    assert.equal(hot.tag, 'slot-b');
    assert.equal(pool.statsSnapshot().workerSpawns, 2);

    await waitFor(() => pool.statsSnapshot().workers === 0, 2000);
    assert.equal(pool.statsSnapshot().workerSpawns, 2);
  } finally {
    await pool.close();
  }
});

test('idle first stage keeps one warm worker with cleared caches, then retires; prewarm makes requests hot', async () => {
  const pool = new InteractivePool({
    workerCount: 2,
    route: (id) => (id === 'slot-a' ? 0 : 1),
    idleMs: 60,
    retireMs: 260,
    keepWarmWorkers: 1,
    workerModule: fakeWorkerModule('retain-worker'),
  });
  try {
    await pool.detail({ sessionId: 'slot-a', file: '/a.jsonl', backend: 'claude-code', snapshot: snapshot() });
    await pool.detail({ sessionId: 'slot-b', file: '/b.jsonl', backend: 'claude-code', snapshot: snapshot() });
    assert.equal(pool.statsSnapshot().workers, 2);
    assert.ok(pool.statsSnapshot().jobs.cacheEntries > 0);

    const idleDeadline = Date.now() + 1000;
    while (Date.now() < idleDeadline && pool.statsSnapshot().workers > 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const idle = pool.statsSnapshot();
    assert.equal(idle.workers, 1);
    assert.equal(idle.jobs.cacheEntries, 0);
    assert.equal(idle.jobs.cacheBytes, 0);
    const spawnsBeforeHot = idle.workerSpawns;

    const hot = await pool.detail({
      sessionId: 'slot-b',
      file: '/b.jsonl',
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '1' },
    });
    assert.ok(hot);
    assert.equal(pool.statsSnapshot().workerSpawns, spawnsBeforeHot);
    assert.ok(pool.statsSnapshot().workerHotRequests >= 1);

    const retireDeadline = Date.now() + 2000;
    while (Date.now() < retireDeadline && pool.statsSnapshot().workers > 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(pool.statsSnapshot().workers, 0);

    pool.prewarm(1);
    const prewarmDeadline = Date.now() + 2000;
    while (Date.now() < prewarmDeadline && pool.statsSnapshot().workerSpawns <= spawnsBeforeHot) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(pool.statsSnapshot().workers, 1);
    const spawnsAfterPrewarm = pool.statsSnapshot().workerSpawns;
    assert.ok(spawnsAfterPrewarm > spawnsBeforeHot);
    await pool.detail({ sessionId: 'slot-a', file: '/a.jsonl', backend: 'claude-code', snapshot: snapshot() });
    assert.equal(pool.statsSnapshot().workerSpawns, spawnsAfterPrewarm);
  } finally {
    await pool.close();
  }
});

test('repeated export reuses rendered body chunks, refreshes only the header and invalidates on file change', async () => {
  const file = sessionFile('export-repeat', weightedRows(500, 300));
  const pool = new InteractivePool({ workerCount: 1, route: () => 0 });
  async function collect(exportedAt: string): Promise<{ text: string; chunks: number[] }> {
    const parts: Buffer[] = [];
    const sizes: number[] = [];
    await pool.exportStream(
      {
        sessionId: 'export-repeat',
        file,
        backend: 'claude-code',
        options: { ...exportOptions, exportedAt },
      },
      {
        onMeta: async () => ({ gzip: false }),
        onChunk: async (chunk) => {
          parts.push(Buffer.from(chunk));
          sizes.push(chunk.length);
        },
      },
    );
    return { text: Buffer.concat(parts).toString('utf8'), chunks: sizes };
  }
  try {
    const first = await collect('2026-01-02T00:00:00.000Z');
    assert.ok(first.chunks.length >= 2 && first.chunks.length < 80, `coalesced chunks: ${first.chunks.length}`);
    assert.ok(
      first.chunks.every((size) => size <= 300 * 1024),
      `chunk sizes ${first.chunks.join(',')}`,
    );
    assert.match(first.text, /> Exported: Hermit · 2026-01-02/);

    const repeat = await collect('2026-01-03T00:00:00.000Z');
    assert.deepEqual(repeat.chunks, first.chunks);
    assert.match(repeat.text, /> Exported: Hermit · 2026-01-03/);
    const stripExportLine = (text: string): string => text.replace(/^> Exported:.*$/m, '');
    assert.equal(stripExportLine(repeat.text), stripExportLine(first.text));

    fs.appendFileSync(
      file,
      `${JSON.stringify({
        type: 'user',
        uuid: 'added-row',
        parentUuid: 'wa-499',
        timestamp: '2026-01-01T02:00:00.000Z',
        message: { role: 'user', content: 'ADDED_EXPORT_MARKER' },
      })}\n`,
    );
    const changed = await collect('2026-01-03T00:00:00.000Z');
    assert.match(changed.text, /ADDED_EXPORT_MARKER/);
    assert.notEqual(stripExportLine(changed.text), stripExportLine(first.text));
  } finally {
    await pool.close();
  }
});

// --- P1-3: snapshot-aware detail dedupe through the HTTP detail path ---
const dedupeStateDir = path.join(root, 'state');
const dedupeDataDir = path.join(root, 'data');
fs.mkdirSync(dedupeStateDir, { recursive: true });
fs.mkdirSync(dedupeDataDir, { recursive: true });
process.env.HERMIT_STATE_DIR = dedupeStateDir;
process.env.HERMIT_DATA_DIR = dedupeDataDir;
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_TOKEN = 'tail-zyskocgk-dedupe-token';
const { apiRouter } = await import('../http/api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { projectIdFor } = await import('../claude/project-id.js');
const { readTurnDurations } = await import('../state/turn-durations.js');
const { getDetailVersions, transcriptVersionInputs, versionIdentityFor } = await import('./detail-version.js');
const dedupePromptStore = new PromptStore();
const dedupeFiles = new Map<string, string>();
const dedupeSessions = new Map<string, Record<string, unknown>>();

const dedupeRunManager = {
  isWorking: () => false,
  isRunning: () => false,
  sessionActivity: () => null,
  taskSnapshot: () => null,
  runStartedAt: () => null,
  refreshTasks: async () => null,
};

function dedupeSummary(id: string, projectPath: string): Record<string, unknown> {
  return {
    id,
    projectId: projectIdFor(projectPath),
    projectPath,
    backend: 'claude-code',
    title: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: 'claude-sonnet-5-5',
    permissionMode: null,
    costUsd: null,
    size: 200,
  };
}

function dedupeExpectedMetaVersion(id: string, file: string): string {
  return versionIdentityFor(
    transcriptVersionInputs({ file, sessionId: id, parserVersion: 4, turnDurations: readTurnDurations(id) }),
  ).metaVersion;
}

function fakeConsistencyWorker(): URL {
  const file = path.join(root, 'consistency-worker.mjs');
  writeFileSync(
    file,
    `import { parentPort } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', async (m) => {
  if (m.type !== 'run' || m.kind !== 'detail') return;
  try { fs.appendFileSync(m.file + '.runs', 'x'); } catch {}
  let content = '';
  try { content = fs.readFileSync(m.file, 'utf8'); } catch {}
  let marker = '';
  try {
    marker = fs.readFileSync(path.join(path.dirname(m.file), m.sessionId, 'subagents', 'marker.txt'), 'utf8');
  } catch {}
  if (m.sessionId.startsWith('gate-')) {
    const started = m.file + '.started';
    if (!fs.existsSync(started)) {
      try { fs.writeFileSync(started, content + '|' + marker); } catch {}
      while (!fs.existsSync(m.file + '.release')) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }
  if (m.sessionId === 'share-dedupe') {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  const data = {
    summary: { id: m.sessionId, projectPath: '/repo/fake', backend: 'claude-code', title: 't' },
    items: [],
    turns: [{ id: 'turn-1', durationMs: m.turnDurations?.['turn-1'], source: 'native' }],
    branches: [],
    debug: { content, marker, includeSubagents: m.includeSubagents === true },
  };
  parentPort.postMessage({
    type: 'result',
    id: m.id,
    ok: true,
    data,
    stats: {
      ms: 1,
      heapUsedMB: 1,
      rssMB: 2,
      peakHeapUsedMB: 10,
      peakRssMB: 20,
      cache: { transcript: { entries: 1, bytes: 100 }, compact: { entries: 0, bytes: 0, oversized: 0 } },
    },
  });
});
`,
  );
  return pathToFileURL(file);
}

async function waitForDedupeFile(file: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`file not found in time: ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fetchWithDedupeDeadline(url: string, timeoutMs: number): Promise<Response> {
  return Promise.race([
    fetch(url),
    new Promise<Response>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`request did not finish within ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

async function startDedupeApp(detailPool: InteractivePool): Promise<{ base: string; close: () => Promise<void> }> {
  const dedupeDeps = {
    runManager: dedupeRunManager,
    transcript: {
      listSessions: () => [...dedupeSessions.values()],
      listedSummary: (id: string) => dedupeSessions.get(id) ?? null,
      getSession: () => {
        throw new Error('main-thread parse must not run on the worker detail path');
      },
      hasSession: (id: string) => dedupeFiles.has(id) || dedupeSessions.has(id),
      transcriptFile: (id: string) => dedupeFiles.get(id) ?? null,
      sessionsForProject: () => [],
      projectIdFor,
      projectPathFromId: () => null,
      listProjects: () => [],
      knownProjectPaths: () => new Set(),
    },
    prompts: dedupePromptStore,
    broadcast: () => {},
    notifySessionsChanged: () => {},
    runtime: {},
    rotateAccessToken: async () => ({ token: '' }),
    revokeDevice: () => null,
    refreshPublicMode: async () => {},
    interactivePool: detailPool,
  };
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter(dedupeDeps as unknown as Parameters<typeof apiRouter>[0]));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return {
    base,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('P1-3: concurrent detail dedupe includes file and subagent identity; changed snapshots run separately and only new versions register', async () => {
  const detailPool = new InteractivePool({
    workerCount: 2,
    route: () => 0,
    workerModule: fakeConsistencyWorker(),
  });
  const projectPath = '/repo/concurrency';
  function makeSession(id: string, fileContent: string, marker: string): string {
    const file = path.join(root, 'files', `${id}.jsonl`);
    fs.mkdirSync(path.join(root, 'files'), { recursive: true });
    fs.writeFileSync(file, fileContent);
    const subDir = path.join(root, 'files', id, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'marker.txt'), marker);
    dedupeFiles.set(id, file);
    dedupeSessions.set(id, dedupeSummary(id, projectPath));
    return file;
  }
  const app = await startDedupeApp(detailPool);
  try {
    const shareFile = makeSession('share-dedupe', 'share', 'share-sub');
    const [shareA, shareB] = await Promise.all([
      fetch(`${app.base}/sessions/share-dedupe?limit=10`),
      fetch(`${app.base}/sessions/share-dedupe?limit=10`),
    ]);
    assert.equal(shareA.status, 200);
    assert.equal(shareB.status, 200);
    const shareABody = (await shareA.json()) as { debug?: { content?: string } };
    const shareBBody = (await shareB.json()) as { debug?: { content?: string } };
    assert.equal(shareABody.debug?.content, 'share');
    assert.equal(shareBBody.debug?.content, 'share');
    assert.equal(
      fs.existsSync(`${shareFile}.runs`) ? fs.readFileSync(`${shareFile}.runs`, 'utf8').length : 0,
      1,
      'identical concurrent detail requests share a single worker job',
    );

    const fileScenario = makeSession('gate-file', 'old-file', 'old-sub');
    const fileA = fetch(`${app.base}/sessions/gate-file?limit=10`);
    await waitForDedupeFile(`${fileScenario}.started`);
    fs.writeFileSync(fileScenario, 'new-file-content');
    const fileB = await fetchWithDedupeDeadline(`${app.base}/sessions/gate-file?limit=10`, 1500);
    assert.equal(fileB.status, 200, 'B must not attach to A’s paused old-file job');
    const fileBBody = (await fileB.json()) as { debug?: { content?: string }; metaVersion?: string };
    assert.equal(fileBBody.debug?.content, 'new-file-content');
    fs.writeFileSync(`${fileScenario}.release`, '1');
    const fileARes = await fileA;
    assert.equal(fileARes.status, 200);
    const fileABody = (await fileARes.json()) as { debug?: { content?: string }; metaVersion?: string };
    assert.equal(fileABody.debug?.content, 'new-file-content', 'A retries after the file identity changed');
    const expectedFileMeta = dedupeExpectedMetaVersion('gate-file', fileScenario);
    assert.equal(fileABody.metaVersion, expectedFileMeta);
    assert.equal(fileBBody.metaVersion, expectedFileMeta);
    assert.equal(getDetailVersions().currentFor('gate-file')?.metaVersion, expectedFileMeta);

    const subScenario = makeSession('gate-sub', 'stable-file', 'old-sub');
    const subA = fetch(`${app.base}/sessions/gate-sub?limit=10`);
    await waitForDedupeFile(`${subScenario}.started`);
    fs.writeFileSync(path.join(root, 'files', 'gate-sub', 'subagents', 'marker.txt'), 'new-sub-longer');
    const subB = await fetchWithDedupeDeadline(`${app.base}/sessions/gate-sub?limit=10`, 1500);
    assert.equal(subB.status, 200, 'B must not attach to A’s paused old-subagent job');
    const subBBody = (await subB.json()) as { debug?: { marker?: string }; metaVersion?: string };
    assert.equal(subBBody.debug?.marker, 'new-sub-longer');
    fs.writeFileSync(`${subScenario}.release`, '1');
    const subARes = await subA;
    assert.equal(subARes.status, 200);
    const subABody = (await subARes.json()) as { debug?: { marker?: string }; metaVersion?: string };
    assert.equal(subABody.debug?.marker, 'new-sub-longer', 'A retries after the subagent digest changed');
    const expectedSubMeta = dedupeExpectedMetaVersion('gate-sub', subScenario);
    assert.equal(subABody.metaVersion, expectedSubMeta);
    assert.equal(subBBody.metaVersion, expectedSubMeta);
    assert.equal(getDetailVersions().currentFor('gate-sub')?.metaVersion, expectedSubMeta);
  } finally {
    fs.writeFileSync(path.join(root, 'files', 'gate-file.jsonl.release'), '1');
    fs.writeFileSync(path.join(root, 'files', 'gate-sub.jsonl.release'), '1');
    await app.close();
    await detailPool.close();
  }
});
