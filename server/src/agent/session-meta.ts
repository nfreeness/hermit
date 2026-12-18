import type { GoalState, PermissionMode, SessionSummary } from '@hermit/protocol';
import { isPermissionMode } from '../config.js';
import type { SessionModeInfo } from './transcript.js';

/**
 * Memory-only session metadata projection and its exact worker-backed reader.
 *
 * Sync accessors (cwd, observed mode, effort) read the read-model listed
 * summary, Hermit's app-state, or the cached result of an earlier worker
 * metadata job. A projection miss returns empty and schedules an async refresh;
 * it never parses a transcript on the main thread. Exact entry points (run
 * start, permission writes, post-turn goal reconciliation) await the worker
 * metadata job when the projection is missing or may lag behind the transcript.
 */
export interface SessionMetaFacts {
  /** Whether the transcript is in the read-model listed projection. */
  listed: boolean;
  cwd: string | null;
  modeInfo: SessionModeInfo | null;
  /** `undefined` means the transcript was not readable yet. */
  goal: GoalState | null | undefined;
}

export interface SessionMetaDeps {
  listedSummary(id: string): SessionSummary | null;
  /** App-state/origin project path, independent of transcript parsing. */
  projectPath(id: string): string | null;
}

export type SessionMetaLoader = (sessionId: string) => Promise<SessionMetaFacts | null>;

let exactLoader: SessionMetaLoader | null = null;
let portFallbackLoader: SessionMetaLoader | null = null;
const cache = new Map<string, SessionMetaFacts>();
const inflight = new Map<string, Promise<SessionMetaFacts | null>>();
const retryTimers = new Map<string, NodeJS.Timeout>();
let failures = new Map<string, number>();
let refreshCount = 0;

export function setExactSessionMetaLoader(loader: SessionMetaLoader | null): void {
  exactLoader = loader;
  cache.clear();
  inflight.clear();
  failures = new Map();
  for (const timer of retryTimers.values()) clearTimeout(timer);
  retryTimers.clear();
}

/** Typed-port fallback used by tests without the worker composition root. */
export function setPortFallbackMetaLoader(loader: SessionMetaLoader | null): void {
  portFallbackLoader = loader;
}

function activeLoader(): SessionMetaLoader | null {
  return exactLoader ?? portFallbackLoader;
}

export function resetSessionMetaProjection(): void {
  cache.clear();
  inflight.clear();
  failures = new Map();
  refreshCount = 0;
  for (const timer of retryTimers.values()) clearTimeout(timer);
  retryTimers.clear();
}

export function sessionMetaRefreshStats(): { refreshes: number; pending: number; cached: number; failed: number } {
  let failed = 0;
  for (const count of failures.values()) failed += count;
  return { refreshes: refreshCount, pending: inflight.size, cached: cache.size, failed };
}

function modeInfoFromSummary(summary: SessionSummary): SessionModeInfo {
  return {
    mode: isPermissionMode(summary.permissionMode) ? (summary.permissionMode as PermissionMode) : null,
    planBaseMode: (summary.planBaseMode as PermissionMode | null | undefined) ?? null,
    bypassAvailable: summary.bypassAvailable === true,
  };
}

/** Synchronous memory projection; never parses a transcript. */
export function readProjectedMeta(id: string, deps: SessionMetaDeps): SessionMetaFacts | null {
  const listed = deps.listedSummary(id);
  if (listed) {
    return {
      listed: true,
      cwd: listed.projectPath ?? deps.projectPath(id) ?? null,
      modeInfo: modeInfoFromSummary(listed),
      goal: listed.goal === undefined ? null : listed.goal,
    };
  }
  const cached = cache.get(id);
  if (cached) return cached;
  const projectPath = deps.projectPath(id);
  if (projectPath) {
    return { listed: false, cwd: projectPath, modeInfo: null, goal: undefined };
  }
  scheduleMetaRefresh(id);
  return null;
}

/** Fire-and-forget refresh for sync listeners; failures retry with backoff. */
export function scheduleMetaRefresh(id: string): void {
  if (!activeLoader() || inflight.has(id) || retryTimers.has(id)) return;
  void loadExactMeta(id).then((facts) => {
    if (facts) return;
    const count = (failures.get(id) ?? 0) + 1;
    failures.set(id, count);
    const delay = Math.min(30_000, 250 * 2 ** Math.min(6, count - 1));
    const timer = setTimeout(() => {
      retryTimers.delete(id);
      scheduleMetaRefresh(id);
    }, delay);
    timer.unref?.();
    retryTimers.set(id, timer);
  });
}

/** Await one exact metadata read (worker metadata job or typed port). */
export async function loadExactMeta(id: string): Promise<SessionMetaFacts | null> {
  const pending = inflight.get(id);
  if (pending) return pending;
  const loader = activeLoader();
  if (!loader) return null;
  refreshCount += 1;
  const run = loader(id)
    .then((facts) => {
      if (facts) {
        cache.set(id, facts);
        failures.delete(id);
      }
      return facts;
    })
    .catch(() => null)
    .finally(() => {
      if (inflight.get(id) === run) inflight.delete(id);
    });
  inflight.set(id, run);
  return run;
}

/** Exact metadata for entry points that must not run on a stale projection. */
export async function ensureExactMeta(id: string, deps: SessionMetaDeps): Promise<SessionMetaFacts | null> {
  const listed = deps.listedSummary(id);
  if (listed) return readProjectedMeta(id, deps);
  const cached = cache.get(id);
  if (cached && cached.modeInfo && cached.cwd) return cached;
  const fresh = activeLoader() ? await loadExactMeta(id) : null;
  if (fresh) return fresh;
  if (cached) return cached;
  const projectPath = deps.projectPath(id);
  if (projectPath) return { listed: false, cwd: projectPath, modeInfo: null, goal: undefined };
  return null;
}

/** Fresh goal read: exact metadata may lag the read-model watcher after a turn. */
export async function readExactGoal(id: string, deps: SessionMetaDeps): Promise<GoalState | null | undefined> {
  if (activeLoader()) {
    const fresh = await loadExactMeta(id);
    if (fresh && fresh.goal !== undefined) return fresh.goal;
  }
  const projected = readProjectedMeta(id, deps);
  if (projected && projected.goal !== undefined) return projected.goal;
  const cached = cache.get(id);
  if (cached) return cached.goal;
  return undefined;
}
