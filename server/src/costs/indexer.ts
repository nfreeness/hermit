/**
 * The costs indexer: one writer, one discovery pass at a time.
 *
 * It runs in a worker thread. Parsing is delegated to the existing parse
 * workers; this thread only compares file metadata, writes facts, resolves
 * winners and materializes session rollups. A failed file keeps its previous
 * facts and is retried on the next notification.
 */
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import type { CostStatus } from '@hermit/protocol';
import { SERVER_TIME_ZONE } from '../time.js';
import { getPricingFingerprint, reloadPricingIfChanged } from './pricing.js';
import { SOURCES, sourceById } from './sources/index.js';
import type { UsageSource } from './types.js';
import { DB_PATH, SCHEMA_VERSION, allFiles, fileRow, getMeta, openWriter, setMeta } from './store/schema.js';
import {
  applyFileFacts,
  appendFileFacts,
  dirtyCount,
  dirtySessions,
  markAllSessionsDirty,
  removeFileFacts,
  rollupSession,
} from './store/write.js';
import type { IndexerToMain, MainToIndexer } from './store/ipc.js';
import type { ParseOptions, SourceBatch, SourceFileRef } from './types.js';
import { isContentLimitError, scanInPool, shutdownScanPool } from './worker-pool.js';
import { errorMessage } from '../coded-error.js';

// A source's `schemaVersion` replaces the old global parse version: one
// adapter's projection change must not invalidate every other harness.
const ROLLUP_VERSION = 1;
/** Roll the sessions parsed so far while the rest of the history is still parsing. */
const ROLLUP_EVERY = 20;
/**
 * A filesystem watcher can drop an event (network mounts, editor saves). A
 * quiet discovery pass catches those without waiting for the next request.
 */
const WATCHDOG_MS = Math.max(100, Number(process.env.HERMIT_COST_WATCHDOG_MS) || 30_000);
/** Per-pass scan concurrency; the override lets small runners exercise a full queue. */
const configuredScanConcurrency = Number(process.env.HERMIT_COST_SCAN_CONCURRENCY);
const SCAN_CONCURRENCY =
  Number.isFinite(configuredScanConcurrency) && configuredScanConcurrency > 0
    ? Math.max(1, Math.min(4, Math.floor(configuredScanConcurrency)))
    : Math.max(1, Math.min(4, Math.floor((os.availableParallelism?.() ?? 4) / 2)));

const db = openWriter();
const startedAt = new Date().toISOString();
const status: CostStatus = {
  state: 'discovering',
  startedAt,
  updatedAt: null,
  localZone: SERVER_TIME_ZONE,
  files: {
    total: 0,
    indexed: 0,
    pending: 0,
    oldestPendingMtime: null,
    latestPendingMtime: null,
  },
  sessions: { pending: 0 },
  recentReady: false,
  lastDiscoveryAt: null,
  lastCompleteDiscoveryAt: null,
  lastError: null,
  pricing: { stale: false, version: '' },
  db: { schemaVersion: SCHEMA_VERSION, rollupSeq: 0, sizeBytes: 0 },
  ledgerVersion: 0,
  sources: [],
};

let running = false;
let rerun = false;
let stopping = false;
let pendingSyncIds: number[] = [];
let pricingActive = false;
/** One reconciliation per process; a rerun must not re-mark the same work. */
let pricingResumeChecked = false;
let lastStatusAt = 0;
let watchdog: NodeJS.Timeout | null = null;
/** Per-source discovery counts, refreshed on every pass. */
const sourceFiles = new Map<string, { files: number; unreadable: number; retained: number; skipped: number }>();
/** Files still queued (including in-flight ones) per source. */
const sourcePending = new Map<string, number>();
const sourceErrors = new Map<string, { code: string; message: string }>();
/**
 * Files whose parse exceeded the worker memory limit, keyed by source+path.
 * The conclusion holds for the exact file metadata signature: unchanged bytes
 * are not sent to a worker again, while any rewrite/append clears the skip.
 */
