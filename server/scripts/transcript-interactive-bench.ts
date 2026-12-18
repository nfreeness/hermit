/**
 * Reproducible benchmark for the S3 interactive transcript path:
 *
 *   pnpm -C server exec tsx scripts/transcript-interactive-bench.ts --tier smoke
 *
 * Covers the forced same-worker large-transcript concurrency latency,
 * compact-cache eviction/rebuild, legacy full-GET streaming memory, paged
 * around latency and read-model search latency. Generated fixtures are
 * deterministic and isolated under a temp directory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TranscriptDynamicSnapshot } from '../src/transcript/detail-merge.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-interactive-bench-'));
const stateDir = path.join(root, 'state');
const claudeDir = path.join(root, 'claude');
const dataDir = path.join(root, 'data');
const configFile = path.join(root, 'config.json');
const projectDir = path.join(root, 'project');
for (const dir of [stateDir, dataDir, projectDir, path.join(claudeDir, 'projects')])
  fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectDir, name: 'bench', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.HERMIT_INTERACTIVE_WORKERS = '1';

const { InteractivePool } = await import('../src/transcript/interactive-pool.js');

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const tier = arg('tier') === 'full' ? 'full' : 'smoke';
const outFile = arg('out');

function mb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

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
    recordedBackend: 'claude-code',
    backgroundOwned: false,
  };
}

/** Deterministic alternating user/assistant transcript with fixed row text. */
function writeTranscript(
  file: string,
  turns: number,
  textChars: number,
  seed = 1,
  cwd = `/tmp/hermit-interactive-bench-${seed}`,
): number {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const filler = 'x'.repeat(textChars);
  const chunks: string[] = [];
  let written = 0;
  let parent: string | null = null;
  for (let turn = 0; turn < turns; turn += 1) {
    const timestamp = new Date(Date.parse('2026-01-01T00:00:00.000Z') + turn * 2_000).toISOString();
    const userUuid = `u-${seed}-${turn}`;
    const assistantUuid = `a-${seed}-${turn}`;
    const userLine = JSON.stringify({
      type: 'user',
      sessionId: `bench-${seed}`,
      cwd,
      uuid: userUuid,
      ...(parent ? { parentUuid: parent } : {}),
      timestamp,
      message: { role: 'user', content: `benchmark ${seed} turn ${turn} ${filler}` },
    });
    const assistantLine = JSON.stringify({
      type: 'assistant',
      sessionId: `bench-${seed}`,
      cwd,
      uuid: assistantUuid,
      parentUuid: userUuid,
      timestamp,
      message: { role: 'assistant', content: [{ type: 'text', text: `answer ${seed} turn ${turn} ${filler}` }] },
    });
    chunks.push(`${userLine}\n`, `${assistantLine}\n`);
    written += Buffer.byteLength(userLine) + Buffer.byteLength(assistantLine) + 2;
    parent = assistantUuid;
    if (chunks.length >= 256) {
      fs.appendFileSync(file, chunks.join(''));
      chunks.length = 0;
    }
  }
  if (chunks.length > 0) fs.appendFileSync(file, chunks.join(''));
  return written;
}

function timed<T>(value: Promise<T>): Promise<{ ms: number; value: T }> {
  const started = performance.now();
  return value.then((resolved) => ({ ms: Math.round((performance.now() - started) * 10) / 10, value: resolved }));
}

const result: Record<string, unknown> = { tier, root };

