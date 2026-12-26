import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import {
  CooperativeParseCanceledError,
  clearGoalCache,
  clearParserCache,
  configureParserCache,
  createCompactItemMaterializer,
  invalidateSession,
  loadCooperativeDetail,
  parseSessionFileCooperative,
  parserCacheStats,
  type CompactTranscriptEntry,
  type ForkSegmentInfo,
  type ParsePathInfo,
} from '../claude/parser.js';
import { resolveForkPoint } from '../claude/store.js';
import {
  hashRawFull,
  hashRawPrefix,
  readForkRows,
  summarizeForkContent,
  summarizeForkFile,
} from '../claude/fork-content.js';
import type {
  ControlForkPlanInput,
  ControlForkPlanResult,
  ControlForkVerifyInput,
  ControlForkVerifyResult,
} from '../agent/control-fork.js';
import {
  INTERACTIVE_WORKER_TRANSCRIPT_ENTRIES,
  computeInteractiveCacheBudget,
  resolveInteractiveWorkerCount,
} from './interactive-budget.js';
import { setSubagentParentFileResolver, listSubagents, getSubagent, sessionResumeTimes } from '../claude/subagents.js';
import { withSubagentChanges, withSubagentTurnChanges, turnDiffForReview } from '../claude/turn-review.js';
import { readCodexRollout } from '../codex/rollout/view.js';
import type { Item, OutlineItem, SessionDetail, SessionSummary } from '@hermit/protocol';
import type { ExportRenderOptions } from '@hermit/export';
import { inlineExportImages } from '../http/export-attachments.js';
import {
  buildDetailResponse,
  buildDetailResponseFromSource,
  type DetailItemSource,
  type DetailPipelineResponse,
  type DetailQueryInput,
  type ParsedDetailBase,
} from './detail-pipeline.js';
import { captureDetailEtagSnapshot, detailEtagFromSnapshot } from './detail-etag.js';
import { applyRecordedTurnDurations, type RecordedTurnDurations } from './turn-duration-overlay.js';
import { TranscriptChangedError } from './read.js';
import type { TranscriptDynamicSnapshot } from './detail-merge.js';
import type { ExportJobOptions, ExportPrepareSnapshot } from './export-job.js';
import { readValidLine, LineScanCanceledError } from './line-index.js';
import { serializeJsonChunks } from './stream-serialize.js';
import {
  appendOutlineUserItem,
  buildOutlineProjection,
  projectionFromOutlineItems,
  type OutlineProjection,
} from './outline.js';

export interface InteractiveJobMessage {
  type: 'run';
  id: number;
  kind:
    | 'detail'
    | 'detailStream'
    | 'outline'
    | 'exportPrepare'
    | 'exportStream'
    | 'meta'
    | 'line'
    | 'subagents'
    | 'subagent'
    | 'turnDiff'
    | 'reference'
    | 'forkPoint'
    | 'verifyCheckpoint'
    | 'controlForkPlan'
    | 'controlForkVerify'
    | 'ping';
  sessionId: string;
  generation?: number;
  file?: string | null;
  backend?: string | null;
  query?: DetailQueryInput;
  snapshot?: TranscriptDynamicSnapshot;
  emptyBase?: ParsedDetailBase | null;
  includeSubagents?: boolean;
  /** Hermit-recorded worked time, read once on the main thread. */
  turnDurations?: RecordedTurnDurations;
  /**
   * Display title computed on the main thread from the Codex name overlay;
   * written into the response summary without changing items/turns.
   */
  displayTitle?: string;
  /** Precomputed conditional-request ETag from the request path. */
  etag?: string;
  /** Whether the runtime consumes `/goal resume|clear|continue` as native controls. */
  nativeGoalControl?: boolean;
  line?: number;
  agentId?: string;
  ownerStartedAt?: string | null;
  liveAgentIds?: string[];
  turnId?: string;
  filePath?: string | null;
  ownedAgentId?: string | null;
  upToMessageId?: string;
  turnUuid?: string;
  controlForkPlan?: {
    allowFull: boolean;
    liveTasks: Array<{ taskId: string; turnId?: string }>;
    forceFull?: boolean;
  };
  controlForkVerify?: ControlForkVerifyInput['expected'];
  export?: ExportJobOptions;
}

export interface InteractiveCancelMessage {
  type: 'cancel';
  id?: number;
  sessionId?: string;
  generation?: number;
}

export interface InteractiveStreamBeginMessage {
  type: 'stream_begin';
  id: number;
  gzip: boolean;
}

export interface InteractiveStreamAckMessage {
  type: 'stream_ack';
  id: number;
}

export interface InteractiveStreamMeta {
  type: 'stream_meta';
  id: number;
  etag: string;
  bytes: number;
  chars: number;
  /** Export streams: download filename computed from the persisted summary. */
  filename?: string;
  /** Export streams: response content type for the rendered format. */
  contentType?: string;
}

export interface InteractiveStreamChunk {
  type: 'stream_chunk';
  id: number;
  data: Uint8Array;
}

export interface InteractiveStreamEnd {
  type: 'stream_end';
  id: number;
}

export type InteractivePostMessage = (message: unknown) => void;

interface ActiveJob {
  id: number;
  sessionId: string;
  generation?: number;
  canceled: boolean;
}

export function workerCacheShare(): number {
  const override = Number(process.env.HERMIT_INTERACTIVE_CACHE_SHARE_BYTES);
  if (process.env.HERMIT_INTERACTIVE_CACHE_SHARE_BYTES !== undefined && Number.isFinite(override) && override >= 0) {
    return Math.trunc(override);
  }
  const total = Number(process.env.DETAIL_CACHE_BYTES);
  const budget = computeInteractiveCacheBudget(
    Number.isFinite(total) && total >= 0 ? Math.trunc(total) : 128 * 1024 * 1024,
    resolveInteractiveWorkerCount(),
  );
  return budget.normalShareBytes;
}

export function workerOversizedAllowance(): number {
  const override = Number(process.env.HERMIT_INTERACTIVE_CACHE_OVERSIZED_BYTES);
  if (
    process.env.HERMIT_INTERACTIVE_CACHE_OVERSIZED_BYTES !== undefined &&
    Number.isFinite(override) &&
    override >= 0
  ) {
    return Math.trunc(override);
  }
  const total = Number(process.env.DETAIL_CACHE_BYTES);
  const budget = computeInteractiveCacheBudget(
    Number.isFinite(total) && total >= 0 ? Math.trunc(total) : 128 * 1024 * 1024,
    resolveInteractiveWorkerCount(),
  );
  const index = Number(process.env.HERMIT_INTERACTIVE_WORKER_INDEX);
  return Math.trunc(index) === 0 ? budget.reserveBytes : 0;
}

/** Configure this worker's parser caches to its share of DETAIL_CACHE_BYTES. */
export function configureWorkerCaches(
  share = workerCacheShare(),
  oversizedCompactBytes = workerOversizedAllowance(),
): void {
  configureParserCache({
    bytes: share,
    transcriptEntries: INTERACTIVE_WORKER_TRANSCRIPT_ENTRIES,
    detailEntries: 8,
    summaryEntries: 64,
    oversizedCompactBytes,
  });
}

let peakHeapBytes = 0;
let peakRssBytes = 0;

export function sampleWorkerMemory(): { heapUsed: number; rss: number; peakHeap: number; peakRss: number } {
  const memory = process.memoryUsage();
  peakHeapBytes = Math.max(peakHeapBytes, memory.heapUsed);
  peakRssBytes = Math.max(peakRssBytes, memory.rss);
  return { heapUsed: memory.heapUsed, rss: memory.rss, peakHeap: peakHeapBytes, peakRss: peakRssBytes };
}

