import type { FrameChunkMsg, ServerMsg } from '@hermit/protocol';
import { FRAME_CHUNK_ENVELOPE_BYTES, FRAME_CHUNK_MIN_BUDGET_BYTES, FRAME_CHUNK_TARGET_BYTES } from '@hermit/protocol';

/**
 * Per-connection outbound queue for the application `/ws` channel.
 *
 * Frames are sent one at a time and wait for the socket callback, so a slow
 * client accumulates bytes here instead of unboundedly inside `ws`. Above the
 * high-water mark consecutive deltas of the same block are concatenated in
 * order (a structural frame always breaks the run, so no semantic frame is
 * ever reordered or dropped). Crossing the hard byte or frame limit closes the
 * connection; whether the client may resume with `run_resync` is decided by
 * the hub from the negotiated capability, not here.
 *
 * A logical frame larger than the hard limit is instead split into bounded
 * `frame_chunk` wire frames for clients that negotiated `frame_chunks`. Large
 * frames do not count against the normal backlog byte/frame limit; a shared
 * per-connection `FragmentBufferBudget` bounds how many fragmented logical
 * frames and waiting bytes may exist at once across the queue and resync hold.
 */
export interface WsOutboundLimits {
  highWaterBytes: number;
  lowWaterBytes: number;
  hardLimitBytes: number;
  maxFrames: number;
}

export const DEFAULT_WS_OUTBOUND_LIMITS: WsOutboundLimits = {
  highWaterBytes: 1024 * 1024,
  lowWaterBytes: 256 * 1024,
  hardLimitBytes: 4 * 1024 * 1024,
  maxFrames: 4096,
};

/** At most this many fragmented logical frames per connection, including resync hold. */
export const MAX_BUFFERED_FRAGMENTED_FRAMES = 2;
/** Waiting (not yet started) fragmented payload bytes allowed beside an active one. */
export const MAX_WAITING_FRAGMENTED_BYTES = 64 * 1024 * 1024;

export interface WsOutboundSink {
  isOpen(): boolean;
  send(payload: string, callback: (error?: Error) => void): void;
  closeSlow(reason: 'bytes' | 'frames'): void;
}

export interface WsOutboundStats {
  queuedBytes: number;
  queuedFrames: number;
  maxQueuedBytes: number;
  maxQueuedFrames: number;
  coalescedFrames: number;
  highWaterBytes: number;
  lowWaterBytes: number;
  hardLimitBytes: number;
  maxFrames: number;
  closed: boolean;
}

export interface WsOutboundOptions {
  /** Whether the current connection negotiated `frame_chunks`. */
  canFragment?: () => boolean;
  /** Budget shared with the hub's resync pending buffer; one per connection. */
  budget?: FragmentBufferBudget;
}

export interface FragmentAdmission {
  readonly bytes: number;
  /** The logical frame starts sending now; its bytes stop counting as waiting. */
  markStarted(): void;
  /** The logical frame was fully sent or discarded; release its slot once. */
  release(): void;
}

/**
 * Per-connection budget for fragmented logical frames. One active frame is
 * allowed to be arbitrarily large; while any fragmented frame exists, every
 * other admitted frame shares the waiting byte cap. Releasing is idempotent.
 */
export class FragmentBufferBudget {
  private entries = 0;
  private waitingBytes = 0;

  constructor(
    private readonly maxEntries = MAX_BUFFERED_FRAGMENTED_FRAMES,
    private readonly maxWaitingBytes = MAX_WAITING_FRAGMENTED_BYTES,
  ) {}

  admit(bytes: number): FragmentAdmission | null {
    if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
    if (this.entries >= this.maxEntries) return null;
    if (this.entries >= 1 && this.waitingBytes + bytes > this.maxWaitingBytes) return null;
    this.entries += 1;
    this.waitingBytes += bytes;
    let started = false;
    let released = false;
    const budget = this;
    return {
      bytes,
      markStarted() {
        if (started || released) return;
        started = true;
        budget.waitingBytes = Math.max(0, budget.waitingBytes - bytes);
      },
      release() {
        if (released) return;
        released = true;
        if (!started) budget.waitingBytes = Math.max(0, budget.waitingBytes - bytes);
        budget.entries = Math.max(0, budget.entries - 1);
      },
    };
  }

  stats(): { entries: number; waitingBytes: number } {
    return { entries: this.entries, waitingBytes: this.waitingBytes };
  }
}

export function chunkBudgetFor(limits: Pick<WsOutboundLimits, 'hardLimitBytes'>): number | null {
  const budget = Math.min(FRAME_CHUNK_TARGET_BYTES, Math.floor(limits.hardLimitBytes / 4));
  return budget >= FRAME_CHUNK_MIN_BUDGET_BYTES ? budget : null;
}