try {
  /* 1) Forced same-worker concurrency: a large parse and a small detail share one worker. */
  const fixtureDir = path.join(root, 'fixtures');
  const bigTurns = tier === 'full' ? 9000 : 3000;
  const bigFile = path.join(fixtureDir, 'bench-big.jsonl');
  const bigBytes = writeTranscript(bigFile, bigTurns, 1800, 1);
  const smallFile = path.join(fixtureDir, 'bench-small.jsonl');
  writeTranscript(smallFile, 2, 40, 2);

  const pool = new InteractivePool({ workerCount: 1, idleMs: 60_000 });
  const bigPromise = timed(
    pool.detail({
      sessionId: 'bench-big',
      file: bigFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '20' },
      includeSubagents: false,
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  const smallStart = performance.now();
  const smallRes = await pool.detail({
    sessionId: 'bench-small',
    file: smallFile,
    backend: 'claude-code',
    snapshot: snapshot(),
    query: { limit: '20' },
    includeSubagents: false,
  });
  const smallMs = Math.round((performance.now() - smallStart) * 10) / 10;
  const bigRes = await bigPromise;
  if (!smallRes || !bigRes.value) throw new Error('concurrent detail requests did not return payloads');
  const concurrencyBoundMs = 5000;
  if (smallMs > concurrencyBoundMs) {
    throw new Error(`small request latency ${smallMs}ms exceeds bound ${concurrencyBoundMs}ms`);
  }
  result.sameWorkerConcurrency = {
    workerCount: 1,
    bigFileBytes: bigBytes,
    bigTurns,
    bigMs: bigRes.ms,
    smallMs,
    boundMs: concurrencyBoundMs,
    smallItems: smallRes.items.length,
  };

  /* 2) Compact cache eviction/rebuild under a small per-worker budget. */
  await pool.close();
  process.env.DETAIL_CACHE_BYTES = String(1024 * 1024);
  const compactPool = new InteractivePool({ workerCount: 1, idleMs: 60_000 });
  const compactA = path.join(fixtureDir, 'compact-a.jsonl');
  const compactB = path.join(fixtureDir, 'compact-b.jsonl');
  const compactTurns = tier === 'full' ? 1600 : 800;
  writeTranscript(compactA, compactTurns, 500, 3);
  writeTranscript(compactB, compactTurns, 500, 4);
  const compactInput = (id: string, file: string) => ({
    sessionId: id,
    file,
    backend: 'claude-code',
    snapshot: snapshot(),
    query: { limit: '20' },
    includeSubagents: false,
  });
  const aFirst = await timed(compactPool.detail(compactInput('compact-a', compactA)));
  const aHit = await timed(compactPool.detail(compactInput('compact-a', compactA)));
  const bFirst = await timed(compactPool.detail(compactInput('compact-b', compactB)));
  const afterB = compactPool.statsSnapshot();
  const aRebuild = await timed(compactPool.detail(compactInput('compact-a', compactA)));
  const afterRebuild = compactPool.statsSnapshot();
  if (!aFirst.value || !aHit.value || !bFirst.value || !aRebuild.value) {
    throw new Error('compact benchmark detail requests did not return payloads');
  }
  if ((afterRebuild.jobs.compactEntries ?? 0) < 1 || (afterRebuild.jobs.compactBytes ?? 0) < 1) {
    throw new Error(`compact path did not report cached entries: ${JSON.stringify(afterRebuild.jobs)}`);
  }
  result.compact = {
    budgetBytes: 1024 * 1024,
    firstMs: aFirst.ms,
    hitMs: aHit.ms,
    otherFileMs: bFirst.ms,
    rebuildMs: aRebuild.ms,
    entries: afterRebuild.jobs.compactEntries,
    bytes: afterRebuild.jobs.compactBytes,
    oversized: afterRebuild.jobs.oversizedCompact,
    cacheBytes: afterRebuild.jobs.cacheBytes,
    afterEvictionEntries: afterB.jobs.compactEntries,
    afterEvictionBytes: afterB.jobs.compactBytes,
  };
  await compactPool.close();
  delete process.env.DETAIL_CACHE_BYTES;

  /* 3) Legacy full GET streaming memory and paged/around latency. */
  const streamPool = new InteractivePool({ workerCount: 1, idleMs: 60_000 });
  // Warm the parser cache so the streaming benchmark measures serialization and transfer.
  await streamPool.detail({
    sessionId: 'bench-big',
    file: bigFile,
    backend: 'claude-code',
    snapshot: snapshot(),
    query: { limit: '20' },
    includeSubagents: false,
  });
  const heapBeforeStream = process.memoryUsage().heapUsed;
  let streamBytes = 0;
  let streamChunks = 0;
  let streamEtag = '';
  let streamMetaBytes = 0;
  const streamRounds = tier === 'full' ? 5 : 3;
  for (let i = 0; i < streamRounds; i += 1) {
    await streamPool.detailStream(
      {
        sessionId: 'bench-big',
        file: bigFile,
        backend: 'claude-code',
        snapshot: snapshot(),
        includeSubagents: false,
      },
      {
        onMeta: async (meta) => {
          streamEtag = meta.etag;
          streamMetaBytes = meta.bytes;
          return { gzip: false };
        },
        onChunk: async (chunk) => {
          streamChunks += 1;
          streamBytes += chunk.length;
        },
      },
    );
  }
  const heapAfterStream = process.memoryUsage().heapUsed;
  const streamStats = streamPool.statsSnapshot();
  if (streamChunks < 2 || streamBytes <= 0) throw new Error('stream produced no chunks');
  if (streamBytes !== streamMetaBytes * streamRounds) {
    throw new Error(`stream byte count ${streamBytes} does not match meta ${streamMetaBytes} x ${streamRounds}`);
  }
  const streamHeapGrowth = heapAfterStream - heapBeforeStream;
  const streamHeapBound = 64 * 1024 * 1024;
  if (streamHeapGrowth > streamHeapBound) {
    throw new Error(`main heap grew ${mb(streamHeapGrowth)}MB during streaming`);
  }
  result.fullGetStream = {
    rounds: streamRounds,
    etag: streamEtag,
    metaBytes: streamMetaBytes,
    chunks: streamChunks,
    streamBytesTotal: streamStats.streamBytesTotal,
    streamHighWaterBytes: streamStats.streamHighWaterBytes,
    streamCount: streamStats.streamCount,
    mainHeapGrowthBytes: streamHeapGrowth,
    mainHeapBoundBytes: streamHeapBound,
  };

  const heapBeforePage = process.memoryUsage().heapUsed;
  const page = await timed(
    streamPool.detail({
      sessionId: 'bench-big',
      file: bigFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '50' },
      includeSubagents: false,
    }),
  );
  const pageCalls = tier === 'full' ? 10 : 5;
  for (let i = 1; i < pageCalls; i += 1) {
    await streamPool.detail({
      sessionId: 'bench-big',
      file: bigFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { limit: '50' },
      includeSubagents: false,
    });
  }
  const heapAfterPage = process.memoryUsage().heapUsed;
  if (!page.value) throw new Error('paged detail did not return a payload');
  const pageResponseBytes = Buffer.byteLength(JSON.stringify(page.value));
  const pageHeapBound = 64 * 1024 * 1024;
  if (heapAfterPage - heapBeforePage > pageHeapBound) {
    throw new Error(`main heap grew ${mb(heapAfterPage - heapBeforePage)}MB during paged detail`);
  }

  const middleTurn = Math.floor(bigTurns / 2);
  const around = await timed(
    streamPool.detail({
      sessionId: 'bench-big',
      file: bigFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { around: `u-1-${middleTurn}`, limit: '40' },
      includeSubagents: false,
    }),
  );
  if (!around.value) throw new Error('around detail did not return a payload');
  result.pagedDetail = {
    calls: pageCalls,
    firstMs: page.ms,
    responseBytes: pageResponseBytes,
    mainHeapGrowthBytes: heapAfterPage - heapBeforePage,
    mainHeapBoundBytes: pageHeapBound,
  };
  result.around = {
    target: `u-1-${middleTurn}`,
    ms: around.ms,
    items: around.value.items.length,
    responseBytes: Buffer.byteLength(JSON.stringify(around.value)),
  };
  const aroundMaxBytesLimit = 64 * 1024;
  const aroundBudget = await timed(
    streamPool.detail({
      sessionId: 'bench-big',
      file: bigFile,
      backend: 'claude-code',
      snapshot: snapshot(),
      query: { around: `u-1-${middleTurn}`, limit: '40', maxBytes: String(aroundMaxBytesLimit) },
      includeSubagents: false,
    }),
  );
  if (!aroundBudget.value) throw new Error('around+maxBytes detail did not return a payload');
  const aroundBudgetBytes = Buffer.byteLength(JSON.stringify(aroundBudget.value));
  const aroundBudgetItemBytes = Buffer.byteLength(JSON.stringify(aroundBudget.value.items));
  if (!aroundBudget.value.items.some((item) => item.id === `u-1-${middleTurn}`)) {
    throw new Error('around+maxBytes dropped the target row');
  }
  if (aroundBudgetItemBytes > aroundMaxBytesLimit) {
    throw new Error(`around+maxBytes items weighed ${aroundBudgetItemBytes} > ${aroundMaxBytesLimit}`);
  }
  result.aroundMaxBytes = {
    target: `u-1-${middleTurn}`,
    maxBytes: aroundMaxBytesLimit,
    ms: aroundBudget.ms,
    items: aroundBudget.value.items.length,
    itemBytes: aroundBudgetItemBytes,
    responseBytes: aroundBudgetBytes,
  };
  await streamPool.close();

  /* 4) Search benchmark against the read model projection. */
  const searchFile = path.join(claudeDir, 'projects', 'bench-project', 'search-session.jsonl');
  writeTranscript(searchFile, tier === 'full' ? 600 : 200, 800, 7, projectDir);
  await import('../src/claude/backend.js');
  const searchStarted = performance.now();
  const { startReadModel, readModelStatus, shutdownReadModel } = await import('../src/read-model/index.js');
  startReadModel({ notifySessionsChanged: () => undefined });
  let status = readModelStatus();
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    status = readModelStatus();
    if (status.ready && !status.building && !status.textBuilding && status.pending === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!status.ready || status.building || status.textBuilding || status.pending !== 0) {
    throw new Error(`read model did not settle: ${JSON.stringify(status)}`);
  }
  const { searchSessions } = await import('../src/search/session-index.js');
  const searchStartedAt = performance.now();
  const response = searchSessions('benchmark', 20, 0, { refresh: false });
  const searchMs = Math.round((performance.now() - searchStartedAt) * 10) / 10;
  if (response.groups.length === 0) throw new Error('search benchmark returned no groups');
  result.search = {
    readyMs: Math.round(performance.now() - searchStarted),
    queryMs: searchMs,
    groups: response.groups.length,
    index: {
      indexed: status.indexed,
      total: status.total,
      textIndexed: status.textIndexed,
      textTotal: status.textTotal,
    },
  };
  await shutdownReadModel();

  result.ok = true;
  console.log(JSON.stringify(result, null, 2));
  if (outFile) fs.writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
