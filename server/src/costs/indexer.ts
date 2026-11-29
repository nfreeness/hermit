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
import { parentPort } from 'node:worker_threads';
import type { CostStatus } from '@hermit/protocol';
import { SERVER_TIME_ZONE } from '../time.js';
import { getPricingFingerprint, reloadPricingIfChanged } from './pricing.js';
import { SOURCES } from './sources/index.js';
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
import type { ParseOptions, SourceFileRef } from './types.js';
import { scanInPool, shutdownScanPool } from './worker-pool.js';
import { errorMessage } from '../coded-error.js';

const PARSE_VERSION = 1;
const ROLLUP_VERSION = 1;
/** Roll the sessions parsed so far while the rest of the history is still parsing. */
const ROLLUP_EVERY = 20;
/**
 * A filesystem watcher can drop an event (network mounts, editor saves). A
 * quiet discovery pass catches those without waiting for the next request.
 */
const WATCHDOG_MS = Math.max(100, Number(process.env.HERMIT_COST_WATCHDOG_MS) || 30_000);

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
  status.db.rollupSeq = Number(getMeta(db, 'rollup_seq') ?? 0);
  status.db.sizeBytes = dbSize();
  status.sessions.pending = dirtyCount(db);
  status.recentReady = status.files.pending === 0 && status.sessions.pending === 0;
}

function postStatus(force = false): void {
  const now = Date.now();
  if (!force && now - lastStatusAt < 100) return;
  lastStatusAt = now;
  refreshDbStatus();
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

function statRef(filePath: string, conversationId?: string): SourceFileRef | null {
  try {
    const stat = statSync(filePath, { bigint: true });
    return {
      path: filePath,
      mtimeMs: Math.round(Number(stat.mtimeMs)),
      ctimeMs: Math.round(Number(stat.ctimeMs)),
      ino: stat.ino.toString(),
      size: Number(stat.size),
      ...(conversationId ? { conversationId } : {}),
    };
  } catch {
    return null;
  }
}

function changed(row: ReturnType<typeof allFiles>[number] | undefined, file: SourceFileRef): boolean {
  if (!row) return true;
  return (
    row.mtime_ms !== Math.round(file.mtimeMs) ||
    row.ctime_ms !== Math.round(file.ctimeMs ?? 0) ||
    row.size !== file.size ||
    (file.ino !== undefined && row.ino !== file.ino) ||
    row.parser_version !== PARSE_VERSION
  );
}

/**
 * Resume only when the stored bytes are still the file's prefix. A different
 * inode, a shorter file, a parser bump or a changed prefix means the old rows
 * cannot be trusted as the first half of the new file.
 */
function resumeOptions(
  row: ReturnType<typeof allFiles>[number] | undefined,
  file: SourceFileRef,
): ParseOptions | undefined {
  if (!row || row.parser_version !== PARSE_VERSION) return undefined;
  if (!row.ino || !file.ino || row.ino !== file.ino) return undefined;
  if (row.parsed_offset <= 0 || !row.prefix_hash) return undefined;
  if (file.size < row.parsed_offset) return undefined;
  return {
    startOffset: row.parsed_offset,
    eventBase: row.event_count,
    expectedPrefixHash: row.prefix_hash,
  };
}

async function inPool(sourceId: string, file: SourceFileRef, options?: ParseOptions) {
  try {
    return await scanInPool(sourceId, file, options);
  } catch {
    return null;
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
}

/**
 * Compare every source against the ledger without writing anything. The
 * watchdog uses it to decide whether a dropped notification needs a sync.
 */
function discoverChanges(): DiscoveryPass {
  const pending: Pending[] = [];
  const removed: DiscoveryPass['removed'] = [];
  let total = 0;
  for (const source of SOURCES) {
    const discovery = source.discover();
    status.lastDiscoveryAt = new Date().toISOString();
    if (discovery.complete) status.lastCompleteDiscoveryAt = status.lastDiscoveryAt;
    const seen = new Set<string>();
    const known = allFiles(db).filter((row) => row.source === source.id);
    const knownByPath = new Map(known.map((row) => [row.path, row]));
    for (const file of discovery.files) {
      seen.add(file.path);
      total += 1;
      const row = knownByPath.get(file.path);
      if (changed(row, file)) pending.push({ source: source.id, file, options: resumeOptions(row, file) });
    }
    if (discovery.complete) {
      for (const row of known) {
        if (!seen.has(row.path)) removed.push({ source: source.id, path: row.path });
      }
    }
  }
  return { pending, total, removed };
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
    for (const item of pass.removed) removeFileFacts(db, item.source, item.path);

    status.files.total = total;
    status.files.pending = pending.length;
    status.files.indexed = Math.max(0, total - pending.length);
    setPendingRange(pending);
    postStatus(true);

    // Newest first: the first page becomes useful before old history is done.
    pending.sort((a, b) => b.file.mtimeMs - a.file.mtimeMs);
    const interimTarget = pricingSnapshot().target;
    const limit = Math.max(1, Math.min(4, Math.floor((os.availableParallelism?.() ?? 4) / 2)));
    const remaining = new Set<Pending>(pending);
    let processed = 0;
    await mapLimit(pending, limit, async (item) => {
      const batch = await inPool(item.source, item.file, item.options);
      if (batch) {
        const after = statRef(item.file.path, item.file.conversationId);
        const previous = fileRow(db, item.source, item.file.path);
        if (batch.resumed === true && item.options && previous) {
          appendFileFacts(
            db,
            item.source,
            item.file,
            batch,
            PARSE_VERSION,
            item.options.eventBase ?? 0,
            interimTarget,
            ROLLUP_VERSION,
          );
        } else {
          applyFileFacts(db, item.source, item.file, batch, PARSE_VERSION);
        }
        // The file grew while it was being parsed: commit this snapshot and
        // queue the newer bytes instead of losing them. `mapLimit` reads the
        // array length on each iteration, so the retry joins this same pass.
        if (after && changed(fileRow(db, item.source, item.file.path), after)) {
          const stored = fileRow(db, item.source, item.file.path);
          const retry = { source: item.source, file: after, options: resumeOptions(stored, after) };
          pending.push(retry);
          remaining.add(retry);
        }
        remaining.delete(item);
      }
      // A file that failed to parse keeps its previous facts and stays in
      // `remaining`: the next watchdog pass retries it, and coverage must not
      // report a complete period while its rows are missing.
      processed += 1;
      status.files.pending = remaining.size;
      status.files.indexed = Math.max(0, total - status.files.pending);
      setPendingRange(remaining);
      // Without this the first page stays empty for the whole cold build:
      // parsing finishes newest-first, but readers only see session rollups.
      if (processed % ROLLUP_EVERY === 0) await rollupDirty(interimTarget);
      postStatus();
    });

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
  if (pass.pending.length > 0 || pass.removed.length > 0) void sync();
}, WATCHDOG_MS);
watchdog.unref?.();
void sync();
