import { readdir as readdirAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import type { AgentBackend } from '@hermit/protocol';
import { CLAUDE_PROJECTS_DIR } from '../config.js';
import { runReadModelTaskInPool } from '../costs/worker-pool.js';
import { createLogger } from '../logging/index.js';

/**
 * Single in-memory owner of the transcript-file index.
 *
 * Every synchronous session lookup reads only this map (or the read-model
 * snapshot). It is filled by async full scans (worker), filesystem watchers,
 * the read model's write-through and the 60s reconcile. A miss schedules one
 * coalesced async probe per session; the probe updates the index and notifies
 * listeners, which re-evaluate backend/occupancy and reparse the session.
 */
const logger = createLogger({}, 'read-model');

export interface IndexedFile {
  backend: AgentBackend;
  id: string;
  file: string;
  mtimeMs: number;
  size: number;
}

export interface SessionIndexChange {
  sessionId: string;
  backend: AgentBackend;
  reason: 'scan' | 'watcher' | 'probe' | 'write-through';
  /** True when the selected physical file changed (add/move/replace/delete). */
  fileChanged: boolean;
}

const BACKENDS: AgentBackend[] = ['claude-code', 'codex'];

/** backend → sessionId → physical file path → candidate. */
const candidates = new Map<AgentBackend, Map<string, Map<string, IndexedFile>>>();
/** backend → sessionId → selected physical file. */
const selected = new Map<AgentBackend, Map<string, IndexedFile>>();
for (const backend of BACKENDS) {
  candidates.set(backend, new Map());
  selected.set(backend, new Map());
}

interface ActiveProbe {
  promise: Promise<IndexedFile | IndexedFile[] | null>;
  startSeq: number;
  backend?: AgentBackend;
  reason?: string;
}

type ProbeResult = 'hit' | 'miss' | 'failed';

let lastUnreadableDirs = new Set<string>();
const listeners = new Set<(change: SessionIndexChange) => void>();
const probes = new Map<string, ActiveProbe>();
/** Per `(sessionId, backend)` outcome; one backend's miss must not erase another's throttle. */
const probeState = new Map<string, { at: number; result: ProbeResult }>();
const PROBE_MISS_THROTTLE_MS = 1_500;
const pendingCodexProbe = new Map<string, ReturnType<typeof setTimeout>>();
/** Per-session mutation sequence; a probe started before a change needs a rerun. */
const changeSeq = new Map<string, number>();
interface PendingRerun {
  backends: Set<AgentBackend>;
  all: boolean;
  reason?: string;
}
const pendingRerun = new Map<string, PendingRerun>();
/** Last change per session, coalesced for the notify loop. */
const pendingChanges = new Map<string, SessionIndexChange>();
let pendingChangeTimer: ReturnType<typeof setTimeout> | null = null;

function sessionSeq(id: string): number {
  return changeSeq.get(id) ?? 0;
}

function probeStateKey(id: string, backend: AgentBackend): string {
  return `${id}\u0000${backend}`;
}

function recordProbeState(id: string, backend: AgentBackend, result: ProbeResult): void {
  probeState.set(probeStateKey(id, backend), { at: Date.now(), result });
}

function probeFailedFor(id: string, backend?: AgentBackend): boolean {
  if (backend) return probeState.get(probeStateKey(id, backend))?.result === 'failed';
  return BACKENDS.some((candidate) => probeState.get(probeStateKey(id, candidate))?.result === 'failed');
}

function probeThrottled(id: string, backend?: AgentBackend): boolean {
  const now = Date.now();
  const throttled = (target: AgentBackend): boolean => {
    const state = probeState.get(probeStateKey(id, target));
    return state !== undefined && state.result !== 'hit' && now - state.at < PROBE_MISS_THROTTLE_MS;
  };
  if (backend) return throttled(backend);
  return BACKENDS.every(throttled);
}

function queueRerun(id: string, backend: AgentBackend | undefined, reason?: string): void {
  const entry = pendingRerun.get(id) ?? { backends: new Set<AgentBackend>(), all: false };
  if (backend) entry.backends.add(backend);
  else entry.all = true;
  if (reason) entry.reason = reason;
  pendingRerun.set(id, entry);
}

/**
 * Record a watcher/write-through mutation. An in-flight probe may have read
 * the filesystem before this change, so it gets one follow-up probe once the
 * current one settles.
 */
function noteSessionMutation(id: string, backend?: AgentBackend): void {
  changeSeq.set(id, sessionSeq(id) + 1);
  const active = probes.get(id);
  if (!active) return;
  const rerunBackend = backend ?? active.backend;
  queueRerun(id, rerunBackend, active.reason);
}

function candidateMap(backend: AgentBackend, id: string): Map<string, IndexedFile> {
  let byId = candidates.get(backend)!.get(id);
  if (!byId) {
    byId = new Map();
    candidates.get(backend)!.set(id, byId);
  }
  return byId;
}

function inUnreadableDir(file: string): boolean {
  for (const dir of lastUnreadableDirs) {
    if (file === dir || file.startsWith(dir + path.sep)) return true;
  }
  return false;
}

function pickClaude(byId: Map<string, IndexedFile>): IndexedFile | null {
  let best: IndexedFile | null = null;
  for (const entry of byId.values()) {
    if (
      !best ||
      entry.mtimeMs > best.mtimeMs ||
      (entry.mtimeMs === best.mtimeMs &&
        (entry.size > best.size || (entry.size === best.size && entry.file < best.file)))
    ) {
      best = entry;
    }
  }
  return best;
}

let emitSuppressed = false;

function emit(change: SessionIndexChange, immediate = false): void {
  if (emitSuppressed) return;
  const previous = pendingChanges.get(change.sessionId);
  pendingChanges.set(change.sessionId, {
    ...change,
    fileChanged: change.fileChanged || (previous?.fileChanged ?? false),
  });
  if (immediate) {
    flushChanges();
    return;
  }
  if (pendingChangeTimer) return;
  pendingChangeTimer = setTimeout(() => {
    pendingChangeTimer = null;
    flushChanges();
  }, 50);
  pendingChangeTimer.unref?.();
}

function flushChanges(): void {
  if (pendingChangeTimer) {
    clearTimeout(pendingChangeTimer);
    pendingChangeTimer = null;
  }
  if (pendingChanges.size === 0) return;
  const batch = [...pendingChanges.values()];
  pendingChanges.clear();
  for (const change of batch) {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        console.warn('[read-model] session 索引监听失败', error);
      }
    }
  }
}

