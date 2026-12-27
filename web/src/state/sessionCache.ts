import type { SessionDetail } from '@hermit/protocol';
import { getToken, onTokenChange } from '../api';
import {
  MAX_TRANSCRIPT_BYTES,
  clearScope,
  deleteSessionView,
  deleteTailSegment,
  deleteTranscript,
  readList,
  readSessionView,
  readTailSegment,
  setTailCurrentEpoch,
  readTranscript,
  readTranscriptTail,
  writeList,
  writeSessionView,
  writeTailSegment,
  writeTranscript,
  type CachedList,
  type CachedSessionView,
  type CachedTailRecord,
  type CachedTranscript,
  type TailSegmentInput,
  type TailSegmentWriteResult,
} from './sessionCacheCore';
import type { CacheRequest, CacheResponse } from './sessionCacheWorker';

/**
 * Persistent copy of what the server last sent.
 *
 * The server stays authoritative: every read here paints immediately, then the
 * normal load runs with the cached ETag so an unchanged transcript costs one
 * 304. Without this, a phone that returns from the background — or any reload
 * — re-downloads the whole conversation before showing a single message.
 *
 * Scoped by a fingerprint of the device token, so re-pairing or pointing the
 * browser at another server never surfaces someone else's transcripts. Every
 * failure (private mode, quota, a blocked store) degrades to "no cache".
 *
 * Storage runs on a worker thread. A transcript can be tens of megabytes, and
 * doing the IndexedDB read/write on the main thread made every turn and every
 * session switch stutter; the worker also keeps a delete from being overtaken
 * by a write that was already in flight, because it applies operations in the
 * order they were posted.
 */

const DB_PREFIX = 'hermit.cache.v1';
const WORKER_TIMEOUT_MS = 10_000;
/** Handing a whole transcript to the worker is expensive; deltas queue and collapse. */
const WRITE_INTERVAL_MS = 30_000;

/** Ids known to be on disk, so a 304 can tell "cache still there" from "evicted". */
const cachedTranscripts = new Set<string>();
let listCached = false;
let lastWriteAt = 0;
const pendingWrites = new Map<string, { detail: SessionDetail | (() => SessionDetail | null); etag: string | null }>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
/** Coalesced tail segment writes (~200ms micro-batch); one newest per session. */
const TAIL_WRITE_INTERVAL_MS = 200;
const pendingTailWrites = new Map<string, { input: TailSegmentInput; expectedEpoch?: string }>();
let tailFlushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingList: CachedList | (() => CachedList | null) | null = null;
let listTimer: ReturnType<typeof setTimeout> | null = null;
let lastListWriteAt = 0;
/** Reading anchors are tiny and last-touch wins; coalesce a scroll into one write. */
const VIEW_WRITE_INTERVAL_MS = 300;
type ViewInput = Omit<CachedSessionView, 'savedAt' | 'usedAt' | 'id'>;
const pendingViews = new Map<string, ViewInput>();
let viewFlushTimer: ReturnType<typeof setTimeout> | null = null;
let viewWriteChain: Promise<void> = Promise.resolve();
/**
 * List writes go through one chain: a newer snapshot must land after an older
 * one even when the older worker call is still in flight. Each entry carries
 * the cache epoch so a token change cancels queued writes from the old scope.
 */
let listWriteChain: Promise<void> = Promise.resolve();
let cacheEpoch = 0;
/** Transcripts past the per-entry limit; they only grow, so stop retrying. */
const oversized = new Set<string>();

/** Non-reversible; only keeps two tokens from sharing one database. */
function fingerprint(token: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function databaseName(): string {
  return `${DB_PREFIX}.${fingerprint(getToken())}`;
}

/* ------------------------------------------------------------------ worker */

let worker: Worker | null = null;
let workerUnavailable = false;
let sequence = 0;
const inflight = new Map<number, (value: unknown) => void>();

function getWorker(): Worker | null {
  if (workerUnavailable) return null;
  if (worker) return worker;
  try {
    const created = new Worker(new URL('./sessionCacheWorker.ts', import.meta.url), {
      type: 'module',
    });
    created.onmessage = (event: MessageEvent<CacheResponse>) => {
      const response = event.data;
      const settle = inflight.get(response.id);
      if (!settle) return;
      inflight.delete(response.id);
      settle(response.ok ? response.value : null);
    };
    created.onerror = () => {
      // A worker that fails to start must not take the cache with it: fall
      // back to the same core on the main thread for the rest of the session.
      workerUnavailable = true;
      worker = null;
      for (const settle of inflight.values()) settle(null);
      inflight.clear();
    };
    worker = created;
    return created;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

function callWorker<T>(request: CacheRequest): Promise<T | null> {
  const target = getWorker();
  if (!target) return Promise.resolve(null);
  sequence += 1;
  const id = sequence;
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => {
      inflight.delete(id);
      resolve(null);
    }, WORKER_TIMEOUT_MS);
    inflight.set(id, (value) => {
      clearTimeout(timer);
      resolve(value as T | null);
    });
    try {
      target.postMessage({ ...request, id });
    } catch {
      // Structured clone can reject a value (or the worker can be gone). Drop
      // the worker and let `dispatch` replay the call on the main thread.
      clearTimeout(timer);
      inflight.delete(id);
      workerUnavailable = true;
      worker = null;
      target.terminate();
      resolve(null);
    }
  });
}

