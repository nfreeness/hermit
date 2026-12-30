import { watch, type FSWatcher } from 'node:fs';
import { access as accessAsync } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  orderEquals,
  type AgentBackend,
  type ContentOrder,
  type IndexStatus,
  type SessionSummary,
} from '@hermit/protocol';
import { CONFIG_FILE, getConfigCommitRevision, reloadConfigFromDiskAsync } from '../config.js';
import { backendOfSession, parserVersionFor, readModelProfileFor } from '../agent/registry.js';
import {
  boundedTailInPool,
  cancelBackgroundPassJobs,
  cancelIndexSession,
  cancelTailSession,
  captureTranscriptMetaInPool,
  indexInPool,
  isCanceledError,
  isContentLimitError,
  isQueueFullError,
  poolSize,
  poolDisabled,
  runReadModelTaskInPool,
  type JobTier,
} from '../costs/worker-pool.js';
import type { BoundedTailResult } from '../transcript/bounded-read.js';
import { TAIL_READ_MAX_BYTES } from '../transcript/bounded-read.js';
import { TAIL_RING_MAX_BYTES, TAIL_RING_MAX_ROWS } from '../transcript/tail-ring.js';
import {
  TAIL_SINGLE_ROW_MAX_BYTES,
  TAIL_WINDOW_DEFAULT_LIMIT,
  TAIL_WINDOW_DEFAULT_MAX_BYTES,
  TAIL_WINDOW_DESKTOP_LIMIT,
  TAIL_WINDOW_DESKTOP_MAX_BYTES,
} from '../transcript/tail-window.js';
import { createLogger } from '../logging/index.js';
import { __resetSkippedLongLinesForTests, noteSkippedLongLines, skippedLongLinesCount } from '../transcript/read.js';
import { buildPersisted, loadPersisted, savePersisted, type PersistedIgnored } from './persist.js';
import {
  ReadModelStoreClient,
  type StoreLoadStartInfo,
  type StoreLoadSummary,
  type TailMetaData,
} from './store-client.js';
import {
  projectTail,
  TAIL_FRAME_MAX_BYTES,
  TAIL_MEMORY_CACHE_MAX_BYTES,
  TAIL_META_MEMORY_CACHE_MAX_BYTES,
  TAIL_METADATA_MAX_BYTES,
  TAIL_PROJECTION_MAX_BYTES,
  type ProjectedTail,
  type TailWindowDiagnostics,
} from '../transcript/tail-projection.js';
import {
  getDetailVersions,
  initDetailVersions,
  TAIL_PARSER_VERSION,
  TAIL_PROJECTION_SCHEMA_VERSION,
  versionIdentityFor,
  type VersionInputs,
} from '../transcript/detail-version.js';
import { captureFileMeta, type FileMetaSnapshot } from '../transcript/file-meta.js';
import { initDetailClock } from '../transcript/detail-clock.js';
import { getSessionState } from '../state/app-state.js';
import { resolveCodexTitleForSession, CODEX_TITLE_OVERRIDE_TTL_MS } from '../codex/rollout/display-title.js';
import { codexIndexPath, codexTitleMemoryFor } from '../codex/rollout/names.js';
import {
  clearAllTitleTtlTimers,
  clearCodexTitleOverride,
  clearSessionTitleState,
  clearTranscriptTitleOverride,
  compareFileKeys,
  getCodexTitleOverride,
  getTranscriptTitleOverride,
  getTranscriptTitleWatermark,
  nextTitleToken,
  parseFileKey,
  resetTitleOverrideStateForTests,
  scheduleTitleTtlTimer,
  setCodexTitleOverride,
  setTranscriptTitleOverride,
  setTranscriptTitleWatermark,
  type FileKey,
  type TitleDomain,
} from './title-overrides.js';

function detailVersions() {
  try {
    return getDetailVersions();
  } catch {
    const clock = initDetailClock();
    return initDetailVersions(clock);
  }
}
import {
  READ_MODEL_DB_FILE,
  READ_MODEL_LEGACY_FILE,
  STORE_TAIL_BUDGET_BYTES,
  STORE_TAIL_META_BUDGET_BYTES,
  type StoreLoadBatch,
  type StoreWriteBatch,
} from './store.js';
import { forgetAppendCursor, isTitleOnlyAppendRange, noteParsedSize } from './freshness.js';
import {
  classifyProjectPath,
  ensureLayoutReady,
  getSnapshot,
  invalidateLayout,
  knownProjectPaths,
  onLayoutRebuilt,
  refreshLayoutConfig,
  replaceSnapshot,
  resetSnapshot,
  type ReadModelSession,
} from './model.js';
import {
  MAX_PROJECTION_UNIT_CHARS,
  MAX_PROJECTION_UNITS,
  MAX_SESSION_UNIT_CHARS,
  MAX_SESSION_UNITS,
  trimUnitsToBudget,
} from '../search/extract.js';
import type { SearchUnit } from '../search/session-search.js';
import { applyTranscriptScan, currentIndexedFile, onSessionIndexChange } from './session-index.js';
import type { TranscriptScanTaskResult } from './worker-task.js';

const logger = createLogger({}, 'read-model');

/**
 * Full corpus enumeration runs in the worker lane: the main thread only
 * applies the difference to the session index and projection.
 */
async function scanTranscriptsAsync(): Promise<TranscriptScanTaskResult> {
  return runReadModelTaskInPool<TranscriptScanTaskResult>('scan-transcripts', {}, 'foreground');
}

function scanFailureReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === 'string' && code ? code : 'scan failed';
}

function logReadModelLoadFailure(phase: string, error: unknown, startedAt: number): void {
  logger.warn('read_model_load_failed', {
    phase,
    scope: 'transcripts',
    result: 'failed',
    reason: scanFailureReason(error),
    durationMs: Date.now() - startedAt,
  });
}

function scanViewFromResult(result: TranscriptScanTaskResult): {
  files: TranscriptScanTaskResult['files'];
  unreadableDirs: Set<string>;
  readable: boolean;
  readableBackends: Set<AgentBackend>;
} {
  return {
    files: result.files,
    unreadableDirs: new Set(result.unreadableDirs),
    readable: result.readable,
    readableBackends: new Set(result.readableBackends),
  };
}

async function pathExistsAsync(file: string): Promise<boolean> {
  try {
    await accessAsync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Lifecycle of the read model.
 *
 * Cold start loads the persisted projection (so the list is usable at once),
 * then walks the transcripts in the background: Pass 1 produces every
 * summary, Pass 2 adds search text for the projects the config makes visible.
 * Incremental writes arrive through `notifySessionsChanged`; a 60s reconcile
 * covers watcher events that were missed. Nothing here parses a transcript on
 * the main thread — a worker failure backs off instead.
 */

/**
 * Read-model parse concurrency. The pool itself may grow to eight workers for
 * cost scans, but a cold read-model pass keeps summary and text data in the
 * main thread at the same time; cap the default at half the available CPUs
 * (at most four), matching the cost indexer's own parse pool. An explicit
 * HERMIT_COST_WORKERS is respected so operators can still opt into more.
 */
function indexWorkers(): number {
  const backgroundLimit = Math.max(1, poolSize() - 1);
  const explicit = Number(process.env.HERMIT_COST_WORKERS);
  if (Number.isFinite(explicit) && explicit > 0) return Math.max(1, Math.min(poolSize(), backgroundLimit));
  const parallel = os.availableParallelism?.() ?? 4;
  return Math.max(1, Math.min(poolSize(), backgroundLimit, 4, Math.floor(parallel / 2)));
}

const PASS1_BATCH_BROADCAST_MS = 300;
const DIRTY_DEBOUNCE_MS = 200;
const RECONCILE_MS = 60_000;
const PERSIST_DEBOUNCE_MS = 8_000;
const MAX_RETRY_ATTEMPTS = 6;
/** Consecutive failed SQLite batches before falling back to legacy JSON. */
const MAX_STORE_WRITE_FAILURES = 3;
/** First backoff step; the test hook lowers it to exercise real timers. */
let retryBaseMs = 500;

let started = false;
let ready = false;
let building = false;
let textBuilding = false;
let indexed = 0;
let total = 0;
let textIndexed = 0;
let textTotal = 0;
let degraded = false;
/** Files abandoned because their content exceeded the worker limit. */
let contentLimitSkips = 0;
let builtAt: string | null = null;
let loadedPersistedVersion: number | null = null;
let epoch = 0;
/** Shared cap for search units across the whole projection. */
let projectionUnitBudget = { chars: MAX_PROJECTION_UNIT_CHARS, units: MAX_PROJECTION_UNITS };
/** Running totals of units attached to snapshot sessions. */
let projectionUnitChars = 0;
let projectionUnitCount = 0;
/** Retained in-memory tail projection bytes (bounded separately from SQLite). */
let tailMemoryBytes = 0;
/** Full-metadata cache, sorted by LRU without touching SQLite. */
const tailMetaMemory = new Map<
  string,
  { metaVersion: string; meta: { turns?: unknown[]; branches?: unknown[]; tasks?: unknown[] }; usedAt: number }
>();
let tailMetaBytes = 0;
const tailMetaSizes = new Map<string, number>();

function unitTotals(units: readonly SearchUnit[] | undefined): { chars: number; count: number } {
  if (!units) return { chars: 0, count: 0 };
  let chars = 0;
  for (const unit of units) chars += unit.text.length;
  return { chars, count: units.length };
}

function addProjectionUnits(units: readonly SearchUnit[]): void {
  projectionUnitChars += unitTotals(units).chars;
  projectionUnitCount += units.length;
}

function removeProjectionUnits(units: readonly SearchUnit[]): void {
  projectionUnitChars -= unitTotals(units).chars;
  projectionUnitCount -= units.length;
}

/** Evict in-memory tails only; SQLite keeps them for a later lazy load. */
function enforceTailMemoryBudget(keepId?: string): void {
  if (tailMemoryBytes <= TAIL_MEMORY_CACHE_MAX_BYTES) return;
  const candidates: { id: string; usedAt: number; bytes: number }[] = [];
  for (const session of getSnapshot().sessions.values()) {
    if (!session.tail) continue;
    candidates.push({ id: session.id, usedAt: session.tailUsedAt ?? 0, bytes: session.tail.staticBytes });
  }
  candidates.sort((a, b) => a.usedAt - b.usedAt);
  for (const candidate of candidates) {
    if (tailMemoryBytes <= TAIL_MEMORY_CACHE_MAX_BYTES) break;
    if (candidate.id === keepId) continue;
    const session = getSnapshot().sessions.get(candidate.id);
    if (!session) continue;
    delete session.tail;
    delete session.tailUsedAt;
    tailMetrics.tailMemoryEvictions += 1;
    // Keep version fields so a lazy read knows what belongs on disk; only the
    // projection object is evicted from memory.
    tailMemoryBytes -= candidate.bytes;
  }
  if (tailMemoryBytes < 0) tailMemoryBytes = 0;
}

function recountProjectionUnits(): void {
  projectionUnitChars = 0;
  projectionUnitCount = 0;
  for (const session of getSnapshot().sessions.values()) {
    if (session.units) addProjectionUnits(session.units);
  }
}

interface FittedUnits {
  units: SearchUnit[];
  truncated: boolean;
  dropped: number;
}

/**
 * Apply the per-session caps and the remaining global projection budget to a
 * unit list. Under budget both passes are no-ops and return the same array.
 */
function fitUnits(
  incoming: SearchUnit[],
  truncated: boolean,
  dropped: number,
  availableChars: number,
  availableUnits: number,
): FittedUnits {
  const perSession = trimUnitsToBudget(incoming, MAX_SESSION_UNIT_CHARS, MAX_SESSION_UNITS);
  let nextTruncated = truncated || perSession.dropped > 0;
  let nextDropped = dropped + perSession.dropped;
  const global = trimUnitsToBudget(perSession.units, Math.max(0, availableChars), Math.max(0, availableUnits));
  if (global.dropped > 0) {
    nextTruncated = true;
    nextDropped += global.dropped;
  }
  return { units: global.units, truncated: nextTruncated, dropped: nextDropped };
}

/** Budget left for one session, excluding its own current units. */
function remainingUnitBudget(existing: ReadModelSession | undefined): { chars: number; units: number } {
  const own = unitTotals(existing?.units);
  return {
    chars: Math.max(0, projectionUnitBudget.chars - (projectionUnitChars - own.chars)),
    units: Math.max(0, projectionUnitBudget.units - (projectionUnitCount - own.count)),
  };
}

function anyTruncatedSession(): boolean {
  for (const session of getSnapshot().sessions.values()) {
    if (session.unitsTruncated) return true;
  }
  return false;
}

/** Ids waiting for an incremental parse, with the path when the event had one. */
const dirty = new Map<string, string | undefined>();
/** Transcripts with no session of their own; persisted with file/backend/parser freshness. */
const ignored = new Map<string, PersistedIgnored>();
/** Visible sessions that still need search text. */
const pendingText = new Set<string>();
/** Visible sessions whose tail projection is missing (low-priority backfill). */
const pendingTail = new Set<string>();
/** Session file key for which a tail backfill already failed/settled. */
const tailAttempted = new Map<string, string>();
let tailPassPromise: Promise<void> | null = null;

export type TailEnsureOutcome =
  | { status: 'ready' }
  | { status: 'busy' }
  | { status: 'missing' }
  | {
      status: 'unavailable';
      reason: 'oversized' | 'incomplete' | 'uncertified' | 'parse-failed' | 'budget';
      detail?: string;
    }
  | { status: 'superseded' };

interface TailRun {
  promise: Promise<TailEnsureOutcome>;
  priority: boolean;
  background: boolean;
  cancelled: boolean;
}

const tailReads = new Map<string, TailRun>();
/** Deterministic parse outcomes for the current file key: never retried until bytes change. */
const tailUnavailable = new Map<
  string,
  { key: string; reason: 'oversized' | 'incomplete' | 'parse-failed'; detail?: string }
>();
/** Tail projection/backfill counters exposed on `/api/diagnostics/perf`. */
const tailMetrics = {
  boundedReads: 0,
  boundedOk: 0,
  boundedUncertified: 0,
  boundedFailed: 0,
  boundedChanged: 0,
  boundedTruncated: 0,
  boundedBytesRead: 0,
  boundedFallbacks: 0,
  boundedCanceled: 0,
  boundedBusy: 0,
  boundedUnavailable: 0,
  windowTrims: 0,
  windowOversizedLatest: 0,
  updatedDropped: 0,
  fullIndexParses: 0,
  projectedTails: 0,
  ringTruncatedTails: 0,
  metadataIncompleteTails: 0,
  oversizedTails: 0,
  incompleteTails: 0,
  tailMemoryEvictions: 0,
  tailMetaMemoryEvictions: 0,
  sqliteTailLoads: 0,
  sqliteTailLoadMisses: 0,
  staleTailDrops: 0,
};
export type TailMetricCounters = typeof tailMetrics;
/** Ids whose summary actually changed, for the next broadcast. */
const changedIds = new Set<string>();
const retries = new Map<
  string,
  { attempts: number; timer: NodeJS.Timeout | null; key: string; backend?: AgentBackend }
>();
/** Files that exhausted their retries, keyed by the bytes that failed. */
const abandoned = new Map<string, string>();

let notifySessions: (ids: string[]) => void = () => {};
let dirtyTimer: NodeJS.Timeout | null = null;
/** The flush currently draining `dirty`; targeted refreshes wait for it. */
let dirtyFlush: Promise<void> | null = null;
let broadcastTimer: NodeJS.Timeout | null = null;
let persistTimer: NodeJS.Timeout | null = null;
let reconcileTimer: NodeJS.Timeout | null = null;
/** Fine-grained pending state for incremental SQLite writes. */
const dirtySessionIds = new Set<string>();
const dirtyIgnoredIds = new Set<string>();
/** Tail projections whose SQLite row changed since the last write. */
const dirtyTailIds = new Set<string>();
/** (sessionId\0metaVersion) metadata rows written since the last batch. */
const dirtyTailMetaKeys = new Set<string>();
export type TailSettledInfo =
  | {
      ok: true;
      metaVersion: string;
      contentOrder: ContentOrder;
      turnIdDigests?: string;
      turnIdsComplete: boolean;
      metadataIncomplete?: boolean;
      lastTurnId?: string;
      chainId?: string;
      ringTruncated: boolean;
    }
  | { ok: false; reason: 'incomplete' | 'oversized' | 'parse-failed'; detail?: string };

export function tailSettledInfoFor(
  tail: ProjectedTail,
  metaVersion: string,
  contentOrder: ContentOrder,
): TailSettledInfo {
  return {
    ok: true,
    metaVersion,
    contentOrder,
    ...(tail.turnIdDigests !== undefined ? { turnIdDigests: tail.turnIdDigests } : {}),
    turnIdsComplete: tail.turnIdsComplete === true,
    ...(tail.metadataIncomplete === true ? { metadataIncomplete: true } : {}),
    ...(tail.lastTurnId ? { lastTurnId: tail.lastTurnId } : {}),
    ...(tail.chainId ? { chainId: tail.chainId } : {}),
    ringTruncated: tail.ringTruncated,
  };
}
let tailSettledListener: ((id: string, info: TailSettledInfo) => void) | null = null;
export function setTailSettledListener(listener: ((id: string, info: TailSettledInfo) => void) | null): void {
  tailSettledListener = listener;
}
let dirtyPaths = false;
let dirtyTouch = false;
let persistRunning: Promise<void> | null = null;
let persistAgain = false;
let persistDrain = false;
/** SQLite store mode; forced JSON is the documented emergency fallback. */
const forcedJsonStore = process.env.HERMIT_READ_MODEL_STORE === 'json';
let storeMode: 'sqlite' | 'json' = forcedJsonStore ? 'json' : 'sqlite';
let storeClient: ReadModelStoreClient | null = null;
let storeReady = false;
let storeFallback = false;
let storeFallbackReason: string | null = null;
let storeWriteFailures = 0;
let loading = false;
let loadingBoot: Promise<void> | null = null;
let bootCanceled = false;
let pass1Promise: Promise<void> | null = null;
let textPassPromise: Promise<void> | null = null;
let firstPassDone = false;
const firstPassWaiters: Array<() => void> = [];
let configWatcher: FSWatcher | null = null;
let configTimer: NodeJS.Timeout | null = null;
let onConfigExternalChange: (() => void) | null = null;
let titleOverrideTtlMs = CODEX_TITLE_OVERRIDE_TTL_MS;

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function markSessionDirty(id: string): void {
  dirtySessionIds.add(id);
}

function markIgnoredDirty(id: string): void {
  dirtyIgnoredIds.add(id);
}

function markPathsDirty(): void {
  dirtyPaths = true;
}

function markTailDirty(id: string): void {
  dirtyTailIds.add(id);
}

/** Drop all complete-metadata cache entries for one session (all versions). */
function clearTailMetaMemoryForSession(id: string): void {
  const prefix = `${id}\u0000`;
  for (const key of [...tailMetaMemory.keys()]) {
    if (!key.startsWith(prefix)) continue;
    tailMetaMemory.delete(key);
    tailMetaBytes -= tailMetaSizes.get(key) ?? 0;
    tailMetaSizes.delete(key);
  }
  if (tailMetaBytes < 0) tailMetaBytes = 0;
}

function clearSessionTail(id: string, markDirty = true): boolean {
  const session = getSnapshot().sessions.get(id);
  if (!session) return false;
  const had =
    session.tail !== undefined || session.tailMetaVersion !== undefined || session.tailContentOrder !== undefined;
  if (session.tail) {
    tailMemoryBytes -= session.tail.staticBytes;
    if (tailMemoryBytes < 0) tailMemoryBytes = 0;
  }
  delete session.tail;
  delete session.tailMetaVersion;
  delete session.tailContentOrder;
  delete session.tailUsedAt;
  tailAttempted.delete(id);
  tailUnavailable.delete(id);
  clearTailMetaMemoryForSession(id);
  const keyPrefix = `${id}\u0000`;
  for (const key of [...dirtyTailMetaKeys]) if (key.startsWith(keyPrefix)) dirtyTailMetaKeys.delete(key);
  if (!markDirty) return had;
  if (had) {
    markTailDirty(id);
    dirtyTailMetaKeys.add(`${id}\u0000*`);
  } else {
    markTailDirty(id);
  }
  return had;
}

function touchPersist(): void {
  dirtyTouch = true;
}

function hasPendingPersist(): boolean {
  return (
    dirtySessionIds.size > 0 ||
    dirtyIgnoredIds.size > 0 ||
    dirtyTailIds.size > 0 ||
    dirtyTailMetaKeys.size > 0 ||
    dirtyPaths ||
    dirtyTouch
  );
}

function collectDiscoveredPaths(): string[] {
  const paths = new Set(getSnapshot().discoveredPaths);
  for (const session of getSnapshot().sessions.values()) paths.add(session.summary.projectPath);
  return [...paths];
}

function fileKey(mtimeMs: number, size: number): string {
  return `${mtimeMs}:${size}`;
}

function expireTitleOverride(id: string, domain: TitleDomain, token: number): void {
  if (domain === 'codex') {
    const current = getCodexTitleOverride(id);
    if (!current || current.token !== token) return;
    if (!clearCodexTitleOverride(id, token)) return;
    logger.info('title_override_expired', { sessionId: id, backend: 'codex' });
    notifySessionsChanged([id], { reparse: false });
    return;
  }
  const current = getTranscriptTitleOverride(id);
  if (!current || current.token !== token) return;
  if (!clearTranscriptTitleOverride(id, token)) return;
  logger.info('title_override_expired', { sessionId: id, backend: 'claude-code' });
  if (!started) return;
  const session = getSnapshot().sessions.get(id);
  if (!session) return;
  dirty.set(id, session.file);
  clearRetry(id);
  scheduleDirtyFlush();
}

function isFreshParser(session: ReadModelSession): boolean {
  return session.parserVersion === parserVersionFor(session.backend);
}

function isFreshIgnored(record: PersistedIgnored, key: string, backend: AgentBackend): boolean {
  return record.key === key && record.backend === backend && record.parserVersion === parserVersionFor(backend);
}

function rememberIgnored(id: string, record: PersistedIgnored): void {
  const previous = ignored.get(id);
  if (
    previous &&
    previous.key === record.key &&
    previous.file === record.file &&
    previous.backend === record.backend &&
    previous.parserVersion === record.parserVersion
  ) {
    return;
  }
  ignored.set(id, record);
  markIgnoredDirty(id);
}

function forgetIgnored(id: string): boolean {
  if (!ignored.delete(id)) return false;
  markIgnoredDirty(id);
  return true;
}

function hasFreshUnits(session: ReadModelSession): boolean {
  return session.units !== undefined && isFreshParser(session);
}

/** Whether a session file belongs to a project directory we could not list. */
function inUnreadableDir(file: string | undefined, dirs: Set<string>): boolean {
  if (!file) return false;
  for (const dir of dirs) {
    if (file === dir || file.startsWith(dir + path.sep)) return true;
  }
  return false;
}

type UnreadableDirsSource = () => Set<string> | null;

/**
 * Latest scan result kept in memory. Read-model visibility and failure
 * handling reuse it instead of re-listing directories on the main thread;
 * only Pass 1, reconcile and boot scans update it.
 */
let lastScanReadable = false;
let lastScanUnreadableDirs = new Set<string>();

function noteScan(scan: { readable: boolean; unreadableDirs: Set<string> }): void {
  lastScanReadable = scan.readable;
  lastScanUnreadableDirs = scan.unreadableDirs;
}

/** One snapshot per failure batch; `null` means every backend root is unreadable. */
function makeUnreadableDirsSource(): UnreadableDirsSource {
  const value: Set<string> | null = lastScanReadable ? lastScanUnreadableDirs : null;
  return () => value;
}

/**
 * A missing result may mean the file was deleted, or that the projects root
 * (or one project directory) is temporarily unreadable. Only the former may
 * remove a session. Uses the cached scan state, never a new walk.
 */
function canRemoveMissing(file: string, source?: UnreadableDirsSource): boolean {
  if (source) {
    const dirs = source();
    return dirs !== null && !inUnreadableDir(file, dirs);
  }
  return lastScanReadable && !inUnreadableDir(file, lastScanUnreadableDirs);
}

function summarySignature(session: ReadModelSession | undefined): string {
  if (!session) return '';
  const summary = session.summary;
  // Title and file size change with metadata rows (`custom-title` etc.) and
  // are broadcast through the empty-ids list signal, not as content changes.
  return [
    summary.projectPath,
    summary.createdAt ?? '',
    summary.updatedAt,
    summary.messageCount,
    summary.model ?? '',
    summary.permissionMode ?? '',
    summary.costUsd ?? '',
    summary.preview ?? '',
    summary.goal?.condition ?? '',
    summary.context?.usedTokens ?? '',
    summary.context?.maxTokens ?? '',
    // The live step and the turn marker are broadcast fields: without them in
    // the signature a turn stepping from one tool to the next (same message
    // count, same timestamps) would never reach a client.
    summary.activity ? JSON.stringify(summary.activity) : '',
    summary.turnEnded === true ? 'ended' : '',
  ].join('|');
}

/**
 * Semantic tail signature for content-change detection. File-key/version
 * changes alone (for example an appended custom-title row) do not alter this
 * projection and must not broadcast the session as a content change.
 */
function tailContentSignature(session: ReadModelSession | undefined): string {
  const tail = session?.tail;
  if (!tail) return '';
  return JSON.stringify({
    schemaVersion: tail.schemaVersion,
    items: tail.items,
    turns: tail.turns ?? null,
    branches: tail.branches,
    tasks: tail.tasks ?? null,
    metadataComplete: tail.metadataComplete,
    metadataPartial: tail.metadataPartial,
    metadataOmitted: tail.metadataOmitted ?? null,
    metadataIncomplete: tail.metadataIncomplete ?? false,
    hasMoreBefore: tail.hasMoreBefore,
    before: tail.before,
    historyTruncated: tail.historyTruncated ?? false,
    updatedItems: tail.updatedItems ?? null,
    updatedItemsComplete: tail.updatedItemsComplete,
    turnIdDigests: tail.turnIdDigests ?? null,
    turnIdsComplete: tail.turnIdsComplete,
    lastTurnId: tail.lastTurnId ?? null,
    chainId: tail.chainId ?? null,
    ringTruncated: tail.ringTruncated,
  });
}

/* -------------------------------- status --------------------------------- */

export function readModelStatus(): IndexStatus {
  return {
    ready,
    building,
    textBuilding,
    indexed,
    total,
    textIndexed,
    textTotal,
    pending: dirty.size + retries.size + pendingText.size,
    degraded:
      degraded ||
      storeFallback ||
      poolDisabled() ||
      contentLimitSkips > 0 ||
      skippedLongLinesCount() > 0 ||
      anyTruncatedSession(),
    builtAt,
  };
}

/**
 * The same metadata on list responses, so a client can tell a partial list
 * from the final one without racing `/api/index/status`.
 */
export function indexHeader(): string {
  const phase = building ? 'summary' : textBuilding ? 'text' : 'idle';
  return `epoch=${epoch};building=${building ? 1 : 0};phase=${phase};ready=${ready ? 1 : 0}`;
}

/* ------------------------------- broadcast ------------------------------- */

function flushBroadcast(): void {
  if (broadcastTimer) {
    clearTimeout(broadcastTimer);
    broadcastTimer = null;
  }
  const ids = [...changedIds];
  changedIds.clear();
  epoch += 1;
  notifySessions(ids);
}

function scheduleBroadcast(immediate = false): void {
  if (immediate) {
    flushBroadcast();
    return;
  }
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    flushBroadcast();
  }, PASS1_BATCH_BROADCAST_MS);
  broadcastTimer.unref?.();
}