export function onSessionIndexChange(listener: ((change: SessionIndexChange) => void) | null): void {
  if (listener) listeners.add(listener);
  else listeners.clear();
}

export function currentIndexedFile(sessionId: string, backend?: AgentBackend | null): IndexedFile | null {
  if (backend) return selected.get(backend)?.get(sessionId) ?? null;
  for (const candidateBackend of BACKENDS) {
    const entry = selected.get(candidateBackend)?.get(sessionId);
    if (entry) return entry;
  }
  return null;
}

/** Backend the index knows for a session, if any. */
export function indexedBackendOf(sessionId: string): AgentBackend | null {
  return currentIndexedFile(sessionId)?.backend ?? null;
}

function recordSelected(
  backend: AgentBackend,
  id: string,
  next: IndexedFile | null,
  reason: SessionIndexChange['reason'],
): boolean {
  const map = selected.get(backend)!;
  const previous = map.get(id) ?? null;
  if (next) map.set(id, next);
  else map.delete(id);
  const fileChanged = (previous?.file ?? null) !== (next?.file ?? null);
  if (fileChanged || (previous === null) !== (next === null)) {
    logger.info('session_index_refresh', {
      source: reason === 'scan' ? 'reconcile' : reason,
      ...(backend ? { backend } : {}),
      result: 'updated',
      changed: 1,
      durationMs: 0,
    });
    emit({ sessionId: id, backend, reason, fileChanged }, reason === 'probe');
  } else if (next && previous && (previous.mtimeMs !== next.mtimeMs || previous.size !== next.size)) {
    // Content changed for the same path: the watcher flush handles parsing,
    // while the index must expose the new stat for freshness checks.
    emit({ sessionId: id, backend, reason, fileChanged: false });
  }
  return fileChanged;
}

