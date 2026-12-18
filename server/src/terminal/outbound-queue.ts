/**
 * Per-connection outbound queue for `/ws/term`.
 *
 * Frames are sent one at a time and wait for the socket callback, so a slow
 * client accumulates bytes here instead of unboundedly inside `ws`. Crossing
 * the high-water mark pauses the PTY(s) whose data is queued; dropping below
 * the low-water mark resumes them. Crossing the hard limit closes the slow
 * connection instead of silently dropping bytes from a live stream: the
 * client reconnects and reattaches to the 256KB ring snapshot.
 */
export interface OutboundLimits {
  highWaterBytes: number;
  lowWaterBytes: number;
  hardLimitBytes: number;
}

export const DEFAULT_TERMINAL_OUTBOUND_LIMITS: OutboundLimits = {
  highWaterBytes: 1024 * 1024,
  lowWaterBytes: 256 * 1024,
  hardLimitBytes: 4 * 1024 * 1024,
};

export interface OutboundSink {
  isOpen(): boolean;
  send(payload: string, callback: (error?: Error) => void): void;
  closeSlow(): void;
}

export interface OutboundHooks {
  onPause: (key: string) => void;
  onResume: (key: string) => void;
  onHardLimit: () => void;
  onSendError: () => void;
}

export interface OutboundQueueStats {
  queuedBytes: number;
  queuedFrames: number;
  pausedKeys: number;
  closed: boolean;
  highWaterBytes: number;
  lowWaterBytes: number;
  hardLimitBytes: number;
}

interface Entry {
  payload: string;
  bytes: number;
  key?: string;
}

export class OutboundQueue {
  private queue: Entry[] = [];
  private bytes = 0;
  private sending = false;
  private closed = false;
  private readonly paused = new Set<string>();

  constructor(
    private readonly sink: OutboundSink,
    private readonly limits: OutboundLimits,
    private readonly hooks: OutboundHooks,
  ) {}

  enqueue(payload: string, key?: string): void {
    if (this.closed || !this.sink.isOpen()) return;
    const bytes = Buffer.byteLength(payload);
    if (this.bytes + bytes > this.limits.hardLimitBytes) {
      this.hardClose();
      return;
    }
    this.queue.push({ payload, bytes, ...(key ? { key } : {}) });
    this.bytes += bytes;
    if (key && this.bytes >= this.limits.highWaterBytes && !this.paused.has(key)) {
      this.paused.add(key);
      this.hooks.onPause(key);
    }
    this.pump();
  }

  private pump(): void {
    if (this.sending || this.closed || this.queue.length === 0) return;
    if (!this.sink.isOpen()) return;
    const entry = this.queue[0]!;
    this.sending = true;
    this.sink.send(entry.payload, (error) => {
      if (this.closed) return;
      this.sending = false;
      if (error) {
        this.closed = true;
        this.queue = [];
        this.bytes = 0;
        this.resumeAll();
        this.hooks.onSendError();
        return;
      }
      this.queue.shift();
      this.bytes -= entry.bytes;
      this.resumeIfLow();
      this.pump();
    });
  }

  private resumeIfLow(): void {
    if (this.bytes > this.limits.lowWaterBytes) return;
    this.resumeAll();
  }

  private resumeAll(): void {
    for (const key of this.paused) this.hooks.onResume(key);
    this.paused.clear();
  }

  private hardClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.bytes = 0;
    this.resumeAll();
    this.hooks.onHardLimit();
    this.sink.closeSlow();
  }

  /** Connection closed: discard queued frames and release paused PTYs. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.bytes = 0;
    this.resumeAll();
  }

  stats(): OutboundQueueStats {
    return {
      queuedBytes: this.bytes,
      queuedFrames: this.queue.length,
      pausedKeys: this.paused.size,
      closed: this.closed,
      ...this.limits,
    };
  }
}