/* ------------------------------ persistence ------------------------------ */

function schedulePersist(): void {
  if (!hasPendingPersist() || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistNow();
  }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

function canPersistNow(): boolean {
  return !building && !textBuilding && !loading;
}

function restoreDirty(
  sessionIds: readonly string[],
  ignoredIds: readonly string[],
  paths: boolean,
  touch: boolean,
  tailIds: readonly string[] = [],
  tailMetaKeys: readonly string[] = [],
): void {
  for (const id of sessionIds) dirtySessionIds.add(id);
  for (const id of ignoredIds) dirtyIgnoredIds.add(id);
  for (const id of tailIds) dirtyTailIds.add(id);
  for (const key of tailMetaKeys) dirtyTailMetaKeys.add(key);
  if (paths) dirtyPaths = true;
  if (touch) dirtyTouch = true;
}

async function persistLegacyJsonOnce(): Promise<boolean> {
  const sessionIds = [...dirtySessionIds];
  dirtySessionIds.clear();
  const ignoredIds = [...dirtyIgnoredIds];
  dirtyIgnoredIds.clear();
  const tailIds = [...dirtyTailIds];
  dirtyTailIds.clear();
  const tailMetaKeys = [...dirtyTailMetaKeys];
  dirtyTailMetaKeys.clear();
  const paths = dirtyPaths;
  dirtyPaths = false;
  const touch = dirtyTouch;
  dirtyTouch = false;
  if (
    sessionIds.length === 0 &&
    ignoredIds.length === 0 &&
    tailIds.length === 0 &&
    tailMetaKeys.length === 0 &&
    !paths &&
    !touch
  ) {
    return true;
  }
  const payload = buildPersisted(getSnapshot(), ignored);
  const ok = await savePersisted(payload);
  if (ok) {
    builtAt = payload.builtAt;
    return true;
  }
  restoreDirty(sessionIds, ignoredIds, paths, touch, tailIds, tailMetaKeys);
  schedulePersist();
  return false;
}

function storeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Primary SQLite result codes a retry cannot fix: permissions, out of memory,
 * readonly, I/O error, corruption, disk full, cannot open, not a database.
 * `node:sqlite` exposes the primary code in the low byte of its numeric
 * `errcode` (extended codes keep the same low byte) and its message carries
 * no `SQLITE_` prefix, so structured fields are checked first.
 */
const FATAL_SQLITE_PRIMARY_CODES = new Set([3, 7, 8, 10, 11, 13, 14, 26]);
const FATAL_SQLITE_MESSAGE =
  /SQLITE_(CORRUPT|NOTADB|FULL|IOERR|READONLY|PERM|CANTOPEN|NOMEM)|database disk image is malformed|file is not a database|disk is full|attempt to write a readonly database|unable to open database|out of memory/i;

function isFatalSqliteCode(value: unknown): boolean {
  if (typeof value === 'number' && Number.isFinite(value)) return FATAL_SQLITE_PRIMARY_CODES.has(value & 0xff);
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return FATAL_SQLITE_PRIMARY_CODES.has(Number(value) & 0xff);
  }
  return false;
}

/** SQLite errors a retry cannot fix: corruption, disk full, I/O, permissions. */
export function isNonRetryableStoreError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const record = error as { errcode?: unknown; code?: unknown };
    if (isFatalSqliteCode(record.errcode)) return true;
    if (
      typeof record.code === 'string' &&
      /^SQLITE_(CORRUPT|NOTADB|FULL|IOERR|READONLY|PERM|CANTOPEN|NOMEM)/i.test(record.code)
    ) {
      return true;
    }
  }
  return FATAL_SQLITE_MESSAGE.test(storeErrorMessage(error));
}

async function persistSqliteOnce(client: ReadModelStoreClient): Promise<boolean> {
  const sessionIds = [...dirtySessionIds];
  dirtySessionIds.clear();
  const ignoredIds = [...dirtyIgnoredIds];
  dirtyIgnoredIds.clear();
  const tailIds = [...dirtyTailIds];
  dirtyTailIds.clear();
  const tailMetaKeys = [...dirtyTailMetaKeys];
  dirtyTailMetaKeys.clear();
  const paths = dirtyPaths;
  dirtyPaths = false;
  const touch = dirtyTouch;
  dirtyTouch = false;
  if (
    sessionIds.length === 0 &&
    ignoredIds.length === 0 &&
    tailIds.length === 0 &&
    tailMetaKeys.length === 0 &&
    !paths &&
    !touch
  ) {
    return true;
  }
  const builtAtValue = new Date().toISOString();
  const snap = getSnapshot();
  // Capture only the dirty rows: a commit never serializes the whole corpus.
  // Anything marked dirty again while this batch is in flight stays queued.
  const batch: StoreWriteBatch = {
    sessions: sessionIds.map((id) => ({ id, record: snap.sessions.get(id) ?? null })),
    ignored: ignoredIds.map((id) => ({ id, record: ignored.get(id) ?? null })),
    tails: tailIds.map((id) => {
      const session = snap.sessions.get(id);
      if (!session?.tail || !session.tailMetaVersion || !session.tailContentOrder) {
        return { id, record: null };
      }
      return {
        id,
        record: {
          metaVersion: session.tailMetaVersion,
          contentOrder: session.tailContentOrder,
          tail: session.tail,
          updatedAt: session.tailUsedAt ?? Date.now(),
        },
      };
    }),
    ...(tailMetaKeys.length > 0
      ? {
          tailMetas: tailMetaKeys.map((key) => {
            const separator = key.indexOf('\u0000');
            const id = separator >= 0 ? key.slice(0, separator) : key;
            const metaVersion = separator >= 0 ? key.slice(separator + 1) : '*';
            if (metaVersion === '*') return { id, metaVersion: '', meta: null };
            const meta = tailMetaMemory.get(key);
            return {
              id,
              metaVersion,
              meta: meta && meta.metaVersion === metaVersion ? meta.meta : null,
            };
          }),
        }
      : {}),
    ...(paths || sessionIds.length > 0 ? { discoveredPaths: collectDiscoveredPaths() } : {}),
    builtAt: builtAtValue,
  };
  try {
    const result = await client.writeBatch(batch);
    storeWriteFailures = 0;
    builtAt = builtAtValue;
    // SQLite budget eviction must also drop the corresponding memory caches.
    for (const id of result.evictedTailIds ?? []) {
      const session = snap.sessions.get(id);
      if (!session) continue;
      if (session.tail) tailMemoryBytes -= session.tail.staticBytes;
      delete session.tail;
      delete session.tailUsedAt;
    }
    for (const key of result.evictedTailMetaKeys ?? []) {
      tailMetaMemory.delete(key);
      tailMetaBytes -= tailMetaSizes.get(key) ?? 0;
      tailMetaSizes.delete(key);
    }
    if (tailMetaBytes < 0) tailMetaBytes = 0;
    return true;
  } catch (error) {
    restoreDirty(sessionIds, ignoredIds, paths, touch, tailIds, tailMetaKeys);
    if (!client.isAvailable()) {
      console.warn('[read-model] SQLite 存储不可用，回退到旧 JSON 投影', error);
      await fallbackToLegacyJson('worker-exited', error);
      return persistLegacyJsonOnce();
    }
    storeWriteFailures += 1;
    const fatal = isNonRetryableStoreError(error);
    if (fatal || storeWriteFailures >= MAX_STORE_WRITE_FAILURES) {
      console.warn('[read-model] SQLite 写入持续失败，回退到旧 JSON 投影', {
        code: fatal ? 'write-fatal' : 'write-failed',
        failures: storeWriteFailures,
        message: storeErrorMessage(error),
      });
      await fallbackToLegacyJson(fatal ? 'write-fatal' : 'write-failed', error);
      return persistLegacyJsonOnce();
    }
    console.warn('[read-model] 写入 SQLite 投影失败，保留脏数据等待重试', {
      attempt: storeWriteFailures,
      maxAttempts: MAX_STORE_WRITE_FAILURES,
      message: storeErrorMessage(error),
    });
    schedulePersist();
    return false;
  }
}

async function persistOnce(): Promise<boolean> {
  if (!hasPendingPersist()) return true;
  const client = storeClient;
  if (storeMode === 'sqlite') {
    if (storeReady && client && client.isAvailable()) {
      return persistSqliteOnce(client);
    }
    // Never write legacy JSON while still reporting sqlite: every actual
    // fallback path must publish its reason, degraded status and write budget.
    const reason = storeReady ? 'worker-exited' : 'store-not-ready';
    const error = new Error(storeReady ? 'read-model store worker is unavailable' : 'read-model store is not ready');
    console.warn('[read-model] SQLite 存储不可用，回退到旧 JSON 投影', error);
    await fallbackToLegacyJson(reason, error);
    return persistLegacyJsonOnce();
  }
  return persistLegacyJsonOnce();
}

async function persistNow(): Promise<void> {
  if (persistRunning) {
    persistAgain = true;
    await persistRunning;
    if (persistDrain && hasPendingPersist() && canPersistNow()) await persistNow();
    return;
  }
  if (!canPersistNow()) {
    schedulePersist();
    return;
  }
  if (!hasPendingPersist()) return;
  const running = (async () => {
    for (;;) {
      persistAgain = false;
      const ok = await persistOnce();
      if (!ok) break;
      if (!persistAgain && !(persistDrain && hasPendingPersist())) break;
      if (!canPersistNow()) {
        schedulePersist();
        break;
      }
    }
  })();
  persistRunning = running;
  try {
    await running;
  } finally {
    persistRunning = null;
  }
  // Changes that landed while the batch was committing are re-queued through
  // the normal debounce; shutdown drains them explicitly.
  if (hasPendingPersist() && !persistTimer && !persistDrain) schedulePersist();
}