const contentLimitSkips = new Map<string, { source: string; path: string; signature: string; message: string }>();

function contentLimitKey(source: string, filePath: string): string {
  return `${source}\u0000${filePath}`;
}

function contentLimitSignature(file: SourceFileRef, source: UsageSource): string {
  return `${source.schemaVersion}:${Math.round(file.mtimeMs)}:${Math.round(file.ctimeMs ?? 0)}:${file.size}:${file.ino ?? ''}`;
}

function contentLimitErrorFor(sourceId: string): { code: string; message: string } | null {
  for (const skip of contentLimitSkips.values()) {
    if (skip.source === sourceId) return { code: 'costs_source_content_limit', message: skip.message };
  }
  return null;
}

function addPending(source: string, delta: number): void {
  const next = Math.max(0, (sourcePending.get(source) ?? 0) + delta);
  sourcePending.set(source, next);
}

function refreshSourceStatus(): void {
  status.sources = SOURCES.map((source) => {
    const counts = sourceFiles.get(source.id) ?? { files: 0, unreadable: 0, retained: 0, skipped: 0 };
    const pending = sourcePending.get(source.id) ?? 0;
    return {
      id: source.id,
      label: source.label,
      billing: source.capabilities.billing,
      files: counts.files,
      indexedFiles: Math.max(0, counts.files - pending - counts.skipped),
      pendingFiles: pending,
      unreadableFiles: counts.unreadable + counts.skipped,
      retainedFiles: counts.retained,
      lastError: sourceErrors.get(source.id) ?? contentLimitErrorFor(source.id),
    };
  });
}

function post(message: IndexerToMain): void {
  parentPort?.postMessage(message);
}

function dbSize(): number {
  try {
    return statSync(DB_PATH).size;
  } catch {
    return 0;
  }
}

function refreshDbStatus(): void {
  const rollupSeq = Number(getMeta(db, 'rollup_seq') ?? 0);
  status.db.rollupSeq = rollupSeq;
  status.ledgerVersion = rollupSeq;
  status.db.sizeBytes = dbSize();
  status.sessions.pending = dirtyCount(db);
  status.recentReady = status.files.pending === 0 && status.sessions.pending === 0;
}

function postStatus(force = false): void {
  const now = Date.now();
  if (!force && now - lastStatusAt < 100) return;
  lastStatusAt = now;
  refreshDbStatus();
  refreshSourceStatus();
  status.updatedAt = new Date().toISOString();
  post({ type: 'status', status: { ...status } });
}

function failure(error: unknown): void {
  const message = errorMessage(error);
  status.state = 'error';
  status.lastError = { code: 'costs_index_failed', message };
  post({ type: 'error', code: 'costs_index_failed', message });
  postStatus(true);
}