/** Main-thread path, used when the worker cannot start. */
async function onMainThread<T>(request: CacheRequest): Promise<T | null> {
  switch (request.op) {
    case 'readList':
      return (await readList(request.name)) as T | null;
    case 'writeList':
      return (await writeList(request.name, request.value)) as T | null;
    case 'readTranscript':
      return (await readTranscript(request.name, request.key)) as T | null;
    case 'readTranscriptTail':
      return (await readTranscriptTail(request.name, request.key)) as T | null;
    case 'writeTranscript':
      return (await writeTranscript(request.name, request.key, request.detail, request.etag)) as T | null;
    case 'deleteTranscript':
      await deleteTranscript(request.name, request.key);
      return null;
    case 'readTailSegment':
      return (await readTailSegment(request.name, request.key)) as T | null;
    case 'writeTailSegment':
      return (await writeTailSegment(
        request.name,
        { ...request.input, sessionId: request.key },
        request.expectedEpoch,
      )) as T | null;
    case 'setTailCurrentEpoch':
      return (await setTailCurrentEpoch(request.name, request.epoch)) as T | null;
    case 'deleteTailSegment':
      await deleteTailSegment(request.name, request.key);
      return null;
    case 'readSessionView':
      return (await readSessionView(request.name, request.key)) as T | null;
    case 'writeSessionView':
      return (await writeSessionView(request.name, request.value)) as T | null;
    case 'deleteSessionView':
      await deleteSessionView(request.name, request.key);
      return null;
    case 'clearScope':
      await clearScope(request.prefix);
      return null;
  }
}

async function dispatch<T>(request: CacheRequest): Promise<T | null> {
  if (workerUnavailable) return onMainThread<T>(request);
  const result = await callWorker<T>(request);
  // A worker that died while this call was in flight answered `null` without
  // doing the work; replay it here. Both reads and writes are idempotent.
  if (workerUnavailable) return onMainThread<T>(request);
  return result;
}

/* -------------------------------------------------------------------- API */

export async function readCachedList(): Promise<CachedList | null> {
  const cached = await dispatch<CachedList>({ op: 'readList', name: databaseName() });
  if (cached) listCached = true;
  return cached;
}

function cancelScheduledList(): void {
  pendingList = null;
  if (listTimer !== null) {
    clearTimeout(listTimer);
    listTimer = null;
  }
}

function enqueueListWrite(value: CachedList, epoch: number, name: string): Promise<void> {
  lastListWriteAt = Date.now();
  const run = async () => {
    if (epoch !== cacheEpoch) return;
    if (await dispatch<boolean>({ op: 'writeList', name, value })) {
      listCached = true;
    }
  };
  listWriteChain = listWriteChain.then(run, run);
  return listWriteChain;
}

export function writeCachedList(value: CachedList): Promise<void> {
  // An immediate write is the newest state the caller has; anything waiting
  // in the coalescing slot is older and must not land after it.
  cancelScheduledList();
  return enqueueListWrite(value, cacheEpoch, databaseName());
}

/**
 * Coalesce sidebar rewrites caused by broadcast deltas: writing the whole list
 * on every change is megabytes of IndexedDB traffic for a row or two of news.
 * A thunk lets the delta path stay O(1) and materialize the full list only
 * when the coalesced write actually runs. The thunk may return `null` to drop
 * the write when its source store was disposed before the flush; otherwise a
 * cleared store would overwrite the cache with an empty list.
 */
export function scheduleCachedList(value: CachedList | (() => CachedList | null)): void {
  pendingList = value;
  if (Date.now() - lastListWriteAt < WRITE_INTERVAL_MS) {
    listTimer ??= setTimeout(() => {
      listTimer = null;
      void flushScheduledList();
    }, WRITE_INTERVAL_MS);
    return;
  }
  queueMicrotask(() => {
    void flushScheduledList();
  });
}