function memoryStats(): {
  heapUsedMB: number;
  rssMB: number;
  peakHeapUsedMB: number;
  peakRssMB: number;
} {
  const memory = sampleWorkerMemory();
  return {
    heapUsedMB: mb(memory.heapUsed),
    rssMB: mb(memory.rss),
    peakHeapUsedMB: mb(memory.peakHeap),
    peakRssMB: mb(memory.peakRss),
  };
}

interface StatsHeartbeatState {
  post: InteractivePostMessage;
  intervalMs: number;
  timer: NodeJS.Timeout | null;
  activeJobs: number;
}

let statsHeartbeat: StatsHeartbeatState | null = null;

function startHeartbeatTimer(state: StatsHeartbeatState): void {
  if (state.timer) return;
  state.timer = setInterval(() => {
    state.post({ type: 'stats', ...memoryStats(), cache: parserCacheStats() });
  }, state.intervalMs);
  state.timer.unref?.();
}

function stopHeartbeatTimer(state: StatsHeartbeatState): void {
  if (!state.timer) return;
  clearInterval(state.timer);
  state.timer = null;
}

/**
 * Periodic worker memory/cache snapshot while at least one job is running, so
 * the pool sees live peak usage during long exports/detail streams without an
 * idle worker waking every 250ms. Job results carry their own final stats.
 */
export function startWorkerStatsHeartbeat(post: InteractivePostMessage, intervalMs = 250): () => void {
  if (statsHeartbeat) stopHeartbeatTimer(statsHeartbeat);
  const state: StatsHeartbeatState = {
    post,
    intervalMs: Math.max(50, intervalMs),
    timer: null,
    activeJobs: 0,
  };
  statsHeartbeat = state;
  return () => {
    stopHeartbeatTimer(state);
    if (statsHeartbeat === state) statsHeartbeat = null;
  };
}

function heartbeatJobStarted(): void {
  const state = statsHeartbeat;
  if (!state) return;
  state.activeJobs += 1;
  if (state.activeJobs === 1) startHeartbeatTimer(state);
}

function heartbeatJobFinished(): void {
  const state = statsHeartbeat;
  if (!state) return;
  state.activeJobs = Math.max(0, state.activeJobs - 1);
  if (state.activeJobs === 0) stopHeartbeatTimer(state);
}

function mb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

const active = new Map<number, ActiveJob>();
const canceledGenerations = new Map<string, number>();

function makeControl(token: ActiveJob) {
  return {
    isCanceled: () => token.canceled,
    chunkBytes: 128 * 1024,
    yieldNow: () => new Promise<void>((resolve) => setImmediate(resolve)),
  };
}

function parseCodexBase(file: string, sessionId: string): ParsedDetailBase | null {
  const parsed = readCodexRollout(file, sessionId);
  if (!parsed) return null;
  return {
    summary: parsed.summary,
    items: parsed.items,
    turns: parsed.turns,
    ...(parsed.truncated ? { historyTruncated: true } : {}),
  };
}

async function parseBase(
  message: InteractiveJobMessage,
  token: ActiveJob,
  collectItems: boolean,
): Promise<ParsedDetailBase | null> {
  if (message.emptyBase) return message.emptyBase;
  const file = message.file;
  if (!file) return null;
  if (message.backend === 'codex') return parseCodexBase(file, message.sessionId);
  const parsed = await parseSessionFileCooperative(file, message.sessionId, collectItems, false, makeControl(token));
  return {
    summary: parsed.summary,
    items: collectItems ? parsed.items : [],
    turns: parsed.turns,
    ...(parsed.branches.length > 0 ? { branches: parsed.branches } : {}),
    ...(parsed.tasks ? { tasks: parsed.tasks } : {}),
    ...(parsed.historyTruncated ? { historyTruncated: true } : {}),
  };
}

function withFile<T>(file: string | null | undefined, fn: () => T): T {
  if (!file) return fn();
  setSubagentParentFileResolver(() => file);
  try {
    return fn();
  } finally {
    setSubagentParentFileResolver(null);
  }
}

function formatRaw(row: Record<string, unknown>): string | null {
  let raw: string;
  try {
    raw = JSON.stringify(row, null, 2);
  } catch {
    return null;
  }
  const limit = 16_000;
  return raw.length > limit ? `${raw.slice(0, limit)}\n…` : raw;
}

function compactDetailSource(entry: CompactTranscriptEntry): DetailItemSource {
  const materializer = createCompactItemMaterializer(entry);
  return {
    length: entry.itemRefs.length,
    idAt: (index) => entry.itemRefs[index]?.id ?? '',
    kindAt: (index) => entry.itemRefs[index]?.kind ?? 'internal',
    turnIdAt: (index) => entry.itemRefs[index]?.turnId ?? null,
    rawAt: (index) => materializer.itemAt(index),
    rawSlice: (start, end) => materializer.range(start, end),
    rawBytesAt: (index) => entry.itemRefs[index]?.jsonBytes ?? 0,
  };
}

function applySubagentEnrichment(message: InteractiveJobMessage, base: ParsedDetailBase): ParsedDetailBase {
  if (!message.includeSubagents) return base;
  const detail = withFile(message.file, () =>
    withSubagentChanges(message.sessionId, {
      summary: base.summary,
      items: base.items,
      ...(base.turns ? { turns: base.turns } : {}),
      ...(base.branches ? { branches: base.branches } : {}),
      ...(base.tasks ? { tasks: base.tasks } : {}),
      ...(base.historyTruncated ? { historyTruncated: true } : {}),
    }),
  );
  return {
    summary: detail.summary,
    items: detail.items,
    ...(detail.turns ? { turns: detail.turns } : {}),
    ...(detail.branches ? { branches: detail.branches } : {}),
    ...(detail.tasks ? { tasks: detail.tasks } : {}),
    ...(detail.historyTruncated ? { historyTruncated: true } : {}),
  };
}

function resumedTimesFor(
  message: InteractiveJobMessage,
  tasks: ParsedDetailBase['tasks'],
): ReadonlyMap<string, string> | undefined {
  const needsResumes = tasks?.some((task) => task.status === 'running' && task.taskType === 'local_agent') === true;
  return needsResumes && message.file ? withFile(message.file, () => sessionResumeTimes(message.sessionId)) : undefined;
}

function withDisplayTitle(base: ParsedDetailBase, displayTitle: string | undefined): ParsedDetailBase {
  if (displayTitle === undefined) return base;
  return { ...base, summary: { ...base.summary, title: displayTitle } };
}

