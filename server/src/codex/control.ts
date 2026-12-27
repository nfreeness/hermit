import { existsSync, statSync } from 'node:fs';
import { readdir as readdirAsync, stat as statAsync } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TurnInfo } from '@hermit/protocol';
import { runReadModelTaskInPool } from '../costs/worker-pool.js';
import { createLogger } from '../logging/index.js';
import { currentIndexedFile, requestSessionProbe } from '../read-model/session-index.js';
import { codexHome } from './rollout/io.js';
import { findRolloutFile } from './rollout/io.js';
import { readCodexRollout } from './rollout/view.js';

const logger = createLogger({}, 'codex');

export type WriterLockProbe = 'held' | 'free' | 'absent' | 'unknown';

export function writerLocksDir(): string {
  return path.join(codexHome(), 'thread-writer-locks');
}

export function writerLockFilePath(threadId: string, locksDir = writerLocksDir()): string {
  return path.join(locksDir, `${threadId}.lock`);
}

export function writerLockFileExists(threadId: string, locksDir = writerLocksDir()): boolean {
  return existsSync(writerLockFilePath(threadId, locksDir));
}

/**
 * Published writer-lock set maintained by the locks-dir watcher plus async
 * enumeration. Poll/display paths read this set instead of probing each
 * thread's lock file synchronously.
 */
let writerLocks = new Set<string>();

export function currentWriterLocks(): ReadonlySet<string> {
  return writerLocks;
}

export function setWriterLockSetForTests(threadIds: Iterable<string>): void {
  writerLocks = new Set(threadIds);
}

export async function refreshWriterLocks(locksDir = writerLocksDir()): Promise<Set<string>> {
  let entries: string[];
  try {
    entries = await readdirAsync(locksDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      writerLocks = new Set();
      return writerLocks;
    }
    throw error;
  }
  const next = new Set<string>();
  for (const name of entries) {
    if (!name.endsWith('.lock')) continue;
    const threadId = name.slice(0, -'.lock'.length);
    if (/^[0-9a-f-]{1,96}$/i.test(threadId)) next.add(threadId);
  }
  writerLocks = next;
  return writerLocks;
}

type NativeProbe = (locksDir: string, threadId: string) => string;

let nativeProbe: NativeProbe | null | undefined;
let loadLogged = false;
let overrideProbe: NativeProbe | undefined;

function loadNativeProbe(): NativeProbe | null {
  if (nativeProbe !== undefined) return nativeProbe;
  try {
    if (process.platform === 'win32') {
      nativeProbe = null;
      return null;
    }
    const require = createRequire(import.meta.url);
    const prebuild = fileURLToPath(
      new URL(
        `../../native/writer-lock/prebuilds/${process.platform}-${process.arch}/writer_lock.node`,
        import.meta.url,
      ),
    );
    const mod = require(prebuild) as { probe?: unknown };
    if (typeof mod.probe !== 'function') throw new Error('probe export missing');
    const native = mod.probe as NativeProbe;
    nativeProbe = (locksDir: string, threadId: string): string => {
      try {
        const result = native(locksDir, threadId);
        return result === 'held' || result === 'free' || result === 'absent' ? result : 'unknown';
      } catch {
        return 'unknown';
      }
    };
  } catch (error) {
    if (!loadLogged) {
      loadLogged = true;
      console.warn('[writer-lock] native probe unavailable; codex occupancy falls back to unknown', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    nativeProbe = null;
  }
  return nativeProbe;
}

/** Test seam: replace the native probe; pass null to restore the native path. */
export function setWriterLockProbeForTests(probe: NativeProbe | null): void {
  overrideProbe = probe ?? undefined;
  probeCache.clear();
}

const PROBE_CACHE_MS = 1_000;
const probeCache = new Map<string, { at: number; result: WriterLockProbe }>();

export function clearWriterLockProbeCache(): void {
  probeCache.clear();
}

/** Probe one thread lock, with a short cache; `force` bypasses the cache. */
export function probeThreadLock(
  threadId: string,
  options: { locksDir?: string; force?: boolean } = {},
): WriterLockProbe {
  if (!/^[0-9a-f-]{1,96}$/.test(threadId)) return 'unknown';
  const locksDir = options.locksDir ?? writerLocksDir();
  if (!path.isAbsolute(locksDir)) return 'unknown';
  const key = `${locksDir}\0${threadId}`;
  const now = Date.now();
  if (!options.force) {
    const hit = probeCache.get(key);
    if (hit && now - hit.at < PROBE_CACHE_MS) return hit.result;
  }
  const fn = overrideProbe !== undefined ? overrideProbe : loadNativeProbe();
  let result: WriterLockProbe;
  if (!fn) {
    result = 'unknown';
  } else {
    const raw = fn(locksDir, threadId);
    result = raw === 'held' || raw === 'free' || raw === 'absent' ? raw : 'unknown';
  }
  probeCache.set(key, { at: now, result });
  return result;
}

/** Last completed (not aborted/shutdown) turn's native id, or null. */
export function lastCompletedTurnId(turns: readonly TurnInfo[]): string | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (turn.endedAt === null || turn.aborted || turn.shutdown) continue;
    return turn.nativeId ?? turn.id;
  }
  return null;
}

export interface CodexRolloutState {
  exists: boolean;
  /** Whether the newest turn is still in progress (or the rollout is not readable yet). */
  running: boolean;
  lastCompletedTurnId: string | null;
  /** Rollout file key `mtimeMs:size` for change detection. */
  fileKey: string | null;
}