async function fallbackToLegacyJson(code: string, error: unknown): Promise<void> {
  if (storeMode === 'json') return;
  const client = storeClient;
  storeClient = null;
  storeReady = false;
  storeMode = 'json';
  storeFallback = true;
  storeFallbackReason = code;
  storeWriteFailures = 0;
  if (client) {
    try {
      // Close/checkpoint the single writer cleanly before the JSON fallback
      // takes over; a stuck worker is terminated by close()'s own timeout.
      await client.close();
    } catch {
      client.dispose();
    }
  }
  console.warn('[read-model] 已切换到旧 JSON 投影回退', {
    code,
    message: storeErrorMessage(error),
  });
}

/* -------------------------------- helpers -------------------------------- */

function removeSession(id: string): boolean {
  clearSessionTitleState(id);
  pendingText.delete(id);
  pendingTail.delete(id);
  tailAttempted.delete(id);
  tailUnavailable.delete(id);
  const hadTail = clearSessionTail(id, false);
  if (hadTail || dirtyTailIds.has(id)) {
    markTailDirty(id);
    dirtyTailMetaKeys.add(`${id}\u0000*`);
  }
  abandoned.delete(id);
  forgetAppendCursor(id);
  // A retry can exist without a snapshot row (the first parse never
  // succeeded); remove it before the row check or it stays in `pending`.
  const retry = retries.get(id);
  if (retry) {
    if (retry.timer) clearTimeout(retry.timer);
    retries.delete(id);
  }
  const existing = getSnapshot().sessions.get(id);
  if (!existing) return false;
  if (existing.units) removeProjectionUnits(existing.units);
  getSnapshot().sessions.delete(id);
  changedIds.add(id);
  markSessionDirty(id);
  return true;
}

function clearRetry(id: string): void {
  const retry = retries.get(id);
  if (!retry) return;
  if (retry.timer) clearTimeout(retry.timer);
  retries.delete(id);
}

function scheduleRetry(id: string, file: string, key: string, backend?: AgentBackend): void {
  pendingText.delete(id);
  const previous = retries.get(id);
  // A second failure for the same id replaces its pending timer instead of
  // stacking one; otherwise an old timer can requeue an abandoned file.
  if (previous?.timer) clearTimeout(previous.timer);
  // The timer callback keeps the attempt count, so a file that keeps failing
  // actually backs off and reaches the cap instead of restarting at 1.
  const attempts = (previous?.attempts ?? 0) + 1;
  const retryKey = previous?.key || key;
  const retryBackend = backend ?? previous?.backend;
  if (attempts > MAX_RETRY_ATTEMPTS) {
    // Give up on these exact bytes; reconcile must not requeue them every
    // minute. A changed key (new mtime/size) clears this.
    retries.delete(id);
    abandoned.set(id, retryKey);
    degraded = true;
    return;
  }
  const timer = setTimeout(
    () => {
      retries.set(id, { attempts, timer: null, key: retryKey, backend: retryBackend });
      dirty.set(id, file);
      scheduleDirtyFlush(0);
    },
    Math.min(30_000, retryBaseMs * 2 ** (attempts - 1)),
  );
  timer.unref?.();
  retries.set(id, { attempts, timer, key: retryKey, backend: retryBackend });
  degraded = true;
}

/**
 * Drop text requests that are already satisfied or no longer eligible. A dirty
 * flush can set `units` while an id is still queued here; without this, a text
 * pass that finds no work would be restarted forever by `refreshVisibility`.
 */
function prunePendingText(): void {
  for (const id of pendingText) {
    const session = getSnapshot().sessions.get(id);
    if (
      !session ||
      hasFreshUnits(session) ||
      session.summary.messageCount <= 0 ||
      !session.substantive ||
      abandoned.has(id)
    ) {
      pendingText.delete(id);
    }
  }
}

/** Projects whose text should be collected, from the current config. */
function scanVisiblePaths(): Set<string> {
  return knownProjectPaths();
}

/** Update one session's pending text/tail membership from memory only. */
function updateSessionPending(session: ReadModelSession, rootReadable: boolean): { changed: boolean; queued: boolean } {
  const id = session.id;
  const pathClass = classifyProjectPath(session.summary.projectPath);
  // Not ready / unknown paths keep their text, tail and pending work until the
  // authoritative layout resolves them; only an explicit hidden classification
  // clears internal projections.
  if (pathClass === 'pending') return { changed: false, queued: false };
  const visible = pathClass === 'visible';
  let changed = false;
  if (session.units && !visible) {
    removeProjectionUnits(session.units);
    session.units = undefined;
    delete session.unitsTruncated;
    delete session.unitsDropped;
    pendingText.delete(id);
    changed = true;
    markSessionDirty(id);
  } else if (!session.units && (session.unitsTruncated || session.unitsDropped !== undefined)) {
    delete session.unitsTruncated;
    delete session.unitsDropped;
    changed = true;
    markSessionDirty(id);
  }
  if ((session.tail || session.tailMetaVersion || session.tailContentOrder) && !visible) {
    if (session.tail) tailMemoryBytes -= session.tail.staticBytes;
    delete session.tail;
    delete session.tailMetaVersion;
    delete session.tailContentOrder;
    delete session.tailUsedAt;
    clearTailMetaMemoryForSession(id);
    markTailDirty(id);
    dirtyTailMetaKeys.add(`${id}\u0000*`);
    detailVersions().forget(id);
    changed = true;
  }
  let queued = false;
  const inLockedDir = lastScanReadable && inUnreadableDir(session.file, lastScanUnreadableDirs);
  if (
    rootReadable &&
    !inLockedDir &&
    !hasFreshUnits(session) &&
    session.summary.messageCount > 0 &&
    session.substantive &&
    visible &&
    !retries.has(id) &&
    // Abandoned bytes cannot succeed without a new file version; queueing
    // them again would restart an empty text pass forever. Compare by id,
    // not snapshot key: the failed bytes may be newer than the last
    // successful parse.
    !abandoned.has(id)
  ) {
    if (!pendingText.has(id)) queued = true;
    pendingText.add(id);
  } else {
    pendingText.delete(id);
  }
  const needsTail =
    needsTailBackfill(session) &&
    !inLockedDir &&
    visible &&
    rootReadable &&
    hasFreshUnits(session) &&
    session.summary.messageCount > 0 &&
    session.substantive &&
    !retries.has(id) &&
    tailAttempted.get(id) !== session.key &&
    tailUnavailable.get(id)?.key !== session.key &&
    (!abandoned.has(id) || abandoned.get(id) !== session.key);
  if (needsTail) {
    if (!pendingTail.has(id)) queued = true;
    pendingTail.add(id);
  } else {
    pendingTail.delete(id);
  }
  return { changed, queued };
}

function kickPendingPasses(rootReadable: boolean): void {
  if (!rootReadable || !ready || building) return;
  if (pendingText.size > 0) void startTextPass();
  if (pendingTail.size > 0) void startTailPass();
}

/**
 * Global visibility recompute for config/project changes, discovery and
 * reconcile. Reads only the in-memory layout and scan snapshot; no file probe.
 */
function refreshVisibility(): boolean {
  refreshLayoutConfig();
  const rootReadable = lastScanReadable;
  let changed = false;
  for (const session of getSnapshot().sessions.values()) {
    changed = updateSessionPending(session, rootReadable).changed || changed;
  }
  for (const [id, entry] of tailUnavailable) {
    const session = getSnapshot().sessions.get(id);
    if (!session || session.key !== entry.key) tailUnavailable.delete(id);
  }
  prunePendingText();
  kickPendingPasses(rootReadable);
  if (changed) schedulePersist();
  return changed;
}

/** Incremental visibility update for one session added, changed or removed. */
function noteSessionVisibility(id: string): void {
  const session = getSnapshot().sessions.get(id);
  if (!session) {
    pendingText.delete(id);
    pendingTail.delete(id);
    return;
  }
  const rootReadable = lastScanReadable;
  const { changed } = updateSessionPending(session, rootReadable);
  const blocked = tailUnavailable.get(id);
  if (blocked && session.key !== blocked.key) tailUnavailable.delete(id);
  if (changed) schedulePersist();
  kickPendingPasses(rootReadable);
}

let tailPassPausedForTests = false;
export function __setTailPassPausedForTests(paused: boolean): void {
  tailPassPausedForTests = paused;
}

function startTailPass(): Promise<void> {
  if (tailPassPausedForTests) return Promise.resolve();
  if (tailPassPromise) return tailPassPromise;
  const run = (async () => {
    if (building) return;
    const startedAt = Date.now();
    const attemptedThisPass = new Set<string>();
    let processed = 0;
    let ready = 0;
    let unavailable = 0;
    // One low-priority job at a time, most recently updated first. New
    // requests arriving mid-pass (for example from the watcher or an open)
    // join the same pass instead of waiting for the next refresh.
    logger.info('tail_backfill', { phase: 'start', pending: pendingTail.size });
    for (;;) {
      if (building) break;
      const candidates = [...pendingTail]
        .filter((id) => !attemptedThisPass.has(id))
        .map((id) => getSnapshot().sessions.get(id))
        .filter((session): session is ReadModelSession => !!session && needsTailBackfill(session))
        .filter((session) => !tailReads.has(session.id))
        .sort((a, b) => (b.summary.updatedAt ?? '').localeCompare(a.summary.updatedAt ?? ''));
      pendingTail.clear();
      if (candidates.length === 0) break;
      for (let index = 0; index < candidates.length; index += 1) {
        const session = candidates[index]!;
        if (building) {
          for (let rest = index; rest < candidates.length; rest += 1) {
            pendingTail.add(candidates[rest]!.id);
          }
          break;
        }
        const current = getSnapshot().sessions.get(session.id);
        if (!current || !needsTailBackfill(current)) continue;
        if (tailReads.has(session.id)) continue;
        if (tailAttempted.get(session.id) === current.key) continue;
        if (attemptedThisPass.has(session.id)) continue;
        attemptedThisPass.add(session.id);
        const outcome = await ensureModelTail(session.id, { background: true });
        const after = getSnapshot().sessions.get(session.id);
        processed += 1;
        if (outcome.status === 'ready') {
          tailAttempted.delete(session.id);
          ready += 1;
        } else if (outcome.status === 'unavailable' && after) {
          tailAttempted.set(session.id, after.key);
          unavailable += 1;
        } else if (outcome.status === 'missing' && after) {
          tailAttempted.set(session.id, after.key);
        }
        // busy/superseded stay unmarked so a later pass or open retries.
        // Yield between candidates so health checks and detail requests share
        // the main thread during a long backfill.
        await yieldToLoop();
      }
    }
    logger.info('tail_backfill', {
      phase: 'done',
      processed,
      ready,
      unavailable,
      elapsedMs: Date.now() - startedAt,
    });
  })()
    .catch((error: unknown) => {
      console.warn('[read-model] 尾投影回填失败', error);
    })
    .finally(() => {
      tailPassPromise = null;
      scheduleBroadcast();
      schedulePersist();
    });
  tailPassPromise = run;
  return run;
}

function noteProjectionFailure(reason: 'oversized' | 'incomplete', detail?: string): void {
  if (reason === 'oversized') {
    tailMetrics.oversizedTails += 1;
    if (detail?.startsWith('latest-')) tailMetrics.windowOversizedLatest += 1;
  } else {
    tailMetrics.incompleteTails += 1;
  }
}

function noteProjectedTail(id: string, tail: ProjectedTail, diagnostics: TailWindowDiagnostics): void {
  tailMetrics.projectedTails += 1;
  if (tail.ringTruncated) tailMetrics.ringTruncatedTails += 1;
  if (tail.metadataIncomplete) tailMetrics.metadataIncompleteTails += 1;
  if (tail.hasMoreBefore) tailMetrics.windowTrims += 1;
  if (!tail.updatedItemsComplete) tailMetrics.updatedDropped += 1;
  logger.debug('tail_window', {
    sessionId: id,
    ...(diagnostics.reason ? { reason: diagnostics.reason } : {}),
    requested: diagnostics.requested,
    keptRows: diagnostics.keptRows,
    droppedRows: diagnostics.droppedRows,
    updatedItemsComplete: diagnostics.updatedItemsComplete,
  });
}

function markTailUnavailable(
  id: string,
  key: string,
  reason: 'oversized' | 'incomplete' | 'parse-failed',
  detail?: string,
): void {
  tailUnavailable.set(id, { key, reason, ...(detail ? { detail } : {}) });
}

function logTailUnavailable(
  id: string,
  reason: 'oversized' | 'incomplete' | 'uncertified' | 'parse-failed' | 'budget',
  detail?: string,
): void {
  logger.info('tail_unavailable', {
    sessionId: id,
    reason,
    ...(detail ? { detail } : {}),
  });
}

interface ApplyBoundedResult {
  applied: boolean;
  superseded?: boolean;
  absent?: boolean;
  failure?: { reason: 'oversized' | 'incomplete'; detail?: string };
}

/**
 * Apply one certified bounded tail parse to the in-memory projection. The
 * worker returns the file metadata snapshot captured in the same read; a
 * result from a superseded snapshot is dropped rather than published under a
 * newer order. No live stat happens on the main thread.
 */
function applyBoundedTailResult(
  id: string,
  result: Extract<BoundedTailResult, { ok: true }>,
  isCurrent: () => boolean,
): ApplyBoundedResult {
  if (!isCurrent()) return { applied: false, superseded: true };
  const session = getSnapshot().sessions.get(id);
  if (!session || !isListableTail(session)) return { applied: false, absent: true };
  const parserVersion = parserVersionFor(session.backend);
  const inputs = tailVersionInputsForResult(parserVersion, result);
  if (!inputs) return { applied: false };
  assignFileMeta(session, {
    fileIdentity: result.fileIdentity,
    key: session.key,
    ...(result.subagentsDigest ? { subagentsDigest: result.subagentsDigest } : {}),
    ...(result.turnDurationsDigest ? { turnDurationsDigest: result.turnDurationsDigest } : {}),
  });
  const version = detailVersions().registerCurrent(id, inputs);
  const projected = projectTail({
    summary: session.summary,
    tail: result.tail,
    ...(result.metadataIncomplete ? { metadataIncomplete: true } : {}),
  });
  if (!projected.ok) {
    noteProjectionFailure(projected.reason, projected.detail);
    return {
      applied: false,
      failure: { reason: projected.reason, detail: projected.detail },
    };
  }
  const tail = projected.tail;
  noteProjectedTail(id, tail, projected.diagnostics);
  if (session.tail) {
    tailMemoryBytes -= session.tail.staticBytes;
    if (tailMemoryBytes < 0) tailMemoryBytes = 0;
  }
  session.tail = tail;
  session.tailMetaVersion = version.metaVersion;
  session.tailContentOrder = version.contentOrder;
  session.tailUsedAt = Date.now();
  tailMemoryBytes += tail.staticBytes;
  enforceTailMemoryBudget(id);
  tailAttempted.delete(id);
  tailUnavailable.delete(id);
  markTailDirty(id);
  markSessionDirty(id);
  changedIds.add(id);
  noteSessionVisibility(id);
  if (!isCurrent()) return { applied: false, superseded: true };
  if (tailSettledListener) {
    tailSettledListener(id, tailSettledInfoFor(tail, version.metaVersion, version.contentOrder));
  }
  return { applied: true };
}

function startTailRun(id: string, background: boolean): TailRun {
  const run: TailRun = {
    promise: Promise.resolve({ status: 'superseded' }),
    priority: !background,
    background,
    cancelled: false,
  };
  tailReads.set(id, run);
  const promise = runTail(id, run, background);
  run.promise = promise;
  void promise.finally(() => {
    if (tailReads.get(id) === run) tailReads.delete(id);
    // Only the one finished session can change eligibility here; a global
    // visibility walk per run turned a long backfill into O(N^2) work.
    if (!background) noteSessionVisibility(id);
  });
  return run;
}