/** Build the detail payload; compact indexes never materialize the full list. */
async function buildDetailPayload(
  message: InteractiveJobMessage,
  token: ActiveJob,
): Promise<DetailPipelineResponse | null> {
  const recorded = message.turnDurations;
  const overlay = (base: ParsedDetailBase): ParsedDetailBase => {
    if (!base.turns) return base;
    const turns = applyRecordedTurnDurations(base.turns, recorded);
    return turns === base.turns ? base : { ...base, turns };
  };
  if (message.emptyBase) {
    const base = withDisplayTitle(message.emptyBase, message.displayTitle);
    return buildDetailResponse(overlay(base), message.snapshot ?? emptySnapshot(), message.query ?? {});
  }
  const file = message.file;
  if (!file) return null;
  if (message.backend === 'codex') {
    const base = parseCodexBase(file, message.sessionId);
    if (!base) return null;
    if (token.canceled) throw new CooperativeParseCanceledError();
    const enriched = withDisplayTitle(overlay(applySubagentEnrichment(message, base)), message.displayTitle);
    return buildDetailResponse(
      enriched,
      message.snapshot ?? emptySnapshot(),
      message.query ?? {},
      resumedTimesFor(message, enriched.tasks),
    );
  }
  const result = await loadCooperativeDetail(file, message.sessionId, false, makeControl(token), true);
  if (token.canceled) throw new CooperativeParseCanceledError();
  if (result.kind === 'full') {
    const parsed = result.parsed;
    const base: ParsedDetailBase = {
      summary: parsed.summary,
      items: parsed.items,
      turns: parsed.turns,
      ...(parsed.branches.length > 0 ? { branches: parsed.branches } : {}),
      ...(parsed.tasks ? { tasks: parsed.tasks } : {}),
      ...(parsed.historyTruncated ? { historyTruncated: true } : {}),
    };
    const enriched = overlay(applySubagentEnrichment(message, base));
    return buildDetailResponse(
      enriched,
      message.snapshot ?? emptySnapshot(),
      message.query ?? {},
      resumedTimesFor(message, enriched.tasks),
    );
  }
  const compact = result.compact;
  let turns = compact.turns;
  if (message.includeSubagents) {
    turns = withFile(message.file, () =>
      withSubagentTurnChanges(message.sessionId, compact.turns, compact.toolTurns, compact.summary.projectPath),
    );
  }
  turns = applyRecordedTurnDurations(turns, recorded) ?? turns;
  const resumedAt = resumedTimesFor(message, compact.tasks);
  return buildDetailResponseFromSource(
    {
      summary: compact.summary,
      turns,
      branches: compact.branches.length > 0 ? compact.branches : undefined,
      ...(compact.tasks ? { tasks: compact.tasks } : {}),
      ...(compact.historyTruncated ? { historyTruncated: true } : {}),
    },
    compactDetailSource(compact),
    message.snapshot ?? emptySnapshot(),
    message.query ?? {},
    resumedAt,
  );
}

interface StreamControl {
  begin?: (gzip: boolean) => void;
  ack?: () => void;
}

const streamControls = new Map<number, StreamControl>();

/**
 * Bounded credit flow used by every streaming job. Each `ack` message from the
 * pool returns one credit; a sender may keep at most `window` chunks in flight
 * before waiting, so slow clients bound worker memory without a serial
 * round trip per chunk.
 */
function createAckFlow() {
  let credits = 0;
  let waiter: (() => void) | null = null;
  const ack = (): void => {
    credits += 1;
    const resume = waiter;
    waiter = null;
    resume?.();
  };
  const waitOne = async (): Promise<void> => {
    if (credits > 0) {
      credits -= 1;
      return;
    }
    await new Promise<void>((resolve) => {
      waiter = resolve;
    });
    credits = Math.max(0, credits - 1);
  };
  return { ack, waitOne };
}

const EXPORT_CHUNK_CHARS = 256 * 1024;
const EXPORT_STREAM_WINDOW = 4;
const DEFAULT_EXPORT_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_EXPORT_CACHE_ENTRIES = 4;

interface ExportChunkCacheEntry {
  chunks: Buffer[];
  bytes: number;
  usedAt: number;
}

const exportChunkCache = new Map<string, ExportChunkCacheEntry>();
let exportCacheBytes = 0;
let exportCacheClock = 0;
let exportCacheResidentPeak = 0;
const activeExportCaptures = new Set<ExportCapture>();

function exportCacheLimitBytes(): number {
  const raw = Number(process.env.HERMIT_EXPORT_CACHE_BYTES);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : DEFAULT_EXPORT_CACHE_BYTES;
}

function activeExportCaptureBytes(): number {
  let total = 0;
  for (const capture of activeExportCaptures) total += capture.bytes;
  return total;
}

function recordExportResidentPeak(): void {
  exportCacheResidentPeak = Math.max(exportCacheResidentPeak, exportCacheBytes + activeExportCaptureBytes());
}

function exportCacheKeyFor(message: InteractiveJobMessage, options: ExportJobOptions): string | null {
  const file = message.file;
  if (!file) return null;
  let version = '';
  try {
    const stat = statSync(file, { bigint: true });
    version = `${stat.size}:${stat.mtimeNs}`;
  } catch {
    return null;
  }
  const renderKey = JSON.stringify([
    options.format,
    options.locale,
    options.themeFamily,
    options.theme,
    options.uiFontSize,
    options.codeFontSize,
    options.origin,
  ]);
  return `${message.sessionId}:${message.backend ?? ''}:${file}:${version}:${renderKey}`;
}

function getExportCache(key: string): ExportChunkCacheEntry | null {
  const entry = exportChunkCache.get(key);
  if (!entry) return null;
  exportCacheClock += 1;
  entry.usedAt = exportCacheClock;
  exportChunkCache.delete(key);
  exportChunkCache.set(key, entry);
  return entry;
}

function trimExportCache(): void {
  const limit = exportCacheLimitBytes();
  while (
    exportChunkCache.size > MAX_EXPORT_CACHE_ENTRIES ||
    (exportCacheBytes + activeExportCaptureBytes() > limit && exportChunkCache.size > 0)
  ) {
    const oldest = exportChunkCache.keys().next().value;
    if (oldest === undefined) return;
    const entry = exportChunkCache.get(oldest);
    exportChunkCache.delete(oldest);
    if (entry) exportCacheBytes -= entry.bytes;
  }
}

function putExportCache(key: string, chunks: Buffer[]): void {
  const limit = exportCacheLimitBytes();
  const bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (limit <= 0 || bytes <= 0 || bytes > limit) return;
  const previous = exportChunkCache.get(key);
  if (previous) {
    exportChunkCache.delete(key);
    exportCacheBytes -= previous.bytes;
  }
  while (exportCacheBytes + activeExportCaptureBytes() + bytes > limit && exportChunkCache.size > 0) {
    const oldest = exportChunkCache.keys().next().value;
    if (oldest === undefined) break;
    const entry = exportChunkCache.get(oldest);
    exportChunkCache.delete(oldest);
    if (entry) exportCacheBytes -= entry.bytes;
  }
  if (exportCacheBytes + activeExportCaptureBytes() + bytes > limit) {
    if (previous) {
      exportCacheBytes += previous.bytes;
      exportChunkCache.set(key, previous);
    }
    return;
  }
  exportCacheClock += 1;
  exportChunkCache.set(key, { chunks, bytes, usedAt: exportCacheClock });
  exportCacheBytes += bytes;
  recordExportResidentPeak();
  trimExportCache();
}

function commitExportCapture(key: string, capture: ExportCapture): void {
  if (!capture.active) {
    releaseExportCapture(capture);
    return;
  }
  const chunks = capture.chunks;
  activeExportCaptures.delete(capture);
  capture.active = false;
  capture.chunks = [];
  capture.bytes = 0;
  putExportCache(key, chunks);
}

interface ExportCapture {
  chunks: Buffer[];
  bytes: number;
  active: boolean;
}

function createExportCapture(): ExportCapture {
  const capture: ExportCapture = { chunks: [], bytes: 0, active: true };
  activeExportCaptures.add(capture);
  return capture;
}

function deactivateExportCapture(capture: ExportCapture): void {
  activeExportCaptures.delete(capture);
  capture.active = false;
  capture.chunks = [];
  capture.bytes = 0;
}

function releaseExportCapture(capture: ExportCapture): void {
  activeExportCaptures.delete(capture);
  capture.active = false;
  capture.chunks = [];
  capture.bytes = 0;
}

