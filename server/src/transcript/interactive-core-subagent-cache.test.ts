import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-interactive-subagent-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-worker');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const {
  handleInteractiveMessage,
  clearWorkerCaches,
  __exportCacheStatsForTests,
  __captureExportChunkForTests,
  __exportCaptureSnapshotForTests,
  __setDetailBuildHookForTests,
} = await import('./interactive-core.js');
const { detailEtagFor } = await import('./detail-etag.js');
const { readGoalIncremental, __goalCacheStats } = await import('../claude/parser.js');
const { __setSubagentReadHookForTests } = await import('../claude/subagents.js');
await import('../claude/backend.js');

test.after(() => {
  __setSubagentReadHookForTests(null);
  __setDetailBuildHookForTests(null);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const SESSION = 'worker-session';
const CWD = '/private/tmp/hermit-worker';
const parentFile = path.join(projectDir, `${SESSION}.jsonl`);
const subagentDir = path.join(projectDir, SESSION, 'subagents');
const agentFile = path.join(subagentDir, 'agent-explore.jsonl');
fs.mkdirSync(subagentDir, { recursive: true });

function row(timestamp: string, value: Record<string, unknown>): string {
  return `${JSON.stringify({
    sessionId: SESSION,
    cwd: CWD,
    isSidechain: false,
    isMeta: false,
    timestamp,
    uuid: `u-${timestamp}`,
    ...value,
  })}\n`;
}

function writeParent(extra = ''): void {
  fs.writeFileSync(
    parentFile,
    row('2026-01-02T00:00:00.000Z', {
      type: 'user',
      message: { role: 'user', content: 'start' },
    }) +
      row('2026-01-02T00:00:01.000Z', {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu-agent-1',
              name: 'Agent',
              input: { description: 'explore', prompt: 'look', subagent_type: 'Explore' },
            },
          ],
        },
      }) +
      row('2026-01-02T00:00:02.000Z', {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu-agent-1', content: [{ type: 'text', text: 'done' }] }],
        },
      }) +
      extra,
  );
}

function writeSubagent(answerText: string, extra = ''): void {
  fs.writeFileSync(
    agentFile,
    row('2026-01-02T00:00:03.000Z', {
      isSidechain: true,
      type: 'user',
      message: { role: 'user', content: 'look' },
    }) +
      row('2026-01-02T00:00:04.000Z', {
        isSidechain: true,
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: answerText }] },
      }) +
      extra,
  );
}

fs.writeFileSync(
  path.join(subagentDir, 'agent-explore.meta.json'),
  JSON.stringify({ agentType: 'Explore', description: 'explore', toolUseId: 'toolu-agent-1' }),
);
writeParent();
writeSubagent('first answer');

function collect(): { post: (message: unknown) => void; result: () => any; chunks: any[] } {
  const messages: any[] = [];
  return {
    post: (message: unknown) => messages.push(message),
    result: () => messages.find((message) => message.type === 'result'),
    chunks: messages,
  };
}

function countReads(): { parentScan: number; aggregate: number; reset: () => void } {
  const counts = {
    parentScan: 0,
    aggregate: 0,
    reset: () => {
      counts.parentScan = 0;
      counts.aggregate = 0;
    },
  };
  __setSubagentReadHookForTests((file) => {
    if (file === parentFile) counts.parentScan += 1;
    if (file === agentFile) counts.aggregate += 1;
  });
  return counts;
}

async function request(message: Record<string, unknown>): Promise<any> {
  const out = collect();
  await handleInteractiveMessage(
    { type: 'run', id: message.id as number, sessionId: SESSION, file: parentFile, ...message } as any,
    out.post,
  );
  const result = out.result();
  assert.equal(result?.ok, true, `request failed: ${JSON.stringify(result)}`);
  return result.data;
}