async function runTail(id: string, run: TailRun, background: boolean): Promise<TailEnsureOutcome> {
  const isCurrent = (): boolean => !run.cancelled && tailReads.get(id) === run;
  let fallback: { reason: 'incomplete' | 'uncertified' | 'parse-failed' | 'budget'; detail?: string } | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!isCurrent()) return { status: 'superseded' };
    const current = getSnapshot().sessions.get(id);
    if (!current || !isListableTail(current)) return { status: 'missing' };
    if (hasCurrentTail(current)) return { status: 'ready' };
    let bounded: BoundedTailResult | null = null;
    try {
      bounded = await boundedTailInPool({
        file: current.file,
        sessionId: id,
        profile: readModelProfileFor(current.backend),
        priority: run.priority,
        tier: run.priority ? 'interactive' : 'background',
      });
    } catch (error) {
      if (isCanceledError(error)) {
        tailMetrics.boundedCanceled += 1;
        logger.info('tail_read_canceled', { sessionId: id, priority: run.priority });
        return { status: 'superseded' };
      }
      if (!isCurrent()) return { status: 'superseded' };
      if (isQueueFullError(error)) {
        tailMetrics.boundedBusy += 1;
        logger.debug('tail_read_busy', { sessionId: id, priority: run.priority });
        return { status: 'busy' };
      }
      tailMetrics.boundedFailed += 1;
      if (run.priority) {
        tailMetrics.boundedUnavailable += 1;
        const detail = 'bounded-worker-failed';
        logTailUnavailable(id, 'parse-failed', detail);
        return { status: 'unavailable', reason: 'parse-failed', detail };
      }
      fallback = { reason: 'parse-failed', detail: 'bounded-worker-failed' };
      break;
    }
    if (!isCurrent()) return { status: 'superseded' };
    if (!bounded) {
      tailMetrics.boundedFailed += 1;
      if (run.priority) {
        tailMetrics.boundedUnavailable += 1;
        const detail = 'bounded-empty';
        logTailUnavailable(id, 'parse-failed', detail);
        return { status: 'unavailable', reason: 'parse-failed', detail };
      }
      fallback = { reason: 'parse-failed', detail: 'bounded-empty' };
      break;
    }
    tailMetrics.boundedReads += 1;
    tailMetrics.boundedBytesRead += bounded.bytesRead ?? 0;
    if (bounded.ok) {
      tailMetrics.boundedOk += 1;
      if (bounded.truncated) tailMetrics.boundedTruncated += 1;
      const applied = applyBoundedTailResult(id, bounded, isCurrent);
      if (applied.superseded || !isCurrent()) return { status: 'superseded' };
      if (applied.applied) {
        if (!background) {
          scheduleBroadcast(true);
          schedulePersist();
        }
        return { status: 'ready' };
      }
      if (applied.absent) return { status: 'missing' };
      if (applied.failure) {
        const failure = applied.failure;
        if (failure.reason === 'oversized') {
          const after = getSnapshot().sessions.get(id);
          if (after) markTailUnavailable(id, after.key, 'oversized', failure.detail);
          if (run.priority) tailMetrics.boundedUnavailable += 1;
          logTailUnavailable(id, 'oversized', failure.detail);
          return {
            status: 'unavailable',
            reason: 'oversized',
            ...(failure.detail ? { detail: failure.detail } : {}),
          };
        }
        // The bounded suffix parsed cleanly but its projection cannot advertise
        // the newest turn within budget. Re-parsing the whole file produces the
        // same tail window and burns the main thread on a deterministic failure;
        // keep the session unavailable until its bytes or projection inputs move.
        const after = getSnapshot().sessions.get(id);
        if (after) markTailUnavailable(id, after.key, 'incomplete', failure.detail);
        if (run.priority) tailMetrics.boundedUnavailable += 1;
        logTailUnavailable(id, 'incomplete', failure.detail);
        return {
          status: 'unavailable',
          reason: 'incomplete',
          ...(failure.detail ? { detail: failure.detail } : {}),
        };
      }
      // The file changed after the read started; retry once with the newer
      // snapshot before deciding the priority outcome or background fallback.
      if (attempt === 1) {
        if (run.priority) {
          tailMetrics.boundedUnavailable += 1;
          logTailUnavailable(id, 'budget', 'version-changed');
          return { status: 'unavailable', reason: 'budget', detail: 'version-changed' };
        }
        fallback = { reason: 'budget', detail: 'version-changed' };
        break;
      }
      continue;
    }
    if (bounded.reason === 'changed') {
      tailMetrics.boundedChanged += 1;
      if (attempt === 1) {
        if (run.priority) {
          tailMetrics.boundedUnavailable += 1;
          logTailUnavailable(id, 'budget', 'version-changed');
          return { status: 'unavailable', reason: 'budget', detail: 'version-changed' };
        }
        fallback = { reason: 'budget', detail: 'version-changed' };
        break;
      }
      continue;
    }
    if (bounded.reason === 'missing') {
      tailMetrics.boundedFailed += 1;
      if (canRemoveMissing(current.file)) removeSession(id);
      return { status: 'missing' };
    }
    if (bounded.reason === 'uncertified') {
      tailMetrics.boundedUncertified += 1;
      if (run.priority) {
        tailMetrics.boundedUnavailable += 1;
        const detail = bounded.detail ?? 'bounded-uncertified';
        logTailUnavailable(id, 'uncertified', detail);
        return { status: 'unavailable', reason: 'uncertified', detail };
      }
      fallback = { reason: 'uncertified', ...(bounded.detail ? { detail: bounded.detail } : {}) };
      break;
    }
    tailMetrics.boundedFailed += 1;
    const detail = bounded.detail ?? 'bounded-unreadable';
    if (run.priority) {
      tailMetrics.boundedUnavailable += 1;
      logTailUnavailable(id, 'parse-failed', detail);
      return { status: 'unavailable', reason: 'parse-failed', detail };
    }
    fallback = { reason: 'parse-failed', detail };
    break;
  }

  if (!isCurrent()) return { status: 'superseded' };
  if (run.priority) {
    const reason = fallback?.reason ?? 'parse-failed';
    const detail = fallback?.detail ?? 'bounded-exhausted';
    tailMetrics.boundedUnavailable += 1;
    logTailUnavailable(id, reason, detail);
    return { status: 'unavailable', reason, detail };
  }
  const current = getSnapshot().sessions.get(id);
  if (!current || !isListableTail(current)) return { status: 'missing' };
  if (hasCurrentTail(current)) return { status: 'ready' };
  if (!isCurrent()) return { status: 'superseded' };
  tailMetrics.boundedFallbacks += 1;
  logger.info('tail_fallback', {
    sessionId: id,
    reason: fallback?.reason ?? 'parse-failed',
    ...(fallback?.detail ? { detail: fallback.detail } : {}),
    action: 'full-parse',
  });
  try {
    await indexFile({ file: current.file, id, backend: current.backend }, true, undefined, true, 'background');
  } catch {
    if (!isCurrent()) return { status: 'superseded' };
    const detail = 'index-parse-failed';
    logTailUnavailable(id, 'parse-failed', detail);
    return { status: 'unavailable', reason: 'parse-failed', detail };
  }
  if (!isCurrent()) return { status: 'superseded' };
  const after = getSnapshot().sessions.get(id);
  if (after && hasCurrentTail(after)) {
    tailAttempted.delete(id);
    return { status: 'ready' };
  }
  if (after) tailAttempted.set(id, after.key);
  const blocked = after ? tailUnavailable.get(id) : undefined;
  if (after && blocked && blocked.key === after.key) {
    logTailUnavailable(id, blocked.reason, blocked.detail);
    return {
      status: 'unavailable',
      reason: blocked.reason,
      ...(blocked.detail ? { detail: blocked.detail } : {}),
    };
  }
  const reason = fallback?.reason ?? 'parse-failed';
  const detail = fallback?.detail ?? 'index-fallback-failed';
  logTailUnavailable(id, reason, detail);
  return { status: 'unavailable', reason, detail };
}

/**
 * Interaction-driven tail read: one shared bounded suffix read per session,
 * writing the certified versioned projection back. A priority request replaces
 * a background run for the same id synchronously; only background runs fall
 * back to a full index parse for an uncertified suffix.
 */
export async function ensureModelTail(id: string, options: { background?: boolean } = {}): Promise<TailEnsureOutcome> {
  const background = options.background === true;
  const priority = !background;
  let replaced = false;
  const existing = tailReads.get(id);
  if (existing) {
    if (background || existing.priority) {
      logger.info('tail_read_superseded', {
        sessionId: id,
        from: priority ? 'priority' : 'background',
        outcome: 'joined',
      });
      return existing.promise;
    }
    existing.cancelled = true;
    if (tailReads.get(id) === existing) tailReads.delete(id);
    cancelTailSession(id);
    cancelIndexSession(id);
    logger.info('tail_read_superseded', { sessionId: id, from: 'background', outcome: 'replaced' });
    replaced = true;
  }
  let session = getSnapshot().sessions.get(id);
  if (!session || !isListableTail(session)) return { status: 'missing' };
  if (priority && session.tail) {
    // Interactive opens check the stored metadata snapshot inside the tail
    // worker lane before treating an in-memory projection as current.
    await validateModelTailForOpen(id);
    session = getSnapshot().sessions.get(id);
    if (!session || !isListableTail(session)) return { status: 'missing' };
  }
  if (hasCurrentTail(session)) return { status: 'ready' };
  const blocked = tailUnavailable.get(id);
  if (blocked && blocked.key === session.key) {
    return {
      status: 'unavailable',
      reason: blocked.reason,
      ...(blocked.detail ? { detail: blocked.detail } : {}),
    };
  }
  if (priority && !replaced) cancelIndexSession(id);
  pendingTail.delete(id);
  return startTailRun(id, background).promise;
}

/**
 * Promote a background tail run to an active priority run synchronously so a
 * watch open never waits behind the low-priority backfill for the same id.
 */
export function promoteModelTail(id: string): boolean {
  const existing = tailReads.get(id);
  if (!existing || existing.priority) return false;
  existing.cancelled = true;
  if (tailReads.get(id) === existing) tailReads.delete(id);
  cancelTailSession(id);
  cancelIndexSession(id);
  logger.info('tail_read_superseded', { sessionId: id, from: 'background', outcome: 'cancel-requested' });
  const session = getSnapshot().sessions.get(id);
  if (!session || !isListableTail(session) || hasCurrentTail(session)) return true;
  pendingTail.delete(id);
  startTailRun(id, false);
  return true;
}

/* ------------------------------- indexing -------------------------------- */

interface IndexEntry {
  id: string;
  file: string;
  backend: AgentBackend;
  /** Scan-provided stat hint; absent for dirty/text passes where the worker stats. */
  mtimeMs?: number;
  size?: number;
}

export interface ParsedTitleDecision {
  accept: boolean;
  clearOverrideToken?: number;
  advanceWatermark: boolean;
  reason?: 'watermark' | 'write-key' | 'override';
}

function decideParsedTitle(
  entry: Pick<IndexEntry, 'id' | 'backend'>,
  parsedKey: FileKey | null,
  parsedTitle: string,
): ParsedTitleDecision {
  const watermark = getTranscriptTitleWatermark(entry.id);
  if (parsedKey && watermark && compareFileKeys(parsedKey, watermark.key) < 0) {
    return { accept: false, advanceWatermark: false, reason: 'watermark' };
  }
  const override = entry.backend === 'codex' ? undefined : getTranscriptTitleOverride(entry.id);
  if (!override) return { accept: true, advanceWatermark: parsedKey !== null };
  if (override.writeKey) {
    if (parsedKey && compareFileKeys(parsedKey, override.writeKey) >= 0) {
      return { accept: true, clearOverrideToken: override.token, advanceWatermark: true };
    }
    if (!parsedKey && parsedTitle === override.title) {
      return { accept: true, clearOverrideToken: override.token, advanceWatermark: false };
    }
    return { accept: false, advanceWatermark: false, reason: 'write-key' };
  }
  if (parsedTitle === override.title) {
    return {
      accept: true,
      clearOverrideToken: override.token,
      advanceWatermark: parsedKey !== null,
    };
  }
  if (parsedKey && override.baseKey) {
    if (compareFileKeys(parsedKey, override.baseKey) <= 0) {
      return { accept: false, advanceWatermark: false, reason: 'override' };
    }
    return { accept: true, clearOverrideToken: override.token, advanceWatermark: true };
  }
  return { accept: false, advanceWatermark: false, reason: 'override' };
}

function deferIgnoredParse(entry: IndexEntry, reason: ParsedTitleDecision['reason']): false {
  logger.debug('title_parse_deferred', {
    sessionId: entry.id,
    backend: entry.backend,
    ...(reason ? { reason } : {}),
  });
  if (getSnapshot().sessions.has(entry.id)) {
    markSessionDirty(entry.id);
    schedulePersist();
  }
  dirty.set(entry.id, entry.file);
  scheduleDirtyFlush();
  return false;
}

function workerErrorMetaKey(error: unknown): string | undefined {
  const meta = (error as { fileMeta?: { key?: string } } | null)?.fileMeta;
  return meta && typeof meta.key === 'string' && meta.key.length > 0 ? meta.key : undefined;
}

async function indexFile(
  entry: IndexEntry,
  collectText: boolean,
  unreadable?: UnreadableDirsSource,
  requireTail = false,
  tier: JobTier = 'background',
): Promise<boolean> {
  const key = entry.mtimeMs !== undefined && entry.size !== undefined ? fileKey(entry.mtimeMs, entry.size) : undefined;
  // The watcher starts judging appends from the bytes this scan saw, whether
  // or not this attempt parses them; a failed parse is retried in full anyway.
  if (key !== undefined && entry.size !== undefined) noteParsedSize(entry.id, entry.file, entry.size);
  // The same bytes already failed six times; a reconcile must not retry them.
  if (key !== undefined && abandoned.get(entry.id) === key) return false;
  const existing = getSnapshot().sessions.get(entry.id);
  if (abandoned.has(entry.id)) abandoned.delete(entry.id);
  const parserVersion = parserVersionFor(entry.backend);
  if (existing && key !== undefined && existing.key === key) {
    // Same bytes, different directory: keep the snapshot's pointer current so
    // detail reads do not keep hitting the old path.
    if (existing.file !== entry.file) {
      existing.file = entry.file;
      markSessionDirty(existing.id);
    }
    // Unchanged bytes and parser version: only a missing text body or a tail
    // whose content/metadata version no longer matches the stored metadata
    // inputs can still need work. A stale parser version falls through.
    const expectedMeta = existing.tail === undefined ? null : expectedMetaVersionFor(existing, parserVersion);
    const metadataFresh =
      existing.tail === undefined ||
      (hasCurrentTail(existing) && expectedMeta !== null && existing.tailMetaVersion === expectedMeta);
    if (
      existing.parserVersion === parserVersion &&
      (!collectText || existing.units) &&
      metadataFresh &&
      (!requireTail || existing.tail !== undefined)
    ) {
      return false;
    }
  }
  if (ignored.has(entry.id)) {
    const record = ignored.get(entry.id)!;
    if (key !== undefined && isFreshIgnored(record, key, entry.backend)) return false;
    // The file, backend or parser version moved on since this conclusion was
    // recorded; drop it before parsing so a failed parse cannot leave a stale
    // skip behind for the old bytes.
    forgetIgnored(entry.id);
  }

  let result;
  try {
    tailMetrics.fullIndexParses += 1;
    result = await indexInPool({
      file: entry.file,
      sessionId: entry.id,
      collectText,
      wantTail: collectText,
      profile: readModelProfileFor(entry.backend),
      tier,
    });
  } catch (error) {
    const workerKey = workerErrorMetaKey(error);
    if (isContentLimitError(error)) {
      // The file itself exceeds the worker limit; retrying these exact bytes
      // would only hit the same limit again. Capture its current key in the
      // worker lane (the index worker may have died without metadata).
      let metaKey = workerKey;
      if (!metaKey) {
        try {
          const meta = await captureTranscriptMetaInPool({
            file: entry.file,
            sessionId: entry.id,
            profile: readModelProfileFor(entry.backend),
            tier: 'foreground',
          });
          metaKey = meta?.key;
        } catch {
          metaKey = undefined;
        }
      }
      const abandonKey = metaKey ?? key ?? existing?.key ?? retries.get(entry.id)?.key ?? entry.file;
      abandoned.set(entry.id, abandonKey);
      contentLimitSkips += 1;
      if (requireTail) markTailUnavailable(entry.id, abandonKey, 'parse-failed', 'content-limit');
      console.warn('[read-model] 解析超出内存限制，跳过该文件', { file: entry.file, sessionId: entry.id });
      return false;
    }
    // A background job canceled by an interactive bounded tail read is not a
    // failed file: leave it for the tail pass / later open, never retry-loop.
    if (isCanceledError(error)) return false;
    const fallbackKey = workerKey ?? key ?? existing?.key ?? retries.get(entry.id)?.key ?? entry.file;
    if (requireTail) markTailUnavailable(entry.id, fallbackKey, 'parse-failed', 'index-worker-failed');
    scheduleRetry(entry.id, entry.file, fallbackKey, entry.backend);
    return false;
  }
  if (!result || 'missing' in result) {
    if (!result) {
      const fallbackKey = key ?? existing?.key ?? retries.get(entry.id)?.key ?? entry.file;
      if (requireTail) markTailUnavailable(entry.id, fallbackKey, 'parse-failed', 'index-empty');
      scheduleRetry(entry.id, entry.file, fallbackKey, entry.backend);
      return false;
    }
    if (canRemoveMissing(entry.file, unreadable)) {
      const removed = removeSession(entry.id);
      forgetIgnored(entry.id);
      return removed;
    }
    return false;
  }
  clearRetry(entry.id);
  degraded = false;
  if (!('ignored' in result) && result.skippedLongLines && result.skippedLongLines > 0) {
    noteSkippedLongLines(result.skippedLongLines);
    console.warn('[read-model] 跳过长行', {
      file: entry.file,
      skippedLongLines: result.skippedLongLines,
    });
  }
  const parsedKey = result.key ?? key ?? existing?.key ?? '';
  if (result.key) {
    const separator = result.key.lastIndexOf(':');
    const parsedSize = separator >= 0 ? Number(result.key.slice(separator + 1)) : Number.NaN;
    if (Number.isFinite(parsedSize)) noteParsedSize(entry.id, entry.file, parsedSize);
  }
  const fileMeta: FileMetaSnapshot | null = result.fileIdentity
    ? {
        fileIdentity: result.fileIdentity,
        key: parsedKey,
        ...(result.subagentsDigest ? { subagentsDigest: result.subagentsDigest } : {}),
        ...(result.turnDurationsDigest ? { turnDurationsDigest: result.turnDurationsDigest } : {}),
      }
    : null;

  if ('ignored' in result) {
    // A readable transcript with no session header is deterministically not a
    // session. Remember it like child threads and command-only transcripts.
    rememberIgnored(entry.id, { key: parsedKey, file: entry.file, backend: entry.backend, parserVersion });
    return removeSession(entry.id);
  }

  if (result.subagent) {
    // A child thread is not a conversation of its own; its parent's subagent
    // provider serves it. Remember the bytes so reconcile does not re-parse
    // it until the file changes.
    rememberIgnored(entry.id, { key: parsedKey, file: entry.file, backend: entry.backend, parserVersion });
    return removeSession(entry.id);
  }

  if (result.summary.messageCount === 0 || !result.substantive) {
    // Command-only transcripts are not conversations; remember the key so a
    // reconcile does not re-parse them until the file changes.
    rememberIgnored(entry.id, { key: parsedKey, file: entry.file, backend: entry.backend, parserVersion });
    return removeSession(entry.id);
  }

  const previous = getSnapshot().sessions.get(entry.id);
  const parsedFileKey = parseFileKey(parsedKey);
  const titleDecision = decideParsedTitle(entry, parsedFileKey, result.summary.title);
  if (!titleDecision.accept) return deferIgnoredParse(entry, titleDecision.reason);
  if (titleDecision.clearOverrideToken !== undefined) {
    clearTranscriptTitleOverride(entry.id, titleDecision.clearOverrideToken);
    logger.info('title_override_cleared', {
      sessionId: entry.id,
      backend: entry.backend,
      reason: 'parse',
    });
  }
  if (titleDecision.advanceWatermark && parsedFileKey) {
    setTranscriptTitleWatermark(entry.id, {
      key: parsedFileKey,
      title: result.summary.title,
    });
  }
  forgetIgnored(entry.id);
  // Old units from a different parser version may describe text the new
  // parser no longer extracts; only reuse units from the same version.
  const incomingUnits = result.units ?? null;
  const reuseUnits =
    incomingUnits === null && previous && previous.key === parsedKey && previous.parserVersion === parserVersion;
  let units: SearchUnit[] | undefined;
  let unitsTruncated = false;
  let unitsDropped = 0;
  if (incomingUnits !== null) {
    const available = remainingUnitBudget(previous);
    const fitted = fitUnits(
      incomingUnits,
      result.unitsTruncated === true,
      result.unitsDropped ?? 0,
      available.chars,
      available.units,
    );
    units = fitted.units;
    unitsTruncated = fitted.truncated;
    unitsDropped = fitted.dropped;
  } else if (reuseUnits && previous?.units) {
    const available = remainingUnitBudget(previous);
    const fitted = fitUnits(
      previous.units,
      previous.unitsTruncated === true,
      previous.unitsDropped ?? 0,
      available.chars,
      available.units,
    );
    units = fitted.units;
    unitsTruncated = fitted.truncated;
    unitsDropped = fitted.dropped;
  }
  if (units && unitsTruncated) {
    console.warn('[read-model] 搜索文本超出上限，中间内容未索引', {
      file: entry.file,
      sessionId: entry.id,
      dropped: unitsDropped,
    });
  }
  if (previous?.units) removeProjectionUnits(previous.units);
  // Tail projection is only collected for visible projects; hidden ones clear
  // any previously persisted tail before writing the summary back.
  // A tail-only backfill for already fresh bytes must not rewrite the
  // persisted summary (app-state/list overlays may have moved it since).
  const keepSummary =
    requireTail === true &&
    previous !== undefined &&
    previous.key === parsedKey &&
    previous.parserVersion === parserVersion &&
    titleDecision.clearOverrideToken === undefined;
  const effectiveSummary = keepSummary ? previous.summary : result.summary;
  const effectiveSubstantive = keepSummary ? previous.substantive : result.substantive;
  let tail: ProjectedTail | undefined;
  let tailMetaVersion: string | undefined;
  let tailContentOrder: ContentOrder | undefined;
  let tailFailure: TailSettledInfo | null = null;
  if (collectText) {
    if (result.tail) {
      const inputs = fileMeta ? tailVersionInputsForResult(parserVersion, fileMeta) : null;
      if (inputs) {
        const version = detailVersions().registerCurrent(entry.id, inputs);
        const projected = projectTail({ summary: effectiveSummary, tail: result.tail });
        if (projected.ok) {
          tail = projected.tail;
          tailMetaVersion = version.metaVersion;
          tailContentOrder = version.contentOrder;
          noteProjectedTail(entry.id, tail, projected.diagnostics);
          tailUnavailable.delete(entry.id);
        } else {
          noteProjectionFailure(projected.reason, projected.detail);
          tailFailure = { ok: false, reason: projected.reason, detail: projected.detail };
          tailAttempted.set(entry.id, parsedKey);
          markTailUnavailable(entry.id, parsedKey, projected.reason, projected.detail);
        }
      } else {
        tailFailure = { ok: false, reason: 'parse-failed', detail: 'file-identity-missing' };
        tailAttempted.set(entry.id, parsedKey);
        markTailUnavailable(entry.id, parsedKey, 'parse-failed', 'file-identity-missing');
      }
    } else {
      tailFailure = { ok: false, reason: 'parse-failed', detail: 'no-tail-section' };
      tailAttempted.set(entry.id, parsedKey);
      markTailUnavailable(entry.id, parsedKey, 'parse-failed', 'no-tail-section');
    }
  }
  const next: ReadModelSession = {
    id: entry.id,
    backend: entry.backend,
    file: entry.file,
    key: parsedKey,
    parserVersion,
    ...(fileMeta?.fileIdentity ? { fileIdentity: fileMeta.fileIdentity } : {}),
    ...(fileMeta?.subagentsDigest ? { subagentsDigest: fileMeta.subagentsDigest } : {}),
    ...(fileMeta?.turnDurationsDigest ? { turnDurationsDigest: fileMeta.turnDurationsDigest } : {}),
    summary: effectiveSummary,
    substantive: effectiveSubstantive,
    ...(units ? { units, ...(unitsTruncated ? { unitsTruncated: true } : {}) } : {}),
    ...(units && unitsDropped > 0 ? { unitsDropped } : {}),
    ...(tail && tailMetaVersion && tailContentOrder
      ? { tail, tailMetaVersion, tailContentOrder, tailUsedAt: Date.now() }
      : {}),
  };
  if (next.units) addProjectionUnits(next.units);
  if (previous?.tail) tailMemoryBytes -= previous.tail.staticBytes;
  if (next.tail) {
    tailMemoryBytes += next.tail.staticBytes;
    tailAttempted.delete(entry.id);
    enforceTailMemoryBudget(next.id);
  }
  getSnapshot().sessions.set(entry.id, next);
  markTailDirty(entry.id);
  if (previous?.tailMetaVersion !== tailMetaVersion || !tail) {
    dirtyTailMetaKeys.add(`${entry.id}\u0000*`);
  }
  if (collectText && tailSettledListener) {
    if (tail && tailMetaVersion && tailContentOrder) {
      tailSettledListener(entry.id, tailSettledInfoFor(tail, tailMetaVersion, tailContentOrder));
    } else if (tailFailure) {
      tailSettledListener(entry.id, tailFailure);
    }
  }
  getSnapshot().discoveredPaths.add(result.summary.projectPath);
  markPathsDirty();
  if (units) pendingText.delete(entry.id);
  markSessionDirty(entry.id);
  const versionChanged =
    previous !== undefined &&
    (previous.tailMetaVersion !== tailMetaVersion ||
      (!(previous.tail === undefined && tail === undefined) &&
        (previous.tail === undefined ||
          tail === undefined ||
          !previous.tailContentOrder ||
          !tailContentOrder ||
          !orderEquals(previous.tailContentOrder, tailContentOrder))));
  const contentChanged =
    !previous ||
    previous.parserVersion !== parserVersion ||
    summarySignature(previous) !== summarySignature(next) ||
    tailContentSignature(previous) !== tailContentSignature(next);
  // A metadata-row append changes the file key and tail version without
  // changing the transcript projection; digest/turn-duration updates keep the
  // same key and still notify. Combined with `contentChanged`, this keeps
  // title-only parses on the empty-ids list signal while any other append —
  // including on sessions without a tail projection — still names the session.
  const fileChanged = previous !== undefined && previous.key !== parsedKey;
  let metadataOnlyAppend = false;
  if (!contentChanged && fileChanged && previous !== undefined && previous.file === entry.file) {
    const before = parseFileKey(previous.key);
    const after = parseFileKey(parsedKey);
    if (before !== null && after !== null) {
      metadataOnlyAppend = await isTitleOnlyAppendRange(
        entry.file,
        before.size,
        after.size,
        readModelProfileFor(entry.backend),
      );
    }
  }
  const changed =
    contentChanged || (versionChanged && previous.key === parsedKey) || (fileChanged && !metadataOnlyAppend);
  if (changed) {
    changedIds.add(entry.id);
  } else if (
    previous &&
    (previous.summary.title !== next.summary.title ||
      previous.summary.size !== next.summary.size ||
      previous.key !== parsedKey)
  ) {
    // Metadata-only confirmation (for example a custom-title row): refresh the
    // list with empty ids instead of invalidating content windows.
    scheduleBroadcast();
  }
  noteSessionVisibility(entry.id);
  return changed;
}