export interface ApplyScanOptions {
  source: 'reconcile' | 'write-through';
  /** Skip change notifications: the caller already owns this scan. */
  silent?: boolean;
  /** Full scan result from the worker, or a legacy sync scan. */
  result: {
    files: Array<{ file: string; id: string; mtimeMs: number; size: number; backend: AgentBackend }>;
    candidates?: Array<{ file: string; id: string; mtimeMs: number; size: number; backend: AgentBackend }>;
    unreadableDirs: Set<string> | string[];
    readableBackends: AgentBackend[];
  };
  reason?: string;
}

/**
 * Apply a full scan result: readable backends replace our candidate/selected
 * maps (minus entries under unreadable directories, which are kept), unreadable
 * backends keep their previous mapping untouched.
 */
export function applyTranscriptScan(options: ApplyScanOptions): { changed: number; updatedIds: string[] } {
  const startedAt = Date.now();
  const { result, source } = options;
  const previousSuppressed = emitSuppressed;
  if (options.silent) emitSuppressed = true;
  const unreadable = new Set(result.unreadableDirs);
  lastUnreadableDirs = unreadable;
  const readable = new Set(result.readableBackends);
  let changed = 0;
  const changedIds: string[] = [];
  for (const backend of BACKENDS) {
    if (!readable.has(backend)) continue;
    const nextCandidates = new Map<string, Map<string, IndexedFile>>();
    const allCandidates = result.candidates ?? result.files;
    for (const entry of allCandidates) {
      if (entry.backend !== backend) continue;
      const byId = nextCandidates.get(entry.id) ?? new Map<string, IndexedFile>();
      byId.set(entry.file, { ...entry, backend });
      nextCandidates.set(entry.id, byId);
    }
    // Keep mappings inside directories that could not be listed: unreadable
    // is not evidence of deletion.
    const previousCandidates = candidates.get(backend)!;
    for (const [id, byId] of previousCandidates) {
      for (const [file, entry] of byId) {
        if (!inUnreadableDir(file)) continue;
        const target = nextCandidates.get(id) ?? new Map<string, IndexedFile>();
        target.set(file, entry);
        nextCandidates.set(id, target);
      }
    }
    const scannedSelected = new Map<string, IndexedFile>();
    for (const entry of result.files) {
      if (entry.backend !== backend) continue;
      // A file inside an unreadable directory is not a fresh answer.
      if (inUnreadableDir(entry.file)) continue;
      scannedSelected.set(entry.id, { ...entry, backend });
    }
    const nextSelected = new Map<string, IndexedFile>();
    const ids = new Set([...nextCandidates.keys(), ...selected.get(backend)!.keys()]);
    for (const id of ids) {
      const byId = nextCandidates.get(id);
      if (!byId || byId.size === 0) continue;
      let pick: IndexedFile | null = null;
      const fromScan = scannedSelected.get(id);
      if (backend === 'claude-code') pick = pickClaude(byId);
      else if (fromScan && byId.has(fromScan.file)) pick = byId.get(fromScan.file) ?? fromScan;
      else {
        // Codex chain resolution happens in the scan; for preserved
        // unreadable candidates keep the previous selection if still present,
        // otherwise pick the newest copy until a probe re-resolves the chain.
        const previous = selected.get(backend)!.get(id);
        if (previous && byId.has(previous.file)) pick = byId.get(previous.file)!;
        else pick = pickClaude(byId);
      }
      if (pick) nextSelected.set(id, pick);
    }
    candidates.set(backend, nextCandidates);
    const oldSelected = selected.get(backend)!;
    const oldFiles = new Map<string, string>();
    for (const [id, entry] of oldSelected) oldFiles.set(id, entry.file);
    selected.set(backend, nextSelected);
    for (const id of new Set([...oldFiles.keys(), ...nextSelected.keys()])) {
      const before = oldFiles.get(id) ?? null;
      const after = nextSelected.get(id)?.file ?? null;
      if (before !== after) {
        changed += 1;
        changedIds.push(id);
        emit({ sessionId: id, backend, reason: source === 'reconcile' ? 'scan' : 'write-through', fileChanged: true });
      } else if (after !== null) {
        const prevEntry = oldSelected.get(id);
        const nextEntry = nextSelected.get(id);
        if (prevEntry && nextEntry && (prevEntry.mtimeMs !== nextEntry.mtimeMs || prevEntry.size !== nextEntry.size)) {
          // Same path changed content; watchers/flush handle parsing.
        }
      }
    }
  }
  const durationMs = Date.now() - startedAt;
  if (changed > 0 || options.reason) {
    logger.info('session_index_refresh', {
      source,
      result: changed > 0 ? 'updated' : 'unchanged',
      changed,
      ...(options.reason ? { reason: options.reason } : {}),
      durationMs,
    });
  }
  emitSuppressed = previousSuppressed;
  return { changed, updatedIds: changedIds };
}

