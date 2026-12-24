import { Worker } from 'node:worker_threads';
import { recordReadModelWrite } from './persist.js';
import type {
  StoreCheckpointResult,
  StoreLoadBatch,
  StoreLoadResult,
  StoreStats,
  StoreVacuumResult,
  StoreWriteBatch,
  StoreWriteResult,
  StoredTailRecord,
  TailMetaData,
} from './store.js';

/**
 * Main-thread client for the read-model store worker.
 *
 * Boot is streaming: the worker sends one bounded batch at a time and waits
 * for an ack, so a large store/import never crosses the thread boundary in
 * one giant message and the main thread stays responsive while it applies
 * chunks. Incremental writes send only dirty sessions/ignored rows/paths.
 * The worker can be canceled mid-load and is the sole database writer.
 */

export interface StoreLoadStartInfo {
  source: StoreLoadResult['source'];
  version: number | null;
  builtAt: string | null;
  backupFiles: string[];
  legacyInvalid: boolean;
  replaced: boolean;
}

export interface StoreLoadHandlers {
  onStart?(info: StoreLoadStartInfo): void;
  onBatch(batch: StoreLoadBatch): Promise<void> | void;
  isCanceled?(): boolean;
  batchSize?: number;
}

export interface StoreLoadSummary extends Omit<StoreLoadResult, 'source'> {
  source: StoreLoadResult['source'];
  legacyInvalid?: boolean;
  replaced?: boolean;
  importedVersion: number | null;
  canceled?: boolean;
}

export type StoreLoadOutcome = { canceled: true } | { canceled: false; result: StoreLoadSummary };

export type { StoredTailRecord, TailMetaData } from './store.js';

/**
 * Rebuild a worker error while keeping SQLite's structured failure fields:
 * `node:sqlite` reports `code='ERR_SQLITE_ERROR'` and a numeric `errcode`
 * (primary or extended), which the message alone does not identify reliably.
 */
