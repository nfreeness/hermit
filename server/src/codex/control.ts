import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TurnInfo } from '@hermit/protocol';
import { codexHome } from './rollout/io.js';
import { findRolloutFile } from './rollout/io.js';
import { readCodexRollout } from './rollout/view.js';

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

export function readCodexRolloutState(threadId: string): CodexRolloutState {
  const file = findRolloutFile(threadId);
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