test('worker /subagents reuses parent and aggregate caches across resolver swaps, and invalidates on writes', async () => {
  const reads = countReads();

  const first = await request({ id: 1, kind: 'subagents' });
  assert.equal(first.length, 1);
  assert.equal(first[0].agentId, 'explore');
  assert.equal(first[0].messageCount, 2);
  assert.deepEqual({ parentScan: reads.parentScan, aggregate: reads.aggregate }, { parentScan: 1, aggregate: 1 });

  // The worker swaps the parent-file resolver around every request; that must not
  // throw away the caches when the resolved files still have the same snapshot.
  reads.reset();
  const second = await request({ id: 2, kind: 'subagents' });
  assert.equal(second[0].messageCount, 2);
  assert.deepEqual({ parentScan: reads.parentScan, aggregate: reads.aggregate }, { parentScan: 0, aggregate: 0 });

  // A detail read with subagent enrichment shares the same caches and leaves them intact.
  await request({ id: 3, kind: 'detail', includeSubagents: true, query: {} });
  reads.reset();
  const afterDetail = await request({ id: 4, kind: 'subagents' });
  assert.equal(afterDetail[0].messageCount, 2);
  assert.deepEqual({ parentScan: reads.parentScan, aggregate: reads.aggregate }, { parentScan: 0, aggregate: 0 });

  // A new child transcript row invalidates only the aggregate, not the parent scan.
  reads.reset();
  writeSubagent(
    'second answer',
    row('2026-01-02T00:00:05.000Z', {
      isSidechain: true,
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'third answer' }] },
    }),
  );
  const grown = await request({ id: 5, kind: 'subagents' });
  assert.equal(grown[0].messageCount, 3);
  assert.deepEqual({ parentScan: reads.parentScan, aggregate: reads.aggregate }, { parentScan: 0, aggregate: 1 });

  // A parent write rescans the parent evidence but keeps the child aggregate.
  reads.reset();
  writeParent(
    row('2026-01-02T00:00:06.000Z', {
      type: 'user',
      message: { role: 'user', content: 'next' },
    }),
  );
  const parentChanged = await request({ id: 6, kind: 'subagents' });
  assert.equal(parentChanged[0].messageCount, 3);
  assert.deepEqual({ parentScan: reads.parentScan, aggregate: reads.aggregate }, { parentScan: 1, aggregate: 0 });

  // And the cache still hits after that write.
  reads.reset();
  await request({ id: 7, kind: 'subagents' });
  assert.deepEqual({ parentScan: reads.parentScan, aggregate: reads.aggregate }, { parentScan: 0, aggregate: 0 });

  __setSubagentReadHookForTests(null);
});

test('clear_caches releases goal views while preserving generation for unchanged files', () => {
  const first = readGoalIncremental(SESSION, parentFile);
  assert.ok(first);
  const builds = __goalCacheStats.fullBuilds;
  clearWorkerCaches();
  assert.equal(__goalCacheStats.fullBuilds, builds);
  const second = readGoalIncremental(SESSION, parentFile);
  assert.ok(second);
  assert.equal(__goalCacheStats.fullBuilds, builds + 1, 'goal cache must be dropped by clear_caches');
  assert.equal(second.generation, first.generation);
});

