import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Bounded catch-up window for writes that land after a turn's `turn_end`.
 *
 * A runtime can flush its final transcript rows after Hermit already settled
 * the turn and re-parsed the session once. This window remembers the file
 * signature at turn end; the existing fs watcher then asks whether the file
 * version actually moved, so only real late writes trigger one small reparse
 * and the 60s reconciliation stays the fallback. It holds no timers and reads
 * no globals: callers inject the current time and file paths.
 */
export const TURN_END_SETTLE_MS = 15_000;
export const MAX_TURN_END_WINDOWS = 1_000;

export interface TurnEndWindowEntry {
  expiresAt: number;
  lastSignature: string;
  runningReparseUsed: boolean;
}

export interface TurnEndWindowOptions {
  running: boolean;
  now: number;
}

export interface TurnEndRefreshWindow {
  /** Remember the turn-end baseline and restart this session's window. */
  mark(sessionId: string, signature: string, now: number): void;
  /**
   * Decide whether an observed file version should re-parse this session.
   * A running follow-up turn gets at most one reparse per window (including a
   * deferred one after expiry) so streaming writes cannot cause a parse storm;
   * an idle session triggers once per new version.
   */
  takeChanged(sessionId: string, signature: string, options: TurnEndWindowOptions): boolean;
  clear(sessionId: string): void;
  clearAll(): void;
  size(): number;
}

/**
 * File version used for late-write detection. The fields cover inode
 * replacement (dev/ino), truncation (size moving back), and same-size rewrites
 * (nanosecond mtime/ctime). Hermit transcripts are only appended to, so no
 * header fingerprint read is needed.
 */
export function fileSignature(file: string | null): string {
  if (!file) return 'missing:null';
  try {
    const stat = statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return `missing:${file}`;
  }
}