export function frameChunkMaxChars(chunkBudgetBytes: number): number {
  return Math.max(1, Math.floor((chunkBudgetBytes - FRAME_CHUNK_ENVELOPE_BYTES) / 6));
}

export function isFragmentableFrame(
  limits: Pick<WsOutboundLimits, 'hardLimitBytes'>,
  payloadBytes: number,
  canFragment: boolean,
): boolean {
  return canFragment && payloadBytes > limits.hardLimitBytes && chunkBudgetFor(limits) !== null;
}

interface LargeFrameState {
  admission: FragmentAdmission;
  chunkBudgetBytes: number;
  maxChars: number;
  count: number;
  nextIndex: number;
  id: string;
}

interface QueueEntry {
  payload?: string;
  base?: ServerMsg;
  fragments?: string[];
  bytes: number;
  coalesceKey?: string;
  onSent?: () => void;
  large?: LargeFrameState;
}

function escapeJsonTextBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

function coalesceKeyOf(message: ServerMsg): string | undefined {
  if (message.type !== 'block_delta') return undefined;
  return `${message.runId}\u0000${message.blockId}\u0000${message.channel}`;
}

export class WsOutboundQueue {
  private queue: QueueEntry[] = [];
  /** Logical totals for stats, including full fragmented payload bytes. */
  private bytes = 0;
  private frames = 0;
  /** Normal (non-fragmented) backlog only, used for hard limits and coalescing. */
  private backlogBytes = 0;
  private backlogFrames = 0;
  private maxQueuedBytes = 0;
  private maxQueuedFrames = 0;
  private coalescedFrames = 0;
  private closed = false;
  private pumping = false;
  private sending = false;
  private active: QueueEntry | null = null;
  private fragmentCounter = 0;
  private readonly canFragment: () => boolean;
  private readonly budget: FragmentBufferBudget;

  constructor(
    private readonly sink: WsOutboundSink,
    private readonly limits: WsOutboundLimits = DEFAULT_WS_OUTBOUND_LIMITS,
    options: WsOutboundOptions = {},
  ) {
    this.canFragment = options.canFragment ?? (() => false);
    this.budget = options.budget ?? new FragmentBufferBudget();
  }

  enqueue(message: ServerMsg, payload: string, onSent?: () => void): boolean {
    if (this.closed || !this.sink.isOpen()) return false;
    const bytes = Buffer.byteLength(payload);
    if (isFragmentableFrame(this.limits, bytes, this.canFragment())) {
      const admission = this.budget.admit(bytes);
      if (!admission) {
        this.hardClose('bytes');
        return false;
      }
      return this.enqueueLarge(payload, bytes, onSent, admission);
    }
    return this.enqueueNormal(message, payload, bytes, onSent);
  }

  /**
   * Enqueue a large frame whose budget slot was already admitted while it was
   * held during a resync. The slot moves with the entry without rechecking.
   */
  enqueueAdmitted(message: ServerMsg, payload: string, admission: FragmentAdmission, onSent?: () => void): void {
    void message;
    if (this.closed || !this.sink.isOpen()) {
      admission.release();
      return;
    }
    this.enqueueLarge(payload, Buffer.byteLength(payload), onSent, admission);
  }

  private enqueueNormal(message: ServerMsg, payload: string, bytes: number, onSent?: () => void): boolean {
    const key = coalesceKeyOf(message);
    if (this.backlogBytes + bytes > this.limits.hardLimitBytes) {
      this.hardClose('bytes');
      return false;
    }
    if (this.backlogFrames + 1 > this.limits.maxFrames) {
      this.hardClose('frames');
      return false;
    }
    if (key && this.backlogBytes >= this.limits.highWaterBytes) {
      const tail = this.queue[this.queue.length - 1];
      if (tail && tail.coalesceKey === key && tail.fragments && message.type === 'block_delta') {
        const deltaBytes = escapeJsonTextBytes(message.text);
        if (this.backlogBytes + deltaBytes <= this.limits.hardLimitBytes) {
          tail.fragments.push(message.text);
          tail.bytes += deltaBytes;
          tail.payload = undefined;
          this.backlogBytes += deltaBytes;
          this.bytes += deltaBytes;
          this.coalescedFrames += 1;
          this.noteHighWater();
          this.pump();
          return !this.closed;
        }
        // Merging would exceed the hard limit: leave the delta as its own
        // entry so normal/large rules decide instead of closing on merge.
      }
    }
    const entry: QueueEntry = {
      payload,
      bytes,
      ...(onSent ? { onSent } : {}),
      ...(key
        ? { coalesceKey: key, base: message, fragments: [message.type === 'block_delta' ? message.text : ''] }
        : {}),
    };
    this.queue.push(entry);
    this.bytes += bytes;
    this.frames += 1;
    this.backlogBytes += bytes;
    this.backlogFrames += 1;
    this.noteHighWater();
    this.pump();
    return !this.closed;
  }