function dynamicSnapshot(): any {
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

let nextDetailJobId = 500;

async function runDetailStream(message: Record<string, unknown>): Promise<{
  meta: { etag: string };
  text: string;
  result: any;
}> {
  const id = nextDetailJobId++;
  const chunks: Buffer[] = [];
  let meta: { etag: string } | null = null;
  let result: any = null;
  await new Promise<void>((resolve, reject) => {
    let finished = false;
    const post = (reply: any): void => {
      if (reply.type === 'stream_meta') {
        meta = reply;
        queueMicrotask(() => {
          void handleInteractiveMessage({ type: 'stream_begin', id, gzip: false }, post).catch(reject);
        });
      } else if (reply.type === 'stream_chunk') {
        chunks.push(Buffer.from(reply.data));
        queueMicrotask(() => {
          void handleInteractiveMessage({ type: 'stream_ack', id }, post).catch(reject);
        });
      } else if (reply.type === 'result') {
        result = reply;
        if (finished) return;
        finished = true;
        resolve();
      }
    };
    void handleInteractiveMessage({ type: 'run', id, kind: 'detailStream', query: {}, ...message } as any, post).catch(
      reject,
    );
  });
  assert.ok(meta, 'detail stream must send stream_meta before result');
  return { meta: meta!, text: Buffer.concat(chunks).toString('utf8'), result };
}

test('detail ETag is bound to the snapshot the body was built from across main-file races', async () => {
  const sessionId = 'detail-etag-race-main';
  const file = path.join(projectDir, `${sessionId}.jsonl`);
  const line = (uuid: string, text: string) =>
    `${JSON.stringify({
      sessionId,
      cwd: CWD,
      type: 'user',
      uuid,
      timestamp: '2026-01-02T00:00:00.000Z',
      message: { role: 'user', content: text },
    })}\n`;
  fs.writeFileSync(file, line('u1', 'body before race'));
  const snapshot = dynamicSnapshot();
  const input = { sessionId, file, backend: 'claude-code', snapshot, query: {}, includeSubagents: false };
  const initialEtag = detailEtagFor(input);
  let attempts = 0;
  let injected = false;
  __setDetailBuildHookForTests((message, attempt) => {
    if (message.sessionId !== sessionId) return;
    attempts += 1;
    if (attempt === 0 && !injected) {
      injected = true;
      fs.appendFileSync(file, line('u2', 'RACE_MAIN_MARKER'));
    }
  });
  try {
    const raced = await runDetailStream(input);
    assert.equal(attempts, 2, 'the worker must rebuild after the main transcript moved');
    assert.match(raced.text, /RACE_MAIN_MARKER/, 'the returned body must include the retried snapshot');
    assert.notEqual(raced.meta.etag, initialEtag);
    assert.equal(raced.meta.etag, detailEtagFor(input), 'the returned ETag must match the live snapshot');

    // A later request with that ETag revalidates against the unchanged file.
    assert.equal(detailEtagFor(input), raced.meta.etag);

    // A further append produces a new body and ETag instead of a stale hit.
    fs.appendFileSync(file, line('u3', 'LATER_MAIN_MARKER'));
    const later = await runDetailStream(input);
    assert.equal(attempts, 3);
    assert.match(later.text, /LATER_MAIN_MARKER/);
    assert.notEqual(later.meta.etag, raced.meta.etag);
    assert.equal(later.meta.etag, detailEtagFor(input));
  } finally {
    __setDetailBuildHookForTests(null);
  }
});

test('detail snapshot retries are bounded and fail with transcript_changed', async () => {
  const sessionId = 'detail-etag-race-bounded';
  const file = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'start' } })}\n`,
  );
  let attempts = 0;
  __setDetailBuildHookForTests((message) => {
    if (message.sessionId !== sessionId) return;
    attempts += 1;
    fs.appendFileSync(
      file,
      `${JSON.stringify({ type: 'user', uuid: `u-${attempts + 1}`, message: { role: 'user', content: `churn ${attempts}` } })}\n`,
    );
  });
  const messages: any[] = [];
  try {
    await handleInteractiveMessage(
      {
        type: 'run',
        id: 777,
        kind: 'detailStream',
        sessionId,
        file,
        backend: 'claude-code',
        query: {},
        snapshot: dynamicSnapshot(),
        includeSubagents: false,
      } as any,
      (message: unknown) => messages.push(message),
    );
    const result = messages.find((message) => message.type === 'result');
    assert.equal(result?.ok, false);
    assert.equal(result?.code, 'transcript_changed');
    assert.equal(attempts, 3, 'snapshot retries must be capped');
    assert.equal(
      messages.some((message) => message.type === 'stream_meta'),
      false,
    );
  } finally {
    __setDetailBuildHookForTests(null);
  }
});

test('detail ETag is bound to the snapshot the body was built from across subagent races', async () => {
  const sessionId = 'detail-etag-race-subagent';
  const file = path.join(projectDir, `${sessionId}.jsonl`);
  const subDir = path.join(projectDir, sessionId, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const stamp = (seconds: number) => `2026-01-02T00:00:${String(seconds).padStart(2, '0')}.000Z`;
  const parentRow = (value: Record<string, unknown>) =>
    `${JSON.stringify({
      sessionId,
      cwd: CWD,
      isSidechain: false,
      isMeta: false,
      ...value,
    })}\n`;
  const childRow = (filePath: string, removed: number, added: number, second: number) =>
    `${JSON.stringify({
      sessionId,
      cwd: CWD,
      isSidechain: true,
      isMeta: false,
      type: 'user',
      uuid: `child-${second}`,
      parentUuid: null,
      timestamp: stamp(second),
      toolUseResult: {
        filePath,
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: removed,
            newStart: 1,
            newLines: added,
            lines: [...Array.from({ length: removed }, () => '-old'), ...Array.from({ length: added }, () => '+new')],
          },
        ],
      },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child-tool', content: 'ok' }] },
    })}\n`;
  fs.writeFileSync(
    file,
    parentRow({
      type: 'user',
      uuid: 'u1',
      timestamp: stamp(0),
      message: { role: 'user', content: 'delegate work' },
    }) +
      parentRow({
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: stamp(1),
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu-race',
              name: 'Task',
              input: { description: 'edit', prompt: 'work', subagent_type: 'general-purpose' },
            },
          ],
        },
      }) +
      parentRow({
        type: 'user',
        uuid: 'u2',
        parentUuid: 'a1',
        timestamp: stamp(2),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-race', content: 'done' }] },
      }),
  );
  const agentFile = path.join(subDir, 'agent-race.jsonl');
  fs.writeFileSync(
    path.join(subDir, 'agent-race.meta.json'),
    JSON.stringify({ agentType: 'general-purpose', description: 'edit', toolUseId: 'tu-race', finished: true }),
  );
  fs.writeFileSync(agentFile, childRow(`${CWD}/one.ts`, 1, 1, 3));
  const snapshot = dynamicSnapshot();
  const input = {
    sessionId,
    file,
    backend: 'claude-code',
    snapshot,
    query: {},
    includeSubagents: true,
  };
  let attempts = 0;
  let injected = false;
  __setDetailBuildHookForTests((message, attempt) => {
    if (message.sessionId !== sessionId) return;
    attempts += 1;
    if (attempt === 0 && !injected) {
      injected = true;
      fs.appendFileSync(agentFile, childRow(`${CWD}/two.ts`, 0, 2, 4));
    }
  });
  try {
    const raced = await runDetailStream(input);
    assert.equal(attempts, 2, 'the worker must rebuild after the subagent directory moved');
    const body = JSON.parse(raced.text) as {
      turns?: { changes?: { subagents?: { additions: number; files: unknown[] }[] } }[];
    };
    const subagent = body.turns?.[0]?.changes?.subagents?.[0];
    assert.ok(subagent, 'subagent-derived turn changes must be present');
    assert.equal(subagent!.additions, 3, 'the returned body must reflect the retried child transcript');
    assert.equal(subagent!.files.length, 2);
    assert.equal(raced.meta.etag, detailEtagFor(input));

    assert.equal(detailEtagFor(input), raced.meta.etag);
    fs.appendFileSync(agentFile, childRow(`${CWD}/three.ts`, 0, 4, 5));
    const later = await runDetailStream(input);
    assert.equal(attempts, 3);
    const laterSub = (JSON.parse(later.text) as typeof body).turns?.[0]?.changes?.subagents?.[0];
    assert.equal(laterSub?.additions, 7);
    assert.notEqual(later.meta.etag, raced.meta.etag);
    assert.equal(later.meta.etag, detailEtagFor(input));
  } finally {
    __setDetailBuildHookForTests(null);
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
};
let nextExportJobId = 100;

async function runExport(file: string, exportedAt: string): Promise<{ bytes: number; text: string }> {
  const id = nextExportJobId++;
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    let finished = false;
    const post = (message: any): void => {
      if (message.type === 'stream_meta') {
        queueMicrotask(() => {
          void handleInteractiveMessage({ type: 'stream_begin', id, gzip: false }, post).catch(reject);
        });
      } else if (message.type === 'stream_chunk') {
        chunks.push(Buffer.from(message.data));
        queueMicrotask(() => {
          void handleInteractiveMessage({ type: 'stream_ack', id }, post).catch(reject);
        });
      } else if (message.type === 'result') {
        if (finished) return;
        finished = true;
        if (message.ok) resolve();
        else reject(new Error(message.error));
      }
    };
    void handleInteractiveMessage(
      {
        type: 'run',
        id,
        kind: 'exportStream',
        sessionId: SESSION,
        file,
        backend: 'claude-code',
        export: { ...exportOptions, exportedAt },
      } as any,
      post,
    ).catch(reject);
  });
  const buffer = Buffer.concat(chunks);
  return { bytes: buffer.length, text: buffer.toString('utf8') };
}

test('export cache captures buffer chunks and evicts old entries ahead of a new capture within budget', async () => {
  const previous = process.env.HERMIT_EXPORT_CACHE_BYTES;
  const exportFile = path.join(projectDir, 'export-cache-session.jsonl');
  let content = '';
  let parent: string | null = null;
  for (let index = 0; index < 15; index += 1) {
    const userId = `cache-u-${index}`;
    const assistantId = `cache-a-${index}`;
    const stamp = `2026-01-02T00:${String(index).padStart(2, '0')}:00.000Z`;
    content += `${JSON.stringify({
      sessionId: SESSION,
      cwd: CWD,
      type: 'user',
      uuid: userId,
      parentUuid: parent,
      timestamp: stamp,
      message: { role: 'user', content: `export row ${index} ${'x'.repeat(400)}` },
    })}\n`;
    content += `${JSON.stringify({
      sessionId: SESSION,
      cwd: CWD,
      type: 'assistant',
      uuid: assistantId,
      parentUuid: userId,
      timestamp: stamp,
      message: { role: 'assistant', content: [{ type: 'text', text: `answer ${index} ${'y'.repeat(400)}` }] },
    })}\n`;
    parent = assistantId;
  }
  fs.writeFileSync(exportFile, content);
  try {
    process.env.HERMIT_EXPORT_CACHE_BYTES = '48';
    clearWorkerCaches();
    const capture = { chunks: [], bytes: 0, active: true };
    __captureExportChunkForTests(capture, Buffer.alloc(32, 1));
    assert.deepEqual(__exportCaptureSnapshotForTests(capture), { chunks: 1, bytes: 32, active: true });
    __captureExportChunkForTests(capture, Buffer.alloc(20, 2));
    assert.deepEqual(__exportCaptureSnapshotForTests(capture), { chunks: 0, bytes: 0, active: false });

    process.env.HERMIT_EXPORT_CACHE_BYTES = '10485760';
    clearWorkerCaches();
    await runExport(exportFile, '2026-01-02T00:00:00.000Z');
    const measured = __exportCacheStatsForTests();
    assert.equal(measured.entries, 1);
    assert.ok(measured.bytes > 1000);
    const limit = measured.bytes + 512;
    process.env.HERMIT_EXPORT_CACHE_BYTES = String(limit);
    clearWorkerCaches();
    await runExport(exportFile, '2026-01-02T00:00:00.000Z');
    const cached = __exportCacheStatsForTests();
    assert.equal(cached.entries, 1);
    assert.ok(cached.bytes > 0 && cached.bytes <= limit);

    fs.appendFileSync(
      exportFile,
      `${JSON.stringify({
        sessionId: SESSION,
        cwd: CWD,
        type: 'user',
        uuid: 'cache-u-extra',
        parentUuid: parent,
        timestamp: '2026-01-02T00:00:20.000Z',
        message: { role: 'user', content: 'EXPORT_CACHE_NEW_KEY_MARKER' },
      })}\n`,
    );
    const second = await runExport(exportFile, '2026-01-02T00:00:00.000Z');
    assert.match(second.text, /EXPORT_CACHE_NEW_KEY_MARKER/);
    const after = __exportCacheStatsForTests();
    assert.equal(after.entries, 1);
    assert.ok(after.bytes > 0 && after.bytes <= limit);
    assert.ok(after.peakBytes <= limit, `resident peak ${after.peakBytes} exceeds limit ${limit}`);

    clearWorkerCaches();
    assert.deepEqual(__exportCacheStatsForTests(), {
      entries: 0,
      bytes: 0,
      activeCaptures: 0,
      activeBytes: 0,
      peakBytes: 0,
    });
  } finally {
    if (previous === undefined) delete process.env.HERMIT_EXPORT_CACHE_BYTES;
    else process.env.HERMIT_EXPORT_CACHE_BYTES = previous;
  }
});

async function runConcurrentExports(files: string[]): Promise<string[]> {
  type Job = {
    id: number;
    file: string;
    chunks: Buffer[];
    received: number;
    pendingAcks: number[];
    finished: boolean;
    post: ((message: any) => void) | null;
    resolve: () => void;
    reject: (error: unknown) => void;
    done: Promise<void>;
  };
  let release: () => void = () => {};
  const allStarted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const releaseAcks = (): void => {
    if (!jobs.every((job) => job.received > 0 || job.finished)) return;
    for (const job of jobs) {
      while (job.pendingAcks.length > 0) {
        const id = job.pendingAcks.shift()!;
        queueMicrotask(() => {
          void handleInteractiveMessage({ type: 'stream_ack', id }, job.post!).catch(job.reject);
        });
      }
    }
  };
  const jobs: Job[] = files.map((file) => {
    const job = {
      id: nextExportJobId++,
      file,
      chunks: [],
      received: 0,
      pendingAcks: [],
      finished: false,
      post: null,
      resolve: () => {},
      reject: () => {},
    } as unknown as Job;
    job.done = new Promise<void>((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
    });
    return job;
  });
  for (const job of jobs) {
    job.post = (message: any): void => {
      if (message.type === 'stream_meta') {
        queueMicrotask(() => {
          void handleInteractiveMessage({ type: 'stream_begin', id: job.id, gzip: false }, job.post!).catch(job.reject);
          releaseAcksMaybeStart();
        });
      } else if (message.type === 'stream_chunk') {
        job.chunks.push(Buffer.from(message.data));
        job.received += 1;
        job.pendingAcks.push(job.id);
        releaseAcks();
      } else if (message.type === 'result') {
        if (job.finished) return;
        job.finished = true;
        if (message.ok) job.resolve();
        else job.reject(new Error(message.error));
      }
    };
  }
  let started = 0;
  const releaseAcksMaybeStart = (): void => {
    started += 1;
    if (started === jobs.length) release();
  };
  for (const job of jobs) {
    void handleInteractiveMessage(
      {
        type: 'run',
        id: job.id,
        kind: 'exportStream',
        sessionId: SESSION,
        file: job.file,
        backend: 'claude-code',
        export: { ...exportOptions, exportedAt: '2026-01-02T00:00:00.000Z' },
      } as any,
      job.post!,
    ).catch(job.reject);
  }
  await allStarted;
  await Promise.all(jobs.map((job) => job.done));
  return jobs.map((job) => Buffer.concat(job.chunks).toString('utf8'));
}

test('concurrent exports keep cache plus all in-flight captures within budget and report the true peak', async () => {
  const previous = process.env.HERMIT_EXPORT_CACHE_BYTES;
  const makeExport = (name: string): string => {
    const file = path.join(projectDir, name);
    let content = '';
    let parent: string | null = null;
    for (let index = 0; index < 400; index += 1) {
      const userId = `concurrent-u-${index}`;
      const assistantId = `concurrent-a-${index}`;
      const row = {
        sessionId: SESSION,
        cwd: CWD,
        type: 'user',
        uuid: userId,
        parentUuid: parent,
        timestamp: `2026-01-03T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`,
        message: { role: 'user', content: `question ${index} ${'q'.repeat(300)}` },
      };
      content += `${JSON.stringify(row)}\n`;
      const answer = {
        sessionId: SESSION,
        cwd: CWD,
        type: 'assistant',
        uuid: assistantId,
        parentUuid: userId,
        timestamp: row.timestamp,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `answer ${index} ${'a'.repeat(3000)}` }],
        },
      };
      content += `${JSON.stringify(answer)}\n`;
      parent = assistantId;
    }
    fs.writeFileSync(file, content);
    return file;
  };
  const fileA = makeExport('concurrent-export-a.jsonl');
  const fileB = makeExport('concurrent-export-b.jsonl');
  try {
    process.env.HERMIT_EXPORT_CACHE_BYTES = '10485760';
    clearWorkerCaches();
    await runExport(fileA, '2026-01-02T00:00:00.000Z');
    const bodyBytes = __exportCacheStatsForTests().bytes;
    assert.ok(bodyBytes > 512 * 1024, `expected a multi-chunk body, got ${bodyBytes}`);
    const limit = Math.floor(bodyBytes * 1.4);
    process.env.HERMIT_EXPORT_CACHE_BYTES = String(limit);
    clearWorkerCaches();
    const texts = await runConcurrentExports([fileA, fileB]);
    assert.equal(texts.length, 2);
    assert.ok(texts[0]!.length > 1000 && texts[1]!.length > 1000);
    const stats = __exportCacheStatsForTests();
    assert.equal(stats.activeCaptures, 0);
    assert.equal(stats.activeBytes, 0);
    assert.ok(stats.bytes <= limit, `cache ${stats.bytes} exceeds limit ${limit}`);
    assert.ok(stats.peakBytes <= limit, `resident peak ${stats.peakBytes} exceeds limit ${limit}`);
    assert.ok(
      stats.peakBytes > bodyBytes,
      `peak ${stats.peakBytes} must include concurrent in-flight capture bytes beyond one cached body ${bodyBytes}`,
    );
    assert.ok(stats.entries >= 1 && stats.entries <= 2);
  } finally {
    clearWorkerCaches();
    if (previous === undefined) delete process.env.HERMIT_EXPORT_CACHE_BYTES;
    else process.env.HERMIT_EXPORT_CACHE_BYTES = previous;
  }
});

test('canceling an export releases its in-flight capture without committing cache bytes', async () => {
  const previous = process.env.HERMIT_EXPORT_CACHE_BYTES;
  const file = path.join(projectDir, 'cancel-export-capture.jsonl');
  let content = '';
  let parent: string | null = null;
  for (let index = 0; index < 200; index += 1) {
    const userId = `cancel-u-${index}`;
    const assistantId = `cancel-a-${index}`;
    const timestamp = `2026-01-04T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`;
    content += `${JSON.stringify({
      sessionId: SESSION,
      cwd: CWD,
      type: 'user',
      uuid: userId,
      parentUuid: parent,
      timestamp,
      message: { role: 'user', content: `cancel question ${index} ${'q'.repeat(200)}` },
    })}\n`;
    content += `${JSON.stringify({
      sessionId: SESSION,
      cwd: CWD,
      type: 'assistant',
      uuid: assistantId,
      parentUuid: userId,
      timestamp,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `cancel answer ${index} ${'a'.repeat(3000)}` }],
      },
    })}\n`;
    parent = assistantId;
  }
  fs.writeFileSync(file, content);
  try {
    process.env.HERMIT_EXPORT_CACHE_BYTES = '10485760';
    clearWorkerCaches();
    const id = nextExportJobId++;
    let sawActiveCapture = false;
    await new Promise<void>((resolve, reject) => {
      const post = (message: any): void => {
        if (message.type === 'stream_meta') {
          queueMicrotask(() => {
            void handleInteractiveMessage({ type: 'stream_begin', id, gzip: false }, post).catch(reject);
          });
        } else if (message.type === 'stream_chunk') {
          if (!sawActiveCapture) {
            const active = __exportCacheStatsForTests();
            if (active.activeCaptures === 1 && active.activeBytes > 0 && active.peakBytes > 0) {
              sawActiveCapture = true;
              void handleInteractiveMessage({ type: 'cancel', id }, post).catch(reject);
            }
          }
          queueMicrotask(() => {
            void handleInteractiveMessage({ type: 'stream_ack', id }, post).catch(reject);
          });
        } else if (message.type === 'result') {
          if (message.ok === false && message.code === 'canceled') resolve();
          else reject(new Error(`unexpected export result ${JSON.stringify(message)}`));
        }
      };
      void handleInteractiveMessage(
        {
          type: 'run',
          id,
          kind: 'exportStream',
          sessionId: SESSION,
          file,
          backend: 'claude-code',
          export: { ...exportOptions, exportedAt: '2026-01-02T00:00:00.000Z' },
        } as any,
        post,
      ).catch(reject);
    });
    assert.equal(sawActiveCapture, true, 'capture must be active while chunks stream');
    const stats = __exportCacheStatsForTests();
    assert.equal(stats.entries, 0);
    assert.equal(stats.bytes, 0);
    assert.equal(stats.activeCaptures, 0);
    assert.equal(stats.activeBytes, 0);
    assert.ok(stats.peakBytes > 0, 'peak must retain the in-flight capture bytes');
  } finally {
    clearWorkerCaches();
    if (previous === undefined) delete process.env.HERMIT_EXPORT_CACHE_BYTES;
    else process.env.HERMIT_EXPORT_CACHE_BYTES = previous;
  }
});