/** Update the index from a parsed read-model record (write-through). */
export function noteSessionRecord(record: { id: string; backend: AgentBackend; file: string; key: string }): void {
  const [mtimeRaw, sizeRaw] = record.key.split(':');
  const mtimeMs = Number(mtimeRaw);
  const size = Number(sizeRaw);
  if (!record.file || !Number.isFinite(mtimeMs) || !Number.isFinite(size)) return;
  const entry: IndexedFile = {
    backend: record.backend,
    id: record.id,
    file: record.file,
    mtimeMs,
    size,
  };
  candidateMap(record.backend, record.id).set(record.file, entry);
  const previous = selected.get(record.backend)!.get(record.id);
  if (!previous || previous.file !== entry.file) {
    selected.get(record.backend)!.set(record.id, entry);
    noteSessionMutation(record.id, record.backend);
    // A parsed record after a fork/rename/delete is an explicit write-through:
    // update the mapping immediately without waiting for the watcher.
    logger.info('session_index_refresh', {
      source: 'write-through',
      backend: record.backend,
      result: 'updated',
      changed: 1,
      durationMs: 0,
    });
    emit({ sessionId: record.id, backend: record.backend, reason: 'write-through', fileChanged: true });
  } else if (previous.mtimeMs !== entry.mtimeMs || previous.size !== entry.size) {
    selected.get(record.backend)!.set(record.id, entry);
    noteSessionMutation(record.id, record.backend);
    emit({ sessionId: record.id, backend: record.backend, reason: 'write-through', fileChanged: false });
  }
}

/** Seed mappings from persisted/snapshot records without emitting events. */
export function seedSessionIndexRecords(
  records: Iterable<{ id: string; backend: AgentBackend; file: string; key: string }>,
): void {
  for (const record of records) {
    const [mtimeRaw, sizeRaw] = record.key.split(':');
    const mtimeMs = Number(mtimeRaw);
    const size = Number(sizeRaw);
    if (!record.file || !Number.isFinite(mtimeMs) || !Number.isFinite(size)) continue;
    if (!candidates.has(record.backend)) continue;
    const entry: IndexedFile = {
      backend: record.backend,
      id: record.id,
      file: record.file,
      mtimeMs,
      size,
    };
    candidateMap(record.backend, record.id).set(record.file, entry);
    selected.get(record.backend)!.set(record.id, entry);
  }
}

/** Clear index state (tests / reset). */
export function resetSessionIndex(): void {
  for (const backend of BACKENDS) {
    candidates.get(backend)!.clear();
    selected.get(backend)!.clear();
  }
  lastUnreadableDirs = new Set();
  probes.clear();
  probeState.clear();
  changeSeq.clear();
  pendingRerun.clear();
  for (const timer of pendingCodexProbe.values()) clearTimeout(timer);
  pendingCodexProbe.clear();
  pendingChanges.clear();
  if (pendingChangeTimer) {
    clearTimeout(pendingChangeTimer);
    pendingChangeTimer = null;
  }
}

/* -------------------------------- watchers -------------------------------- */