function statRef(filePath: string, conversationId?: string, format?: SourceFileRef['format']): SourceFileRef | null {
  try {
    const stat = statSync(filePath, { bigint: true });
    return {
      path: filePath,
      mtimeMs: Math.round(Number(stat.mtimeMs)),
      ctimeMs: Math.round(Number(stat.ctimeMs)),
      ino: stat.ino.toString(),
      size: Number(stat.size),
      ...(conversationId ? { conversationId } : {}),
      ...(format ? { format } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The thread a file belongs to, independent of packing and of the directory it
 * was moved to. Archiving replaces a rollout with a `.jsonl.zst` copy under
 * `archived_sessions/`; the file name keeps the thread, even though a child's
 * ledger row is keyed by its parent conversation.
 */
function threadKey(file: string): string {
  const lower = file.toLowerCase();
  for (const suffix of ['.zst', '.zstd', '.gz']) {
    if (lower.endsWith(suffix)) return path.basename(file.slice(0, -suffix.length));
  }
  return path.basename(file);
}

function changed(
  row: ReturnType<typeof allFiles>[number] | undefined,
  file: SourceFileRef,
  source: UsageSource,
): boolean {
  if (!row) return true;
  return (
    row.mtime_ms !== Math.round(file.mtimeMs) ||
    row.ctime_ms !== Math.round(file.ctimeMs ?? 0) ||
    row.size !== file.size ||
    (file.ino !== undefined && row.ino !== file.ino) ||
    row.parser_version !== source.schemaVersion
  );
}

/**
 * Resume only when the stored bytes are still the file's prefix. A different
 * inode, a shorter file, a parser bump, a packed file or a changed prefix
 * means the old rows cannot be trusted as the first half of the new file.
 */
function resumeOptions(
  row: ReturnType<typeof allFiles>[number] | undefined,
  file: SourceFileRef,
  source: UsageSource,
): ParseOptions | undefined {
  if (!row || row.parser_version !== source.schemaVersion) return undefined;
  if (source.reading !== 'line' || (file.format ?? 'plain') !== 'plain') return undefined;
  if (!row.ino || !file.ino || row.ino !== file.ino) return undefined;
  if (row.parsed_offset <= 0 || !row.prefix_hash) return undefined;
  if (file.size < row.parsed_offset) return undefined;
  return {
    startOffset: row.parsed_offset,
    eventBase: row.event_count,
    expectedPrefixHash: row.prefix_hash,
  };
}

async function inPool(
  sourceId: string,
  file: SourceFileRef,
  options?: ParseOptions,
): Promise<{ batch: SourceBatch | null; contentLimit?: Error }> {
  try {
    const batch = await scanInPool(sourceId, file, options);
    sourceErrors.delete(sourceId);
    return { batch };
  } catch (error) {
    if (isContentLimitError(error) && error instanceof Error) return { batch: null, contentLimit: error };
    sourceErrors.set(sourceId, { code: 'costs_source_parse_failed', message: errorMessage(error) });
    return { batch: null };
  }
}

async function mapLimit<T>(items: T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await run(items[index]);
    }
  });
  await Promise.all(workers);
}

interface Pending {
  source: string;
  file: SourceFileRef;
  /** Present when the stored checkpoint can be resumed instead of a full scan. */
  options?: ParseOptions;
}

/**
 * The range is computed over files still queued (including in-flight ones), not
 * the original array: a finished newest file must stop holding the coverage
 * hint open while old history is still parsing.
 */
function setPendingRange(pending: Iterable<Pending>): void {
  let oldest = Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;
  for (const item of pending) {
    oldest = Math.min(oldest, item.file.mtimeMs);
    latest = Math.max(latest, item.file.mtimeMs);
  }
  status.files.oldestPendingMtime = Number.isFinite(oldest) ? new Date(oldest).toISOString() : null;
  status.files.latestPendingMtime = Number.isFinite(latest) ? new Date(latest).toISOString() : null;
}

/**
 * `session_day` keys are written with the server's local zone at rollup time.
 * The ledger records which zone that was; after the machine's timezone
 * changes, every local row must be rebuilt with the new boundary. Marking
 * dirty before writing the new zone makes an interrupted change repeat the
 * work instead of silently keeping the old days.
 */
function syncLocalZone(): void {
  if (getMeta(db, 'local_zone') === SERVER_TIME_ZONE) return;
  markAllSessionsDirty(db, 'zone');
  setMeta(db, 'local_zone', SERVER_TIME_ZONE);
}

/**
 * A pricing rebuild can be interrupted by a restart. `pricing_target` is
 * persisted but `pricingActive` is not, so reconcile them at the start of the
 * first sync. The latch keeps later reruns from re-marking sessions that are
 * already queued.
 */
function resumePricingRebuild(): void {
  if (pricingResumeChecked) return;
  const applied = getMeta(db, 'pricing_version');
  const target = getMeta(db, 'pricing_target');
  if (applied && target && applied !== target) {
    markAllSessionsDirty(db, 'pricing');
    pricingActive = true;
  }
  pricingResumeChecked = true;
}

function pricingSnapshot(): { target: string; applied: string; stale: boolean } {
  reloadPricingIfChanged();
  const fingerprint = getPricingFingerprint();
  let applied = getMeta(db, 'pricing_version');
  let target = getMeta(db, 'pricing_target');
  if (!applied) {
    applied = fingerprint;
    target = fingerprint;
    setMeta(db, 'pricing_version', applied);
    setMeta(db, 'pricing_target', target);
  } else if (!target) {
    target = applied;
    setMeta(db, 'pricing_target', target);
  }
  if (fingerprint !== target) {
    // A price change invalidates every rollup, but the old numbers stay
    // readable until the rebuild finishes.
    target = fingerprint;
    setMeta(db, 'pricing_target', target);
    pricingActive = true;
    markAllSessionsDirty(db, 'pricing');
  }
  return { target, applied, stale: pricingActive || target !== applied };
}

async function rollupDirty(target: string): Promise<void> {
  status.state = 'indexing';
  for (;;) {
    const rows = dirtySessions(db, 200);
    if (rows.length === 0) break;
    for (const row of rows) {
      rollupSession(db, row.source, row.conversation_id, row.version, target, ROLLUP_VERSION);
    }
    status.sessions.pending = dirtyCount(db);
    postStatus();
    if (dirtySessions(db, 1).length === 0) break;
  }
}

interface DiscoveryPass {
  pending: Pending[];
  total: number;
  removed: { source: string; path: string }[];
  /** Files skipped for unchanged content-limit bytes. */
  skipped: number;
  /** Stale content-limit skips cleared because the file changed or disappeared. */
  skippedDropped: number;
}

/**
 * Compare every source against the ledger without writing anything. The
 * watchdog uses it to decide whether a dropped notification needs a sync.
 */
function discoverChanges(): DiscoveryPass {
  const pending: Pending[] = [];
  const removed: DiscoveryPass['removed'] = [];
  let total = 0;
  let skipped = 0;
  let skippedDropped = 0;
  sourceFiles.clear();
  for (const source of SOURCES) {
    const discovery = source.discover();
    status.lastDiscoveryAt = new Date().toISOString();
    if (discovery.complete) status.lastCompleteDiscoveryAt = status.lastDiscoveryAt;
    const seen = new Set<string>();
    const retained = new Set(discovery.retainedFileNames ?? []);
    const unreadable = new Set((discovery.unreadable ?? []).map((file) => threadKey(file.path)));
    const known = allFiles(db).filter((row) => row.source === source.id);
    const knownByPath = new Map(known.map((row) => [row.path, row]));
    let sourceSkipped = 0;
    for (const file of discovery.files) {
      seen.add(file.path);
      total += 1;
      const key = contentLimitKey(source.id, file.path);
      const signature = contentLimitSignature(file, source);
      const existingSkip = contentLimitSkips.get(key);
      if (existingSkip) {
        if (existingSkip.signature === signature) {
          sourceSkipped += 1;
          skipped += 1;
          continue;
        }
        // The bytes or parser version changed; let this file through again.
        contentLimitSkips.delete(key);
        skippedDropped += 1;
      }
      const row = knownByPath.get(file.path);
      if (changed(row, file, source)) {
        pending.push({ source: source.id, file, options: resumeOptions(row, file, source) });
      }
    }
    sourceFiles.set(source.id, {
      files: discovery.files.length,
      unreadable: discovery.unreadable?.length ?? 0,
      retained: retained.size,
      skipped: sourceSkipped,
    });
    if (discovery.complete) {
      for (const [key, skip] of contentLimitSkips) {
        if (skip.source !== source.id) continue;
        // Same retention rule as facts: a path that is temporarily missing
        // because its archive is unreadable or retained is not a deletion.
        if (!seen.has(skip.path) && !retained.has(path.basename(skip.path)) && !unreadable.has(threadKey(skip.path))) {
          contentLimitSkips.delete(key);
          skippedDropped += 1;
        }
      }
      for (const row of known) {
        // A retained name is a thread the source still keeps in a form this
        // reader cannot open (a damaged archive): its file is gone from the
        // listing but the conversation was not deleted. An unreadable path is
        // the same situation for one file: keep its facts instead of treating
        // a permission error as a deletion. The name, not the conversation id,
        // is what the archive keeps: a child's facts are keyed by its parent,
        // so the two ids legitimately differ.
        if (!seen.has(row.path) && !retained.has(path.basename(row.path)) && !unreadable.has(threadKey(row.path))) {
          removed.push({ source: source.id, path: row.path });
        }
      }
    }
  }
  return { pending, total, removed, skipped, skippedDropped };
}

async function sync(): Promise<void> {
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  // Waiters that arrive during this pass belong to the rerun; acking them
  // here would tell the main thread a snapshot includes rows it does not.
  const passIds = pendingSyncIds;
  pendingSyncIds = [];
  try {
    resumePricingRebuild();
    pricingSnapshot();
    status.state = 'discovering';
    postStatus(true);

    const pass = discoverChanges();
    const { pending, total } = pass;
    let skipped = pass.skipped;
    // A removed path is handled after the parse pass: a plain rollout replaced
    // by a compressed copy must not lose its facts before the replacement has
    // been read successfully.

    status.files.total = total;
    status.files.pending = pending.length;
    status.files.indexed = Math.max(0, total - pending.length - skipped);
    sourcePending.clear();
    for (const item of pending) addPending(item.source, 1);
    setPendingRange(pending);
    postStatus(true);

    // Newest first: the first page becomes useful before old history is done.
    pending.sort((a, b) => b.file.mtimeMs - a.file.mtimeMs);
    const interimTarget = pricingSnapshot().target;
    const limit = SCAN_CONCURRENCY;
    const remaining = new Set<Pending>(pending);
    const failed = new Set<string>();
    let processed = 0;
    await mapLimit(pending, limit, async (item) => {
      const source = sourceById(item.source);
      if (!source) {
        remaining.delete(item);
        addPending(item.source, -1);
        return;
      }
      const outcome = await inPool(item.source, item.file, item.options);
      const batch = outcome.batch;
      if (outcome.contentLimit) {
        // A content OOM is deterministic for these bytes. Record the skip so
        // the watchdog does not re-submit the same file every cycle; a changed
        // size/mtime/ctime/inode/schema retries it.
        const key = contentLimitKey(item.source, item.file.path);
        const wasSkipped = contentLimitSkips.has(key);
        contentLimitSkips.set(key, {
          source: item.source,
          path: item.file.path,
          signature: contentLimitSignature(item.file, source),
          message: errorMessage(outcome.contentLimit),
        });
        if (!wasSkipped) {
          skipped += 1;
          const counts = sourceFiles.get(item.source);
          if (counts) counts.skipped += 1;
        }
        console.warn('[costs] 解析超出内存限制，跳过该文件', {
          source: item.source,
          file: item.file.path,
          error: errorMessage(outcome.contentLimit),
        });
        remaining.delete(item);
        addPending(item.source, -1);
      } else if (batch && batch.conversations.length > 1) {
        // The ledger keys one file to one conversation. Refuse the batch
        // instead of writing the first fact and silently dropping the rest.
        sourceErrors.set(item.source, {
          code: 'costs_source_multiple_conversations',
          message: 'a source file produced more than one conversation',
        });
        failed.add(`${item.source}|${threadKey(item.file.path)}`);
      } else if (batch) {
        const after = statRef(item.file.path, item.file.conversationId, item.file.format);
        const previous = fileRow(db, item.source, item.file.path);
        if (batch.resumed === true && item.options && previous) {
          appendFileFacts(
            db,
            item.source,
            item.file,
            batch,
            source.schemaVersion,
            item.options.eventBase ?? 0,
            interimTarget,
            ROLLUP_VERSION,
          );
        } else {
          applyFileFacts(db, item.source, item.file, batch, source.schemaVersion);
        }
        // The file grew while it was being parsed: commit this snapshot and
        // queue the newer bytes instead of losing them. `mapLimit` reads the
        // array length on each iteration, so the retry joins this same pass.
        if (after && changed(fileRow(db, item.source, item.file.path), after, source)) {
          const stored = fileRow(db, item.source, item.file.path);
          const retry = { source: item.source, file: after, options: resumeOptions(stored, after, source) };
          pending.push(retry);
          remaining.add(retry);
          addPending(item.source, 1);
        }
        remaining.delete(item);
        addPending(item.source, -1);
      } else {
        failed.add(`${item.source}|${threadKey(item.file.path)}`);
      }
      // A file that failed to parse keeps its previous facts and stays in
      // `remaining`: the next watchdog pass retries it, and coverage must not
      // report a complete period while its rows are missing. Content-limit
      // files are skipped above and are not retried until the bytes change.
      processed += 1;
      status.files.pending = remaining.size;
      status.files.indexed = Math.max(0, total - status.files.pending - skipped);
      setPendingRange(remaining);
      // Without this the first page stays empty for the whole cold build:
      // parsing finishes newest-first, but readers only see session rollups.
      if (processed % ROLLUP_EVERY === 0) await rollupDirty(interimTarget);
      postStatus();
    });

    // Only drop an old path once its replacement has not failed. A plain
    // rollout archived to `.jsonl.zst` keeps its facts until the compressed
    // copy has actually been read.
    for (const item of pass.removed) {
      if (failed.has(`${item.source}|${threadKey(item.path)}`)) continue;
      removeFileFacts(db, item.source, item.path);
    }

    const snapshot = pricingSnapshot();
    await rollupDirty(snapshot.target);
    // Completion is a persisted comparison, not an in-memory flag: a restart
    // between marking and rolling up must finish the job on the next pass.
    const target = getMeta(db, 'pricing_target') ?? snapshot.target;
    const remainingDirty = dirtyCount(db);
    if (remainingDirty === 0) {
      setMeta(db, 'pricing_version', snapshot.target);
      pricingActive = false;
    }
    const applied = getMeta(db, 'pricing_version') ?? snapshot.applied;
    status.pricing = { stale: applied !== target, version: applied };
    // A price change detected after the rollup, or a session marked while a
    // rollup was in flight, is not in this pass's output. Roll it up now
    // instead of waiting for a file notification that may never come.
    if (remainingDirty > 0) rerun = true;
    status.files.pending = remaining.size;
    status.files.indexed = countFiles();
    setPendingRange(remaining);
    status.state = 'idle';
    status.lastError = null;
    postStatus(true);
  } catch (error) {
    failure(error);
  } finally {
    running = false;
    for (const id of passIds) post({ type: 'synced', id });
    if (rerun && !stopping) {
      rerun = false;
      void sync();
    } else if (stopping) {
      void stop();
    }
  }
}

function countFiles(): number {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n);
}

