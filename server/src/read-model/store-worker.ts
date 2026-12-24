import { existsSync, statSync, unlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parentPort } from 'node:worker_threads';
import { parsePersistedText } from './persist.js';
import {
  ReadModelSqliteStore,
  STORE_CHECKPOINT_IDLE_MS,
  StoreLoadCanceledError,
  projectionFileMtimeMs,
  quarantineLegacyFile,
  storeFileSizes,
  type StoreCheckpointResult,
  type StoreLoadBatch,
  type StoreLoadResult,
  type StoreStats,
  type StoreVacuumResult,
  type StoreWriteBatch,
} from './store.js';

/**
 * The single writer of the read-model SQLite store.
 *
 * All disk reads/writes of the store happen here: boot loads or imports in
 * bounded batches and waits for an ack from the main thread (backpressure),
 * incremental writes arrive as dirty-session batches, and idle time truncates
 * the WAL / drains the freelist. The main thread only applies parsed batches
 * to the projection and never opens the database itself.
 */

if (!parentPort) throw new Error('read-model store worker requires a parent port');
const port = parentPort;

type WorkerRequest =
  | { type: 'load'; seq: number; dbFile: string; legacyFile: string; batchSize?: number }
  | { type: 'write-batch'; seq: number; batch: StoreWriteBatch }
  | { type: 'checkpoint'; seq: number; mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' }
  | { type: 'vacuum'; seq: number; steps?: number }
  | { type: 'stats'; seq: number }
  | { type: 'read-tail'; seq: number; sessionId: string }
  | { type: 'read-tail-meta'; seq: number; sessionId: string; metaVersion: string }
  | { type: 'close'; seq: number };

type ControlMessage = { type: 'load-ack'; seq: number } | { type: 'cancel-load'; seq?: number };

let store: ReadModelSqliteStore | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let idleBusy = false;
let lastActivity = Date.now();
let activeLoadSeq: number | null = null;
let loadCanceled = false;
let pendingAck: (() => void) | null = null;
const IDLE_MS = Math.max(
  50,
  Number(process.env.HERMIT_READ_MODEL_CHECKPOINT_IDLE_MS ?? STORE_CHECKPOINT_IDLE_MS) || STORE_CHECKPOINT_IDLE_MS,
);

function post(message: unknown): void {
  port.postMessage(message);
}

function replyOk(seq: number, value: unknown): void {
  post({ type: 'result', seq, ok: true, value });
}

function errorField(error: unknown, key: 'code' | 'errcode'): string | number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

function replyError(seq: number, error: unknown): void {
  const code = errorField(error, 'code');
  const errcode = errorField(error, 'errcode');
  post({
    type: 'error',
    seq,
    message: error instanceof Error ? error.message : String(error),
    ...(code !== undefined ? { code } : {}),
    ...(errcode !== undefined ? { errcode } : {}),
  });
}

function stopIdleMaintenance(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

function scheduleIdleMaintenance(delay: number): void {
  stopIdleMaintenance();
  if (!store) return;
  const timer = setTimeout(runIdleMaintenance, Math.max(1, delay));
  timer.unref?.();
  idleTimer = timer;
}

/** Activity resets the idle deadline; with no activity no timer runs. */
function touchActivity(): void {
  lastActivity = Date.now();
  scheduleIdleMaintenance(IDLE_MS);
}

function runIdleMaintenance(): void {
  idleTimer = null;
  if (!store || activeLoadSeq !== null || idleBusy) return;
  const remaining = IDLE_MS - (Date.now() - lastActivity);
  if (remaining > 0) {
    scheduleIdleMaintenance(remaining);
    return;
  }
  idleBusy = true;
  let changed = false;
  try {
    const sizes = storeFileSizes(store.dbPath);
    if (sizes.walBytes > 0) {
      store.checkpoint('TRUNCATE');
      changed = true;
    }
    if (store.stats().freelistCount > 0) {
      store.drainFreelist();
      changed = true;
    }
    if (changed) post({ type: 'store-stats', stats: store.stats() });
  } catch {
    /* maintenance is best-effort; the next batch retries its own bounds */
  } finally {
    idleBusy = false;
  }
  // Only changed state needs another pass; otherwise the next write touches
  // activity and arms a fresh idle deadline.
  if (changed) touchActivity();
}

function onControl(message: ControlMessage): void {
  if (message.type === 'load-ack') {
    if (pendingAck && message.seq === activeLoadSeq) {
      const resolve = pendingAck;
      pendingAck = null;
      resolve();
    }
    return;
  }
  if (message.type === 'cancel-load') {
    if (activeLoadSeq !== null && (message.seq === undefined || message.seq === activeLoadSeq)) {
      loadCanceled = true;
      if (pendingAck) {
        const resolve = pendingAck;
        pendingAck = null;
        resolve();
      }
    }
  }
}

function requireStore(): ReadModelSqliteStore {
  if (!store) throw new Error('read-model store is not open');
  return store;
}

function emptyDone(
  seq: number,
  source: StoreLoadResult['source'],
  version: number | null,
  builtAt: string | null,
  meta: {
    backupFiles: string[];
    legacyInvalid?: boolean;
    replaced?: boolean;
  },
): void {
  const current = requireStore();
  const stats = current.stats();
  const result: StoreLoadResult & { legacyInvalid?: boolean; replaced?: boolean; importedVersion?: number | null } = {
    version,
    builtAt,
    discoveredPaths: [],
    ignored: [],
    source,
    droppedSessions: 0,
    droppedUnits: 0,
    writes: stats.writes,
    writeBytes: stats.writeBytes,
    backupFiles: meta.backupFiles,
    ...(meta.legacyInvalid !== undefined ? { legacyInvalid: meta.legacyInvalid } : {}),
    ...(meta.replaced !== undefined ? { replaced: meta.replaced } : {}),
    importedVersion: null,
    stats,
  };
  post({ type: 'load-done', seq, canceled: false, result });
}

async function handleLoad(request: Extract<WorkerRequest, { type: 'load' }>): Promise<void> {
  const { seq, dbFile, legacyFile } = request;
  const batchSize = Math.max(1, Math.floor(request.batchSize ?? 64));
  if (store) {
    store.close();
    store = null;
  }
  const current = new ReadModelSqliteStore(dbFile);
  const opened = current.open();
  store = current;
  activeLoadSeq = seq;
  loadCanceled = false;
  lastActivity = Date.now();
  scheduleIdleMaintenance(IDLE_MS);

  const isCanceled = () => loadCanceled;
  const ackBatch = async (batch: StoreLoadBatch): Promise<void> => {
    if (loadCanceled) throw new StoreLoadCanceledError();
    await new Promise<void>((resolve) => {
      pendingAck = resolve;
      post({ type: 'load-batch', seq, batch });
    });
  };

  try {
    const backupFiles = [...opened.backupFiles];
    let replaceExisting = false;
    let legacyExists = existsSync(legacyFile);
    if (opened.hasProjection && legacyExists) {
      // A successful import removes the JSON. If it is still here and newer
      // than the store, a fallback (JSON mode) wrote it after the store was
      // last touched: re-import it. If it is older it is a crash leftover of
      // an already committed import and is safe to remove.
      let legacyMtime = 0;
      try {
        legacyMtime = statSync(legacyFile).mtimeMs;
      } catch {
        legacyExists = false;
      }
      if (legacyExists) {
        // Meta updated_at is the authoritative last commit time; opening a WAL
        // database can touch sidecar files, so file mtimes alone are unreliable.
        const committedAt = current.projectionMeta().updatedAt;
        const lastStoreWrite = committedAt > 0 ? committedAt : projectionFileMtimeMs(dbFile);
        if (legacyMtime >= lastStoreWrite) {
          replaceExisting = true;
        } else {
          try {
            unlinkSync(legacyFile);
          } catch {
            /* retried next boot */
          }
          legacyExists = false;
        }
      }
    }

    if (legacyExists && (!opened.hasProjection || replaceExisting)) {
      let text: string | null = null;
      try {
        text = await readFile(legacyFile, 'utf8');
      } catch {
        text = null;
      }
      const parsed = text !== null ? parsePersistedText(text) : null;
      if (text === null || parsed === null) {
        // Unknown/corrupt legacy JSON: keep it as a backup, never silently
        // discard it, then load the existing store or start fresh.
        const backup = quarantineLegacyFile(legacyFile);
        if (backup) backupFiles.push(backup);
        if (opened.hasProjection) {
          const meta = current.projectionMeta();
          post({
            type: 'load-start',
            seq,
            source: 'sqlite',
            version: meta.version,
            builtAt: meta.builtAt,
            backupFiles,
            legacyInvalid: true,
            replaced: false,
          });
          const loaded = await current.loadFromStore(ackBatch, { batchSize, isCanceled });
          post({
            type: 'load-done',
            seq,
            canceled: false,
            result: {
              ...loaded,
              source: 'sqlite',
              backupFiles,
              legacyInvalid: true,
              replaced: false,
              importedVersion: null,
            },
          });
          return;
        }
        const source = opened.status === 'rebuilt' ? 'rebuilt' : 'fresh';
        post({
          type: 'load-start',
          seq,
          source,
          version: null,
          builtAt: null,
          backupFiles,
          legacyInvalid: true,
          replaced: false,
        });
        const stats = current.stats();
        post({
          type: 'load-done',
          seq,
          canceled: false,
          result: {
            version: null,
            builtAt: null,
            discoveredPaths: [],
            ignored: [],
            source,
            droppedSessions: 0,
            droppedUnits: 0,
            writes: stats.writes,
            writeBytes: stats.writeBytes,
            backupFiles,
            legacyInvalid: true,
            replaced: false,
            importedVersion: null,
            stats,
          },
        });
        return;
      }

      const builtAt = parsed.builtAt;
      post({
        type: 'load-start',
        seq,
        source: 'imported',
        version: parsed.version,
        builtAt,
        backupFiles,
        legacyInvalid: false,
        replaced: replaceExisting,
      });
      const imported = await current.importLegacyJson(text, ackBatch, {
        batchSize,
        isCanceled,
        replaceExisting,
        parsed,
      });
      if (imported.canceled) {
        post({ type: 'load-done', seq, canceled: true, stats: current.stats() });
        return;
      }
      if (imported.invalid) {
        // parsePersistedText already validates version/shape; defensive path.
        const backup = quarantineLegacyFile(legacyFile);
        if (backup) backupFiles.push(backup);
        const source = opened.status === 'rebuilt' ? 'rebuilt' : 'fresh';
        post({
          type: 'load-start',
          seq,
          source,
          version: null,
          builtAt: null,
          backupFiles,
          legacyInvalid: true,
          replaced: false,
        });
        emptyDone(seq, source, null, null, { backupFiles, legacyInvalid: true, replaced: false });
        return;
      }
      try {
        unlinkSync(legacyFile);
      } catch {
        /* the next boot sees it older than the store and removes it */
      }
      post({
        type: 'load-done',
        seq,
        canceled: false,
        result: {
          ...imported.result,
          source: 'imported',
          backupFiles,
          legacyInvalid: false,
          replaced: replaceExisting,
          importedVersion: imported.result.importedVersion,
        },
      });
      return;
    }

    const meta = current.projectionMeta();
    const source: StoreLoadResult['source'] = opened.hasProjection
      ? 'sqlite'
      : opened.status === 'rebuilt'
        ? 'rebuilt'
        : 'fresh';
    const version = opened.hasProjection ? meta.version : null;
    post({
      type: 'load-start',
      seq,
      source,
      version,
      builtAt: meta.builtAt,
      backupFiles,
      legacyInvalid: false,
      replaced: false,
    });
    if (opened.hasProjection) {
      const loaded = await current.loadFromStore(ackBatch, { batchSize, isCanceled });
      post({
        type: 'load-done',
        seq,
        canceled: false,
        result: {
          ...loaded,
          source: 'sqlite',
          backupFiles,
          legacyInvalid: false,
          replaced: false,
          importedVersion: null,
        },
      });
      return;
    }
    emptyDone(seq, source, null, null, { backupFiles, legacyInvalid: false, replaced: false });
  } catch (error) {
    if (error instanceof StoreLoadCanceledError) {
      post({ type: 'load-done', seq, canceled: true, stats: current.stats() });
      return;
    }
    throw error;
  } finally {
    pendingAck = null;
    activeLoadSeq = null;
    loadCanceled = false;
    touchActivity();
  }
}

async function handleRequest(request: WorkerRequest): Promise<void> {
  switch (request.type) {
    case 'load': {
      await handleLoad(request);
      return;
    }
    case 'write-batch': {
      const current = requireStore();
      const result = current.applyBatch(request.batch);
      touchActivity();
      replyOk(request.seq, { ...result, stats: current.stats() });
      return;
    }
    case 'checkpoint': {
      const current = requireStore();
      const result: StoreCheckpointResult = current.checkpoint(request.mode ?? 'TRUNCATE');
      touchActivity();
      replyOk(request.seq, { ...result, stats: current.stats() });
      return;
    }
    case 'vacuum': {
      const current = requireStore();
      const result: StoreVacuumResult = current.drainFreelist(request.steps ?? 8);
      touchActivity();
      replyOk(request.seq, { ...result, stats: current.stats() });
      return;
    }
    case 'stats': {
      const current = requireStore();
      const stats: StoreStats = current.stats();
      replyOk(request.seq, stats);
      return;
    }
    case 'read-tail': {
      const current = requireStore();
      replyOk(request.seq, current.readTailRecord(request.sessionId));
      return;
    }
    case 'read-tail-meta': {
      const current = requireStore();
      replyOk(request.seq, current.readTailMeta(request.sessionId, request.metaVersion));
      return;
    }
    case 'close': {
      stopIdleMaintenance();
      store?.close();
      store = null;
      replyOk(request.seq, { closed: true });
      port.close();
      return;
    }
    default: {
      const unknown = request as { seq?: number };
      if (typeof unknown.seq === 'number') replyError(unknown.seq, new Error('unknown store worker request'));
    }
  }
}

let chain: Promise<void> = Promise.resolve();

port.on('message', (message: WorkerRequest | ControlMessage) => {
  if (message.type === 'load-ack' || message.type === 'cancel-load') {
    onControl(message);
    return;
  }
  const request = message;
  chain = chain.then(async () => {
    try {
      await handleRequest(request);
    } catch (error) {
      replyError(request.seq, error);
    }
  });
});
