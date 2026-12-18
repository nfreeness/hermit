import type { ServerMsg } from '@hermit/protocol';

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

interface QueueEntry {
  payload?: string;
  base?: ServerMsg;
  fragments?: string[];
  bytes: number;
  coalesceKey?: string;
  onSent?: () => void;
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
  private bytes = 0;
  private frames = 0;
  private maxQueuedBytes = 0;
  private maxQueuedFrames = 0;
  private coalescedFrames = 0;
  private closed = false;
  private sending = false;

  constructor(
    private readonly sink: WsOutboundSink,
    private readonly limits: WsOutboundLimits = DEFAULT_WS_OUTBOUND_LIMITS,
  ) {}

  enqueue(message: ServerMsg, payload: string, onSent?: () => void): void {
    if (this.closed || !this.sink.isOpen()) return;
    const bytes = Buffer.byteLength(payload);
    const key = coalesceKeyOf(message);
    if (this.bytes + bytes > this.limits.hardLimitBytes) {
      this.hardClose('bytes');
      return;
    }
    if (this.frames + 1 > this.limits.maxFrames) {
      this.hardClose('frames');
      return;
    }
    if (key && this.bytes >= this.limits.highWaterBytes) {
      const tail = this.queue[this.queue.length - 1];
      if (tail && tail.coalesceKey === key && tail.fragments && message.type === 'block_delta') {
        const deltaBytes = escapeJsonTextBytes(message.text);
        if (this.bytes + deltaBytes > this.limits.hardLimitBytes) {
          this.hardClose('bytes');
          return;
        }
        tail.fragments.push(message.text);
        tail.bytes += deltaBytes;
        tail.payload = undefined;
        this.bytes += deltaBytes;
        this.coalescedFrames += 1;
        this.noteHighWater();
        this.pump();
        return;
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
    this.noteHighWater();
    this.pump();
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
    if (this.sending || this.closed || this.queue.length === 0) return;
    if (!this.sink.isOpen()) return;
    const entry = this.queue.shift()!;
    this.sending = true;
    const payload = this.materialize(entry);
    this.sink.send(payload, (error) => {
      if (this.closed) return;
      this.sending = false;
      if (error) {
        this.closed = true;
        this.queue = [];
        this.bytes = 0;
        this.frames = 0;
        this.sink.closeSlow('bytes');
        return;
      }
      this.bytes = Math.max(0, this.bytes - entry.bytes);
      this.frames = Math.max(0, this.frames - 1);
      entry.onSent?.();
      this.pump();
    });
  }

  private hardClose(reason: 'bytes' | 'frames'): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.bytes = 0;
    this.frames = 0;
    this.sink.closeSlow(reason);
  }

  /** Connection closed: discard queued frames. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.bytes = 0;
    this.frames = 0;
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