/** Async variant of `fileSignature` for watcher callbacks. */
export async function fileSignatureAsync(file: string | null): Promise<string> {
  if (!file) return 'missing:null';
  try {
    const info = await stat(file, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return `missing:${file}`;
  }
}

/**
 * The recursive project watcher reports paths relative to its root; join them
 * before using the path as a file identity, matching the snapshot's absolute
 * `session.file`.
 */
export function resolveProjectWatchFile(filename: string, projectsDir: string): string {
  return path.join(projectsDir, filename);
}

export function createTurnEndRefreshWindow(): TurnEndRefreshWindow {
  const entries = new Map<string, TurnEndWindowEntry>();
  return {
    mark(sessionId, signature, now) {
      const expiresAt = now + TURN_END_SETTLE_MS;
      for (const [id, entry] of entries) {
        if (now >= entry.expiresAt) entries.delete(id);
      }
      // Deleting first makes insertion order recency order for the cap.
      entries.delete(sessionId);
      while (entries.size >= MAX_TURN_END_WINDOWS) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
      entries.set(sessionId, { expiresAt, lastSignature: signature, runningReparseUsed: false });
    },
    takeChanged(sessionId, signature, { running, now }) {
      const entry = entries.get(sessionId);
      if (!entry) return false;
      if (now >= entry.expiresAt) {
        entries.delete(sessionId);
        // A follow-up turn may have kept the watcher quiet past the TTL; let
        // the first observed change drain once if the running allowance is
        // still unused. Otherwise the window is simply over.
        return running && !entry.runningReparseUsed && signature !== entry.lastSignature;
      }
      if (signature === entry.lastSignature) return false;
      if (running) {
        if (entry.runningReparseUsed) return false;
        entry.runningReparseUsed = true;
        entry.lastSignature = signature;
        return true;
      }
      entry.lastSignature = signature;
      return true;
    },
    clear(sessionId) {
      entries.delete(sessionId);
    },
    clearAll() {
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}

/**
 * Record the turn-end baseline for a session. The snapshot's file path is
 * authoritative (and free); only when the snapshot has none does the caller's
 * lookup run, at most once per turn end. Failures are swallowed: the window is
 * best effort and must never affect unread handling.
 */
export function markTurnEndBaseline(
  window: TurnEndRefreshWindow,
  sessionId: string,
  snapshotFile: () => string | null | undefined,
  fallbackFile: () => string | null | undefined,
  now: number,
): void {
  try {
    const file = snapshotFile() ?? fallbackFile() ?? null;
    window.mark(sessionId, fileSignature(file), now);
  } catch {
    /* best effort: no window only falls back to the existing reconcile */
  }
}

export interface WatchFlushEntry {
  id: string;
  file: string | null;
}

export type WatchReparseNotifier = (ids: string[], options: { reparse: true }) => void;

/**
 * Event paths waiting for the debounced flush, keyed by session. Project
 * watcher events arrive relative to their root and are resolved once here so
 * turn-end baselines and flushes compare the same absolute path. Taking the
 * entries clears the buffer; writes that arrive while a flush runs land in a
 * fresh buffer for the next flush.
 */
export interface PendingWatchFiles {
  recordFile(sessionId: string, file: string): void;
  recordProjectFile(sessionId: string, filename: string, projectsDir: string): string;
  take(): WatchFlushEntry[];
  readonly size: number;
}

export function createPendingWatchFiles(): PendingWatchFiles {
  const files = new Map<string, string>();
  return {
    recordFile(sessionId, file) {
      files.set(sessionId, file);
    },
    recordProjectFile(sessionId, filename, projectsDir) {
      const file = resolveProjectWatchFile(filename, projectsDir);
      files.set(sessionId, file);
      return file;
    },
    take() {
      const entries: WatchFlushEntry[] = [...files].map(([id, file]) => ({ id, file }));
      files.clear();
      return entries;
    },
    get size() {
      return files.size;
    },
  };
}

/**
 * Decide which observed watcher writes need a read-model reparse. Every entry
 * evaluates the turn-end window before the ordinary refresh predicate so a
 * title/unlisted match cannot skip advancing the window baseline. The event
 * file path is used directly; the snapshot path is only a fallback.
 */
export function collectWatchReparseIds(options: {
  entries: ReadonlyArray<WatchFlushEntry>;
  window: TurnEndRefreshWindow;
  now: number;
  isRunning: (id: string) => boolean;
  snapshotFile: (id: string) => string | null | undefined;
  needsRefresh: (id: string) => boolean;
}): string[] {
  const reparse: string[] = [];
  const seen = new Set<string>();
  for (const entry of options.entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const file = entry.file ?? options.snapshotFile(entry.id) ?? null;
    const changed = options.window.takeChanged(entry.id, fileSignature(file), {
      running: options.isRunning(entry.id),
      now: options.now,
    });
    const needsRefresh = options.needsRefresh(entry.id);
    if (changed || needsRefresh) reparse.push(entry.id);
  }
  return reparse;
}

/**
 * The watcher flush's reparse step: decide every observed entry, then send
 * one merged reparse notification with the deduplicated ids. The decision
 * runs before the notification and never consults a transcript scan; the
 * caller supplies the snapshot path lookup and ordinary refresh predicate.
 */
export function notifyWatchReparse(options: {
  entries: ReadonlyArray<WatchFlushEntry>;
  window: TurnEndRefreshWindow;
  now: number;
  isRunning: (id: string) => boolean;
  snapshotFile: (id: string) => string | null | undefined;
  needsRefresh: (id: string) => boolean;
  notify: WatchReparseNotifier;
}): string[] {
  const { notify, ...decision } = options;
  const reparse = collectWatchReparseIds(decision);
  if (reparse.length > 0) notify(reparse, { reparse: true });
  return reparse;
}

/** Async variant for watcher callbacks; the decision order is unchanged. */
export async function collectWatchReparseIdsAsync(options: {
  entries: ReadonlyArray<WatchFlushEntry>;
  window: TurnEndRefreshWindow;
  now: number;
  isRunning: (id: string) => boolean;
  snapshotFile: (id: string) => string | null | undefined;
  needsRefresh: (id: string) => boolean | Promise<boolean>;
}): Promise<string[]> {
  const reparse: string[] = [];
  const seen = new Set<string>();
  for (const entry of options.entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const file = entry.file ?? options.snapshotFile(entry.id) ?? null;
    const changed = options.window.takeChanged(entry.id, await fileSignatureAsync(file), {
      running: options.isRunning(entry.id),
      now: options.now,
    });
    const needsRefresh = await options.needsRefresh(entry.id);
    if (changed || needsRefresh) reparse.push(entry.id);
  }
  return reparse;
}

/** Async variant of `notifyWatchReparse` for watcher callbacks. */
export async function notifyWatchReparseAsync(options: {
  entries: ReadonlyArray<WatchFlushEntry>;
  window: TurnEndRefreshWindow;
  now: number;
  isRunning: (id: string) => boolean;
  snapshotFile: (id: string) => string | null | undefined;
  needsRefresh: (id: string) => boolean | Promise<boolean>;
  notify: WatchReparseNotifier;
}): Promise<string[]> {
  const { notify, ...decision } = options;
  const reparse = await collectWatchReparseIdsAsync(decision);
  if (reparse.length > 0) notify(reparse, { reparse: true });
  return reparse;
}
