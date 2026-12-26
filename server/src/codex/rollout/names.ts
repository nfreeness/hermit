import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { codexHome } from './io.js';
import type { FileKey } from '../../read-model/title-overrides.js';

/**
 * The runtime's own thread names.
 *
 * `thread/name/set` does not touch the rollout: the name lives in
 * `session_index.jsonl`, one JSON line per rename, newest line winning. The
 * sidebar reads it here so a native rename is visible without inventing a row
 * inside the transcript. A rollout's first prompt remains the fallback.
 *
 * The read model and title overlay only read the in-memory snapshot; disk
 * access is a single-flight async refresh scheduled by the file watcher, the
 * rename write path, or a throttled hot read. Nothing here blocks a request on
 * a synchronous stat/read.
 */
export interface CodexNamesSnapshot {
  initialized: boolean;
  /** Numeric key of the last successfully read file; null when missing. */
  key: FileKey | null;
  names: ReadonlyMap<string, string>;
}

export interface CodexTitleMemory {
  initialized: boolean;
  indexKey: FileKey | null;
  name: string | null;
}

export interface CodexNamesRefreshResult {
  snapshot: CodexNamesSnapshot;
  /** Thread ids whose visible name was added, changed or removed. */
  changedIds: string[];
}

type NamesChangeListener = (changedIds: string[]) => void;

const DEFAULT_REFRESH_INTERVAL_MS = 5_000;

let snapshot: CodexNamesSnapshot = { initialized: false, key: null, names: new Map() };
let lastAttemptAt = -Infinity;
let refreshIntervalMs = DEFAULT_REFRESH_INTERVAL_MS;
let listener: NamesChangeListener | null = null;
let inFlight: { promise: Promise<CodexNamesRefreshResult> } | null = null;
let refreshCount = 0;

export function codexIndexPath(): string {
  return path.join(codexHome(), 'session_index.jsonl');
}

export function setCodexNamesChangeListener(next: NamesChangeListener | null): void {
  listener = next;
}

function parseNames(raw: string): Map<string, string> {
  const parsed = new Map<string, string>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      // A half-written line is not a name; the next rename appends another.
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id : null;
    const name = typeof record.thread_name === 'string' ? record.thread_name.trim() : '';
    if (!id || !name) continue;
    parsed.set(id, name);
  }
  return parsed;
}

function changedNameIds(previous: CodexNamesSnapshot, next: CodexNamesSnapshot): string[] {
  const changed: string[] = [];
  for (const [id, name] of next.names) {
    if (previous.names.get(id) !== name) changed.push(id);
  }
  for (const id of previous.names.keys()) {
    if (!next.names.has(id)) changed.push(id);
  }
  return changed;
}

async function performRefresh(): Promise<CodexNamesRefreshResult> {
  try {
    const file = codexIndexPath();
    let key: FileKey | null = null;
    let names = new Map<string, string>();
    try {
      const info = await stat(file);
      key = { mtimeMs: info.mtimeMs, size: info.size };
      const raw = await readFile(file, 'utf8');
      names = parseNames(raw);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      key = null;
      names = new Map();
    }
    const previous = snapshot;
    const next: CodexNamesSnapshot = { initialized: true, key, names };
    snapshot = next;
    const changedIds = changedNameIds(previous, next);
    if (changedIds.length > 0 && listener) {
      try {
        listener(changedIds);
      } catch (error) {
        // A broadcast failure must not turn a completed refresh into a retry.
        console.warn('[codex] 名称变化通知失败', error);
      }
    }
    return { snapshot: next, changedIds };
  } finally {
    // Failed refreshes also advance the throttle so a missing/unreadable index
    // does not make every hot read queue another stat.
    lastAttemptAt = Date.now();
  }
}

function startRefresh(): Promise<CodexNamesRefreshResult> {
  refreshCount += 1;
  const entry = {} as { promise: Promise<CodexNamesRefreshResult> };
  const promise = performRefresh().finally(() => {
    if (inFlight === entry) inFlight = null;
  });
  entry.promise = promise;
  inFlight = entry;
  return promise;
}

/**
 * Read the index once (or join the current single-flight read). `force: true`
 * never reuses a refresh that began before this call: it waits for it to
 * finish, then performs a fresh read of the current disk state.
 */
export async function refreshCodexNames(options: { force?: boolean } = {}): Promise<CodexNamesRefreshResult> {
  if (!options.force) {
    if (inFlight) return inFlight.promise;
    return startRefresh();
  }
  while (inFlight) {
    try {
      await inFlight.promise;
    } catch {
      /* Retry with a fresh read after the failed attempt settled. */
    }
  }
  return startRefresh();
}

/**
 * Fire-and-forget, single-flight and throttled refresh. Never awaits or reads
 * synchronously; failures are swallowed and still update the throttle stamp.
 */
export function scheduleCodexNamesRefresh(): void {
  if (inFlight) return;
  const now = Date.now();
  if (now - lastAttemptAt < refreshIntervalMs) return;
  lastAttemptAt = now;
  void refreshCodexNames().catch(() => undefined);
}

/** In-memory name/index evidence for a thread; schedules a refresh if due. */
export function codexTitleMemoryFor(id: string): CodexTitleMemory {
  scheduleCodexNamesRefresh();
  return {
    initialized: snapshot.initialized,
    indexKey: snapshot.key,
    name: snapshot.names.get(id) ?? null,
  };
}

/** Snapshot view for tests and diagnostics; never disk-backed. */
export function codexNamesSnapshot(): CodexNamesSnapshot {
  return snapshot;
}

/** The in-memory native name for one thread, or null when none is known. */
export function codexThreadName(id: string): string | null {
  return codexTitleMemoryFor(id).name;
}

/** The in-memory native name together with the index key it came from. */
export function codexThreadNameWithKey(id: string): { name: string; indexKey: FileKey } | null {
  const memory = codexTitleMemoryFor(id);
  if (!memory.name || !memory.indexKey) return null;
  return { name: memory.name, indexKey: memory.indexKey };
}

/** Test hook: clear snapshot/throttle/listener state. */
export function __resetCodexNamesForTests(): void {
  snapshot = { initialized: false, key: null, names: new Map() };
  lastAttemptAt = -Infinity;
  refreshIntervalMs = DEFAULT_REFRESH_INTERVAL_MS;
  listener = null;
  inFlight = null;
  refreshCount = 0;
}

/** Test hook: override the hot-read refresh throttle interval. */
export function __setCodexNamesRefreshIntervalForTests(ms: number | null): void {
  refreshIntervalMs = ms === null ? DEFAULT_REFRESH_INTERVAL_MS : Math.max(0, ms);
}

export function __codexNamesRefreshCountForTests(): number {
  return refreshCount;
}