function scheduleDirtyFlush(delay = DIRTY_DEBOUNCE_MS): void {
  if (dirtyTimer) clearTimeout(dirtyTimer);
  dirtyTimer = setTimeout(() => {
    dirtyTimer = null;
    void flushDirtyNow();
  }, delay);
  dirtyTimer.unref?.();
}

function flushDirtyNow(): Promise<void> {
  if (dirtyFlush) {
    return dirtyFlush.then(() => (dirty.size > 0 ? flushDirtyNow() : undefined));
  }
  const run = flushDirty().finally(() => {
    if (dirtyFlush === run) dirtyFlush = null;
  });
  dirtyFlush = run;
  return run;
}

async function flushDirty(): Promise<void> {
  if (dirty.size === 0) {
    // Reconcile can change the snapshot without queueing a parse; do not drop
    // its broadcast or persistence just because there is no dirty file.
    if (changedIds.size > 0) scheduleBroadcast();
    if (hasPendingPersist()) schedulePersist();
    return;
  }
  const entries = [...dirty];
  dirty.clear();
  const visible = scanVisiblePaths();
  const unreadable = makeUnreadableDirsSource();
  let next = 0;
  const workers = indexWorkers();
  const work = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= entries.length) return;
      const [id, hinted] = entries[index]!;
      const file = hinted ?? getSnapshot().sessions.get(id)?.file ?? currentIndexedFile(id)?.file ?? null;
      if (!file) {
        removeSession(id);
        continue;
      }
      const existing = getSnapshot().sessions.get(id);
      // An unknown file's project is only known after the summary parse. Do
      // not collect text for a project the config may hide; refreshVisibility
      // queues it for Pass 2 if it turns out visible.
      const collectText = existing ? visible.has(existing.summary.projectPath) || existing.units !== undefined : false;
      const backend = existing?.backend ?? backendOfSession(id) ?? retries.get(id)?.backend ?? null;
      if (!backend) {
        removeSession(id);
        continue;
      }
      await indexFile({ file, id, backend }, collectText, unreadable, false, 'background');
    }
  };
  await Promise.all(Array.from({ length: workers }, work));
  refreshVisibility();
  if (changedIds.size > 0) scheduleBroadcast();
  schedulePersist();
}

/* ------------------------------- text pass ------------------------------- */

function textTargets(): { id: string; file: string }[] {
  const targets: { id: string; file: string }[] = [];
  for (const [id, session] of getSnapshot().sessions) {
    if (hasFreshUnits(session)) continue;
    if (session.summary.messageCount <= 0 || !session.substantive) continue;
    if (!pendingText.has(id)) continue;
    targets.push({ id, file: session.file });
  }
  return targets;
}

function startTextPass(): Promise<void> {
  if (textPassPromise) return textPassPromise;
  textPassPromise = (async () => {
    prunePendingText();
    const targets = textTargets();
    textTotal = targets.length;
    textIndexed = 0;
    textBuilding = targets.length > 0;
    if (targets.length === 0) return;
    // One scan for the whole pass: a stat failure in any worker must consult
    // the same unreadable-dir snapshot instead of rescanning per file.
    const unreadable = makeUnreadableDirsSource();
    let next = 0;
    const workers = indexWorkers();
    const work = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= targets.length) return;
        const { id, file } = targets[index]!;
        const session = getSnapshot().sessions.get(id);
        if (!session) {
          textIndexed += 1;
          continue;
        }
        pendingText.delete(id);
        const backend = getSnapshot().sessions.get(id)?.backend ?? backendOfSession(id);
        if (!backend) {
          pendingText.delete(id);
          textIndexed += 1;
          continue;
        }
        await indexFile({ file, id, backend }, true, unreadable, false, 'background');
        textIndexed += 1;
      }
    };
    await Promise.all(Array.from({ length: workers }, work));
  })()
    .catch((error: unknown) => {
      console.warn('[read-model] 文本索引失败', error);
    })
    .finally(() => {
      textBuilding = false;
      textPassPromise = null;
      refreshVisibility();
      scheduleBroadcast();
      schedulePersist();
    });
  return textPassPromise;
}

/* -------------------------------- pass 1 --------------------------------- */

function schedulePass1(): Promise<void> {
  if (pass1Promise) return pass1Promise;
  pass1Promise = runPass1().finally(() => {
    pass1Promise = null;
  });
  return pass1Promise;
}

async function runPass1(): Promise<void> {
  const startedAt = Date.now();
  building = true;
  // A full pass re-parses every session; worktree relationships may have
  // changed while the previous projection was live.
  invalidateLayout('pass1');
  try {
    // A missing or unreadable root is not an empty corpus: serving an empty
    // list because the disk is unavailable would look like data loss. Each
    // backend is judged on its own root, so one missing CLI does not delete
    // the other's conversations.
    const result = await scanTranscriptsAsync();
    applyTranscriptScan({ source: 'reconcile', result, reason: 'pass1', silent: true });
    const scan = scanViewFromResult(result);
    noteScan(scan);
    const readable = scan.readable;
    const files = scan.files;
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (readable) {
      total = files.length;
      indexed = 0;
    }
    await ensureLayoutReady();
    const visible = scanVisiblePaths();
    const seen = new Set<string>();
    // Only rows that existed before this pass can be missing from `seen`; a
    // fork or external session discovered by a dirty flush during the pass is
    // newer than the enumeration and must not be deleted.
    const preexisting = new Set(getSnapshot().sessions.keys());
    const ignoredBefore = new Set(ignored.keys());
    let next = 0;
    const workers = indexWorkers();

    const work = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= files.length) return;
        const entry = files[index]!;
        seen.add(entry.id);
        const existing = getSnapshot().sessions.get(entry.id);
        // A visible project is parsed once: summary and text together. An
        // unknown project gets its summary first and text in Pass 2 only if
        // the config then makes it visible.
        const collectText = existing ? visible.has(existing.summary.projectPath) : false;
        await indexFile(entry, collectText, () => scan.unreadableDirs, false, 'background');
        indexed += 1;
        if (indexed % 20 === 0) {
          refreshVisibility();
          scheduleBroadcast();
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, work));

    if (readable) {
      // A file that disappeared while the pass ran must not leave a stale row.
      // Sessions inside a project directory that could not be listed are not
      // evidence of deletion.
      for (const id of preexisting) {
        if (seen.has(id)) continue;
        const session = getSnapshot().sessions.get(id);
        // A backend whose root was unreadable during this pass gives no
        // evidence about its sessions.
        if (session && !scan.readableBackends.has(session.backend)) continue;
        if (inUnreadableDir(session?.file, scan.unreadableDirs)) continue;
        removeSession(id);
      }
      for (const id of ignoredBefore) {
        if (seen.has(id)) continue;
        const record = ignored.get(id);
        if (!record) continue;
        if (!scan.readableBackends.has(record.backend)) continue;
        if (inUnreadableDir(record.file, scan.unreadableDirs)) continue;
        forgetIgnored(id);
      }
    }

    ready = true;
    building = false;
    refreshVisibility();
    scheduleBroadcast(true);
    schedulePersist();
    await startTextPass();
  } catch (error) {
    logReadModelLoadFailure('pass1', error, startedAt);
    console.warn('[read-model] 摘要索引失败', error);
  } finally {
    ready = true;
    building = false;
    scheduleBroadcast(true);
    schedulePersist();
    markReadModelInitialPassDone();
  }
}

/* ------------------------------- reconcile ------------------------------- */

function reconcileTick(): void {
  void reconcile();
}

async function reconcile(): Promise<void> {
  // Worktrees move and are repaired outside Hermit; a periodic pass is the
  // cheap point to forget cached relationships instead of serving a stale main
  // checkout until the next full rebuild.
  const startedAt = Date.now();
  try {
    invalidateLayout('worktree');
    if (building) {
      logger.debug('reconcile_skipped', { reason: 'building' });
      return;
    }
    const layoutReady = ensureLayoutReady();
    const result = await scanTranscriptsAsync();
    applyTranscriptScan({ source: 'reconcile', result, reason: 'reconcile', silent: true });
    const scan = scanViewFromResult(result);
    noteScan(scan);
    if (!scan.readable) {
      logger.info('reconcile_skipped', { reason: 'scan-unreadable' });
      return;
    }
    await layoutReady;
    const files = scan.files;
    const byId = new Map(files.map((entry) => [entry.id, entry]));
    const preexisting = [...getSnapshot().sessions.keys()];
    let changed = false;
    let count = 0;
    for (const id of preexisting) {
      const session = getSnapshot().sessions.get(id);
      if (!session) continue;
      const entry = byId.get(id);
      if (!entry) {
        // An unreadable project directory — or a backend root that could not be
        // listed — is not an empty one.
        if (!scan.readableBackends.has(session.backend)) continue;
        if (inUnreadableDir(session.file, scan.unreadableDirs)) continue;
        if (removeSession(id)) changed = true;
        continue;
      }
      const key = fileKey(entry.mtimeMs, entry.size);
      const abandonedKey = abandoned.get(id);
      if (abandonedKey !== undefined && abandonedKey !== key) abandoned.delete(id);
      // The same bytes already failed; keep the last snapshot and wait for the
      // file to change instead of re-queuing an OOM parse every reconcile.
      if (abandonedKey !== key && (entry.file !== session.file || key !== session.key || !isFreshParser(session))) {
        dirty.set(id, entry.file);
        changed = true;
      }
      count += 1;
      if (count % 100 === 0) await yieldToLoop();
    }
    for (const entry of files) {
      if (getSnapshot().sessions.has(entry.id)) continue;
      const key = fileKey(entry.mtimeMs, entry.size);
      const record = ignored.get(entry.id);
      if (record) {
        if (isFreshIgnored(record, key, entry.backend)) {
          if (record.file !== entry.file) {
            rememberIgnored(entry.id, { ...record, file: entry.file });
            changed = true;
          }
          continue;
        }
        forgetIgnored(entry.id);
        changed = true;
      }
      // An exhausted file is retried only when its bytes change.
      if (abandoned.get(entry.id) === key) continue;
      abandoned.delete(entry.id);
      dirty.set(entry.id, entry.file);
      changed = true;
    }
    for (const id of [...ignored.keys()]) {
      if (getSnapshot().sessions.has(id)) continue;
      if (byId.has(id)) continue;
      const record = ignored.get(id);
      if (!record) continue;
      if (!scan.readableBackends.has(record.backend)) continue;
      if (inUnreadableDir(record.file, scan.unreadableDirs)) continue;
      forgetIgnored(id);
      changed = true;
    }
    // Recover text work that could not be queued while the projects root was
    // unreadable, and re-apply visibility after an outage.
    refreshVisibility();
    if (changed || dirty.size > 0) {
      logger.info('reconcile_content_invalidated', {
        result: 'scheduled',
        dirtyFiles: dirty.size,
        pendingIds: changedIds.size,
      });
    } else {
      logger.debug('reconcile_skipped', { reason: 'unchanged' });
    }
    if (changed) {
      if (dirty.size > 0) scheduleDirtyFlush(0);
      // A deletion (or a file move with no reparse) changes the snapshot without
      // adding a dirty entry; flush those side effects here instead of waiting
      // for a later flush that may never come.
      if (changedIds.size > 0) scheduleBroadcast();
      if (hasPendingPersist()) schedulePersist();
    }
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException)?.code ?? 'reconcile error';
    logger.warn('reconcile_failed', {
      phase: 'scan',
      scope: 'transcripts',
      result: 'failed',
      reason,
      durationMs: Date.now() - startedAt,
    });
    console.warn('[read-model] 对账失败，保留上一份索引与布局', error);
  }
}

/* ------------------------------- lifecycle ------------------------------- */

/** An external `config.json` edit changes visibility; apply it immediately. */
function configRefreshApplied(): void {
  refreshVisibility();
  touchPersist();
  schedulePersist();
  scheduleBroadcast();
  if (onConfigExternalChange) {
    try {
      onConfigExternalChange();
    } catch (error) {
      console.warn('[read-model] config 状态检查失败', error);
    }
  }
}

