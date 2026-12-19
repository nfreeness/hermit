import type { Branch, Item, ProjectInfo, SessionDetail, SessionSummary, TurnInfo } from '@hermit/protocol';
import { weighValue } from '@hermit/protocol/weigh';

/**
 * The storage half of the session cache. It runs inside a worker (or on the
 * main thread when workers are unavailable), so it must not touch `window`,
 * `document` or React state.
 *
 * Two decisions shape this module:
 *
 * 1. Records hold structured-cloned objects, not JSON strings. The old design
 *    serialized a 40 MB transcript with `JSON.stringify` and parsed it back
 *    with `JSON.parse` on the main thread; IndexedDB already stores objects, so
 *    both costs were self-inflicted.
 * 2. `items` are chunked. A cold open only needs the newest screenful, and
 *    reading one 2 MB chunk is an order of magnitude cheaper than reading the
 *    whole conversation. `readTranscriptTail` serves that first paint;
 *    `readTranscript` assembles everything for the caller that needs it.
 */

// 5: transcripts cached before a delta re-sent rows rewritten in place (a
// finished call still marked running, its tool result missing) are repaired by
// dropping them once rather than carrying the wrong rows for a month.
// 6: rows cached before the parser kept the parallel tool calls that lost the
// branch chain are missing an async agent (and its capsule); drop them once so
// every transcript is rebuilt by the current parser.
const SCHEMA = 6;
const DB_VERSION = 6;
// The list cache changed from "live state stripped but full-body ETag kept"
// (which made a 304 paint without spinners) to "live state kept while the
// snapshot is fresh, then stripped together with the ETag". A dedicated
// version invalidates only list rows, not the transcript cache.
const LIST_VERSION = 1;
/** After this, a cached list is a cold-start hint, not a live status. */
const LIST_LIVE_TTL_MS = 60_000;
const STORE_TRANSCRIPTS = 'transcripts';
const STORE_CHUNKS = 'transcript-chunks';
const STORE_LISTS = 'lists';
const STORE_INDEX = 'transcript-index';

export const MAX_TRANSCRIPTS = 10;
const MAX_TOTAL_BYTES = 80 * 1024 * 1024;
export const MAX_TRANSCRIPT_BYTES = 40 * 1024 * 1024;
/** A month-old transcript is more likely to have been rewritten than to be useful. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Target size of one items chunk; also the first-paint read cost. */
const CHUNK_BYTES = 2 * 1024 * 1024;

export interface CachedList {
  projects: ProjectInfo[];
  sessions: SessionSummary[];
  etag: string | null;
}

export interface CachedTranscript {
  detail: SessionDetail;
  etag: string | null;
  savedAt: number;
  /** True when `detail.items` is only the newest chunk. */
  partial: boolean;
}

interface StoredMeta {
  id: string;
  schema: number;
  summary: SessionSummary;
  turns: TurnInfo[];
  etag: string | null;
  savedAt: number;
  bytes: number;
  chunks: number;
  /** Page cursor of the oldest row held; see `SessionDetail.before`. */
  before?: string | null;
  /** Older rows exist on the server beyond the cached window. */
  hasMoreBefore?: boolean;
  /** Sibling branches; not paged, so the whole list is cheap to keep. */
  branches?: Branch[];
  /** An earlier era was deleted by Claude Code; see `SessionDetail`. */
  historyTruncated?: boolean;
}

interface StoredChunk {
  sessionId: string;
  index: number;
  items: Item[];
}

interface StoredList {
  key: string;
  schema: number;
  listVersion: number;
  list: { projects: ProjectInfo[]; sessions: SessionSummary[] };
  etag: string | null;
  savedAt: number;
}

interface IndexRow {
  id: string;
  savedAt: number;
  bytes: number;
}

const connections = new Map<string, Promise<IDBDatabase | null>>();