/** Async watcher update: stat the file, upsert or drop its candidate. */
export async function noteSessionFileEvent(
  backend: AgentBackend,
  id: string,
  file: string,
  reason: SessionIndexChange['reason'] = 'watcher',
): Promise<void> {
  try {
    const info = await statAsync(file);
    if (!info.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    const entry: IndexedFile = { backend, id, file, mtimeMs: info.mtimeMs, size: info.size };
    candidateMap(backend, id).set(file, entry);
    noteSessionMutation(id, backend);
    if (backend === 'claude-code') {
      const next = pickClaude(candidateMap(backend, id))!;
      recordSelected(backend, id, next, reason);
    } else {
      // A Codex rollout may be a replacement/archived/packed copy; resolve the
      // revert chain head in the worker, coalesced per thread. Append events on
      // the already selected file only need the fresh stat, not a chain probe.
      const current = selected.get(backend)!.get(id);
      if (current?.file === file) {
        recordSelected(backend, id, entry, reason);
      } else {
        if (!current) recordSelected(backend, id, entry, reason);
        scheduleCodexProbe(id, reason);
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      removeCandidate(backend, id, file, reason);
    }
  }
}

export function removeCandidate(
  backend: AgentBackend,
  id: string,
  file: string,
  reason: SessionIndexChange['reason'] = 'watcher',
): void {
  const byId = candidates.get(backend)!.get(id);
  if (!byId) return;
  const removed = byId.delete(file);
  if (byId.size === 0) candidates.get(backend)!.delete(id);
  if (removed) noteSessionMutation(id, backend);
  const current = selected.get(backend)!.get(id);
  if (current?.file !== file) return;
  if (backend === 'claude-code') {
    const next = byId.size > 0 ? pickClaude(byId) : null;
    recordSelected(backend, id, next, reason);
  } else {
    // Never return the deleted path; re-resolve the chain head asynchronously.
    recordSelected(backend, id, null, reason);
    if (byId.size > 0) scheduleCodexProbe(id, reason);
  }
}

/** Explicit write-through removal (delete/clear of a session file). */
export function forgetSessionFile(id: string, backend?: AgentBackend): void {
  for (const target of backend ? [backend] : BACKENDS) {
    const byId = candidates.get(target)?.get(id);
    if (byId) {
      for (const file of [...byId.keys()]) removeCandidate(target, id, file, 'write-through');
    }
  }
}

/* --------------------------------- probes --------------------------------- */

function scheduleCodexProbe(id: string, reason: SessionIndexChange['reason']): void {
  if (pendingCodexProbe.has(id)) return;
  const timer = setTimeout(() => {
    pendingCodexProbe.delete(id);
    void requestSessionProbe(id, 'codex', { reason }).catch(() => undefined);
  }, 60);
  timer.unref?.();
  pendingCodexProbe.set(id, timer);
}

export interface ProbeOptions {
  reason?: string;
  /** Do not start a probe when one recently missed or failed for the same session. */
  throttle?: boolean;
}

async function probeClaude(id: string): Promise<IndexedFile | IndexedFile[] | null> {
  let dirs: string[];
  try {
    const entries = await readdirAsync(CLAUDE_PROJECTS_DIR, { withFileTypes: true });
    dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(CLAUDE_PROJECTS_DIR, entry.name));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    throw error;
  }
  const hits: IndexedFile[] = [];
  let unexpected: unknown = null;
  const checks = dirs.map(async (dir) => {
    const file = path.join(dir, `${id}.jsonl`);
    try {
      const info = await statAsync(file);
      if (info.isFile()) hits.push({ backend: 'claude-code', id, file, mtimeMs: info.mtimeMs, size: info.size });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && !unexpected) unexpected = error;
    }
  });
  await Promise.all(checks);
  if (unexpected) throw unexpected;
  // The probe listed every project directory, so its hits are authoritative:
  // drop candidates that no longer exist before selecting the newest copy.
  if (hits.length === 0) {
    candidates.get('claude-code')!.delete(id);
    return null;
  }
  candidates.get('claude-code')!.set(id, new Map(hits.map((hit) => [hit.file, hit])));
  return pickClaude(candidates.get('claude-code')!.get(id)!);
}