export function storeWorkerError(
  message: { message?: unknown; code?: unknown; errcode?: unknown },
  fallback: string,
): Error {
  const error = new Error(typeof message.message === 'string' ? message.message : fallback) as Error & {
    code?: string | number;
    errcode?: number | string;
  };
  if (typeof message.code === 'string' || typeof message.code === 'number') error.code = message.code;
  if (typeof message.errcode === 'number' || typeof message.errcode === 'string') error.errcode = message.errcode;
  return error;
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

type ActiveLoad = {
  seq: number;
  handlers: StoreLoadHandlers;
  canceled: boolean;
  chain: Promise<void>;
  failed: Error | null;
  resolve: (outcome: StoreLoadOutcome) => void;
  reject: (error: Error) => void;
};

export interface StoreClientOptions {
  dbFile: string;
  legacyFile: string;
}

export class ReadModelStoreClient {
  readonly dbFile: string;
  readonly legacyFile: string;
  private worker: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, PendingRequest>();
  private activeLoad: ActiveLoad | null = null;
  private latestStats: StoreStats | null = null;
  private closing = false;
  /** True only after an explicit load opened the store inside the worker. */
  private opened = false;

  constructor(options: StoreClientOptions) {
    this.dbFile = options.dbFile;
    this.legacyFile = options.legacyFile;
  }

  statsSnapshot(): StoreStats | null {
    return this.latestStats;
  }

  isAvailable(): boolean {
    return this.worker !== null && this.opened && !this.closing;
  }

  /** Test hook: terminate the worker abruptly to exercise crash recovery. */
  terminateWorkerForTests(): Promise<number> {
    const worker = this.worker;
    if (!worker) return Promise.resolve(0);
    return worker.terminate();
  }

  private spawn(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./store-worker.mjs', import.meta.url), {
      name: 'hermit-read-model-store',
    });
    worker.unref();
    worker.on('message', (message: unknown) => this.onMessage(message));
    worker.on('error', (error: Error) => {
      if (this.worker === worker) this.failWorker(error);
    });
    worker.on('exit', (code: number) => {
      if (this.worker !== worker) return;
      this.failWorker(new Error(`read-model store worker exited (${code})`));
    });
    this.worker = worker;
    return worker;
  }

  private failWorker(error: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) entry.reject(error);
    const load = this.activeLoad;
    if (load) {
      this.activeLoad = null;
      load.reject(error);
    }
    this.worker = null;
    this.opened = false;
  }

  private request<T>(message: Record<string, unknown>): Promise<T> {
    // Only an explicit load() may create a worker: silently respawning here
    // after a crash would produce an unopened store and a false "available".
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('read-model store worker is not running'));
    const seq = this.seq;
    this.seq += 1;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(seq, { resolve: resolve as (value: unknown) => void, reject });
      try {
        worker.postMessage({ ...message, seq });
      } catch (error) {
        this.pending.delete(seq);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private post(message: unknown): void {
    try {
      this.worker?.postMessage(message);
    } catch {
      /* worker exited; pending requests reject via exit */
    }
  }

  load(handlers: StoreLoadHandlers): Promise<StoreLoadOutcome> {
    return new Promise<StoreLoadOutcome>((resolve, reject) => {
      if (this.activeLoad) {
        reject(new Error('a read-model store load is already running'));
        return;
      }
      let worker: Worker;
      try {
        worker = this.spawn();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const seq = this.seq;
      this.seq += 1;
      const active: ActiveLoad = {
        seq,
        handlers,
        canceled: false,
        chain: Promise.resolve(),
        failed: null,
        resolve,
        reject,
      };
      this.activeLoad = active;
      this.opened = false;
      try {
        worker.postMessage({
          type: 'load',
          seq,
          dbFile: this.dbFile,
          legacyFile: this.legacyFile,
          batchSize: handlers.batchSize,
        });
      } catch (error) {
        this.activeLoad = null;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    }).then((outcome) => {
      if (!outcome.canceled) recordReadModelWrite(outcome.result.writes, outcome.result.writeBytes);
      return outcome;
    });
  }

  cancelLoad(): void {
    const load = this.activeLoad;
    if (!load || load.canceled) return;
    load.canceled = true;
    this.post({ type: 'cancel-load', seq: load.seq });
  }

  async writeBatch(batch: StoreWriteBatch): Promise<StoreWriteResult & { stats: StoreStats }> {
    const result = await this.request<StoreWriteResult & { stats: StoreStats }>({
      type: 'write-batch',
      batch,
    });
    this.latestStats = result.stats;
    recordReadModelWrite(result.writes, result.bytes);
    return result;
  }

  async checkpoint(
    mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'TRUNCATE',
  ): Promise<StoreCheckpointResult & { stats: StoreStats }> {
    const result = await this.request<StoreCheckpointResult & { stats: StoreStats }>({ type: 'checkpoint', mode });
    this.latestStats = result.stats;
    return result;
  }

  async vacuum(steps = 8): Promise<StoreVacuumResult & { stats: StoreStats }> {
    const result = await this.request<StoreVacuumResult & { stats: StoreStats }>({ type: 'vacuum', steps });
    this.latestStats = result.stats;
    return result;
  }

  async stats(): Promise<StoreStats> {
    const stats = await this.request<StoreStats>({ type: 'stats' });
    this.latestStats = stats;
    return stats;
  }

  async readTail(sessionId: string): Promise<StoredTailRecord | null> {
    return this.request<StoredTailRecord | null>({ type: 'read-tail', sessionId });
  }

  async readTailMeta(sessionId: string, metaVersion: string): Promise<TailMetaData | null> {
    return this.request<TailMetaData | null>({ type: 'read-tail-meta', sessionId, metaVersion });
  }

  async close(): Promise<void> {
    const worker = this.worker;
    if (!worker) {
      this.closing = false;
      this.failWorker(new Error('read-model store client closed'));
      return;
    }
    if (this.activeLoad) this.cancelLoad();
    this.closing = true;
    worker.ref();
    const exitPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        void worker.terminate().finally(resolve);
      }, 2_000);
      timer.unref?.();
      worker.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      await this.request<{ closed: boolean }>({ type: 'close' });
    } catch {
      /* close is best-effort; terminate below if the worker is stuck */
    }
    await exitPromise;
    this.worker = null;
    this.closing = false;
    this.failWorker(new Error('read-model store client closed'));
  }

  /** Synchronous best-effort teardown for test resets. */
  dispose(): void {
    const worker = this.worker;
    this.worker = null;
    this.closing = false;
    this.opened = false;
    const error = new Error('read-model store client disposed');
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    if (this.activeLoad) {
      const load = this.activeLoad;
      this.activeLoad = null;
      load.reject(error);
    }
    if (worker) void worker.terminate();
  }

  private onMessage(raw: unknown): void {
    const message = raw as {
      type?: string;
      seq?: number;
      ok?: boolean;
      value?: unknown;
      message?: string;
      stats?: StoreStats;
      canceled?: boolean;
      result?: StoreLoadSummary;
      batch?: StoreLoadBatch;
      source?: StoreLoadStartInfo['source'];
      version?: number | null;
      builtAt?: string | null;
      backupFiles?: string[];
      legacyInvalid?: boolean;
      replaced?: boolean;
    };
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'store-stats') {
      if (message.stats) this.latestStats = message.stats;
      return;
    }
    if (message.type === 'result') {
      const seq = message.seq;
      if (typeof seq !== 'number') return;
      const entry = this.pending.get(seq);
      if (!entry) return;
      this.pending.delete(seq);
      if (message.ok) entry.resolve(message.value);
      else entry.reject(storeWorkerError(message, 'read-model store request failed'));
      return;
    }
    if (message.type === 'error') {
      const seq = message.seq;
      if (typeof seq !== 'number') return;
      const entry = this.pending.get(seq);
      if (entry) {
        this.pending.delete(seq);
        entry.reject(storeWorkerError(message, 'read-model store request failed'));
        return;
      }
      const load = this.activeLoad;
      if (load && load.seq === seq) {
        this.activeLoad = null;
        load.reject(storeWorkerError(message, 'read-model store load failed'));
      }
      return;
    }
    const load = this.activeLoad;
    if (!load || message.seq !== load.seq) return;
    if (message.type === 'load-start') {
      this.latestStats = null;
      load.handlers.onStart?.({
        source: message.source ?? 'fresh',
        version: message.version ?? null,
        builtAt: message.builtAt ?? null,
        backupFiles: message.backupFiles ?? [],
        legacyInvalid: message.legacyInvalid === true,
        replaced: message.replaced === true,
      });
      return;
    }
    if (message.type === 'load-batch') {
      const batch = message.batch;
      if (!batch) return;
      load.chain = load.chain.then(async () => {
        if (load.canceled) return;
        try {
          await load.handlers.onBatch(batch);
        } catch (error) {
          load.failed = error instanceof Error ? error : new Error(String(error));
          load.canceled = true;
          this.post({ type: 'cancel-load', seq: load.seq });
          return;
        }
        if (!load.canceled) this.post({ type: 'load-ack', seq: load.seq });
      });
      return;
    }
    if (message.type === 'load-done') {
      const result = message.result;
      const canceled = message.canceled === true || load.canceled;
      load.chain.finally(() => {
        if (this.activeLoad !== load) return;
        this.activeLoad = null;
        if (message.stats) this.latestStats = message.stats;
        if (result?.stats) this.latestStats = result.stats;
        if (load.failed) {
          load.reject(load.failed);
          return;
        }
        if (canceled || !result) {
          load.resolve({ canceled: true });
          return;
        }
        this.opened = true;
        load.resolve({ canceled: false, result });
      });
    }
  }
}