function openDatabase(name: string): Promise<IDBDatabase | null> {
  const existing = connections.get(name);
  if (existing) return existing;
  const opened = new Promise<IDBDatabase | null>((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const request = indexedDB.open(name, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_TRANSCRIPTS)) {
          db.createObjectStore(STORE_TRANSCRIPTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
          db.createObjectStore(STORE_CHUNKS, { keyPath: ['sessionId', 'index'] });
        }
        if (!db.objectStoreNames.contains(STORE_LISTS)) {
          db.createObjectStore(STORE_LISTS, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_INDEX)) {
          db.createObjectStore(STORE_INDEX, { keyPath: 'id' });
        }
        // Older versions stored a different shape (JSON strings, then one
        // object per transcript). Nothing here can read them, so drop them
        // instead of carrying dead weight for a month.
        if (request.transaction) {
          for (const store of [STORE_TRANSCRIPTS, STORE_CHUNKS, STORE_LISTS, STORE_INDEX]) {
            if (db.objectStoreNames.contains(store)) {
              request.transaction.objectStore(store).clear();
            }
          }
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  connections.set(name, opened);
  return opened;
}

async function closeDatabase(name: string): Promise<void> {
  const opened = connections.get(name);
  connections.delete(name);
  if (!opened) return;
  try {
    (await opened)?.close();
  } catch {
    // Already closed or never opened.
  }
}

function readRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

function chunkRange(id: string): IDBKeyRange {
  return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
}

/**
 * Split items into chunks of roughly `CHUNK_BYTES`. The last chunk is what a
 * cold open reads, so it must be a meaningful screenful even for a session
 * whose newest turn is short: chunks are filled from the end backwards.
 */
function chunkItems(items: Item[]): Item[][] {
  if (items.length === 0) return [[]];
  const chunks: Item[][] = [];
  let current: Item[] = [];
  let bytes = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    current.push(item);
    bytes += weighValue(item);
    if (bytes >= CHUNK_BYTES) {
      current.reverse();
      chunks.unshift(current);
      current = [];
      bytes = 0;
    }
  }
  if (current.length > 0) {
    current.reverse();
    chunks.unshift(current);
  }
  return chunks;
}

/**
 * Drop the least recently used transcripts once the budget is exceeded.
 * Age is handled separately, in `readTranscript`, so a stale entry is never
 * served even if the budget is not full.
 */
async function evict(db: IDBDatabase): Promise<void> {
  const rows = (await readRequest(
    db.transaction(STORE_INDEX, 'readonly').objectStore(STORE_INDEX).getAll(),
  )) as IndexRow[];
  rows.sort((a, b) => b.savedAt - a.savedAt);
  const remove: string[] = [];
  let total = 0;
  rows.forEach((row, position) => {
    total += row.bytes;
    if (position >= MAX_TRANSCRIPTS || total > MAX_TOTAL_BYTES) remove.push(row.id);
  });
  if (remove.length === 0) return;
  const transaction = db.transaction([STORE_TRANSCRIPTS, STORE_CHUNKS, STORE_INDEX], 'readwrite');
  const transcripts = transaction.objectStore(STORE_TRANSCRIPTS);
  const chunks = transaction.objectStore(STORE_CHUNKS);
  const index = transaction.objectStore(STORE_INDEX);
  for (const id of remove) {
    transcripts.delete(id);
    chunks.delete(chunkRange(id));
    index.delete(id);
  }
  await transactionDone(transaction);
}

/**
 * Cache the transcript, not the process. `running` describes the run that was
 * alive when the snapshot was taken; replaying it on a cold start draws a
 * spinner for a turn that ended hours ago (and never stops while offline).
 */
function stripLiveState(summary: SessionSummary): SessionSummary {
  if (
    summary.running === undefined &&
    summary.held === undefined &&
    summary.runningSource === undefined &&
    summary.backgroundOwned === undefined &&
    summary.activity === undefined &&
    summary.turnEnded === undefined &&
    summary.waitingEpisode === undefined &&
    summary.waitingAcked === undefined &&
    summary.control === undefined
  ) {
    return summary;
  }
  const copy = { ...summary };
  delete copy.running;
  delete copy.held;
  delete copy.runningSource;
  delete copy.backgroundOwned;
  delete copy.activity;
  delete copy.turnEnded;
  delete copy.waitingEpisode;
  delete copy.waitingAcked;
  delete copy.control;
  return copy;
}

/**
 * The list cache keeps fresh live fields so a cold paint can show spinners,
 * but `control` is neither cacheable nor consistent with the response ETag
 * once removed: any row that carried it disables revalidation for the whole
 * cached body.
 */
function stripControl(summary: SessionSummary): { summary: SessionSummary; hadControl: boolean } {
  if (summary.control === undefined) return { summary, hadControl: false };
  const copy = { ...summary };
  delete copy.control;
  return { summary: copy, hadControl: true };
}

/**
 * What the entry actually retains. The source file's size is not it: a page
 * holds a slice of the transcript, and a 38 MB file whose tail is two turns
 * must not be charged 38 MB of an 80 MB budget.
 */
function weightOf(detail: SessionDetail): number {
  return weighValue(detail);
}

function assemble(meta: StoredMeta, items: Item[], partial: boolean): CachedTranscript {
  return {
    detail: {
      summary: stripLiveState(meta.summary),
      items,
      turns: meta.turns,
      // A partial paint holds only the newest chunk, so there is always more
      // before it. Its first row is a valid cursor even though the chunk does
      // not start on a page boundary: the server returns the page ending just
      // before that row, so scrolling up does not have to re-download the tail
      // first. `meta.before` stays the fallback for an empty chunk.
      hasMoreBefore: partial || meta.hasMoreBefore === true,
      before: partial
        ? (items[0]?.id ?? (typeof meta.before === 'string' ? meta.before : null))
        : typeof meta.before === 'string'
          ? meta.before
          : null,
      branches: Array.isArray(meta.branches) ? meta.branches : [],
      ...(meta.historyTruncated === true ? { historyTruncated: true } : {}),
    },
    etag: typeof meta.etag === 'string' ? meta.etag : null,
    savedAt: meta.savedAt,
    partial,
  };
}

/**
 * `transaction` lets the caller read meta and chunks in one snapshot; a second
 * transaction could see a rewrite land in between and assemble a transcript
 * from two different versions.
 */
async function readMeta(db: IDBDatabase, id: string, transaction?: IDBTransaction): Promise<StoredMeta | null> {
  const tx = transaction ?? db.transaction(STORE_TRANSCRIPTS, 'readonly');
  const meta = (await readRequest(tx.objectStore(STORE_TRANSCRIPTS).get(id))) as StoredMeta | undefined;
  if (!meta || meta.schema !== SCHEMA) return null;
  if (!meta.summary || meta.summary.id !== id || !Array.isArray(meta.turns)) return null;
  if (Date.now() - meta.savedAt > MAX_AGE_MS) {
    // A caller holding its own transaction cannot open another one yet.
    if (!transaction) void deleteTranscriptById(db, id);
    return null;
  }
  return meta;
}

async function deleteTranscriptById(db: IDBDatabase, id: string): Promise<void> {
  const transaction = db.transaction([STORE_TRANSCRIPTS, STORE_CHUNKS, STORE_INDEX], 'readwrite');
  transaction.objectStore(STORE_TRANSCRIPTS).delete(id);
  transaction.objectStore(STORE_CHUNKS).delete(chunkRange(id));
  transaction.objectStore(STORE_INDEX).delete(id);
  await transactionDone(transaction);
}

export async function readList(name: string): Promise<CachedList | null> {
  try {
    const db = await openDatabase(name);
    if (!db) return null;
    const row = (await readRequest(db.transaction(STORE_LISTS, 'readonly').objectStore(STORE_LISTS).get('default'))) as
      | StoredList
      | undefined;
    if (!row || row.schema !== SCHEMA || row.listVersion !== LIST_VERSION) return null;
    if (Date.now() - row.savedAt > MAX_AGE_MS) return null;
    if (!Array.isArray(row.list?.projects) || !Array.isArray(row.list?.sessions)) return null;
    // A live snapshot is safe to paint only while the full-body ETag that
    // produced it can still be revalidated against the same body. Once it is
    // old, strip the live fields *and* the ETag: a 304 would otherwise keep a
    // spinner that describes a turn from minutes ago. Control is always
    // stripped, and rows written by an older build that still carry it must
    // not authorize a conditional GET.
    const fresh = Date.now() - row.savedAt <= LIST_LIVE_TTL_MS;
    let hadControl = false;
    const sessions = row.list.sessions.map((summary) => {
      const stripped = stripControl(summary);
      if (stripped.hadControl) hadControl = true;
      return fresh ? stripped.summary : stripLiveState(stripped.summary);
    });
    return {
      projects: row.list.projects,
      sessions,
      etag: fresh && !hadControl && typeof row.etag === 'string' ? row.etag : null,
    };
  } catch {
    return null;
  }
}

export async function writeList(name: string, value: CachedList): Promise<boolean> {
  try {
    const db = await openDatabase(name);
    if (!db) return false;
    let hadControl = false;
    const sessions = value.sessions.map((summary) => {
      const stripped = stripControl(summary);
      if (stripped.hadControl) hadControl = true;
      return stripped.summary;
    });
    const transaction = db.transaction(STORE_LISTS, 'readwrite');
    transaction.objectStore(STORE_LISTS).put({
      key: 'default',
      schema: SCHEMA,
      listVersion: LIST_VERSION,
      // Keep live fields together with the ETag: the ETag describes this
      // exact body, so a 304 means they are still current. `readList` ages
      // them out after LIST_LIVE_TTL_MS. A body that had control stripped no
      // longer matches its ETag, so it must be fetched unconditionally.
      list: { projects: value.projects, sessions },
      etag: hadControl ? null : value.etag,
      savedAt: Date.now(),
    } satisfies StoredList);
    await transactionDone(transaction);
    return true;
  } catch {
    // A cache write must never surface as an error to the reader.
    return false;
  }
}

/** The newest chunk only: what a cold open paints before anything else. */
export async function readTranscriptTail(name: string, id: string): Promise<CachedTranscript | null> {
  try {
    const db = await openDatabase(name);
    if (!db) return null;
    // Meta and the tail chunk from one snapshot: a rewrite in between would
    // pair a chunk count with chunks that are no longer the ones it described.
    const transaction = db.transaction([STORE_TRANSCRIPTS, STORE_CHUNKS], 'readonly');
    const meta = await readMeta(db, id, transaction);
    if (!meta) return null;
    if (meta.chunks <= 0) return assemble(meta, [], false);
    const chunk = (await readRequest(transaction.objectStore(STORE_CHUNKS).get([id, meta.chunks - 1]))) as
      | StoredChunk
      | undefined;
    if (!chunk || !Array.isArray(chunk.items)) return null;
    return assemble(meta, chunk.items, meta.chunks > 1);
  } catch {
    return null;
  }
}

/** The whole transcript, chunks assembled in order. */
export async function readTranscript(name: string, id: string): Promise<CachedTranscript | null> {
  try {
    const db = await openDatabase(name);
    if (!db) return null;
    const transaction = db.transaction([STORE_TRANSCRIPTS, STORE_CHUNKS], 'readonly');
    const meta = await readMeta(db, id, transaction);
    if (!meta) return null;
    const chunks = (await readRequest(transaction.objectStore(STORE_CHUNKS).getAll(chunkRange(id)))) as StoredChunk[];
    chunks.sort((a, b) => a.index - b.index);
    const items: Item[] = [];
    for (const chunk of chunks) {
      if (Array.isArray(chunk.items)) items.push(...chunk.items);
    }
    return assemble(meta, items, false);
  } catch {
    return null;
  }
}

/** Returns whether the record actually landed, so callers do not mark a failed write. */
export async function writeTranscript(
  name: string,
  id: string,
  detail: SessionDetail,
  etag: string | null,
): Promise<boolean> {
  try {
    const bytes = weightOf(detail);
    if (bytes > MAX_TRANSCRIPT_BYTES) return false;
    const db = await openDatabase(name);
    if (!db) return false;
    const chunks = chunkItems(detail.items);
    const savedAt = Date.now();
    const transaction = db.transaction([STORE_TRANSCRIPTS, STORE_CHUNKS, STORE_INDEX], 'readwrite');
    const transcripts = transaction.objectStore(STORE_TRANSCRIPTS);
    const chunkStore = transaction.objectStore(STORE_CHUNKS);
    // Old chunks may outnumber the new ones; drop them before writing.
    chunkStore.delete(chunkRange(id));
    transcripts.put({
      id,
      schema: SCHEMA,
      summary: stripLiveState(detail.summary),
      turns: detail.turns ?? [],
      etag,
      savedAt,
      bytes,
      chunks: chunks.length,
      before: typeof detail.before === 'string' ? detail.before : null,
      hasMoreBefore: detail.hasMoreBefore === true,
      branches: detail.branches ?? [],
      historyTruncated: detail.historyTruncated === true,
    } satisfies StoredMeta);
    chunks.forEach((items, index) => {
      chunkStore.put({ sessionId: id, index, items } satisfies StoredChunk);
    });
    transaction.objectStore(STORE_INDEX).put({ id, savedAt, bytes } satisfies IndexRow);
    await transactionDone(transaction);
    await evict(db);
    return true;
  } catch {
    // Quota or a blocked store: the network path still works.
    return false;
  }
}

export async function deleteTranscript(name: string, id: string): Promise<void> {
  try {
    const db = await openDatabase(name);
    if (!db) return;
    await deleteTranscriptById(db, id);
  } catch {
    // Ignore: a stale entry is harmless, the server remains authoritative.
  }
}

/**
 * Delete every database this build ever wrote. The name carries a token
 * fingerprint, so re-pairing leaves the previous scope behind; this is the only
 * place that reaches across scopes.
 */
export async function clearScope(prefix: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const names = new Set<string>();
  for (const name of connections.keys()) {
    if (name.startsWith(prefix)) names.add(name);
  }
  try {
    for (const info of await indexedDB.databases()) {
      if (info.name?.startsWith(prefix)) names.add(info.name);
    }
  } catch {
    // `databases()` is missing on older Safari; the known connections still go.
  }
  for (const name of names) await closeDatabase(name);
  for (const name of names) {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  }
}