/**
 * Keep `exportCacheBytes + all in-flight captures` within the configured
 * limit while a new export body is still being captured: evict LRU entries
 * ahead of the capture so an old cached export and its replacement never
 * coexist at 2x the budget. When other concurrent captures already reserve
 * the remaining budget (or this capture alone exceeds the limit), drop only
 * this capture: the export still streams normally, just uncached.
 */
function reserveExportCache(capture: ExportCapture, nextBytes: number): boolean {
  const limit = exportCacheLimitBytes();
  if (limit <= 0) return false;
  if (!activeExportCaptures.has(capture)) activeExportCaptures.add(capture);
  while (exportCacheBytes + activeExportCaptureBytes() + nextBytes > limit && exportChunkCache.size > 0) {
    const oldest = exportChunkCache.keys().next().value;
    if (oldest === undefined) break;
    const entry = exportChunkCache.get(oldest);
    exportChunkCache.delete(oldest);
    if (entry) exportCacheBytes -= entry.bytes;
  }
  return exportCacheBytes + activeExportCaptureBytes() + nextBytes <= limit;
}

function captureExportChunk(capture: ExportCapture, chunk: Buffer, clone = false): void {
  if (!capture.active) return;
  const limit = exportCacheLimitBytes();
  if (limit <= 0 || capture.bytes + chunk.length > limit) {
    deactivateExportCapture(capture);
    return;
  }
  if (!reserveExportCache(capture, chunk.length)) {
    deactivateExportCapture(capture);
    return;
  }
  capture.chunks.push(clone ? Buffer.from(chunk) : chunk);
  capture.bytes += chunk.length;
  recordExportResidentPeak();
}

/** Test hook: append a chunk (including Buffer bodies) to a live capture. */
export function __captureExportChunkForTests(capture: unknown, chunk: Buffer): void {
  captureExportChunk(capture as ExportCapture, chunk);
}

/** Test hook: inspect one live capture. */
export function __exportCaptureSnapshotForTests(capture: unknown): { chunks: number; bytes: number; active: boolean } {
  const value = capture as ExportCapture;
  return { chunks: value.chunks.length, bytes: value.bytes, active: value.active };
}

/** Test hook: resident cache and in-flight capture occupancy. */
export function __exportCacheStatsForTests(): {
  entries: number;
  bytes: number;
  activeCaptures: number;
  activeBytes: number;
  peakBytes: number;
} {
  return {
    entries: exportChunkCache.size,
    bytes: exportCacheBytes,
    activeCaptures: activeExportCaptures.size,
    activeBytes: activeExportCaptureBytes(),
    peakBytes: exportCacheResidentPeak,
  };
}

/** Release the worker's parsed and rendered caches while keeping the isolate hot. */
export function clearWorkerCaches(): void {
  clearParserCache();
  clearGoalCache();
  forkPrefixCheckpoints.clear();
  exportChunkCache.clear();
  exportCacheBytes = 0;
  exportCacheResidentPeak = 0;
  for (const capture of activeExportCaptures) {
    capture.active = false;
    capture.chunks = [];
    capture.bytes = 0;
  }
  activeExportCaptures.clear();
}

let detailBuildHookForTests: ((message: InteractiveJobMessage, attempt: number) => void) | null = null;

/** Test hook: run after detail body construction and before its snapshot check. */
export function __setDetailBuildHookForTests(
  hook: ((message: InteractiveJobMessage, attempt: number) => void) | null,
): void {
  detailBuildHookForTests = hook;
}

const DETAIL_SNAPSHOT_ATTEMPTS = 3;

/**
 * Build a detail payload together with an ETag bound to the exact file and
 * subagent evidence it was parsed from. If those inputs change during the
 * build, retry a bounded number of times; if they keep changing, surface
 * `transcript_changed` so the request path can retry without ever pairing an
 * old body with a newer ETag.
 */
async function buildDetailWithSnapshot(
  message: InteractiveJobMessage,
  token: ActiveJob,
): Promise<{ payload: DetailPipelineResponse | null; etag: string }> {
  const etagInput = {
    sessionId: message.sessionId,
    file: message.file ?? null,
    backend: message.backend,
    query: message.query,
    snapshot: message.snapshot,
    emptyBase: message.emptyBase,
    includeSubagents: message.includeSubagents,
    turnDurations: message.turnDurations,
    displayTitle: message.displayTitle,
  };
  for (let attempt = 0; attempt < DETAIL_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const before = captureDetailEtagSnapshot(etagInput);
    const payload = await buildDetailPayload(message, token);
    if (token.canceled) throw new CooperativeParseCanceledError();
    detailBuildHookForTests?.(message, attempt);
    const after = captureDetailEtagSnapshot(etagInput);
    if (before.fileVersion === after.fileVersion && before.subagentsVersion === after.subagentsVersion) {
      return { payload, etag: detailEtagFromSnapshot(etagInput, before) };
    }
  }
  throw new TranscriptChangedError('transcript changed while building detail');
}