type CodexProbeExecutor = (id: string) => Promise<{ file: string; mtimeMs: number; size: number } | null>;
let codexProbeExecutorForTests: CodexProbeExecutor | null = null;

/** Test seam: replace the worker probe to control ordering deterministically. */
export function __setCodexProbeExecutorForTests(executor: CodexProbeExecutor | null): void {
  codexProbeExecutorForTests = executor;
}

async function probeCodex(id: string): Promise<IndexedFile | null> {
  const result = await (codexProbeExecutorForTests
    ? codexProbeExecutorForTests(id)
    : runReadModelTaskInPool<{ file: string; mtimeMs: number; size: number } | null>(
        'codex-probe',
        { threadId: id },
        'foreground',
      ));
  if (!result) return null;
  const entry: IndexedFile = { backend: 'codex', id, file: result.file, mtimeMs: result.mtimeMs, size: result.size };
  candidateMap('codex', id).set(entry.file, entry);
  return entry;
}

/**
 * Coalesced async targeted probe for one session. Concurrent calls share one
 * promise; a hit is never throttled, while a recent miss/failure is suppressed
 * briefly so hot read paths do not scan on every request or flood logs.
 * A watcher/write-through change during an in-flight probe schedules one
 * follow-up probe after it settles. Completion updates the index and notifies
 * listeners.
 */
