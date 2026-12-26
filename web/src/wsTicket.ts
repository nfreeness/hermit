/**
 * Single-flight state for minting WebSocket tickets.
 *
 * A resumed page or a retry timer must not mint a second ticket while one is
 * on the wire, and a weak link must not mint one ticket per resume event. But
 * a request that hangs on a half-open TCP connection must not lock reconnects
 * either: every request has a deadline, and a stale pending request can be
 * superseded with `force`, which aborts the old request and invalidates its
 * generation so its late settlement is ignored.
 */
export const WS_TICKET_TIMEOUT_MS = 8_000;
/** A pending ticket older than this may be replaced by a resume event. */
export const WS_TICKET_STALE_MS = 5_000;

export interface TicketGateOptions {
  /** How long a request may stay pending before it is aborted. */
  timeoutMs?: number;
  /** How old a pending request must be for `isStale()` to report true. */
  staleMs?: number;
  now?: () => number;
  /** Called once when the deadline aborts the current request. */
  onTimeout?: () => void;
}

export interface TicketRequest {
  generation: number;
  signal: AbortSignal;
}

export class TicketGate {
  private pending: {
    generation: number;
    startedAt: number;
    abort: AbortController;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private current = 0;
  private readonly options: TicketGateOptions;
  private readonly timeoutMs: number;

  constructor(options: TicketGateOptions = {}) {
    this.options = options;
    this.timeoutMs = options.timeoutMs ?? WS_TICKET_TIMEOUT_MS;
  }

  get isPending(): boolean {
    return this.pending !== null;
  }

  /** When the pending request started, or null when the gate is idle. */
  pendingStartedAt(): number | null {
    return this.pending?.startedAt ?? null;
  }

  /** The generation of the pending request, or null when idle. */
  pendingGeneration(): number | null {
    return this.pending?.generation ?? null;
  }

  /** Whether the pending request has reached its deadline at `now`. */
  isExpired(now: number): boolean {
    return this.pending !== null && now - this.pending.startedAt >= this.timeoutMs;
  }

  /**
   * Start a ticket request. Returns null when one is already pending and
   * `force` is false. With `force`, the pending request is aborted and its
   * generation invalidated before the new one starts.
   */
  begin(force = false): TicketRequest | null {
    if (this.pending && !force) return null;
    if (this.pending) this.cancelPending();
    const generation = ++this.current;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      if (this.pending?.generation !== generation) return;
      this.pending = null;
      // Invalidate the generation: the hung promise's late rejection must not
      // schedule a second retry or overwrite the next attempt's status.
      this.current += 1;
      abort.abort();
      this.options.onTimeout?.();
    }, this.timeoutMs);
    this.pending = {
      generation,
      startedAt: (this.options.now ?? Date.now)(),
      abort,
      timer,
    };
    return { generation, signal: abort.signal };
  }

  /** Whether the pending request is old enough to be superseded by resume. */
  isStale(): boolean {
    if (!this.pending) return false;
    const now = (this.options.now ?? Date.now)();
    return now - this.pending.startedAt >= (this.options.staleMs ?? WS_TICKET_STALE_MS);
  }

  /**
   * Abort a pending request without scheduling a retry. The generation is
   * invalidated so a late settlement is ignored. With `generation`, only that
   * request is cancelled.
   */
  cancel(generation?: number): void {
    if (!this.pending) return;
    if (generation !== undefined && this.pending.generation !== generation) return;
    this.cancelPending();
    this.current += 1;
  }

  /** Whether `generation` is still the latest attempt. */
  isCurrent(generation: number): boolean {
    return generation === this.current;
  }

  /** Settle an attempt; only the current pending generation clears it. */
  settle(generation: number): void {
    if (this.pending?.generation !== generation) return;
    clearTimeout(this.pending.timer);
    this.pending = null;
  }

  /** Abort any in-flight request (dispose). */
  reset(): void {
    if (this.pending) this.cancelPending();
  }

  private cancelPending(): void {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    const abort = this.pending.abort;
    this.pending = null;
    abort.abort();
  }
}