  private enqueueLarge(
    payload: string,
    bytes: number,
    onSent: (() => void) | undefined,
    admission: FragmentAdmission,
  ): boolean {
    const chunkBudgetBytes = chunkBudgetFor(this.limits);
    const maxChars = chunkBudgetBytes === null ? 0 : frameChunkMaxChars(chunkBudgetBytes);
    const count = maxChars > 0 ? Math.max(1, Math.ceil(payload.length / maxChars)) : 0;
    if (chunkBudgetBytes === null || maxChars < 1 || !Number.isSafeInteger(count) || count < 1) {
      admission.release();
      this.hardClose('bytes');
      return false;
    }
    this.fragmentCounter += 1;
    const entry: QueueEntry = {
      payload,
      bytes,
      ...(onSent ? { onSent } : {}),
      large: {
        admission,
        chunkBudgetBytes,
        maxChars,
        count,
        nextIndex: 0,
        id: `f${this.fragmentCounter}`,
      },
    };
    this.queue.push(entry);
    this.bytes += bytes;
    this.frames += 1;
    this.noteHighWater();
    this.pump();
    return !this.closed;
  }

  private noteHighWater(): void {
    if (this.bytes > this.maxQueuedBytes) this.maxQueuedBytes = this.bytes;
    if (this.frames > this.maxQueuedFrames) this.maxQueuedFrames = this.frames;
  }

  private materialize(entry: QueueEntry): string {
    if (entry.payload !== undefined) return entry.payload;
    if (entry.base && entry.base.type === 'block_delta' && entry.fragments) {
      entry.payload = JSON.stringify({ ...entry.base, text: entry.fragments.join('') });
      return entry.payload;
    }
    return '{}';
  }

  private pump(): void {
    if (this.pumping || this.closed || this.sending) return;
    if (!this.active && this.queue.length === 0) return;
    if (!this.sink.isOpen()) return;
    this.pumping = true;
    try {
      while (!this.closed && !this.sending) {
        if (!this.active) {
          if (this.queue.length === 0 || !this.sink.isOpen()) break;
          const entry = this.queue.shift()!;
          this.active = entry;
          if (entry.large) entry.large.admission.markStarted();
        }
        const active = this.active;
        let wire: string;
        if (active.large) {
          const large = active.large;
          if (large.nextIndex >= large.count || active.payload === undefined) {
            this.failOutbound();
            break;
          }
          const index = large.nextIndex;
          const data = active.payload.slice(index * large.maxChars, (index + 1) * large.maxChars);
          const frame: FrameChunkMsg = { type: 'frame_chunk', id: large.id, index, count: large.count, data };
          wire = JSON.stringify(frame);
          large.nextIndex += 1;
        } else {
          wire = this.materialize(active);
        }
        let syncResultSet = false;
        let syncError: Error | undefined;
        let returned = false;
        this.sending = true;
        this.sink.send(wire, (error) => {
          if (this.closed) return;
          if (!returned) {
            syncError = error;
            syncResultSet = true;
            return;
          }
          this.finishSend(active, error);
          this.pump();
        });
        returned = true;
        if (!syncResultSet) break;
        this.finishSend(active, syncError);
      }
    } finally {
      this.pumping = false;
    }
  }

  private finishSend(entry: QueueEntry, error?: Error): void {
    if (this.closed || this.active !== entry) return;
    this.sending = false;
    if (error) {
      this.failOutbound();
      return;
    }
    if (entry.large && entry.large.nextIndex < entry.large.count) return;
    this.active = null;
    entry.large?.admission.release();
    this.bytes = Math.max(0, this.bytes - entry.bytes);
    this.frames = Math.max(0, this.frames - 1);
    if (entry.large) {
      entry.payload = undefined;
    } else {
      this.backlogBytes = Math.max(0, this.backlogBytes - entry.bytes);
      this.backlogFrames = Math.max(0, this.backlogFrames - 1);
    }
    entry.onSent?.();
  }

  private releaseAll(): void {
    if (this.active?.large) this.active.large.admission.release();
    for (const entry of this.queue) entry.large?.admission.release();
    this.active = null;
    this.sending = false;
    this.queue = [];
    this.bytes = 0;
    this.frames = 0;
    this.backlogBytes = 0;
    this.backlogFrames = 0;
  }

  private failOutbound(): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseAll();
    this.sink.closeSlow('bytes');
  }

  private hardClose(reason: 'bytes' | 'frames'): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseAll();
    this.sink.closeSlow(reason);
  }

  /** Connection closed: discard queued frames. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseAll();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  stats(): WsOutboundStats {
    return {
      queuedBytes: this.bytes,
      queuedFrames: this.frames,
      maxQueuedBytes: this.maxQueuedBytes,
      maxQueuedFrames: this.maxQueuedFrames,
      coalescedFrames: this.coalescedFrames,
      ...this.limits,
      closed: this.closed,
    };
  }
}