function configRefreshFailed(error: unknown): void {
  console.warn('[read-model] config 状态检查失败', error);
}

function configRefreshTick(): void {
  configTimer = null;
  const revision = getConfigCommitRevision();
  void reloadConfigFromDiskAsync().then(() => {
    // An fs.watch event can arrive for our own setup write or a rewrite with
    // identical content; only react when the published config actually moved.
    if (getConfigCommitRevision() === revision) return;
    configRefreshApplied();
  }, configRefreshFailed);
}

function scheduleConfigRefresh(): void {
  if (configTimer) return;
  configTimer = setTimeout(configRefreshTick, 250);
  configTimer.unref?.();
}

function startConfigWatch(): void {
  if (configWatcher) return;
  try {
    const dir = path.dirname(CONFIG_FILE);
    const base = path.basename(CONFIG_FILE);
    configWatcher = watch(dir, { recursive: false }, (_event, filename) => {
      // Some platforms report no filename; refreshing on every write in the
      // directory (logs, token, state) would rewrite the projection for
      // unrelated files.
      if (!filename) return;
      if (filename.toString() === base) scheduleConfigRefresh();
    });
    configWatcher.unref?.();
  } catch {
    // The config directory is not watchable (removed, permissions); API
    // writes still call notifySessionsChanged, so only external edits are lost.
    configWatcher = null;
  }
}

function stopConfigWatch(): void {
  if (configTimer) clearTimeout(configTimer);
  configTimer = null;
  configWatcher?.close();
  configWatcher = null;
}

/** Version of the projection accepted from disk at boot (null when rebuilt fresh). */
export function loadedReadModelVersion(): number | null {
  return loadedPersistedVersion;
}

/** Store state for the performance observer; never includes filesystem paths. */
/** Tail projection cache, backfill and bounded-read diagnostics for perf probes. */
export function readModelTailDiagnostics(): {
  memoryBytes: number;
  metaMemoryBytes: number;
  memorySessions: number;
  metaEntries: number;
  metrics: TailMetricCounters;
  budgets: {
    memoryBytes: number;
    metaMemoryBytes: number;
    sqliteTailBytes: number;
    sqliteMetaBytes: number;
    ringRows: number;
    ringBytes: number;
    boundedReadBytes: number;
    projectionBytes: number;
    frameBytes: number;
    metadataBytes: number;
    singleRowBytes: number;
    desktopWindowLimit: number;
    desktopWindowBytes: number;
    defaultWindowLimit: number;
    defaultWindowBytes: number;
    tailLaneWorkers: number;
    tailLaneQueue: number;
    watchActiveSlots: number;
    watchBackgroundSlots: number;
    watchInflightPerConnection: number;
    clientSingleSegmentBytes: number;
    clientTotalBytes: number;
    clientMaxSessions: number;
  };
} {
  let memorySessions = 0;
  for (const session of getSnapshot().sessions.values()) if (session.tail) memorySessions += 1;
  return {
    memoryBytes: tailMemoryBytes,
    metaMemoryBytes: tailMetaBytes,
    memorySessions,
    metaEntries: tailMetaMemory.size,
    metrics: { ...tailMetrics },
    budgets: {
      memoryBytes: TAIL_MEMORY_CACHE_MAX_BYTES,
      metaMemoryBytes: TAIL_META_MEMORY_CACHE_MAX_BYTES,
      sqliteTailBytes: STORE_TAIL_BUDGET_BYTES,
      sqliteMetaBytes: STORE_TAIL_META_BUDGET_BYTES,
      ringRows: TAIL_RING_MAX_ROWS,
      ringBytes: TAIL_RING_MAX_BYTES,
      boundedReadBytes: TAIL_READ_MAX_BYTES,
      projectionBytes: TAIL_PROJECTION_MAX_BYTES,
      frameBytes: TAIL_FRAME_MAX_BYTES,
      metadataBytes: TAIL_METADATA_MAX_BYTES,
      singleRowBytes: TAIL_SINGLE_ROW_MAX_BYTES,
      desktopWindowLimit: TAIL_WINDOW_DESKTOP_LIMIT,
      desktopWindowBytes: TAIL_WINDOW_DESKTOP_MAX_BYTES,
      defaultWindowLimit: TAIL_WINDOW_DEFAULT_LIMIT,
      defaultWindowBytes: TAIL_WINDOW_DEFAULT_MAX_BYTES,
      tailLaneWorkers: 2,
      tailLaneQueue: 64,
      watchActiveSlots: 1,
      watchBackgroundSlots: 2,
      watchInflightPerConnection: 3,
      clientSingleSegmentBytes: 12 * 1024 * 1024,
      clientTotalBytes: 16 * 1024 * 1024,
      clientMaxSessions: 80,
    },
  };
}

export function readModelStoreDiagnostics(): {
  mode: 'sqlite' | 'json';
  available: boolean;
  loading: boolean;
  fallback: boolean;
  fallbackReason: string | null;
  queued: {
    sessions: number;
    ignored: number;
    paths: boolean;
    touch: boolean;
    persistRunning: boolean;
  };
  stats: ReturnType<ReadModelStoreClient['statsSnapshot']>;
} {
  const client = storeClient;
  return {
    mode: storeMode,
    available: client?.isAvailable() ?? false,
    loading,
    fallback: storeFallback,
    fallbackReason: storeFallbackReason,
    queued: {
      sessions: dirtySessionIds.size,
      ignored: dirtyIgnoredIds.size,
      paths: dirtyPaths,
      touch: dirtyTouch,
      persistRunning: persistRunning !== null,
    },
    stats: client?.statsSnapshot() ?? null,
  };
}

async function installLegacyPersisted(): Promise<void> {
  const loaded = loadPersisted();
  if (!loaded) {
    loadedPersistedVersion = null;
    return;
  }
  loadedPersistedVersion = loaded.version;
  const snapshot = {
    sessions: loaded.sessions,
    discoveredPaths: loaded.discoveredPaths,
    builtAt: loaded.builtAt,
  };
  replaceSnapshot(snapshot);
  const loadedSessions = getSnapshot().sessions;
  projectionUnitChars = 0;
  projectionUnitCount = 0;
  // A projection can outlive a move or deletion. Drop rows whose file is gone,
  // and repoint the ones that still exist under another cwd, before serving
  // them: a stale `file` makes every detail read fail.
  //
  // A missing/unreadable root proves nothing about individual sessions, so it
  // must not be treated as "every file is gone". One scan also keeps this
  // linear instead of running a full corpus walk per stale row.
  let repaired = false;
  const layoutReady = ensureLayoutReady();
  const loadStartedAt = Date.now();
  let scanResult: TranscriptScanTaskResult | null = null;
  try {
    scanResult = await scanTranscriptsAsync();
  } catch (error) {
    logReadModelLoadFailure('legacy-load', error, loadStartedAt);
    console.warn('[read-model] 旧 JSON 投影加载扫描失败，保留已加载投影并等待重试', error);
  }
  await layoutReady.catch(() => undefined);
  if (scanResult) {
    applyTranscriptScan({ source: 'write-through', result: scanResult, reason: 'legacy-load', silent: true });
    const scan = scanViewFromResult(scanResult);
    noteScan(scan);
    const byId = new Map(scan.files.map((entry) => [entry.id, entry]));
    for (const [id, session] of loadedSessions) {
      if (await pathExistsAsync(session.file)) continue;
      // `existsSync` is false under an unreadable project directory too; that
      // is an outage, not evidence the session was deleted.
      if (!scan.readableBackends.has(session.backend)) continue;
      if (inUnreadableDir(session.file, scan.unreadableDirs)) continue;
      const entry = byId.get(id);
      if (entry) {
        session.file = entry.file;
      } else {
        loadedSessions.delete(id);
        loaded.units.delete(id);
      }
      repaired = true;
    }
  }
  if (repaired) dirtyTouch = true;
  for (const [id, session] of loadedSessions) {
    if (session.fileIdentity) continue;
    const meta = captureFileMeta(session.file, id);
    if (meta) assignFileMeta(session, meta);
  }
  for (const [id, record] of loaded.ignored) {
    if (loadedSessions.has(id)) continue;
    ignored.set(id, record);
  }
  // The persisted text is only trusted for projects the *current* config
  // still shows; hidden projects drop it, unresolved ones keep it intact.
  let truncatedLoaded = 0;
  for (const [id, units] of loaded.units) {
    const session = loadedSessions.get(id);
    if (!session) continue;
    const pathClass = classifyProjectPath(session.summary.projectPath);
    if (pathClass === 'hidden') {
      // The config changed while this copy sat on disk; do not serve text the
      // sidebar no longer shows, and rewrite the file without it.
      dirtyTouch = true;
      continue;
    }
    if (pathClass === 'pending') {
      session.units = units;
      addProjectionUnits(units);
      continue;
    }
    const availableChars = Math.max(0, projectionUnitBudget.chars - projectionUnitChars);
    const availableUnits = Math.max(0, projectionUnitBudget.units - projectionUnitCount);
    const priorTruncated = session.unitsTruncated === true;
    const priorDropped = session.unitsDropped ?? 0;
    const fitted = fitUnits(units, priorTruncated, priorDropped, availableChars, availableUnits);
    session.units = fitted.units;
    if (fitted.truncated) {
      session.unitsTruncated = true;
      truncatedLoaded += 1;
    } else {
      delete session.unitsTruncated;
    }
    if (fitted.dropped > 0) session.unitsDropped = fitted.dropped;
    else delete session.unitsDropped;
    addProjectionUnits(fitted.units);
    if (fitted.units !== units || fitted.truncated !== priorTruncated || fitted.dropped !== priorDropped) {
      dirtyTouch = true;
    }
  }
  for (const session of loadedSessions.values()) {
    if (session.units) continue;
    if (session.unitsTruncated || session.unitsDropped !== undefined) {
      delete session.unitsTruncated;
      delete session.unitsDropped;
      dirtyTouch = true;
    }
  }
  if (truncatedLoaded > 0) {
    console.warn('[read-model] 已加载的会话搜索文本被截断', { sessions: truncatedLoaded });
  }
  tailMemoryBytes = 0;
  ready = true;
  builtAt = loaded.builtAt;
}

/**
 * Load the persisted projection and start the background passes. Idempotent.
 * `notify` is how a finished batch reaches WebSocket clients.
 */
async function finalizeLoadedProjection(loaded: StoreLoadSummary): Promise<void> {
  if (bootCanceled) return;
  const snapshot = getSnapshot();
  const loadedSessions = snapshot.sessions;
  // A projection can outlive a move or deletion. Drop rows whose file is gone,
  // and repoint the ones that still exist under another cwd, before serving
  // them: a stale `file` makes every detail read fail.
  const layoutReady = ensureLayoutReady();
  const loadStartedAt = Date.now();
  let result: TranscriptScanTaskResult | null = null;
  try {
    result = await scanTranscriptsAsync();
  } catch (error) {
    logReadModelLoadFailure('finalize-load', error, loadStartedAt);
    console.warn('[read-model] 加载后扫描失败，保留已加载投影并等待重试', error);
  }
  await layoutReady.catch(() => undefined);
  let processed = 0;
  if (result) {
    applyTranscriptScan({ source: 'write-through', result, reason: 'finalize-load', silent: true });
    const scan = scanViewFromResult(result);
    noteScan(scan);
    const byId = new Map(scan.files.map((entry) => [entry.id, entry]));
    for (const id of [...loadedSessions.keys()]) {
      if (bootCanceled) return;
      const session = loadedSessions.get(id);
      if (!session) continue;
      if (!(await pathExistsAsync(session.file))) {
        if (!scan.readableBackends.has(session.backend)) continue;
        if (inUnreadableDir(session.file, scan.unreadableDirs)) continue;
        const entry = byId.get(id);
        if (entry) {
          if (session.file !== entry.file) {
            session.file = entry.file;
            markSessionDirty(id);
          }
        } else {
          loadedSessions.delete(id);
          markSessionDirty(id);
        }
      }
      if (!session.fileIdentity) {
        const meta = captureFileMeta(session.file, id);
        if (meta) assignFileMeta(session, meta);
      }
      processed += 1;
      if (processed % 64 === 0) {
        await yieldToLoop();
        if (bootCanceled) return;
      }
    }
  }
  for (const [id, record] of loaded.ignored) {
    if (loadedSessions.has(id)) continue;
    ignored.set(id, record);
  }
  // The persisted text is only trusted for projects the *current* config
  // still shows; hidden projects drop it without writing SQLite, unresolved
  // projects keep it intact until the layout is authoritative.
  let truncatedLoaded = 0;
  processed = 0;
  for (const session of loadedSessions.values()) {
    if (bootCanceled) return;
    const units = session.units;
    if (!units) {
      if (session.unitsTruncated || session.unitsDropped !== undefined) {
        const pathClass = classifyProjectPath(session.summary.projectPath);
        if (pathClass === 'visible' || pathClass === 'hidden') {
          delete session.unitsTruncated;
          delete session.unitsDropped;
          if (pathClass === 'visible') markSessionDirty(session.id);
        }
      }
      continue;
    }
    const pathClass = classifyProjectPath(session.summary.projectPath);
    if (pathClass === 'pending') {
      addProjectionUnits(units);
      continue;
    }
    if (pathClass === 'hidden') {
      session.units = undefined;
      delete session.unitsTruncated;
      delete session.unitsDropped;
      continue;
    }
    const availableChars = Math.max(0, projectionUnitBudget.chars - projectionUnitChars);
    const availableUnits = Math.max(0, projectionUnitBudget.units - projectionUnitCount);
    const priorTruncated = session.unitsTruncated === true;
    const priorDropped = session.unitsDropped ?? 0;
    const fitted = fitUnits(units, priorTruncated, priorDropped, availableChars, availableUnits);
    session.units = fitted.units;
    if (fitted.truncated) {
      session.unitsTruncated = true;
      truncatedLoaded += 1;
    } else {
      delete session.unitsTruncated;
    }
    if (fitted.dropped > 0) session.unitsDropped = fitted.dropped;
    else delete session.unitsDropped;
    addProjectionUnits(fitted.units);
    if (fitted.units !== units || fitted.truncated !== priorTruncated || fitted.dropped !== priorDropped) {
      markSessionDirty(session.id);
    }
    processed += 1;
    if (processed % 64 === 0) {
      await yieldToLoop();
      if (bootCanceled) return;
    }
  }
  if (truncatedLoaded > 0) {
    console.warn('[read-model] 已加载的会话搜索文本被截断', { sessions: truncatedLoaded });
  }
  // Internal cleanup only clears explicitly hidden/archived tails; pending or
  // not-ready projects keep their projection until the layout resolves.
  for (const session of loadedSessions.values()) {
    if (!session.tail && !session.tailMetaVersion && !session.tailContentOrder) continue;
    const pathClass = classifyProjectPath(session.summary.projectPath);
    if (pathClass === 'hidden' || getSessionState(session.id).archivedAt) {
      clearSessionTail(session.id, true);
      dirtyTailMetaKeys.add(`${session.id}\u0000*`);
      detailVersions().forget(session.id);
    }
  }
  enforceTailMemoryBudget();
  if (hasPendingPersist()) schedulePersist();
}

function resetLoadedProjectionState(): void {
  resetSnapshot();
  projectionUnitChars = 0;
  projectionUnitCount = 0;
  ignored.clear();
  dirtyTailIds.clear();
  dirtyTailMetaKeys.clear();
  tailMemoryBytes = 0;
  tailMetaMemory.clear();
  tailMetaSizes.clear();
  tailMetaBytes = 0;
  loadedPersistedVersion = null;
  builtAt = null;
  ready = false;
}

async function bootSqliteStore(): Promise<void> {
  const client = storeClient;
  if (!client) throw new Error('read-model store client is not initialized');
  let appliedAny = false;
  let startInfo: StoreLoadStartInfo | null = null;
  const droppedUnitSessions: string[] = [];
  let outcome;
  try {
    outcome = await client.load({
      batchSize:
        Number(process.env.HERMIT_READ_MODEL_LOAD_BATCH) > 0
          ? Math.floor(Number(process.env.HERMIT_READ_MODEL_LOAD_BATCH))
          : 64,
      isCanceled: () => bootCanceled,
      onStart(info) {
        startInfo = info;
        loadedPersistedVersion = info.version;
      },
      onBatch(batch: StoreLoadBatch) {
        if (bootCanceled) return;
        if (!appliedAny) {
          replaceSnapshot({
            sessions: new Map(),
            discoveredPaths: new Set(),
            builtAt: startInfo?.builtAt ?? null,
          });
          projectionUnitChars = 0;
          projectionUnitCount = 0;
          appliedAny = true;
        }
        const snapshot = getSnapshot();
        for (const session of batch.sessions) snapshot.sessions.set(session.id, session);
        for (const [id, units] of batch.units) {
          const session = snapshot.sessions.get(id);
          if (session) session.units = units;
        }
        for (const [id, stored] of batch.tails ?? []) {
          const session = snapshot.sessions.get(id);
          if (!session) continue;
          const liveMeta = captureFileMeta(session.file, id);
          if (liveMeta) assignFileMeta(session, liveMeta);
          const inputs = liveMeta ? tailVersionInputsForResult(parserVersionFor(session.backend), liveMeta) : null;
          if (!inputs || stored.metaVersion !== versionIdentityFor(inputs).metaVersion) {
            markTailDirty(id);
            dirtyTailMetaKeys.add(`${id}\u0000*`);
            clearTailMetaMemoryForSession(id);
            continue;
          }
          const existing = detailVersions().currentFor(id);
          if (
            existing &&
            existing.metaVersion === stored.metaVersion &&
            orderEquals(existing.contentOrder, stored.contentOrder)
          ) {
            // Same current version already registered (in-process reset or a
            // duplicate batch): the persisted projection is still valid.
          } else {
            const restored = detailVersions().restoreCurrent(id, {
              metaVersion: stored.metaVersion,
              contentOrder: stored.contentOrder,
              fileIdentity: inputs.fileIdentity,
              backend: session.backend,
            });
            // An order from an older epoch is not reusable as-is; leave the
            // row persisted so a read re-registers it in the current epoch.
            if (!restored) continue;
          }
          session.tail = stored.tail;
          session.tailMetaVersion = stored.metaVersion;
          session.tailContentOrder = stored.contentOrder;
          session.tailUsedAt = stored.updatedAt ?? Date.now();
          tailMemoryBytes += stored.tail.staticBytes;
        }
        for (const id of batch.staleTailIds ?? []) {
          markTailDirty(id);
          dirtyTailMetaKeys.add(`${id}\u0000*`);
          clearTailMetaMemoryForSession(id);
        }
        enforceTailMemoryBudget();
        if (batch.droppedUnitSessions) droppedUnitSessions.push(...batch.droppedUnitSessions);
      },
    });
  } catch (error) {
    if (appliedAny) {
      resetSnapshot();
      projectionUnitChars = 0;
      projectionUnitCount = 0;
    }
    loadedPersistedVersion = null;
    loading = false;
    throw error;
  }
  if (outcome.canceled || bootCanceled) {
    if (appliedAny) resetLoadedProjectionState();
    loading = false;
    building = false;
    return;
  }
  const loaded = outcome.result;
  loading = false;
  storeReady = true;
  loadedPersistedVersion = loaded.version;
  if (loaded.source === 'imported') {
    console.warn('[read-model] 旧 JSON 投影已导入 SQLite', {
      version: loaded.importedVersion ?? loaded.version,
      writes: loaded.writes,
    });
  }
  if (loaded.backupFiles.length > 0) {
    console.warn('[read-model] 损坏或不兼容的旧投影已隔离备份并重建', {
      source: loaded.source,
      backups: loaded.backupFiles.length,
    });
  }
  if (loaded.droppedSessions > 0 || loaded.droppedUnits > 0) {
    console.warn('[read-model] 加载时跳过无效投影行', {
      droppedSessions: loaded.droppedSessions,
      droppedUnits: loaded.droppedUnits,
    });
  }
  if (loaded.version !== null && !appliedAny) {
    replaceSnapshot({ sessions: new Map(), discoveredPaths: new Set(), builtAt: loaded.builtAt });
    projectionUnitChars = 0;
    projectionUnitCount = 0;
    appliedAny = true;
  }
  if (appliedAny) {
    const snapshot = getSnapshot();
    snapshot.discoveredPaths.clear();
    for (const projectPath of loaded.discoveredPaths) snapshot.discoveredPaths.add(projectPath);
    snapshot.builtAt = loaded.builtAt;
    for (const [id, record] of loaded.ignored) {
      if (!snapshot.sessions.has(id)) ignored.set(id, record);
    }
    for (const id of droppedUnitSessions) {
      if (snapshot.sessions.has(id)) markSessionDirty(id);
    }
    await finalizeLoadedProjection(loaded);
    if (bootCanceled) {
      resetLoadedProjectionState();
      loading = false;
      building = false;
      return;
    }
    builtAt = loaded.builtAt;
    if (loaded.version !== null) ready = true;
  } else {
    builtAt = null;
    loadedPersistedVersion = null;
  }
  if (!started || bootCanceled) return;
  building = true;
  void schedulePass1();
}

