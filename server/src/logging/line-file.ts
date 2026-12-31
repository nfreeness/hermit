import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AsyncLineFileOptions {
  file: string;
  /** Rotate once the active file would exceed this size. */
  maxBytes: number;
  /** Rotated generations kept next to the active file (`.1` newest); `0` drops the active file. */
  keep: number;
  /** Rotated generations older than this are removed; `0` disables pruning. */
  maxAgeDays?: number;
  mode: number;
  /** Clock injection for tests. */
  now?: () => number;
  /** Called at most once when a write fails; a failure never throws to the writer. */
  onError?: (error: unknown) => void;
  /** Bounded in-memory queue: oldest queued lines are dropped first. */
  maxQueueLines?: number;
  maxQueueBytes?: number;
  /**
   * When the active file cannot be renamed aside on rotation, drop the line
   * instead of appending to a full file (keeps the file bounded).
   */
  dropOnRotateFailure?: boolean;
}

const DEFAULT_MAX_QUEUE_LINES = 4096;
const DEFAULT_MAX_QUEUE_BYTES = 4 * 1024 * 1024;

/**
 * Ordered, bounded asynchronous line writer with rotation.
 *
 * Callers only enqueue; one drain loop owns the file so lines reach disk in
 * call order and rotation never interleaves with an append. Diagnostics only:
 * a failed write reports once through `onError` and is otherwise dropped.
 */
export class AsyncLineFile {
  private queue: string[] = [];
  private queueBytes = 0;
  private draining: Promise<void> | null = null;
  private dirReady = false;
  private pruned = false;
  private warned = false;
  private size: number | null = null;
  private readonly now: () => number;
  private readonly maxQueueLines: number;
  private readonly maxQueueBytes: number;
  private readonly options: AsyncLineFileOptions;

  constructor(options: AsyncLineFileOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.maxQueueLines = options.maxQueueLines ?? DEFAULT_MAX_QUEUE_LINES;
    this.maxQueueBytes = options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
  }

  /** Queue one line; the trailing newline is added here. */
  write(line: string): void {
    const payload = `${line}\n`;
    const bytes = Buffer.byteLength(payload);
    if (bytes > this.maxQueueBytes) return;
    while (
      this.queue.length > 0 &&
      (this.queue.length >= this.maxQueueLines || this.queueBytes + bytes > this.maxQueueBytes)
    ) {
      const dropped = this.queue.shift();
      if (dropped === undefined) break;
      this.queueBytes -= Buffer.byteLength(dropped);
    }
    if (this.queueBytes + bytes > this.maxQueueBytes) return;
    this.queue.push(payload);
    this.queueBytes += bytes;
    if (!this.draining) this.draining = this.drain();
  }

  /** Resolve once everything enqueued so far has been handed to the filesystem. */
  async flush(): Promise<void> {
    while (this.draining) await this.draining;
  }

  private async drain(): Promise<void> {
    try {
      // Resync the active file size once per burst so an external rewrite
      // (tests, log tools) is seen by the next rotation decision.
      this.size = null;
      while (this.queue.length > 0) {
        const batch = this.queue;
        this.queue = [];
        this.queueBytes = 0;
        for (const payload of batch) {
          try {
            await this.appendOne(payload);
          } catch (error) {
            this.size = null;
            this.warnOnce(error);
          }
        }
      }
    } finally {
      this.draining = null;
    }
  }

  private async appendOne(payload: string): Promise<void> {
    if (!this.dirReady) {
      await mkdir(path.dirname(this.options.file), { recursive: true, mode: 0o700 });
      this.dirReady = true;
    }
    if (!this.pruned) {
      this.pruned = true;
      await this.pruneExpired();
    }
    const payloadBytes = Buffer.byteLength(payload);
    if (!(await this.rotateIfNeeded(payloadBytes))) return;
    await appendFile(this.options.file, payload, { mode: this.options.mode });
    this.size = (this.size ?? 0) + payloadBytes;
  }

  private async currentSize(): Promise<number | null> {
    if (this.size !== null) return this.size;
    try {
      const info = await stat(this.options.file);
      this.size = info.size;
      return info.size;
    } catch {
      return null; // no file yet
    }
  }

  private async pruneExpired(): Promise<void> {
    const maxAgeDays = this.options.maxAgeDays ?? 0;
    if (!(maxAgeDays > 0) || this.options.keep <= 0) return;
    const cutoff = this.now() - maxAgeDays * DAY_MS;
    for (let generation = 1; generation <= this.options.keep; generation += 1) {
      const target = `${this.options.file}.${generation}`;
      try {
        if ((await stat(target)).mtimeMs < cutoff) await unlink(target);
      } catch {
        /* missing or unreadable generation */
      }
    }
  }

  /** Returns false when rotation failed and the line must be dropped. */
  private async rotateIfNeeded(incoming: number): Promise<boolean> {
    const size = await this.currentSize();
    if (size === null) return true;
    if (size + incoming <= this.options.maxBytes) return true;
    if (this.options.keep <= 0) {
      try {
        await unlink(this.options.file);
      } catch {
        /* the next append recreates it */
      }
      this.size = 0;
      return true;
    }
    try {
      await unlink(`${this.options.file}.${this.options.keep}`);
    } catch {
      /* oldest generation may not exist yet */
    }
    for (let generation = this.options.keep - 1; generation >= 1; generation -= 1) {
      try {
        await rename(`${this.options.file}.${generation}`, `${this.options.file}.${generation + 1}`);
      } catch {
        /* missing generation */
      }
    }
    try {
      await rename(this.options.file, `${this.options.file}.1`);
      this.size = 0;
    } catch {
      // Keep appending to the current file rather than lose the line; the
      // real size is re-read before the next rotation decision.
      this.size = null;
      return !this.options.dropOnRotateFailure;
    }
    await this.pruneExpired();
    return true;
  }

  private warnOnce(error: unknown): void {
    if (this.warned) return;
    this.warned = true;
    try {
      this.options.onError?.(error);
    } catch {
      /* the error sink itself may be gone */
    }
  }
}