async function flushScheduledList(): Promise<void> {
  if (listTimer !== null) {
    clearTimeout(listTimer);
    listTimer = null;
  }
  const pending = pendingList;
  pendingList = null;
  if (!pending) return;
  const value = typeof pending === 'function' ? pending() : pending;
  if (!value) return;
  await enqueueListWrite(value, cacheEpoch, databaseName());
}

export async function readCachedTranscript(id: string): Promise<CachedTranscript | null> {
  const cached = await dispatch<CachedTranscript>({
    op: 'readTranscript',
    name: databaseName(),
    key: id,
  });
  if (cached) cachedTranscripts.add(id);
  return cached;
}

/**
 * Only the newest chunk. This is what a cold open paints first; the caller
 * follows it with `readCachedTranscript` when `partial` is true.
 */
export async function readCachedTranscriptTail(id: string): Promise<CachedTranscript | null> {
  const cached = await dispatch<CachedTranscript>({
    op: 'readTranscriptTail',
    name: databaseName(),
    key: id,
  });
  if (cached) cachedTranscripts.add(id);
  return cached;
}

async function writeCachedTranscript(id: string, detail: SessionDetail, etag: string | null): Promise<void> {
  if (oversized.has(id)) return;
  // Charge the attempt, not the success: a failed or oversized write must not
  // let the next turn hand the whole transcript to the worker again.
  lastWriteAt = Date.now();
  const size = detail.summary.size;
  if (Number.isFinite(size) && size > MAX_TRANSCRIPT_BYTES) {
    oversized.add(id);
    return;
  }
  if (await dispatch<boolean>({ op: 'writeTranscript', name: databaseName(), key: id, detail, etag })) {
    cachedTranscripts.add(id);
  }
}

export function hasCachedList(): boolean {
  return listCached;
}

/**
 * Queue a post-delta transcript instead of handing it to the worker on every
 * turn. The first caller writes immediately, later ones collapse into one
 * write per `WRITE_INTERVAL_MS`; a hidden tab or an unload flushes what is left.
 */
export function scheduleCachedTranscript(
  id: string,
  detail: SessionDetail | (() => SessionDetail | null),
  etag: string | null,
): void {
  pendingWrites.set(id, { detail, etag });
  if (Date.now() - lastWriteAt < WRITE_INTERVAL_MS) {
    // Trailing write: the last delta must land even if no further turn comes.
    flushTimer ??= setTimeout(() => {
      flushTimer = null;
      void flushScheduledTranscripts();
    }, WRITE_INTERVAL_MS);
    return;
  }
  void flushScheduledTranscripts();
}

async function flushScheduledTranscripts(): Promise<void> {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingWrites.size === 0) return;
  const batch = [...pendingWrites];
  pendingWrites.clear();
  lastWriteAt = Date.now();
  for (const [id, value] of batch) {
    const detail = typeof value.detail === 'function' ? value.detail() : value.detail;
    if (!detail) continue;
    await writeCachedTranscript(id, detail, value.etag);
  }
}

export async function readCachedSessionView(id: string): Promise<CachedSessionView | null> {
  return dispatch<CachedSessionView>({ op: 'readSessionView', name: databaseName(), key: id });
}

/**
 * Persist the reading anchor after the reader stops moving. A null entry
 * coalesces into the same slot: a later follow-to-bottom cancels a pending
 * write instead of losing the race to it.
 */
export function scheduleCachedSessionView(id: string, view: ViewInput | null): void {
  if (view === null) {
    pendingViews.delete(id);
    void deleteCachedSessionView(id);
    return;
  }
  pendingViews.set(id, view);
  if (viewFlushTimer !== null) return;
  viewFlushTimer = setTimeout(() => {
    viewFlushTimer = null;
    void flushScheduledSessionViews();
  }, VIEW_WRITE_INTERVAL_MS);
}

async function flushScheduledSessionViews(): Promise<void> {
  if (viewFlushTimer !== null) {
    clearTimeout(viewFlushTimer);
    viewFlushTimer = null;
  }
  if (pendingViews.size === 0) return;
  const batch = [...pendingViews];
  pendingViews.clear();
  const epoch = cacheEpoch;
  const name = databaseName();
  for (const [id, view] of batch) {
    const run = async () => {
      if (epoch !== cacheEpoch) return;
      await dispatch<boolean>({ op: 'writeSessionView', name, value: { ...view, id } });
    };
    viewWriteChain = viewWriteChain.then(run, run);
  }
  await viewWriteChain;
}