function startSqliteBoot(): void {
  ready = false;
  loadedPersistedVersion = null;
  building = true;
  loading = true;
  bootCanceled = false;
  storeWriteFailures = 0;
  const bootStartedAt = Date.now();
  const client = new ReadModelStoreClient({
    dbFile: READ_MODEL_DB_FILE,
    legacyFile: READ_MODEL_LEGACY_FILE,
  });
  storeClient = client;
  const boot = (async () => {
    try {
      await bootSqliteStore();
    } catch (error) {
      if (bootCanceled || !started) {
        loading = false;
        return;
      }
      console.warn('[read-model] SQLite 投影加载失败，回退旧 JSON', error);
      loading = false;
      resetLoadedProjectionState();
      await fallbackToLegacyJson('boot-failed', error);
      try {
        await installLegacyPersisted();
      } catch (fallbackError) {
        logReadModelLoadFailure('legacy-fallback', fallbackError, bootStartedAt);
        console.warn('[read-model] 旧 JSON 投影回退加载失败，继续启动并等待重试', fallbackError);
      }
      if (bootCanceled || !started) return;
      building = true;
      void schedulePass1();
    }
  })();
  loadingBoot = boot;
  void boot
    .finally(() => {
      if (loadingBoot === boot) loadingBoot = null;
    })
    .catch((error: unknown) => {
      logReadModelLoadFailure('boot', error, bootStartedAt);
      console.warn('[read-model] 启动加载异常，继续启动并等待重试', error);
      if (bootCanceled || !started) {
        loading = false;
        return;
      }
      loading = false;
      building = true;
      void schedulePass1();
    });
}

/**
 * Load the persisted projection and start the background passes. Idempotent.
 * `notify` is how a finished batch reaches WebSocket clients.
 */
function onIndexChanged(change: {
  sessionId: string;
  backend: AgentBackend;
  reason: string;
  fileChanged: boolean;
}): void {
  if (!started) return;
  const indexed = currentIndexedFile(change.sessionId, change.backend);
  const session = getSnapshot().sessions.get(change.sessionId);
  if (!indexed) {
    if (!session || session.backend !== change.backend) return;
    if (inUnreadableDir(session.file, lastScanUnreadableDirs)) return;
    if (removeSession(change.sessionId)) {
      scheduleBroadcast();
      if (hasPendingPersist()) schedulePersist();
    }
    return;
  }
  if (session && session.file === indexed.file) {
    const key = fileKey(indexed.mtimeMs, indexed.size);
    if (session.key === key) return;
  }
  dirty.set(change.sessionId, indexed.file);
  clearRetry(change.sessionId);
  scheduleDirtyFlush();
}

export function startReadModel(options: {
  notifySessionsChanged: (ids: string[]) => void;
  onConfigExternalChange?: () => void;
}): void {
  if (started) return;
  started = true;
  resetSnapshot();
  onSessionIndexChange(onIndexChanged);
  notifySessions = options.notifySessionsChanged;
  onConfigExternalChange = options.onConfigExternalChange ?? null;
  onLayoutRebuilt(() => {
    refreshVisibility();
    scheduleBroadcast();
  });
  startConfigWatch();
  reconcileTimer = setInterval(reconcileTick, RECONCILE_MS);
  reconcileTimer.unref?.();
  if (forcedJsonStore) {
    const startedAt = Date.now();
    void (async () => {
      try {
        await installLegacyPersisted();
      } catch (error) {
        logReadModelLoadFailure('legacy-load', error, startedAt);
        console.warn('[read-model] 旧 JSON 投影加载失败，继续启动并等待重试', error);
      }
      if (bootCanceled || !started) return;
      building = true;
      void schedulePass1();
    })().catch((error: unknown) => {
      logReadModelLoadFailure('legacy-load', error, startedAt);
      console.warn('[read-model] 旧 JSON 投影启动失败，继续启动并等待重试', error);
      if (bootCanceled || !started) return;
      building = true;
      void schedulePass1();
    });
    return;
  }
  startSqliteBoot();
}

/**
 * Resolves once the initial summary and text passes have finished (or failed).
 * Boot coordination uses it so another full indexer does not overlap the read
 * model's first pass and double the process's parsing memory.
 */
export function whenReadModelInitialPassDone(): Promise<void> {
  if (firstPassDone) return Promise.resolve();
  return new Promise((resolve) => firstPassWaiters.push(resolve));
}

function markReadModelInitialPassDone(): void {
  if (firstPassDone) return;
  firstPassDone = true;
  for (const resolve of firstPassWaiters.splice(0)) resolve();
}

/**
 * The single incremental entry point. A transcript change sets `reparse`;
 * metadata-only list/runtime-state changes (pin/archive/unread/model/effort,
 * project-config visibility, title overlays) broadcast empty ids so clients
 * refresh the list and dynamic state without invalidating content windows.
 * Named ids are reserved for confirmed transcript content changes.
 */
export function notifySessionsChanged(ids: string[], options: { reparse?: boolean } = {}): void {
  if (!started) return;
  if (options.reparse !== false) {
    for (const id of ids) {
      // Prefer the index's selected file: after a native move the snapshot
      // still points at the deleted old path while the index already knows
      // the target (a relocate probe, or the watcher's new-file event).
      dirty.set(id, currentIndexedFile(id)?.file);
      clearRetry(id);
    }
    if (ids.length > 0) scheduleDirtyFlush();
    return;
  }
  if (ids.length === 0) {
    // Project/config visibility changed (project add/remove/hide/merge or
    // config recovery): stop background read-model passes for the old
    // visibility, refresh once, and let the async layout rebuild notify again
    // when it lands.
    cancelBackgroundPassJobs();
    refreshVisibility();
    scheduleBroadcast();
    return;
  }
  // Metadata-only changes never touch the transcript or the projected summary:
  // pin/archive/unread/model/effort live in app-state and are overlaid at read
  // time (list, changes, detail). They are list/state signals, not content
  // invalidation: broadcast empty ids and leave `changedIds` to real parses.
  scheduleBroadcast();
}

/**
 * Parse one indexed session now, ahead of the dirty debounce. A native move
 * (or any write-through action that changes the file path) uses this so the
 * response and the run-start gate observe the new project before returning.
 * Unknown sessions, an unstarted read model, or a failed parse are no-ops.
 */
export async function refreshReadModelSession(id: string): Promise<void> {
  if (!started) return;
  while (dirtyFlush) {
    await dirtyFlush.catch(() => undefined);
  }
  const indexed = currentIndexedFile(id);
  const existing = getSnapshot().sessions.get(id);
  const file = indexed?.file ?? existing?.file ?? null;
  const backend = indexed?.backend ?? existing?.backend ?? backendOfSession(id);
  if (!file || !backend) return;
  dirty.delete(id);
  const visible = scanVisiblePaths();
  const unreadable = makeUnreadableDirsSource();
  const collectText = existing ? visible.has(existing.summary.projectPath) || existing.units !== undefined : false;
  const entry: IndexEntry = {
    file,
    id,
    backend,
    ...(indexed ? { mtimeMs: indexed.mtimeMs, size: indexed.size } : {}),
  };
  await indexFile(entry, collectText, unreadable, false, 'foreground');
  refreshVisibility();
  if (changedIds.size > 0) scheduleBroadcast();
  schedulePersist();
}

export interface AppliedSessionTitle {
  token: number;
  backend: AgentBackend;
  /** Target file whose async stat binds the write key to the override. */
  file: string | null;
}

/**
 * Synchronously apply a successful native rename to the read projection.
 *
 * Claude transcript snapshots are written through: summary + tail summary
 * switch to the new title immediately, persistence is marked dirty, and a
 * reparse is scheduled so the file confirms the write. Codex keeps its rollout
 * snapshot untouched and records an overlay in the independent index key
 * domain. Never throws; failures are logged without the title text.
 */