async function streamDetailPayload(
  id: number,
  payload: DetailPipelineResponse | null,
  token: ActiveJob,
  post: InteractivePostMessage,
  etag: string,
): Promise<void> {
  const control: StreamControl = {};
  streamControls.set(id, control);
  try {
    if (token.canceled) throw new CooperativeParseCanceledError();
    // The conditional fingerprint is known before parsing, so the body is
    // serialized only once below. Length metadata is not sent ahead of the
    // stream; the response is chunked and gzip is chosen by the HTTP layer.
    post({ type: 'stream_meta', id, etag, bytes: 0, chars: 0 } satisfies InteractiveStreamMeta);
    const gzip = await new Promise<boolean>((resolve) => {
      control.begin = resolve;
    });
    if (token.canceled) throw new CooperativeParseCanceledError();
    const sendChunk = async (chunk: Buffer): Promise<void> => {
      if (token.canceled) throw new CooperativeParseCanceledError();
      const acked = new Promise<void>((resolve) => {
        control.ack = resolve;
      });
      post({ type: 'stream_chunk', id, data: chunk } satisfies InteractiveStreamChunk);
      await acked;
      if (token.canceled) throw new CooperativeParseCanceledError();
    };
    if (gzip) {
      const source = Readable.from(
        (function* () {
          for (const chunk of serializeJsonChunks(payload)) yield Buffer.from(chunk, 'utf8');
        })(),
      );
      const compressed = source.pipe(createGzip());
      for await (const chunk of compressed) {
        if (token.canceled) throw new CooperativeParseCanceledError();
        await sendChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
    } else {
      for (const chunk of serializeJsonChunks(payload)) {
        await sendChunk(Buffer.from(chunk, 'utf8'));
      }
    }
    if (token.canceled) throw new CooperativeParseCanceledError();
    post({ type: 'stream_end', id } satisfies InteractiveStreamEnd);
  } finally {
    streamControls.delete(id);
  }
}

function collectIdentity(items: Item[]): Pick<ExportPrepareSnapshot, 'itemIds' | 'messageIds' | 'toolUseIds'> {
  const itemIds: string[] = [];
  const messageIds: string[] = [];
  const toolUseIds: string[] = [];
  for (const item of items) {
    itemIds.push(item.id);
    if ((item.kind === 'assistant' || item.kind === 'question') && item.messageId) messageIds.push(item.messageId);
    if (item.kind === 'question' && item.toolUseId) toolUseIds.push(item.toolUseId);
  }
  return { itemIds, messageIds, toolUseIds };
}

/** Lightweight persisted identities for export prepare; never returns items. */
async function exportPrepareSnapshot(
  message: InteractiveJobMessage,
  token: ActiveJob,
): Promise<ExportPrepareSnapshot | null> {
  const file = message.file;
  if (!file) return null;
  if (message.backend === 'codex') {
    const parsed = parseCodexBase(file, message.sessionId);
    if (!parsed) return null;
    if (token.canceled) throw new CooperativeParseCanceledError();
    return {
      summary: parsed.summary,
      itemCount: parsed.items.length,
      ...collectIdentity(parsed.items),
    };
  }
  const result = await loadCooperativeDetail(file, message.sessionId, false, makeControl(token), true);
  if (token.canceled) throw new CooperativeParseCanceledError();
  if (result.kind === 'full') {
    return {
      summary: result.parsed.summary,
      itemCount: result.parsed.items.length,
      ...collectIdentity(result.parsed.items),
    };
  }
  const compact = result.compact;
  const itemIds: string[] = [];
  const messageIds: string[] = [];
  const toolUseIds: string[] = [];
  for (const ref of compact.itemRefs) {
    itemIds.push(ref.id);
    if (ref.messageId) messageIds.push(ref.messageId);
    if (ref.toolUseId) toolUseIds.push(ref.toolUseId);
  }
  return { summary: compact.summary, itemCount: itemIds.length, itemIds, messageIds, toolUseIds };
}

async function exportSource(
  message: InteractiveJobMessage,
  token: ActiveJob,
): Promise<{ summary: SessionSummary; items: Item[] } | null> {
  const file = message.file;
  if (!file) return null;
  if (message.backend === 'codex') {
    const parsed = parseCodexBase(file, message.sessionId);
    if (!parsed) return null;
    return { summary: parsed.summary, items: parsed.items };
  }
  const result = await loadCooperativeDetail(file, message.sessionId, false, makeControl(token), true);
  if (token.canceled) throw new CooperativeParseCanceledError();
  if (result.kind === 'full') {
    return { summary: result.parsed.summary, items: result.parsed.items };
  }
  return {
    summary: result.compact.summary,
    items: createCompactItemMaterializer(result.compact).range(),
  };
}

function* splitExportChunk(chunk: string, maxChars = EXPORT_CHUNK_CHARS): Generator<string> {
  let start = 0;
  while (start < chunk.length) {
    let end = Math.min(chunk.length, start + maxChars);
    if (end < chunk.length) {
      const code = chunk.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = Math.min(chunk.length, start + 1);
    yield chunk.slice(start, end);
    start = end;
  }
}

async function streamExportChunks(
  id: number,
  meta: { filename: string; contentType: string },
  prefix: readonly string[],
  body: Iterable<string | Buffer>,
  token: ActiveJob,
  post: InteractivePostMessage,
  capture?: ExportCapture,
): Promise<void> {
  const control: StreamControl = {};
  streamControls.set(id, control);
  const flow = createAckFlow();
  control.ack = flow.ack;
  try {
    post({
      type: 'stream_meta',
      id,
      etag: '',
      bytes: 0,
      chars: 0,
      filename: meta.filename,
      contentType: meta.contentType,
    } satisfies InteractiveStreamMeta);
    await new Promise<boolean>((resolve) => {
      control.begin = resolve;
    });
    if (token.canceled) throw new CooperativeParseCanceledError();
    let unacked = 0;
    const send = async (chunk: Buffer): Promise<void> => {
      if (token.canceled) throw new CooperativeParseCanceledError();
      if (unacked >= EXPORT_STREAM_WINDOW) {
        await flow.waitOne();
        unacked -= 1;
        if (token.canceled) throw new CooperativeParseCanceledError();
      }
      post({ type: 'stream_chunk', id, data: chunk } satisfies InteractiveStreamChunk);
      unacked += 1;
    };
    for (const chunk of prefix) {
      for (const piece of splitExportChunk(chunk)) await send(Buffer.from(piece, 'utf8'));
    }
    // Renderers emit one small string per item. Coalesce them into ~256KiB
    // stream chunks so large exports cross the worker boundary in dozens of
    // messages instead of thousands, while still streaming the first bytes
    // before the full document is rendered.
    let pendingParts: string[] = [];
    let pendingChars = 0;
    const flushText = async (final: boolean): Promise<void> => {
      if (pendingChars === 0) return;
      if (!final && pendingChars < EXPORT_CHUNK_CHARS) return;
      const combined = pendingParts.join('');
      pendingParts = [];
      pendingChars = 0;
      const pieces = [...splitExportChunk(combined)];
      if (!final && pieces.length > 1) {
        const tail = pieces.pop()!;
        pendingParts.push(tail);
        pendingChars = tail.length;
      }
      for (const piece of pieces) {
        const buffer = Buffer.from(piece, 'utf8');
        if (capture) captureExportChunk(capture, buffer);
        await send(buffer);
      }
    };
    for (const chunk of body) {
      if (Buffer.isBuffer(chunk)) {
        await flushText(true);
        // Copy only when the cache actually accepts the chunk; an inactive or
        // over-budget capture streams the original buffer without copying.
        if (capture) captureExportChunk(capture, chunk, true);
        await send(chunk);
        continue;
      }
      pendingParts.push(chunk);
      pendingChars += chunk.length;
      if (pendingChars >= EXPORT_CHUNK_CHARS) await flushText(false);
    }
    await flushText(true);
    while (unacked > 0) {
      await flow.waitOne();
      unacked -= 1;
    }
    if (token.canceled) throw new CooperativeParseCanceledError();
    post({ type: 'stream_end', id } satisfies InteractiveStreamEnd);
  } finally {
    streamControls.delete(id);
  }
}

/**
 * Stream a rendered export with an optional rendered-body cache. The header
 * (or HTML head + header) is always regenerated so the export timestamp is
 * current; the rendered body chunks are reused for an unchanged transcript.
 */
async function streamExportDocument(
  id: number,
  meta: { filename: string; contentType: string },
  makeChunks: () => Generator<string>,
  prefixCount: number,
  cacheKey: string | null,
  token: ActiveJob,
  post: InteractivePostMessage,
): Promise<void> {
  const cached = cacheKey ? getExportCache(cacheKey) : null;
  const generator = makeChunks();
  const prefix: string[] = [];
  for (let i = 0; i < prefixCount; i += 1) {
    const next = generator.next();
    if (next.done) break;
    prefix.push(next.value);
  }
  if (cached) {
    generator.return(undefined);
    await streamExportChunks(id, meta, prefix, cached.chunks, token, post);
    return;
  }
  if (prefixCount > 0 && token.canceled) throw new CooperativeParseCanceledError();
  const capture = cacheKey ? createExportCapture() : undefined;
  // Buffers are captured only when a cache key exists; the body generator is
  // consumed lazily by streamExportChunks so the first bytes still arrive
  // before the full render finishes.
  const body: Iterable<string> = (function* () {
    for (const chunk of generator) yield chunk;
  })();
  try {
    await streamExportChunks(id, meta, prefix, body, token, post, capture);
    if (cacheKey && capture) commitExportCapture(cacheKey, capture);
  } finally {
    if (capture) releaseExportCapture(capture);
  }
}

interface ForkPrefixCheckpoint {
  cutRowUuid: string;
  cutRowLine: number;
  cutRowEndOffset: number;
  prefixDigest: string;
  prefixContentDigest: string;
  prefixRowCount: number;
  fileKey: string;
}

const forkPrefixCheckpoints = new Map<string, ForkPrefixCheckpoint>();

function forkCheckpointKey(sessionId: string, file: string): string {
  return `${sessionId}\0${file}`;
}

function dropForkPlanCaches(sessionId: string, file: string): void {
  invalidateSession(sessionId);
  forkPrefixCheckpoints.delete(forkCheckpointKey(sessionId, file));
}

function fileKeyOf(file: string): { fileKey: string; size: number; mtimeMs: number } | null {
  try {
    const stat = statSync(file);
    return { fileKey: `${stat.mtimeMs}:${stat.size}`, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function segmentClosed(segment: ForkSegmentInfo, liveTaskIds: ReadonlySet<string>): boolean {
  if (!segment.visible || !segment.terminal || segment.aborted || segment.shutdown || segment.contentAfterTerminal) {
    return false;
  }
  if (!segment.lastRow) return false;
  for (const taskId of segment.runningTaskIds) {
    if (liveTaskIds.has(taskId)) return false;
  }
  return true;
}

function codexForkPlan(file: string, sessionId: string): ControlForkPlanResult {
  let rollout;
  try {
    rollout = readCodexRollout(file, sessionId);
  } catch {
    rollout = null;
  }
  if (!rollout) return { status: 'ok', mode: 'none', reason: 'no_completed_turn' };
  let targetTurnId: string | null = null;
  for (let i = rollout.turns.length - 1; i >= 0; i -= 1) {
    const turn = rollout.turns[i]!;
    if (turn.endedAt === null || turn.aborted || turn.shutdown) continue;
    targetTurnId = turn.nativeId ?? turn.id;
    break;
  }
  if (!targetTurnId) return { status: 'ok', mode: 'none', reason: 'no_completed_turn' };
  const key = fileKeyOf(file);
  return {
    status: 'ok',
    mode: 'last-completed-turn',
    targetTurnId,
    snapshotKey: key ? `${key.fileKey}|${targetTurnId}` : `unknown|${targetTurnId}`,
  };
}

async function controlForkPlan(
  sessionId: string,
  file: string,
  backend: string | null | undefined,
  input: ControlForkPlanInput,
  token: ActiveJob,
): Promise<ControlForkPlanResult> {
  if (backend === 'codex') return codexForkPlan(file, sessionId);
  const startStat = fileKeyOf(file);
  if (!startStat) return { status: 'ok', mode: 'none', reason: 'no_transcript' };
  if (input.forceFull === true) {
    invalidateSession(sessionId);
    forkPrefixCheckpoints.delete(forkCheckpointKey(sessionId, file));
  }
  const pathBox: { info: ParsePathInfo | null } = { info: null };
  let parsed: Awaited<ReturnType<typeof parseSessionFileCooperative>>;
  try {
    parsed = await parseSessionFileCooperative(file, sessionId, true, false, makeControl(token), {
      forkAnalysis: true,
      onParsePath: (info) => {
        pathBox.info = info;
      },
    });
  } catch (error) {
    if (error instanceof TranscriptChangedError) {
      dropForkPlanCaches(sessionId, file);
      return { status: 'stale' };
    }
    throw error;
  }
  const afterParse = fileKeyOf(file);
  if (!afterParse || afterParse.fileKey !== startStat.fileKey) {
    dropForkPlanCaches(sessionId, file);
    return { status: 'stale' };
  }
  const analysis = parsed.forkAnalysis;
  if (!analysis) return { status: 'ok', mode: 'none', reason: 'no_completed_turn' };
  const segments = analysis.segments;
  const segmentIndex = new Map<string, number>();
  for (let i = 0; i < segments.length; i += 1) segmentIndex.set(segments[i]!.segmentId, i);
  const liveTasks = input.liveTasks.filter((task) => typeof task.taskId === 'string' && task.taskId.length > 0);
  const liveTaskIds = new Set(liveTasks.map((task) => task.taskId));

  // Hidden/abandoned segments keep their unresolved tasks out of the visible
  // pulse; without task-level evidence they must fail closed on their own.
  for (const segment of segments) {
    if (!segment.visible && segment.runningTaskIds.length > 0) {
      return { status: 'ok', mode: 'none', reason: 'live_task_turn_unknown' };
    }
  }
  let minLiveIndex = Number.POSITIVE_INFINITY;
  for (const task of liveTasks) {
    const candidates = analysis.taskLaunches.filter((launch) => {
      if (launch.taskId !== task.taskId) return false;
      if (!launch.turnId || launch.turnId.length === 0) return false;
      const index = segmentIndex.get(launch.segmentId);
      if (index === undefined) return false;
      if (segments[index]!.turnId !== launch.turnId && segments[index]!.segmentId !== launch.segmentId) return false;
      if (task.turnId && task.turnId.length > 0 && launch.turnId !== task.turnId) return false;
      return true;
    });
    if (candidates.length === 0) {
      return { status: 'ok', mode: 'none', reason: 'live_task_turn_unknown' };
    }
    const runningCandidates = candidates.filter((launch) => {
      const segment = segments[segmentIndex.get(launch.segmentId)!]!;
      return segment.runningTaskIds.includes(task.taskId);
    });
    const matched = runningCandidates.length > 0 ? runningCandidates : candidates;
    matched.sort((a, b) => segmentIndex.get(a.segmentId)! - segmentIndex.get(b.segmentId)!);
    const chosen = matched[0]!;
    const index = segmentIndex.get(chosen.segmentId)!;
    const segment = segments[index]!;
    if (!segment.visible || !chosen.turnId || !segment.turnId) {
      return { status: 'ok', mode: 'none', reason: 'live_task_turn_unknown' };
    }
    minLiveIndex = Math.min(minLiveIndex, index);
  }

  const lastIndex = segments.length - 1;
  const lastSegment = lastIndex >= 0 ? segments[lastIndex]! : null;
  if (
    input.allowFull &&
    liveTasks.length === 0 &&
    !analysis.openSegment &&
    lastSegment !== null &&
    segmentClosed(lastSegment, liveTaskIds)
  ) {
    let buffer: Buffer;
    try {
      buffer = readFileSync(file);
    } catch {
      dropForkPlanCaches(sessionId, file);
      return { status: 'stale' };
    }
    const afterRead = fileKeyOf(file);
    if (!afterRead || afterRead.fileKey !== afterParse.fileKey || buffer.length !== afterParse.size) {
      dropForkPlanCaches(sessionId, file);
      return { status: 'stale' };
    }
    const full = summarizeForkFile(buffer);
    return {
      status: 'ok',
      mode: 'full',
      fullDigest: hashRawFull(buffer),
      fullSize: buffer.length,
      fullContentDigest: full.digest,
      fullRowCount: full.rowCount,
      snapshotKey: `${afterParse.fileKey}|full`,
    };
  }

  let bestIndex = -1;
  for (let i = 0; i < segments.length; i += 1) {
    if (i >= minLiveIndex) break;
    if (segmentClosed(segments[i]!, liveTaskIds)) bestIndex = i;
  }
  if (bestIndex < 0) return { status: 'ok', mode: 'none', reason: 'no_completed_turn' };
  const target = segments[bestIndex]!;
  const cutRow = target.lastRow!;
  const checkpointKey = forkCheckpointKey(sessionId, file);
  const previous = forkPrefixCheckpoints.get(checkpointKey);
  const sameCut =
    previous !== undefined &&
    previous.cutRowUuid === cutRow.uuid &&
    previous.cutRowLine === cutRow.line &&
    previous.cutRowEndOffset === cutRow.endOffset;
  const parsePath = pathBox.info;
  const canReuse =
    sameCut &&
    parsePath !== null &&
    (parsePath.kind === 'unchanged' ||
      parsePath.kind === 'compact' ||
      (parsePath.kind === 'incremental' && parsePath.fromOffset >= previous!.cutRowEndOffset));
  if (canReuse) {
    const checkpoint: ForkPrefixCheckpoint = { ...previous!, fileKey: afterParse.fileKey };
    forkPrefixCheckpoints.set(checkpointKey, checkpoint);
    return {
      status: 'ok',
      mode: 'last-completed-turn',
      targetTurnId: target.turnId,
      targetSegmentId: target.segmentId,
      cutRowUuid: checkpoint.cutRowUuid,
      cutRowLine: checkpoint.cutRowLine,
      cutRowEndOffset: checkpoint.cutRowEndOffset,
      prefixDigest: checkpoint.prefixDigest,
      prefixContentDigest: checkpoint.prefixContentDigest,
      prefixRowCount: checkpoint.prefixRowCount,
      snapshotKey: `${afterParse.fileKey}|${target.segmentId}`,
    };
  }
  let buffer: Buffer;
  try {
    buffer = readFileSync(file);
  } catch {
    dropForkPlanCaches(sessionId, file);
    return { status: 'stale' };
  }
  const afterRead = fileKeyOf(file);
  if (!afterRead || afterRead.fileKey !== afterParse.fileKey || buffer.length !== afterParse.size) {
    dropForkPlanCaches(sessionId, file);
    return { status: 'stale' };
  }
  const rows = readForkRows(buffer);
  const rawCut = rows[cutRow.line];
  if (!rawCut || rawCut.endOffset !== cutRow.endOffset || rawCut.row.uuid !== cutRow.uuid) {
    dropForkPlanCaches(sessionId, file);
    return { status: 'stale' };
  }
  const prefixDigest = hashRawPrefix(buffer, cutRow.endOffset);
  const prefix = summarizeForkContent(rows, cutRow.line);
  const checkpoint: ForkPrefixCheckpoint = {
    cutRowUuid: cutRow.uuid,
    cutRowLine: cutRow.line,
    cutRowEndOffset: cutRow.endOffset,
    prefixDigest,
    prefixContentDigest: prefix.digest,
    prefixRowCount: prefix.rowCount,
    fileKey: afterParse.fileKey,
  };
  forkPrefixCheckpoints.set(checkpointKey, checkpoint);
  return {
    status: 'ok',
    mode: 'last-completed-turn',
    targetTurnId: target.turnId,
    targetSegmentId: target.segmentId,
    cutRowUuid: cutRow.uuid,
    cutRowLine: cutRow.line,
    cutRowEndOffset: cutRow.endOffset,
    prefixDigest,
    prefixContentDigest: prefix.digest,
    prefixRowCount: prefix.rowCount,
    snapshotKey: `${afterParse.fileKey}|${target.segmentId}`,
  };
}

function controlForkVerify(file: string, expected: ControlForkVerifyInput['expected']): ControlForkVerifyResult {
  let buffer: Buffer;
  try {
    buffer = readFileSync(file);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : 'read failed' };
  }
  const summary = summarizeForkFile(buffer);
  if (expected.mode === 'last-completed-turn') {
    if (summary.digest !== expected.prefixContentDigest) {
      return { ok: false, reason: 'fork content digest mismatch' };
    }
    if (summary.rowCount !== expected.prefixRowCount) {
      return { ok: false, reason: 'fork content row count mismatch' };
    }
    return { ok: true };
  }
  if (summary.digest !== expected.fullContentDigest) {
    return { ok: false, reason: 'fork content digest mismatch' };
  }
  if (summary.rowCount !== expected.fullRowCount) {
    return { ok: false, reason: 'fork content row count mismatch' };
  }
  return { ok: true };
}

async function buildOutlinePayload(
  message: InteractiveJobMessage,
  token: ActiveJob,
): Promise<OutlineProjection | null> {
  const backend = message.backend ?? 'claude-code';
  const nativeGoalControl = message.nativeGoalControl === true;
  if (message.emptyBase) {
    if (token.canceled) throw new CooperativeParseCanceledError();
    return buildOutlineProjection(backend, message.emptyBase.items, { nativeGoalControl });
  }
  const file = message.file;
  if (!file) return null;
  if (backend === 'codex') {
    const base = parseCodexBase(file, message.sessionId);
    if (!base) return null;
    if (token.canceled) throw new CooperativeParseCanceledError();
    return buildOutlineProjection(backend, base.items, { nativeGoalControl });
  }
  const result = await loadCooperativeDetail(file, message.sessionId, false, makeControl(token), true);
  if (token.canceled) throw new CooperativeParseCanceledError();
  if (result.kind === 'full') {
    return buildOutlineProjection(backend, result.parsed.items, { nativeGoalControl });
  }
  const compact = result.compact;
  const entries: OutlineItem[] = [];
  const materializer = createCompactItemMaterializer(compact);
  for (let index = 0; index < compact.itemRefs.length; index += 1) {
    const ref = compact.itemRefs[index];
    if (!ref || ref.kind !== 'user') continue;
    if (token.canceled) throw new CooperativeParseCanceledError();
    const item = materializer.itemAt(index);
    if (item.kind !== 'user') continue;
    appendOutlineUserItem(entries, item, nativeGoalControl);
  }
  if (token.canceled) throw new CooperativeParseCanceledError();
  return projectionFromOutlineItems(backend, entries);
}

async function runJob(
  message: InteractiveJobMessage,
  token: ActiveJob,
  post: InteractivePostMessage,
): Promise<unknown> {
  switch (message.kind) {
    case 'ping':
      return { pong: true };
    case 'outline': {
      return buildOutlinePayload(message, token);
    }
    case 'detail': {
      return buildDetailPayload(message, token);
    }
    case 'detailStream': {
      const { payload, etag } = await buildDetailWithSnapshot(message, token);
      await streamDetailPayload(message.id, payload, token, post, etag);
      return undefined;
    }
    case 'exportPrepare': {
      return exportPrepareSnapshot(message, token);
    }
    case 'exportStream': {
      const options = message.export;
      if (!options) return null;
      // Markdown exports only need the text renderer; keep the HTML/React
      // renderer graph out of the worker's first Markdown export path.
      const { sessionExportFilename } = await import('@hermit/export/meta');
      const renderMarkdown =
        options.format === 'markdown'
          ? (await import('@hermit/export/markdown-export')).renderExportMarkdownChunks
          : undefined;
      const renderHtml =
        options.format === 'html' ? (await import('@hermit/export')).renderExportHtmlChunks : undefined;
      const source = await exportSource(message, token);
      if (!source) return null;
      if (token.canceled) throw new CooperativeParseCanceledError();
      const renderOptions: ExportRenderOptions = {
        locale: options.locale,
        origin: options.origin,
        themeFamily: options.themeFamily,
        theme: options.theme,
        uiFontSize: options.uiFontSize,
        codeFontSize: options.codeFontSize,
        exportedAt: options.exportedAt,
        ...(options.format === 'html' ? { images: await inlineExportImages({ items: source.items }) } : {}),
      };
      if (token.canceled) throw new CooperativeParseCanceledError();
      const detail: SessionDetail = { summary: source.summary, items: source.items, turns: [] };
      const filename = sessionExportFilename(detail, options.format, options.locale);
      const contentType = options.format === 'markdown' ? 'text/markdown; charset=utf-8' : 'text/html; charset=utf-8';
      const baseKey = exportCacheKeyFor(message, options);
      const cacheKey = baseKey
        ? createHash('sha1')
            .update(
              `${baseKey}\0${source.summary.title ?? ''}\0${source.summary.updatedAt ?? ''}\0${source.summary.createdAt ?? ''}`,
            )
            .digest('hex')
        : null;
      const makeChunks = () => {
        if (options.format === 'markdown') {
          if (!renderMarkdown) throw new Error('markdown export renderer unavailable');
          return renderMarkdown(detail, renderOptions);
        }
        if (!renderHtml) throw new Error('html export renderer unavailable');
        return renderHtml(detail, renderOptions);
      };
      await streamExportDocument(
        message.id,
        { filename, contentType },
        makeChunks,
        options.format === 'markdown' ? 1 : 2,
        cacheKey,
        token,
        post,
      );
      return undefined;
    }
    case 'meta': {
      const base = await parseBase(message, token, false);
      return base ? { summary: base.summary } : null;
    }
    case 'line': {
      if (!message.file) return null;
      const row = await readValidLine(message.file, message.line ?? -1, {
        isCanceled: () => token.canceled,
        yieldNow: () => new Promise<void>((resolve) => setImmediate(resolve)),
      });
      if (!row) return null;
      return { raw: formatRaw(row) };
    }
    case 'subagents': {
      if (!message.file) return [];
      return withFile(message.file, () =>
        listSubagents(message.sessionId, message.ownerStartedAt ?? null, new Set(message.liveAgentIds ?? [])),
      );
    }
    case 'subagent': {
      if (!message.file || !message.agentId) return null;
      return withFile(message.file, () =>
        getSubagent(
          message.sessionId,
          message.agentId!,
          message.ownerStartedAt ?? null,
          new Set(message.liveAgentIds ?? []),
        ),
      );
    }
    case 'turnDiff': {
      if (!message.file || !message.turnId || !message.filePath) return null;
      const base = await parseBase(message, token, true);
      if (!base) return null;
      if (token.canceled) throw new CooperativeParseCanceledError();
      const detail: SessionDetail = {
        summary: base.summary,
        items: base.items,
        ...(base.turns ? { turns: base.turns } : {}),
        ...(base.branches ? { branches: base.branches } : {}),
      };
      return withFile(message.file, () =>
        turnDiffForReview(
          message.sessionId,
          detail,
          message.turnId!,
          message.filePath!,
          message.ownedAgentId ?? null,
          message.file,
        ),
      );
    }
    case 'reference': {
      if (!message.file) return null;
      const base = await parseBase(message, token, true);
      if (!base) return null;
      if (token.canceled) throw new CooperativeParseCanceledError();
      return {
        summary: base.summary,
        items: base.items,
        ...(base.turns ? { turns: base.turns } : {}),
        ...(base.branches ? { branches: base.branches } : {}),
      };
    }
    case 'forkPoint': {
      if (!message.upToMessageId) return null;
      if (message.backend === 'codex') {
        const base = await parseBase(message, token, true);
        if (!base) return null;
        const item = base.items.find((entry) => entry.id === message.upToMessageId);
        const uiTurnId =
          item?.turnId ??
          base.turns?.find((turn) => turn.id === message.upToMessageId || turn.nativeId === message.upToMessageId)?.id;
        if (!uiTurnId) return null;
        const turn = base.turns?.find((candidate) => candidate.id === uiTurnId);
        return { turnId: turn?.nativeId ?? uiTurnId };
      }
      if (!message.file) return null;
      const point = resolveForkPoint(message.sessionId, message.upToMessageId, message.file);
      return point ? { forkPoint: point } : null;
    }
    case 'verifyCheckpoint': {
      if (!message.file || !message.turnUuid) return false;
      invalidateSession(message.sessionId);
      const base = await parseBase(message, token, true);
      if (!base) return false;
      return base.items.some((item) => item.kind === 'user' && item.id === message.turnUuid);
    }
    case 'controlForkPlan': {
      if (!message.file || !message.controlForkPlan) {
        return { status: 'ok', mode: 'none', reason: 'no_transcript' } satisfies ControlForkPlanResult;
      }
      return controlForkPlan(
        message.sessionId,
        message.file,
        message.backend,
        {
          sessionId: message.sessionId,
          file: message.file,
          backend: message.backend,
          allowFull: message.controlForkPlan.allowFull,
          liveTasks: message.controlForkPlan.liveTasks,
          forceFull: message.controlForkPlan.forceFull,
        },
        token,
      );
    }
    case 'controlForkVerify': {
      if (!message.file || !message.controlForkVerify) {
        return { ok: false, reason: 'missing fork verification input' } satisfies ControlForkVerifyResult;
      }
      return controlForkVerify(message.file, message.controlForkVerify);
    }
  }
}

let emptyCached: TranscriptDynamicSnapshot | null = null;
function emptySnapshot(): TranscriptDynamicSnapshot {
  if (emptyCached) return emptyCached;
  emptyCached = {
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
    control: null,
  };
  return emptyCached;
}

/** Message handler used by the worker wrapper and unit tests. */
export async function handleInteractiveMessage(
  message:
    | InteractiveJobMessage
    | InteractiveCancelMessage
    | InteractiveStreamBeginMessage
    | InteractiveStreamAckMessage
    | { type: 'clear_caches' },
  post: InteractivePostMessage,
): Promise<void> {
  if (message.type === 'clear_caches') {
    clearWorkerCaches();
    return;
  }
  if (message.type === 'stream_begin') {
    streamControls.get(message.id)?.begin?.(message.gzip);
    return;
  }
  if (message.type === 'stream_ack') {
    streamControls.get(message.id)?.ack?.();
    return;
  }
  if (message.type === 'cancel') {
    const current = message.sessionId ? canceledGenerations.get(message.sessionId) : undefined;
    if (message.sessionId && message.generation !== undefined) {
      const latest = Math.max(current ?? 0, message.generation);
      canceledGenerations.set(message.sessionId, latest);
    }
    for (const job of active.values()) {
      let canceled = false;
      if (message.id !== undefined && job.id === message.id) canceled = true;
      else if (message.sessionId && job.sessionId === message.sessionId) {
        if (message.generation === undefined || (job.generation ?? 0) <= message.generation) canceled = true;
      }
      if (canceled) {
        job.canceled = true;
        const control = streamControls.get(job.id);
        control?.begin?.(false);
        control?.ack?.();
      }
    }
    return;
  }
  const token: ActiveJob = {
    id: message.id,
    sessionId: message.sessionId,
    generation: message.generation,
    canceled: false,
  };
  const canceledGen = canceledGenerations.get(message.sessionId);
  if (message.generation !== undefined && canceledGen !== undefined && message.generation <= canceledGen) {
    token.canceled = true;
  }
  active.set(message.id, token);
  heartbeatJobStarted();
  const started = performance.now();
  try {
    const data = await runJob(message, token, post);
    if (token.canceled) {
      post({ type: 'result', id: message.id, ok: false, code: 'canceled', error: 'canceled' });
      return;
    }
    post({
      type: 'result',
      id: message.id,
      ok: true,
      data,
      stats: {
        ms: Math.round((performance.now() - started) * 10) / 10,
        ...memoryStats(),
        cache: parserCacheStats(),
      },
    });
  } catch (error) {
    const code =
      error instanceof CooperativeParseCanceledError || error instanceof LineScanCanceledError
        ? 'canceled'
        : error instanceof Error && error.name === 'TranscriptChangedError'
          ? 'transcript_changed'
          : 'error';
    post({
      type: 'result',
      id: message.id,
      ok: false,
      code,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    active.delete(message.id);
    heartbeatJobFinished();
  }
}

export { LineScanCanceledError };