export function deleteCachedSessionView(id: string): Promise<void> {
  pendingViews.delete(id);
  const epoch = cacheEpoch;
  const name = databaseName();
  const run = async () => {
    if (epoch !== cacheEpoch) return;
    await dispatch({ op: 'deleteSessionView', name, key: id });
  };
  viewWriteChain = viewWriteChain.then(run, run);
  return viewWriteChain;
}

if (typeof window !== 'undefined') {
  // Best effort: writes started on `pagehide` may not land, but a tab going to
  // the background is exactly when a phone stops getting turns.
  window.addEventListener('pagehide', () => {
    void flushScheduledTranscripts();
    void flushScheduledList();
    void flushScheduledTailWrites();
    void flushScheduledSessionViews();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void flushScheduledTranscripts();
      void flushScheduledList();
      void flushScheduledTailWrites();
      void flushScheduledSessionViews();
    }
  });
}

/** Update the persisted current order epoch for cross-tab write CAS. */
export async function setCachedTailEpoch(epoch: string | null): Promise<void> {
  if (!epoch) return;
  try {
    await dispatch<boolean>({ op: 'setTailCurrentEpoch', name: databaseName(), epoch });
  } catch {
    // Quota/unavailable IDB: the in-memory runtime still enforces epochs.
  }
}

export async function readCachedTailSegment(id: string): Promise<CachedTailRecord | null> {
  return dispatch<CachedTailRecord>({ op: 'readTailSegment', name: databaseName(), key: id });
}

/**
 * Coalesce tail segment writes per session; the last version input for an id
 * wins inside the ~200ms window. The store itself enforces epoch/order CAS.
 */
export function scheduleCachedTailSegment(id: string, input: TailSegmentInput, expectedEpoch?: string): void {
  pendingTailWrites.set(id, { input, ...(expectedEpoch ? { expectedEpoch } : {}) });
  if (tailFlushTimer !== null) return;
  tailFlushTimer = setTimeout(() => {
    tailFlushTimer = null;
    void flushScheduledTailWrites();
  }, TAIL_WRITE_INTERVAL_MS);
}

async function flushScheduledTailWrites(): Promise<void> {
  if (tailFlushTimer !== null) {
    clearTimeout(tailFlushTimer);
    tailFlushTimer = null;
  }
  if (pendingTailWrites.size === 0) return;
  const batch = [...pendingTailWrites];
  pendingTailWrites.clear();
  for (const [id, value] of batch) {
    await dispatch<TailSegmentWriteResult>({
      op: 'writeTailSegment',
      name: databaseName(),
      key: id,
      input: value.input,
      ...(value.expectedEpoch ? { expectedEpoch: value.expectedEpoch } : {}),
    });
  }
}

export async function deleteCachedTailSegment(id: string): Promise<void> {
  pendingTailWrites.delete(id);
  await dispatch({ op: 'deleteTailSegment', name: databaseName(), key: id });
}

export async function deleteCachedTranscript(id: string): Promise<void> {
  cachedTranscripts.delete(id);
  pendingWrites.delete(id);
  oversized.delete(id);
  void deleteCachedTailSegment(id);
  await dispatch({ op: 'deleteTranscript', name: databaseName(), key: id });
}

/** Used when the token is replaced: every scope we wrote no longer belongs to us. */
async function clearSessionCache(): Promise<void> {
  cachedTranscripts.clear();
  pendingWrites.clear();
  pendingTailWrites.clear();
  pendingViews.clear();
  oversized.clear();
  listCached = false;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (tailFlushTimer !== null) {
    clearTimeout(tailFlushTimer);
    tailFlushTimer = null;
  }
  if (viewFlushTimer !== null) {
    clearTimeout(viewFlushTimer);
    viewFlushTimer = null;
  }
  cacheEpoch += 1;
  cancelScheduledList();
  lastWriteAt = 0;
  lastListWriteAt = 0;
  // Old-epoch writes skip themselves; the clear runs after the chain so no
  // write from the previous token can land after it.
  const clear = () => dispatch({ op: 'clearScope', prefix: `${DB_PREFIX}.` }).then(() => undefined);
  listWriteChain = listWriteChain.then(clear, clear);
  await listWriteChain;
}

// The database name is derived from the key, so a new key already starts from
// an empty scope; this reclaims the disk the old one would otherwise keep
// forever (a re-paired phone leaves one behind on every pairing).
onTokenChange(() => {
  void clearSessionCache();
});