export function readCodexRolloutState(threadId: string, fileOverride?: string | null): CodexRolloutState {
  const file = fileOverride === undefined ? findRolloutFile(threadId) : fileOverride;
  if (!file) return { exists: false, running: true, lastCompletedTurnId: null, fileKey: null };
  let fileKey: string | null = null;
  try {
    const stat = statSync(file);
    fileKey = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    fileKey = null;
  }
  const rollout = readCodexRollout(file, threadId);
  if (!rollout) {
    return { exists: true, running: true, lastCompletedTurnId: null, fileKey };
  }
  const last = rollout.turns[rollout.turns.length - 1];
  return {
    exists: true,
    running: last !== undefined && last.endedAt === null,
    lastCompletedTurnId: lastCompletedTurnId(rollout.turns),
    fileKey,
  };
}

export interface CodexRolloutReadResult {
  state: CodexRolloutState;
  result: 'cache-hit' | 'parsed' | 'missing' | 'failed' | 'stale';
  durationMs: number;
  reason?: string;
}

const rolloutCache = new Map<string, { file: string; fileKey: string; state: CodexRolloutState }>();
const rolloutLogState = new Map<string, string>();

export function clearCodexRolloutStateCacheForTests(): void {
  rolloutCache.clear();
  rolloutLogState.clear();
}

function logRolloutState(
  threadId: string,
  result: CodexRolloutReadResult['result'],
  durationMs: number,
  fileKey: string | null,
  reason?: string,
): void {
  const key = `${result}:${fileKey ?? '-'}:${reason ?? ''}`;
  // Repeated polls that keep observing the same missing/failed rollout state
  // are deduplicated like an unchanged cache hit; a state or file-key change
  // still logs, and the read result itself is never affected.
  const deduped = result === 'cache-hit' || result === 'missing' || result === 'failed';
  if (deduped && rolloutLogState.get(threadId) === key) return;
  rolloutLogState.set(threadId, key);
  const log = logger.child({ sessionId: threadId });
  if (result === 'failed') {
    log.warn('codex_rollout_state', {
      result,
      durationMs,
      ...(reason ? { reason } : {}),
    });
  } else {
    log.info('codex_rollout_state', {
      result,
      durationMs,
      ...(reason ? { reason } : {}),
    });
  }
}

/**
 * Async rollout state with a `path + fileKey (mtimeMs:size)` cache. The
 * parsed state only changes when the selected rollout file changes, so a held
 * writer lock with an unchanged rollout never reparses the file.
 */
export async function readCodexRolloutStateAsync(
  threadId: string,
  options: { reader?: (threadId: string) => Promise<CodexRolloutState> } = {},
): Promise<CodexRolloutReadResult> {
  const startedAt = Date.now();
  const indexed = currentIndexedFile(threadId, 'codex');
  if (!indexed) {
    void requestSessionProbe(threadId, 'codex', { reason: 'codex-rollout-state', throttle: true });
    const durationMs = Date.now() - startedAt;
    logRolloutState(threadId, 'missing', durationMs, null, 'index miss');
    return {
      state: { exists: false, running: true, lastCompletedTurnId: null, fileKey: null },
      result: 'missing',
      durationMs,
      reason: 'index miss',
    };
  }
  let fileKey: string;
  try {
    const info = await statAsync(indexed.file);
    if (!info.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    fileKey = `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    rolloutCache.delete(threadId);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      void requestSessionProbe(threadId, 'codex', { reason: 'codex-rollout-state', throttle: true });
    }
    const durationMs = Date.now() - startedAt;
    const reason = code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'stat failed';
    logRolloutState(threadId, 'missing', durationMs, null, reason);
    return {
      state: { exists: false, running: true, lastCompletedTurnId: null, fileKey: null },
      result: 'missing',
      durationMs,
      reason,
    };
  }
  const cached = rolloutCache.get(threadId);
  if (cached && cached.file === indexed.file && cached.fileKey === fileKey) {
    const durationMs = Date.now() - startedAt;
    logRolloutState(threadId, 'cache-hit', durationMs, fileKey);
    return { state: cached.state, result: 'cache-hit', durationMs };
  }
  let state: CodexRolloutState;
  try {
    const reader =
      options.reader ??
      ((id: string) =>
        runReadModelTaskInPool<CodexRolloutState>(
          'codex-rollout-state',
          { threadId: id, file: indexed.file },
          'foreground',
        ));
    state = await reader(threadId);
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const reason = (error as NodeJS.ErrnoException)?.code ?? 'read failed';
    logRolloutState(threadId, 'failed', durationMs, fileKey, reason);
    return {
      state: { exists: true, running: true, lastCompletedTurnId: null, fileKey },
      result: 'failed',
      durationMs,
      reason,
    };
  }
  rolloutCache.set(threadId, { file: indexed.file, fileKey, state });
  const durationMs = Date.now() - startedAt;
  const result = state.exists ? 'parsed' : 'missing';
  logRolloutState(threadId, result, durationMs, state.fileKey ?? fileKey);
  return { state, result, durationMs };
}

export type CodexControlErrorCode = 'session_controlled' | 'session_fork_changed' | 'session_fork_unavailable';

/** Map Codex native writer/turn errors to stable session error codes. */
export function codexControlErrorCode(error: unknown): CodexControlErrorCode | null {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('already has an active writer')) return 'session_controlled';
  if (message.includes('identifies an in-progress turn')) return 'session_fork_changed';
  if (message.includes('turn not found')) return 'session_fork_changed';
  if (message.includes('no rollout found')) return 'session_fork_unavailable';
  return null;
}