export function applySessionTitle(id: string, title: string, backend: AgentBackend): AppliedSessionTitle | null {
  try {
    const token = nextTitleToken();
    const appliedAt = Date.now();
    if (backend === 'codex') {
      const memory = codexTitleMemoryFor(id);
      setCodexTitleOverride(id, {
        title,
        token,
        baseKey: memory.initialized ? memory.indexKey : null,
        writeKey: null,
        appliedAt,
      });
      scheduleTitleTtlTimer(id, 'codex', token, titleOverrideTtlMs, expireTitleOverride);
      logger.info('session_title_applied', { sessionId: id, backend, result: 'override' });
      return { token, backend, file: codexIndexPath() };
    }
    const session = getSnapshot().sessions.get(id);
    if (!session) {
      logger.warn('session_title_apply_missing_session', { sessionId: id, backend, result: 'missing' });
      return null;
    }
    const summary = { ...session.summary, title };
    const tail = session.tail ? { ...session.tail, summary: { ...session.tail.summary, title } } : undefined;
    const next: ReadModelSession = {
      ...session,
      summary,
      ...(tail ? { tail } : {}),
    };
    setTranscriptTitleOverride(id, {
      title,
      token,
      baseKey: parseFileKey(session.key),
      writeKey: null,
      appliedAt,
    });
    getSnapshot().sessions.set(id, next);
    // Title write-through is metadata-only: keep changedIds for transcript
    // content parses, and let list/state refresh use the empty-ids signal.
    markSessionDirty(id);
    if (tail) markTailDirty(id);
    schedulePersist();
    if (started) scheduleBroadcast();
    if (started) {
      dirty.set(id, session.file);
      clearRetry(id);
      scheduleDirtyFlush();
    }
    scheduleTitleTtlTimer(id, 'transcript', token, titleOverrideTtlMs, expireTitleOverride);
    logger.info('session_title_applied', { sessionId: id, backend, result: 'write-through' });
    return { token, backend, file: session.file };
  } catch (error) {
    logger.warn('session_title_apply_failed', {
      sessionId: id,
      backend,
      result: 'failed',
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Bind the stat key of the file written by a rename to the current override.
 * A stale token (the override was already confirmed/cleared/replaced) is
 * ignored. Never throws.
 */
export function attachSessionTitleKey(id: string, token: number, key: FileKey | string | null | undefined): boolean {
  try {
    const parsed = typeof key === 'string' ? parseFileKey(key) : (key ?? null);
    if (!parsed || !Number.isFinite(parsed.mtimeMs) || !Number.isFinite(parsed.size)) {
      logger.warn('title_key_attach_failed', { sessionId: id, reason: 'invalid_key' });
      return false;
    }
    const transcript = getTranscriptTitleOverride(id);
    if (transcript && transcript.token === token) {
      setTranscriptTitleOverride(id, {
        ...transcript,
        writeKey: { mtimeMs: parsed.mtimeMs, size: parsed.size },
      });
      logger.debug('title_key_attached', { sessionId: id, domain: 'transcript' });
      return true;
    }
    const codex = getCodexTitleOverride(id);
    if (codex && codex.token === token) {
      setCodexTitleOverride(id, {
        ...codex,
        writeKey: { mtimeMs: parsed.mtimeMs, size: parsed.size },
      });
      logger.debug('title_key_attached', { sessionId: id, domain: 'codex' });
      return true;
    }
    logger.info('title_key_ignored', { sessionId: id, reason: 'stale_token' });
    return false;
  } catch (error) {
    logger.warn('title_key_attach_failed', {
      sessionId: id,
      reason: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Stop timers; used by tests and a clean shutdown. */
/** Register the transcript's current file identity and return its content order. */
export function captureSessionContentOrder(id: string): ContentOrder | null {
  const session = getSnapshot().sessions.get(id);
  if (!session) return null;
  const inputs = tailVersionInputsFor(session);
  if (!inputs) return null;
  const version = detailVersions().registerCurrent(id, inputs);
  return version.contentOrder;
}

export interface ReadModelTailView {
  id: string;
  summary: SessionSummary;
  backend: AgentBackend;
  file: string;
  tail: ProjectedTail;
  metaVersion: string;
  contentOrder: ContentOrder;
}

/** Tail projection currently registered for a visible, listable session. */
export function readModelTail(id: string): ReadModelTailView | null {
  const session = getSnapshot().sessions.get(id);
  if (!session || !hasCurrentTail(session)) return null;
  if (!isListableTail(session)) return null;
  session.tailUsedAt = Date.now();
  let summary = session.summary;
  if (session.backend === 'codex') {
    const resolved = resolveCodexTitleForSession(id, session.summary.title);
    if (resolved.cleared) notifySessionsChanged([id], { reparse: false });
    if (resolved.title !== summary.title) summary = { ...summary, title: resolved.title };
  }
  return {
    id,
    summary,
    backend: session.backend,
    file: session.file,
    tail: { ...session.tail!, summary },
    metaVersion: session.tailMetaVersion!,
    contentOrder: session.tailContentOrder!,
  };
}

function isListableTail(session: ReadModelSession): boolean {
  if (session.summary.messageCount <= 0 || !session.substantive) return false;
  if (classifyProjectPath(session.summary.projectPath) !== 'visible') return false;
  if (getSessionState(session.id).archivedAt) return false;
  return true;
}

/** Whether a session may be named in `session_watch` / tail APIs. */
export function isTailListable(id: string): boolean {
  const session = getSnapshot().sessions.get(id);
  return session ? isListableTail(session) : false;
}

/** Populate the in-memory tail from the store when an LRU eviction dropped it. */
const tailLoads = new Map<string, Promise<ReadModelTailView | null>>();
export function loadModelTail(id: string): Promise<ReadModelTailView | null> {
  const cached = readModelTail(id);
  if (cached) return Promise.resolve(cached);
  const session = getSnapshot().sessions.get(id);
  if (!session || !isListableTail(session) || storeMode !== 'sqlite' || !storeClient?.isAvailable()) {
    return Promise.resolve(null);
  }
  const running = tailLoads.get(id);
  if (running) return running;
  const load = (async () => {
    try {
      const stored = await storeClient!.readTail(id);
      if (!stored) {
        tailMetrics.sqliteTailLoadMisses += 1;
        return null;
      }
      const current = getSnapshot().sessions.get(id);
      if (!current || !isListableTail(current)) return null;
      // Restored tails are only usable when their deterministic version
      // matches the live file/metadata snapshot. Capture it in the worker lane
      // so no synchronous stat/readdir/read runs on the main thread.
      let liveMeta: FileMetaSnapshot | null = null;
      try {
        liveMeta = await captureTranscriptMetaInPool({
          file: current.file,
          sessionId: id,
          profile: readModelProfileFor(current.backend),
          tier: 'foreground',
        });
      } catch {
        liveMeta = null;
      }
      if (!liveMeta) {
        dropStaleTail(current);
        return null;
      }
      const metaChanged =
        current.fileIdentity !== liveMeta.fileIdentity ||
        (current.subagentsDigest ?? '') !== (liveMeta.subagentsDigest ?? '') ||
        (current.turnDurationsDigest ?? '') !== (liveMeta.turnDurationsDigest ?? '');
      if (metaChanged) {
        assignFileMeta(current, liveMeta);
        markTailDirty(id);
      }
      const inputs = tailVersionInputsFor(current);
      if (!inputs) return null;
      const expectedMeta = versionIdentityFor(inputs).metaVersion;
      if (stored.metaVersion !== expectedMeta) {
        dropStaleTail(current);
        markTailDirty(id);
        dirtyTailMetaKeys.add(`${id}\u0000*`);
        return null;
      }
      let registered = detailVersions().currentFor(id);
      if (registered && registered.metaVersion !== expectedMeta) return null;
      if (!registered) {
        // A restarted clock or unregistered row gets a fresh current order
        // for the same content before any frame can use it.
        registered = detailVersions().registerCurrent(id, inputs);
      }
      const contentOrder = registered.contentOrder;
      const metaVersion = registered.metaVersion;
      if (current.tail && current.tail !== stored.tail) {
        tailMemoryBytes -= current.tail.staticBytes;
      }
      current.tail = stored.tail;
      current.tailMetaVersion = metaVersion;
      current.tailContentOrder = contentOrder;
      current.tailUsedAt = Date.now();
      tailMetrics.sqliteTailLoads += 1;
      tailMemoryBytes += stored.tail.staticBytes;
      if (tailMemoryBytes < 0) tailMemoryBytes = 0;
      enforceTailMemoryBudget(id);
      if (!orderEquals(contentOrder, stored.contentOrder) || metaVersion !== stored.metaVersion) {
        markTailDirty(id);
      }
      return readModelTail(id);
    } catch {
      return null;
    }
  })();
  tailLoads.set(id, load);
  void load.finally(() => {
    if (tailLoads.get(id) === load) tailLoads.delete(id);
  });
  return load;
}

/** Cached complete metadata for a content version; memory only (SQLite fallback is async). */
export function readModelTailMeta(id: string, metaVersion: string): TailMetaData | null {
  const key = `${id}\u0000${metaVersion}`;
  const hit = tailMetaMemory.get(key);
  if (!hit) return null;
  hit.usedAt = Date.now();
  // Refresh LRU order.
  tailMetaMemory.delete(key);
  tailMetaMemory.set(key, hit);
  return hit.meta as TailMetaData;
}

const tailMetaLoads = new Map<string, Promise<TailMetaData | null>>();
let tailMetaLoadGateForTests: (() => Promise<void>) | null = null;

/** Test hook: hold SQLite metadata loads to observe the active-open wait bound. */
export function __setTailMetaLoadGateForTests(gate: (() => Promise<void>) | null): void {
  tailMetaLoadGateForTests = gate;
}

export async function loadModelTailMeta(id: string, metaVersion: string): Promise<TailMetaData | null> {
  const memory = readModelTailMeta(id, metaVersion);
  if (memory) return memory;
  if (storeMode !== 'sqlite' || !storeClient?.isAvailable()) return null;
  const key = `${id}\u0000${metaVersion}`;
  const running = tailMetaLoads.get(key);
  if (running) return running;
  const load = (async () => {
    try {
      const gate = tailMetaLoadGateForTests;
      if (gate) await gate();
      const stored = await storeClient!.readTailMeta(id, metaVersion);
      if (!stored) return null;
      storeModelTailMeta(id, metaVersion, stored, false);
      return stored;
    } catch {
      return null;
    }
  })();
  tailMetaLoads.set(key, load);
  void load.finally(() => {
    if (tailMetaLoads.get(key) === load) tailMetaLoads.delete(key);
  });
  return load;
}

export type FullTailMetaResult = { stale: true } | { stale: false; meta: TailMetaData | null };

/**
 * Resolve complete metadata for a content version without mixing versions:
 * a memory hit returns immediately; otherwise load once (single-flight) and
 * recheck the view's version and content order after the await.
 */
export async function resolveFullTailMeta(
  id: string,
  metaVersion: string,
  expectedContentOrder?: ContentOrder,
): Promise<FullTailMetaResult> {
  const memory = readModelTailMeta(id, metaVersion);
  if (memory) return { stale: false, meta: memory };
  const meta = await loadModelTailMeta(id, metaVersion);
  const current = readModelTail(id);
  if (!current || current.metaVersion !== metaVersion) return { stale: true };
  if (expectedContentOrder && !orderEquals(current.contentOrder, expectedContentOrder)) return { stale: true };
  return { stale: false, meta };
}

/** Cache complete metadata (≤1 MiB) and mark it for durable storage. */
export function storeModelTailMeta(id: string, metaVersion: string, meta: TailMetaData, persist = true): boolean {
  const key = `${id}\u0000${metaVersion}`;
  const bytes = Buffer.byteLength(JSON.stringify(meta));
  if (bytes > 1024 * 1024) return false;
  const previous = tailMetaSizes.get(key);
  if (previous !== undefined) {
    tailMetaBytes -= previous;
    tailMetaSizes.delete(key);
  }
  tailMetaMemory.set(key, { metaVersion, meta, usedAt: Date.now() });
  tailMetaSizes.set(key, bytes);
  tailMetaBytes += bytes;
  enforceTailMetaMemoryBudget();
  if (persist) {
    dirtyTailMetaKeys.add(key);
    schedulePersist();
  }
  return true;
}

function enforceTailMetaMemoryBudget(keepKey?: string): void {
  if (tailMetaBytes <= TAIL_META_MEMORY_CACHE_MAX_BYTES) return;
  const candidates = [...tailMetaMemory.entries()]
    .filter(([key]) => key !== keepKey)
    .sort((a, b) => a[1].usedAt - b[1].usedAt);
  for (const [key] of candidates) {
    if (tailMetaBytes <= TAIL_META_MEMORY_CACHE_MAX_BYTES) break;
    tailMetaMemory.delete(key);
    tailMetaBytes -= tailMetaSizes.get(key) ?? 0;
    tailMetaSizes.delete(key);
    tailMetrics.tailMetaMemoryEvictions += 1;
  }
  if (tailMetaBytes < 0) tailMetaBytes = 0;
}

/** Remove a session's projection and metadata now; persistence follows as deletes. */
export function clearModelTail(id: string): void {
  const session = getSnapshot().sessions.get(id);
  if (session) {
    if (session.tail) {
      tailMemoryBytes -= session.tail.staticBytes;
      if (tailMemoryBytes < 0) tailMemoryBytes = 0;
    }
    delete session.tail;
    delete session.tailMetaVersion;
    delete session.tailContentOrder;
    delete session.tailUsedAt;
  }
  tailUnavailable.delete(id);
  const prefix = `${id}\u0000`;
  for (const key of [...tailMetaMemory.keys()]) {
    if (!key.startsWith(prefix)) continue;
    tailMetaMemory.delete(key);
    tailMetaBytes -= tailMetaSizes.get(key) ?? 0;
    tailMetaSizes.delete(key);
  }
  if (tailMetaBytes < 0) tailMetaBytes = 0;
  detailVersions().forget(id);
  markTailDirty(id);
  dirtyTailMetaKeys.add(`${id}\u0000*`);
  schedulePersist();
}

function assignFileMeta(session: ReadModelSession, meta: FileMetaSnapshot): void {
  session.fileIdentity = meta.fileIdentity;
  if (meta.subagentsDigest) session.subagentsDigest = meta.subagentsDigest;
  else delete session.subagentsDigest;
  if (meta.turnDurationsDigest) session.turnDurationsDigest = meta.turnDurationsDigest;
  else delete session.turnDurationsDigest;
}

function versionInputsFromMeta(
  parserVersion: number,
  meta: { fileIdentity: string; subagentsDigest?: string; turnDurationsDigest?: string },
): VersionInputs {
  return {
    fileIdentity: meta.fileIdentity,
    parserVersion,
    tailParserVersion: TAIL_PARSER_VERSION,
    projectionSchemaVersion: TAIL_PROJECTION_SCHEMA_VERSION,
    ...(meta.subagentsDigest ? { subagentsDigest: meta.subagentsDigest } : {}),
    ...(meta.turnDurationsDigest ? { turnDurationsDigest: meta.turnDurationsDigest } : {}),
  };
}

function tailVersionInputsForResult(
  parserVersion: number,
  meta: { fileIdentity?: string; subagentsDigest?: string; turnDurationsDigest?: string },
): VersionInputs | null {
  if (!meta.fileIdentity || meta.fileIdentity === 'missing') return null;
  return versionInputsFromMeta(parserVersion, {
    fileIdentity: meta.fileIdentity,
    ...(meta.subagentsDigest ? { subagentsDigest: meta.subagentsDigest } : {}),
    ...(meta.turnDurationsDigest ? { turnDurationsDigest: meta.turnDurationsDigest } : {}),
  });
}

/**
 * Version inputs for a tail projection from the stored file metadata
 * snapshot. No live stat/readdir happens here; boot paths that need live
 * metadata capture it through the worker/pool before calling this.
 */
function tailVersionInputsFor(
  session: ReadModelSession,
  parserVersion = parserVersionFor(session.backend),
): VersionInputs | null {
  if (!session.fileIdentity) return null;
  return versionInputsFromMeta(parserVersion, {
    fileIdentity: session.fileIdentity,
    ...(session.subagentsDigest ? { subagentsDigest: session.subagentsDigest } : {}),
    ...(session.turnDurationsDigest ? { turnDurationsDigest: session.turnDurationsDigest } : {}),
  });
}

function expectedMetaVersionFor(
  session: ReadModelSession,
  parserVersion = parserVersionFor(session.backend),
): string | null {
  const inputs = tailVersionInputsFor(session, parserVersion);
  return inputs ? versionIdentityFor(inputs).metaVersion : null;
}

/** Whether the in-memory tail matches the registry's current version. */
function registeredTailMatches(session: ReadModelSession): boolean {
  if (!session.tailMetaVersion || !session.tailContentOrder) return false;
  const registered = detailVersions().currentFor(session.id);
  return (
    registered !== null &&
    registered.metaVersion === session.tailMetaVersion &&
    orderEquals(registered.contentOrder, session.tailContentOrder)
  );
}

function hasRegisteredTail(session: ReadModelSession): boolean {
  return Boolean(session.tail) && registeredTailMatches(session);
}

/**
 * Whether the background pass should attempt to build this session's tail.
 * An evicted in-memory projection keeps its version fields and is reloaded
 * lazily from SQLite; re-queuing it would immediately re-evict another tail.
 * A present projection whose registration matches needs no work.
 */
function needsTailBackfill(session: ReadModelSession): boolean {
  if (session.tail) return !registeredTailMatches(session);
  return !(session.tailMetaVersion && session.tailContentOrder);
}

/** Whether the in-memory tail matches the registry and its metadata snapshot. */
function hasCurrentTail(session: ReadModelSession): boolean {
  if (!hasRegisteredTail(session)) return false;
  const expectedMeta = expectedMetaVersionFor(session);
  return expectedMeta !== null && session.tailMetaVersion === expectedMeta;
}

function dropStaleTail(session: ReadModelSession): void {
  if (!session.tail && !session.tailMetaVersion && !session.tailContentOrder) return;
  tailMetrics.staleTailDrops += 1;
  if (session.tail) tailMemoryBytes -= session.tail.staticBytes;
  if (tailMemoryBytes < 0) tailMemoryBytes = 0;
  delete session.tail;
  delete session.tailMetaVersion;
  delete session.tailContentOrder;
  delete session.tailUsedAt;
  clearTailMetaMemoryForSession(session.id);
  markTailDirty(session.id);
  dirtyTailMetaKeys.add(`${session.id}\u0000*`);
}

/**
 * Interactive open freshness check executed in the tail worker lane. Compares
 * the worker-captured file metadata snapshot with the stored one and drops a
 * stale projection; the caller then runs the bounded tail read.
 */
export async function validateModelTailForOpen(id: string): Promise<void> {
  const session = getSnapshot().sessions.get(id);
  if (!session || !session.tail) return;
  let meta: FileMetaSnapshot | null;
  try {
    meta = await captureTranscriptMetaInPool({
      file: session.file,
      sessionId: id,
      profile: readModelProfileFor(session.backend),
      tier: 'interactive',
    });
  } catch {
    return;
  }
  const current = getSnapshot().sessions.get(id);
  if (!current || current !== session) return;
  if (!meta) {
    dropStaleTail(current);
    return;
  }
  const same =
    current.fileIdentity === meta.fileIdentity &&
    (current.subagentsDigest ?? '') === (meta.subagentsDigest ?? '') &&
    (current.turnDurationsDigest ?? '') === (meta.turnDurationsDigest ?? '');
  if (same) return;
  dropStaleTail(current);
  assignFileMeta(current, meta);
  markSessionDirty(id);
}

/** Hash the transcript's stored metadata snapshot for version-aware callers. */
export function modelTailVersion(
  id: string,
): { metaVersion: string; contentOrder: ContentOrder; epoch: string } | null {
  const session = getSnapshot().sessions.get(id);
  if (!session || !hasCurrentTail(session)) return null;
  return {
    metaVersion: session.tailMetaVersion!,
    contentOrder: session.tailContentOrder!,
    epoch: session.tailContentOrder!.epoch,
  };
}

export async function shutdownReadModel(): Promise<void> {
  cancelBackgroundPassJobs();
  if (dirtyTimer) clearTimeout(dirtyTimer);
  if (broadcastTimer) clearTimeout(broadcastTimer);
  if (persistTimer) clearTimeout(persistTimer);
  if (reconcileTimer) clearInterval(reconcileTimer);
  dirtyTimer = null;
  broadcastTimer = null;
  persistTimer = null;
  reconcileTimer = null;
  clearAllTitleTtlTimers();
  stopConfigWatch();
  onConfigExternalChange = null;
  for (const retry of retries.values()) {
    if (retry.timer) clearTimeout(retry.timer);
  }
  retries.clear();
  bootCanceled = true;
  if (loading) storeClient?.cancelLoad();
  const boot = loadingBoot;
  loadingBoot = null;
  if (boot) await boot.catch(() => undefined);
  await Promise.allSettled([pass1Promise ?? Promise.resolve(), textPassPromise ?? Promise.resolve()]);
  // Wait for an in-flight batch before deciding what is still dirty; a commit
  // that finished while pass 1 was unwinding must not be dropped.
  if (persistRunning) await persistRunning.catch(() => undefined);
  // The 8s debounce may still hold the last change; flush it before closing.
  if (hasPendingPersist() && canPersistNow()) {
    persistDrain = true;
    try {
      await persistNow();
    } finally {
      persistDrain = false;
    }
  }
  const client = storeClient;
  storeClient = null;
  storeReady = false;
  if (client) await client.close();
  loading = false;
  bootCanceled = false;
  started = false;
}

/** Test hook: replace the projection without touching disk. */
export function __setReadModelForTests(sessions: ReadModelSession[]): void {
  resetSnapshot();
  projectionUnitChars = 0;
  projectionUnitCount = 0;
  for (const session of sessions) {
    getSnapshot().sessions.set(session.id, session);
    if (session.units) addProjectionUnits(session.units);
  }
}

/** Test hook: override the shared projection unit budget (null restores defaults). */
export function __setProjectionUnitBudgetForTests(budget: { chars: number; units: number } | null): void {
  projectionUnitBudget = budget
    ? { chars: budget.chars, units: budget.units }
    : { chars: MAX_PROJECTION_UNIT_CHARS, units: MAX_PROJECTION_UNITS };
  recountProjectionUnits();
}

/** Test hook: clear module state so a new corpus can be scanned in-process. */
export function __resetReadModelForTests(): void {
  resetSnapshot();
  resetTitleOverrideStateForTests();
  titleOverrideTtlMs = CODEX_TITLE_OVERRIDE_TTL_MS;
  projectionUnitBudget = { chars: MAX_PROJECTION_UNIT_CHARS, units: MAX_PROJECTION_UNITS };
  projectionUnitChars = 0;
  projectionUnitCount = 0;
  ready = false;
  building = false;
  textBuilding = false;
  indexed = 0;
  total = 0;
  textIndexed = 0;
  textTotal = 0;
  degraded = false;
  contentLimitSkips = 0;
  __resetSkippedLongLinesForTests();
  builtAt = null;
  loadedPersistedVersion = null;
  firstPassDone = false;
  epoch = 0;
  dirty.clear();
  ignored.clear();
  pendingText.clear();
  pendingTail.clear();
  tailPassPromise = null;
  tailPassPausedForTests = false;
  tailAttempted.clear();
  tailUnavailable.clear();
  tailReads.clear();
  tailMemoryBytes = 0;
  tailMetaMemory.clear();
  tailMetaSizes.clear();
  tailMetaBytes = 0;
  tailMetaLoadGateForTests = null;
  dirtyTailIds.clear();
  dirtyTailMetaKeys.clear();
  for (const key of Object.keys(tailMetrics) as Array<keyof typeof tailMetrics>) {
    tailMetrics[key] = 0;
  }
  changedIds.clear();
  abandoned.clear();
  for (const retry of retries.values()) {
    if (retry.timer) clearTimeout(retry.timer);
  }
  retries.clear();
  dirtySessionIds.clear();
  dirtyIgnoredIds.clear();
  dirtyPaths = false;
  dirtyTouch = false;
  persistRunning = null;
  persistAgain = false;
  persistDrain = false;
  storeClient?.dispose();
  storeClient = null;
  storeReady = false;
  storeFallback = false;
  storeFallbackReason = null;
  storeWriteFailures = 0;
  storeMode = forcedJsonStore ? 'json' : 'sqlite';
  loading = false;
  loadingBoot = null;
  bootCanceled = false;
  retryBaseMs = 500;
}

/** Test hook: run one reconcile step. */
export async function __reconcileForTests(): Promise<void> {
  await reconcile();
}

/** Test hook: shorten/restore the title override TTL timer window. */
export function __setTitleOverrideTtlForTests(ms: number | null): void {
  titleOverrideTtlMs = ms === null ? CODEX_TITLE_OVERRIDE_TTL_MS : Math.max(1, ms);
}

/** Test hook: exercise the parse-vs-title-override decision matrix directly. */
export function __decideParsedTitleForTests(
  entry: { id: string; backend: AgentBackend },
  parsedKey: string | null,
  parsedTitle: string,
): ParsedTitleDecision {
  return decideParsedTitle(entry, parseFileKey(parsedKey), parsedTitle);
}

/** Test hook: mark one session dirty for incremental persistence without a parse. */
export function __markSessionDirtyForTests(id: string): void {
  markSessionDirty(id);
  changedIds.add(id);
  schedulePersist();
}

/** Test hook: queue text requests without running a pass. */
export function __seedPendingTextForTests(ids: string[]): void {
  for (const id of ids) pendingText.add(id);
}

/** Test hook: prune the queue and report what is still eligible. */
export function __prunePendingTextForTests(): string[] {
  prunePendingText();
  return [...pendingText];
}

/** Test hook: drive the real retry path without waiting out the backoff. */
export function __scheduleRetryForTests(
  id: string,
  file: string,
  key: string,
  backend: AgentBackend = 'claude-code',
): void {
  scheduleRetry(id, file, key, backend);
}

/** Test hook: the bytes an id was abandoned on, if any. */
export function __abandonedForTests(id: string): string | undefined {
  return abandoned.get(id);
}

/** Test hook: lower the backoff so real timers run quickly. */
export function __setRetryBaseForTests(ms: number): void {
  retryBaseMs = ms;
}

/** Test hook: flush the pending incremental write without waiting for the debounce. */
export function __flushReadModelPersistForTests(): Promise<void> {
  return persistNow();
}

/** Test hook: exercise the runtime legacy fallback without crashing the worker. */
export function __simulateStoreUnavailableForTests(reason = 'worker-unavailable'): Promise<void> {
  if (storeMode !== 'sqlite') return Promise.resolve();
  return fallbackToLegacyJson(reason, new Error('simulated store failure'));
}

/** Test hook: kill the store worker to exercise crash recovery and fallback. */
export async function __terminateStoreWorkerForTests(): Promise<void> {
  await storeClient?.terminateWorkerForTests();
}