export function requestSessionProbe(
  id: string,
  backend?: AgentBackend,
  options: ProbeOptions = {},
): Promise<IndexedFile | IndexedFile[] | null> {
  if (!id) return Promise.resolve(null);
  const existing = probes.get(id);
  if (existing) {
    const requestedBackend = backend ?? indexedBackendOf(id) ?? undefined;
    const covered = existing.backend === undefined || existing.backend === requestedBackend;
    if (sessionSeq(id) !== existing.startSeq || !covered) {
      const rerunBackend = !covered ? requestedBackend : (backend ?? existing.backend);
      queueRerun(id, rerunBackend, options.reason ?? existing.reason);
    }
    const child = logger.child({ sessionId: id });
    return existing.promise.then((result) => {
      const logBackend = existing.backend ?? backend;
      const failed = logBackend ? probeFailedFor(id, logBackend) : result === null && probeFailedFor(id);
      const fields = {
        ...(logBackend ? { backend: logBackend } : {}),
        result: failed ? 'failed' : result ? 'hit' : 'miss',
        ...(options.reason ? { reason: options.reason } : {}),
        coalesced: true,
        durationMs: 0,
      };
      if (failed) child.warn('session_probe', fields);
      else child.info('session_probe', fields);
      return result;
    });
  }
  const targetBackend = backend ?? indexedBackendOf(id) ?? undefined;
  if (options.throttle !== false && probeThrottled(id, targetBackend)) {
    return Promise.resolve(null);
  }
  const startedAt = Date.now();
  const child = logger.child({ sessionId: id });
  const run = (async () => {
    try {
      if (targetBackend === 'claude-code') {
        const result = await probeClaude(id);
        if (result && !Array.isArray(result)) {
          recordSelected('claude-code', id, result, 'probe');
        } else {
          // A completed probe that saw no matching file is authoritative:
          // never keep returning a deleted path.
          recordSelected('claude-code', id, null, 'probe');
        }
        recordProbeState(id, 'claude-code', result ? 'hit' : 'miss');
        child.info('session_probe', {
          backend: 'claude-code',
          result: result ? 'hit' : 'miss',
          ...(options.reason ? { reason: options.reason } : {}),
          coalesced: false,
          durationMs: Date.now() - startedAt,
        });
        return result;
      }
      if (targetBackend === 'codex') {
        const result = await probeCodex(id);
        if (result) recordSelected('codex', id, result, 'probe');
        else {
          // Never return a deleted path; the worker's tree walk cannot prove
          // absence when a root was unreadable, so only drop a stat-confirmed
          // missing file.
          const current = selected.get('codex')!.get(id);
          if (current) {
            try {
              await statAsync(current.file);
            } catch (error) {
              const code = (error as NodeJS.ErrnoException)?.code;
              if (code === 'ENOENT' || code === 'ENOTDIR') removeCandidate('codex', id, current.file, 'probe');
            }
          }
        }
        recordProbeState(id, 'codex', result ? 'hit' : 'miss');
        child.info('session_probe', {
          backend: 'codex',
          result: result ? 'hit' : 'miss',
          ...(options.reason ? { reason: options.reason } : {}),
          coalesced: false,
          durationMs: Date.now() - startedAt,
        });
        return result;
      }
      // Unknown backend: probe every registered backend in parallel.
      const results = await Promise.allSettled([probeClaude(id), probeCodex(id)]);
      const claude = results[0].status === 'fulfilled' ? results[0].value : null;
      const codex = results[1].status === 'fulfilled' ? results[1].value : null;
      const claudeHit = claude && !Array.isArray(claude) ? claude : null;
      const failures: unknown[] = [];
      if (results[0].status === 'fulfilled') {
        recordSelected('claude-code', id, claudeHit, 'probe');
        recordProbeState(id, 'claude-code', claudeHit ? 'hit' : 'miss');
      } else {
        recordProbeState(id, 'claude-code', 'failed');
        failures.push(results[0].reason);
      }
      if (results[1].status === 'fulfilled') {
        if (codex) recordSelected('codex', id, codex, 'probe');
        recordProbeState(id, 'codex', codex ? 'hit' : 'miss');
      } else {
        recordProbeState(id, 'codex', 'failed');
        failures.push(results[1].reason);
      }
      const result = claudeHit ?? codex;
      if (!result && failures.length > 0) {
        const failure = failures[0] as NodeJS.ErrnoException;
        child.warn('session_probe', {
          result: 'failed',
          reason: failure?.code ?? 'probe error',
          coalesced: false,
          durationMs: Date.now() - startedAt,
        });
        return null;
      }
      child.info('session_probe', {
        result: result ? 'hit' : 'miss',
        ...(options.reason ? { reason: options.reason } : {}),
        coalesced: false,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      if (targetBackend) recordProbeState(id, targetBackend, 'failed');
      child.warn('session_probe', {
        ...(targetBackend ? { backend: targetBackend } : {}),
        result: 'failed',
        reason: (error as NodeJS.ErrnoException)?.code ?? 'probe error',
        coalesced: false,
        durationMs: Date.now() - startedAt,
      });
      return null;
    }
  })();
  const active: ActiveProbe = {
    promise: run,
    startSeq: sessionSeq(id),
    ...(targetBackend ? { backend: targetBackend } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
  };
  probes.set(id, active);
  void run.finally(() => {
    if (probes.get(id) !== active) return;
    probes.delete(id);
    const rerun = pendingRerun.get(id);
    if (!rerun) return;
    pendingRerun.delete(id);
    const backends = [...rerun.backends];
    const rerunAll = rerun.all || backends.length > 1;
    const rerunBackend = rerunAll ? undefined : backends[0];
    void requestSessionProbe(id, rerunBackend, {
      ...(rerun.reason ? { reason: rerun.reason } : {}),
      throttle: false,
    }).catch(() => undefined);
  });
  return run;
}

/** Test seam: populate the index as if a scan saw these files. */
export function __seedSessionIndexForTests(
  entries: Array<{ backend: AgentBackend; id: string; file: string; mtimeMs?: number; size?: number }>,
): void {
  for (const entry of entries) {
    const full: IndexedFile = {
      backend: entry.backend,
      id: entry.id,
      file: entry.file,
      mtimeMs: entry.mtimeMs ?? 0,
      size: entry.size ?? 0,
    };
    candidateMap(entry.backend, entry.id).set(full.file, full);
    if (entry.backend === 'claude-code') {
      recordSelected(entry.backend, entry.id, pickClaude(candidateMap(entry.backend, entry.id))!, 'scan');
    } else {
      selected.get(entry.backend)!.set(entry.id, full);
    }
  }
}