async function stop(): Promise<void> {
  if (running) {
    stopping = true;
    return;
  }
  if (watchdog) {
    clearInterval(watchdog);
    watchdog = null;
  }
  try {
    await shutdownScanPool();
  } catch {
    /* ignore */
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }
  post({ type: 'stopped' });
}

parentPort?.on('message', (message: MainToIndexer) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'shutdown') {
    void stop();
    return;
  }
  if (message.type === 'sync') {
    if (message.id !== undefined) pendingSyncIds.push(message.id);
    void sync();
    return;
  }
  if (message.type === 'pricing') {
    void sync();
    return;
  }
  if (message.type === 'notify') {
    void sync();
  }
});

syncLocalZone();
post({ type: 'ready', schemaVersion: SCHEMA_VERSION, localZone: SERVER_TIME_ZONE });
refreshDbStatus();
postStatus(true);
watchdog = setInterval(() => {
  if (stopping || running) return;
  let pass: DiscoveryPass;
  try {
    pass = discoverChanges();
  } catch {
    // A failed quiet pass changes nothing; the next full sync reports errors.
    return;
  }
  if (pass.pending.length > 0 || pass.removed.length > 0 || pass.skippedDropped > 0) void sync();
}, WATCHDOG_MS);
watchdog.unref?.();
void sync();
