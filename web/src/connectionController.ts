import type { ClientLogDataValue, ClientLogMsg, ClientMsg, ServerLogLevel, ServerMsg } from '@hermit/protocol';
import {
  applyFrameChunkFrame,
  emptyFrameChunkAssembly,
  isFrameChunkMessage,
  type FrameChunkAssembly,
} from '@hermit/protocol';
import { TicketGate, WS_TICKET_TIMEOUT_MS } from './wsTicket';
import { serverWsUrl } from './serverBase';

/** Application close code: the server rotated its token and revoked us. */
export const CLOSE_TOKEN_ROTATED = 4001;
/** This device's own key was revoked: the token is dead, a code is needed. */
export const CLOSE_DEVICE_REVOKED = 4002;
/** The server dropped a slow outbound queue; retryable, resync on reconnect. */
export const CLOSE_OUTBOUND_OVERFLOW = 4003;

export type ConnectionStatus = 'connecting' | 'online' | 'recovering' | 'reconnecting' | 'unauthorized';
export type SendLayer = 'protocol' | 'action';

const SOCKET_OPEN = 1;
const SOCKET_CLOSING = 2;

export const HEARTBEAT_MS = 25_000;
/** Foreground resume probe: a quick answer or the socket is replaced. */
export const RESUME_PROBE_MS = 2_500;
/** Heartbeat probe: bounded, long enough for a slow link. */
export const HEARTBEAT_PROBE_MS = 10_000;
/**
 * How long a recoverable loss stays invisible (`recovering`) before the UI
 * reports `reconnecting`. Long enough to cover a resume probe and a fresh
 * ticket/socket/hello on mobile shells, short enough to surface a real outage.
 */
export const RECOVERY_GRACE_MS = 5_000;
/** The attempt must open and finish `hello` within these bounds. */
export const WS_CONNECT_TIMEOUT_MS = 10_000;
export const HELLO_TIMEOUT_MS = 10_000;
/** How long an online connection must stay up before retries reset. */
export const STABLE_ONLINE_MS = 10_000;
export const BACKOFF_BASE_MS = 800;
export const BACKOFF_MAX_MS = 5_000;
/** Randomised portion: a delay lands between 50% and 100% of its tier. */
export const BACKOFF_JITTER_FLOOR = 0.5;

/** Exponential backoff with jitter, bounded per tier. */
export function reconnectDelay(attempt: number, random = Math.random): number {
  const tier = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempt), BACKOFF_MAX_MS);
  const sample = Math.min(1, Math.max(0, random()));
  return Math.round(tier * (BACKOFF_JITTER_FLOOR + (1 - BACKOFF_JITTER_FLOOR) * sample));
}

export interface SocketLike {
  readyState: number;
  // WebSocket handlers receive DOM events; the controller only reads `data` on
  // messages and close fields on close, so the shape stays structural.
  onopen: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface ConnectionControllerDeps {
  createTicket(signal: AbortSignal): Promise<string>;
  createSocket(url: string): SocketLike;
  /** Every complete server message, including `hello`. */
  onMessage(message: ServerMsg): void;
  /**
   * Called once per connection attempt when its first `hello` completes, so
   * HTTP capability state can refresh after a server switch / reconnect.
   */
  onHello?(connectionGeneration: number): void;
  onStatus?(status: ConnectionStatus, previous: ConnectionStatus, reason: string): void;
  /**
   * Called synchronously when an online connection stops being online.
   * `recovering` is true while the loss is still inside the transient recovery
   * grace window; false once the connection is reported as disconnected.
   */
  onOffline?(recovering: boolean): void;
  onAuthFailure?(): void;
  onConnectionId?(connectionId: string | null): void;
  onTokenRevoked?(): void;
  onDeviceRevoked?(): void;
  onHandlerError?(error: unknown): void;
  log?(level: ServerLogLevel, msg: ClientLogMsg, data?: Record<string, ClientLogDataValue>): void;
  isUnauthorizedError?(error: unknown): boolean;
  tokenAccepted?(): Promise<boolean>;
  refreshDesktopToken?(): string | null;
  now?(): number;
  random?(): number;
  setTimer?(callback: () => void, ms: number): number;
  clearTimer?(timer: number): void;
  defer?(callback: () => void): void;
  capabilities?: string;
}

interface Attempt {
  generation: number;
  phase: 'ticket' | 'connecting' | 'awaiting-hello' | 'online';
  /** Deadline for the current phase, or null once `hello` is complete. */
  deadline: number | null;
  ticketGeneration: number | null;
  socket: SocketLike | null;
  settled: boolean;
  helloReceived: boolean;
  onlineScheduled: boolean;
  socketOpened: boolean;
  openAttempt: number;
  openLogged: boolean;
}

interface PendingProbe {
  t: number;
  deadline: number;
  timer: number | null;
}

/**
 * One chat connection's lifecycle: ticket -> WebSocket -> `hello`, probes,
 * backoff and replacement. It has no React dependency and takes its clock and
 * socket factory as inputs so the whole state machine is testable.
 *
 * Readiness has two layers. A complete `hello` frame unlocks protocol control
 * frames such as `run_resync` immediately, because the `hello` handler itself
 * issues recovery requests. User actions and UI reports (`client_state`,
 * `session_watch`) unlock only after the `hello` handler returns and React can
 * commit the snapshot.
 */
export class ConnectionController {
  private readonly deps: ConnectionControllerDeps;
  private readonly ticketGate: TicketGate;
  private status: ConnectionStatus = 'connecting';
  private disposed = false;
  private revoked = false;
  private hasBeenOnline = false;
  private protocolReady = false;
  private attempt: Attempt | null = null;
  private socket: SocketLike | null = null;
  private generation = 0;
  /** Monotonic connection generation: increments on each complete `hello`. */
  private connectionGeneration = 0;
  private retry = 0;
  private retryAt: number | null = null;
  private retryTimer: number | null = null;
  private deadlineTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private stableTimer: number | null = null;
  private onlineAt: number | null = null;
  private lastHeartbeatAt = 0;
  private lastInboundAt = 0;
  private lastProbeT = 0;
  private probe: PendingProbe | null = null;
  private recoveryTimer: number | null = null;
  private recoveryDeadline: number | null = null;

  constructor(deps: ConnectionControllerDeps) {
    this.deps = deps;
    this.ticketGate = new TicketGate({
      now: () => this.now(),
      onTimeout: () => {
        if (this.disposed || this.revoked) return;
        if (this.attempt?.phase === 'ticket') this.failAttempt(this.attempt, 'ticket_timeout');
      },
    });
  }

  get currentStatus(): ConnectionStatus {
    return this.status;
  }

  get isOnline(): boolean {
    return this.status === 'online';
  }

  get isProtocolReady(): boolean {
    return this.protocolReady;
  }

  /** Generation of complete `hello` handshakes seen by this controller. */
  get connectionGen(): number {
    return this.connectionGeneration;
  }

  /** Last inbound activity; any frame refreshes it, but only a matching pong proves liveness. */
  get passiveActivityAt(): number {
    return this.lastInboundAt;
  }

  /** Start the first attempt. */
  start(): void {
    if (this.disposed) return;
    this.startAttempt('init');
  }

  /**
   * Unified external clock for a hidden/throttled renderer: checks the pending
   * probe, attempt deadlines, due retries, the stable window and heartbeat.
   */
  tick(now = this.now()): void {
    if (this.disposed || this.revoked || this.status === 'unauthorized') return;
    if (this.probe && now >= this.probe.deadline) this.onProbeDeadline(this.probe);
    if (this.status === 'recovering' && this.recoveryDeadline !== null && now >= this.recoveryDeadline) {
      this.expireRecovery();
    }
    this.checkAttemptDeadline(this.attempt, now);
    if (!this.attempt && this.retryAt !== null && now >= this.retryAt) {
      this.clearRetry();
      this.startAttempt('retry_due');
    }
    if (this.status === 'online' && this.onlineAt !== null && now - this.onlineAt >= STABLE_ONLINE_MS) {
      this.retry = 0;
      this.onlineAt = null;
      this.clearStable();
    }
    if (this.status === 'online') this.maybeHeartbeat(now);
  }

  /**
   * A foreground/resume/wake/offline signal. With a live online socket it
   * starts one probe (merged while a probe is pending); otherwise it replaces a
   * stuck attempt or reconnects now, without waiting out the backoff timer.
   */
  resume(reason = 'resume'): void {
    if (this.disposed || this.revoked || this.status === 'unauthorized') return;
    const now = this.now();
    const attempt = this.attempt;
    if (attempt) {
      if (!attempt.helloReceived) {
        // A resumed page must not wait out the hello deadline on a socket that
        // never completed the handshake (half-open TCP): replace it now.
        const halfOpen = attempt.phase === 'awaiting-hello' && reason !== 'heartbeat';
        if (halfOpen || (attempt.deadline !== null && now >= attempt.deadline)) {
          this.replaceAttempt(reason);
        }
        return;
      }
      // A recovery trigger on an online socket silent for a whole heartbeat
      // period replaces it immediately instead of probing a dead link.
      // Heartbeat ticks still probe first so a live socket is not churned.
      if (reason !== 'heartbeat' && now - this.lastInboundAt > HEARTBEAT_MS && !this.probe) {
        this.replaceAttempt(reason);
        return;
      }
      if (this.probe) return;
      const socket = attempt.socket;
      if (!socket) return;
      if (socket.readyState === SOCKET_CLOSING) return;
      if (socket.readyState !== SOCKET_OPEN) return;
      if (this.status !== 'online') return;
      const timeout = reason === 'heartbeat' ? HEARTBEAT_PROBE_MS : RESUME_PROBE_MS;
      const t = Math.max(now, this.lastProbeT + 1);
      this.lastProbeT = t;
      const probe: PendingProbe = { t, deadline: now + timeout, timer: null };
      probe.timer = this.setTimer(() => {
        probe.timer = null;
        this.onProbeDeadline(probe);
      }, timeout);
      this.probe = probe;
      try {
        socket.send(JSON.stringify({ type: 'ping', t } satisfies ClientMsg));
      } catch {
        this.clearProbe();
        this.startAttempt('probe_send_failed', true);
      }
      return;
    }
    this.clearRetry();
    this.retry = 0;
    this.startAttempt(reason);
  }

  /** Manual retry: reset backoff and replace whatever is current. */
  retryNow(reason = 'manual_retry'): void {
    if (this.disposed) return;
    this.revoked = false;
    this.retry = 0;
    this.clearRetry();
    this.clearProbe();
    if (this.attempt) this.cancelAttempt(reason);
    this.clearRecoveryGrace();
    this.log('debug', 'ws_reconnect', { attempt: 0, delayMs: 0, reason });
    if (this.status === 'unauthorized' || this.status === 'recovering') {
      this.setStatus(this.hasBeenOnline ? 'reconnecting' : 'connecting', reason);
    }
    this.startAttempt(reason, true);
  }

  /** Send a frame only when the current attempt allows that readiness layer. */
  send(message: ClientMsg, layer: SendLayer = 'action'): boolean {
    if (this.disposed || this.revoked) return false;
    const attempt = this.attempt;
    const socket = attempt?.socket;
    if (!attempt || !socket || socket.readyState !== SOCKET_OPEN) return false;
    if (!attempt.helloReceived || !this.protocolReady) return false;
    if (layer === 'action' && this.status !== 'online') return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /** Report page visibility through the UI layer once online. */
  reportVisibility(visible: boolean): void {
    this.send({ type: 'client_state', visible }, 'action');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearRetry();
    this.clearProbe();
    this.clearHeartbeat();
    this.clearStable();
    this.clearAttemptDeadline();
    this.clearRecoveryGrace();
    const attempt = this.attempt;
    if (attempt) {
      this.attempt = null;
      attempt.settled = true;
      if (attempt.ticketGeneration !== null) this.ticketGate.cancel(attempt.ticketGeneration);
      this.detachSocket(attempt);
      try {
        attempt.socket?.close();
      } catch {
        /* ignore */
      }
    }
    this.ticketGate.reset();
    this.deps.onConnectionId?.(null);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private setTimer(callback: () => void, ms: number): number {
    return this.deps.setTimer ? this.deps.setTimer(callback, ms) : (setTimeout(callback, ms) as unknown as number);
  }

  private clearTimer(timer: number): void {
    if (this.deps.clearTimer) this.deps.clearTimer(timer);
    else clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
  }

  private defer(callback: () => void): void {
    if (this.deps.defer) this.deps.defer(callback);
    else queueMicrotask(callback);
  }

  private log(level: ServerLogLevel, msg: ClientLogMsg, data?: Record<string, ClientLogDataValue>): void {
    this.deps.log?.(level, msg, data);
  }

  /**
   * A recoverable loss while online stays `recovering` inside the grace
   * window, so a quick resume is silent; the timer (or `tick`) promotes it to
   * `reconnecting` once the loss outlives that window.
   */
  private enterOffline(reason: string): void {
    if (this.status === 'recovering') return;
    if (this.status === 'online') {
      this.setStatus('recovering', reason);
      this.armRecoveryGrace();
      return;
    }
    this.setStatus(this.hasBeenOnline ? 'reconnecting' : 'connecting', reason);
  }

  private armRecoveryGrace(): void {
    this.clearRecoveryGrace();
    const deadline = this.now() + RECOVERY_GRACE_MS;
    this.recoveryDeadline = deadline;
    this.scheduleRecoveryTimer(deadline);
  }

  private scheduleRecoveryTimer(deadline: number): void {
    this.recoveryTimer = this.setTimer(
      () => {
        this.recoveryTimer = null;
        if (this.disposed || this.revoked || this.recoveryDeadline !== deadline) return;
        if (this.now() < deadline) {
          this.scheduleRecoveryTimer(deadline);
          return;
        }
        this.expireRecovery();
      },
      Math.max(0, deadline - this.now()),
    );
  }

  private expireRecovery(): void {
    this.clearRecoveryGrace();
    if (this.status !== 'recovering') return;
    this.setStatus('reconnecting', 'recovery_timeout');
  }

  private clearRecoveryGrace(): void {
    if (this.recoveryTimer !== null) {
      this.clearTimer(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    this.recoveryDeadline = null;
  }

  private setStatus(next: ConnectionStatus, reason: string): void {
    const previous = this.status;
    if (previous === next) return;
    if (previous === 'online' && next !== 'online') {
      this.onlineAt = null;
      this.clearStable();
      this.deps.onOffline?.(next === 'recovering');
    }
    if (previous === 'recovering' && next !== 'recovering') this.clearRecoveryGrace();
    this.status = next;
    this.log('info', 'ws_status', { previous, status: next, reason });
    this.deps.onStatus?.(next, previous, reason);
  }

  /** The deadline reason for an attempt phase; shared by the own timer and external tick. */
  private static deadlineReason(phase: Attempt['phase']): string {
    return phase === 'ticket' ? 'ticket_timeout' : phase === 'connecting' ? 'connect_timeout' : 'hello_timeout';
  }

  private checkAttemptDeadline(attempt: Attempt | null, now: number): boolean {
    if (!attempt || this.attempt !== attempt || attempt.settled || attempt.helloReceived) return false;
    if (attempt.deadline === null || now < attempt.deadline) return false;
    this.failAttempt(attempt, ConnectionController.deadlineReason(attempt.phase));
    return true;
  }

  private clearAttemptDeadline(): void {
    if (this.deadlineTimer !== null) {
      this.clearTimer(this.deadlineTimer);
      this.deadlineTimer = null;
    }
  }

  /**
   * Own timer for the connect / hello deadline so browsers, mobile shells and
   * old desktop shells (no main keepalive tick) still replace a stuck attempt.
   */
  private armAttemptDeadline(attempt: Attempt): void {
    this.clearAttemptDeadline();
    if (this.disposed || this.revoked || attempt.helloReceived || attempt.deadline === null) return;
    const deadline = attempt.deadline;
    this.deadlineTimer = this.setTimer(
      () => {
        this.deadlineTimer = null;
        if (this.disposed || this.revoked || this.status === 'unauthorized') return;
        if (this.attempt !== attempt || attempt.settled) return;
        if (attempt.deadline !== deadline) return;
        const now = this.now();
        if (now < deadline) {
          this.armAttemptDeadline(attempt);
          return;
        }
        this.checkAttemptDeadline(attempt, now);
      },
      Math.max(0, deadline - this.now()),
    );
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryAt = null;
  }

  private clearProbe(): void {
    if (!this.probe) return;
    if (this.probe.timer !== null) this.clearTimer(this.probe.timer);
    this.probe = null;
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      this.clearTimer(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearStable(): void {
    if (this.stableTimer !== null) {
      this.clearTimer(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    const schedule = () => {
      this.heartbeatTimer = this.setTimer(() => {
        this.heartbeatTimer = null;
        const attempt = this.attempt;
        if (!attempt || attempt.socket?.readyState !== SOCKET_OPEN) return;
        this.maybeHeartbeat(this.now());
        schedule();
      }, HEARTBEAT_MS);
    };
    schedule();
  }

  private maybeHeartbeat(now: number): void {
    if (this.status !== 'online' || this.probe) return;
    if (now - this.lastHeartbeatAt < HEARTBEAT_MS) return;
    this.lastHeartbeatAt = now;
    this.resume('heartbeat');
  }

  private onProbeDeadline(probe: PendingProbe): void {
    if (this.disposed || this.revoked || this.probe !== probe) return;
    this.clearProbe();
    const attempt = this.attempt;
    if (!attempt?.socket || attempt.socket.readyState !== SOCKET_OPEN) return;
    this.replaceAttempt('probe_timeout');
  }

  /** Drop the current attempt and start a fresh one immediately, logging the swap. */
  private replaceAttempt(reason: string): void {
    const attempt = this.attempt;
    if (attempt) {
      const now = this.now();
      const phaseWindowMs =
        attempt.phase === 'ticket'
          ? WS_TICKET_TIMEOUT_MS
          : attempt.phase === 'connecting'
            ? WS_CONNECT_TIMEOUT_MS
            : HELLO_TIMEOUT_MS;
      const ageMs = attempt.socketOpened
        ? Math.max(0, now - this.lastInboundAt)
        : attempt.deadline !== null
          ? Math.max(0, now - (attempt.deadline - phaseWindowMs))
          : 0;
      this.log('info', 'conn_attempt_replaced', {
        connGen: this.connectionGeneration,
        phase: attempt.phase,
        reason,
        ageMs,
      });
    }
    this.retry = 0;
    this.clearProbe();
    this.startAttempt(reason, true);
  }

  private startAttempt(reason: string, force = false): boolean {
    if (this.disposed || this.revoked) return false;
    if (this.attempt) {
      if (!force) return false;
      this.cancelAttempt(reason);
    }
    this.clearRetry();
    const request = this.ticketGate.begin(true);
    if (!request) return false;
    const now = this.now();
    const attempt: Attempt = {
      generation: ++this.generation,
      phase: 'ticket',
      deadline: now + WS_TICKET_TIMEOUT_MS,
      ticketGeneration: request.generation,
      socket: null,
      settled: false,
      helloReceived: false,
      onlineScheduled: false,
      socketOpened: false,
      openAttempt: this.retry,
      openLogged: false,
    };
    this.attempt = attempt;
    this.protocolReady = false;
    if (this.status !== 'unauthorized') {
      this.enterOffline(reason);
    }
    void this.awaitTicket(attempt, request.signal);
    return true;
  }

  private async awaitTicket(attempt: Attempt, signal: AbortSignal): Promise<void> {
    let ticket: string;
    try {
      ticket = await this.deps.createTicket(signal);
    } catch (error) {
      if (this.attempt !== attempt || attempt.settled) return;
      const ticketGeneration = attempt.ticketGeneration;
      const current = ticketGeneration !== null && this.ticketGate.isCurrent(ticketGeneration);
      if (ticketGeneration !== null) this.ticketGate.settle(ticketGeneration);
      if (!current || this.disposed || this.revoked) return;
      const unauthorized = this.deps.isUnauthorizedError?.(error) ?? false;
      this.log('warn', 'ws_ticket_failed', { kind: unauthorized ? 'unauthorized' : 'network' });
      if (unauthorized) {
        this.revoked = true;
        this.finishAttempt(attempt);
        this.deps.onTokenRevoked?.();
        this.setStatus('unauthorized', 'unauthorized');
        this.deps.onAuthFailure?.();
        return;
      }
      this.finishAttempt(attempt);
      this.enterOffline('ticket_failed');
      this.schedule('ticket_failed');
      return;
    }
    if (this.attempt !== attempt || attempt.settled) return;
    const ticketGeneration = attempt.ticketGeneration;
    const current = ticketGeneration !== null && this.ticketGate.isCurrent(ticketGeneration);
    if (ticketGeneration !== null) this.ticketGate.settle(ticketGeneration);
    if (!current || this.disposed || this.revoked) return;
    attempt.phase = 'connecting';
    attempt.deadline = this.now() + WS_CONNECT_TIMEOUT_MS;
    this.armAttemptDeadline(attempt);
    let socket: SocketLike;
    try {
      socket = this.deps.createSocket(this.socketUrl(ticket));
    } catch {
      this.failAttempt(attempt, 'socket_create_failed');
      return;
    }
    attempt.socket = socket;
    this.socket = socket;
    this.lastInboundAt = this.now();
    let frameChunks: FrameChunkAssembly = emptyFrameChunkAssembly();
    let warnedFrameChunk = false;
    const dropFrameChunk = () => {
      frameChunks = emptyFrameChunkAssembly();
      if (warnedFrameChunk) return;
      warnedFrameChunk = true;
      console.warn('[ws] dropped invalid frame chunk');
    };
    const stale = () =>
      this.disposed ||
      this.attempt !== attempt ||
      attempt.settled ||
      attempt.socket !== socket ||
      this.socket !== socket;

    socket.onopen = () => {
      if (stale()) return;
      attempt.phase = 'awaiting-hello';
      attempt.socketOpened = true;
      attempt.openAttempt = this.retry;
      attempt.deadline = this.now() + HELLO_TIMEOUT_MS;
      this.armAttemptDeadline(attempt);
      this.lastInboundAt = this.now();
      this.lastHeartbeatAt = this.now();
      this.startHeartbeat();
    };

    socket.onclose = (event) => {
      if (stale()) return;
      this.finishAttempt(attempt);
      this.log('info', 'ws_closed', {
        code: event.code,
        wasClean: event.wasClean,
        opened: attempt.socketOpened,
        retryAttempt: this.retry,
        reason: event.reason,
      });
      this.deps.onConnectionId?.(null);
      if (event.code === CLOSE_TOKEN_ROTATED) {
        if (this.deps.refreshDesktopToken?.()) {
          this.enterOffline('token_rotated');
          this.schedule('token_rotated');
          return;
        }
        this.revoked = true;
        this.setStatus('unauthorized', 'token_rotated');
        this.deps.onAuthFailure?.();
        return;
      }
      if (event.code === CLOSE_DEVICE_REVOKED) {
        this.revoked = true;
        this.deps.onDeviceRevoked?.();
        this.setStatus('unauthorized', 'device_revoked');
        return;
      }
      if (event.code === CLOSE_OUTBOUND_OVERFLOW) {
        this.enterOffline('outbound_overflow');
        this.schedule('outbound_overflow');
        return;
      }
      if (event.code === 1006) {
        this.enterOffline('socket_closed');
        const generation = attempt.generation;
        void (this.deps.tokenAccepted?.() ?? Promise.resolve(true)).then((accepted) => {
          if (this.disposed || this.revoked || this.attempt !== null || this.generation !== generation) return;
          if (!accepted) {
            this.revoked = true;
            this.deps.onTokenRevoked?.();
            this.setStatus('unauthorized', 'token_rejected');
            this.deps.onAuthFailure?.();
            return;
          }
          this.schedule('token_accepted');
        });
        return;
      }
      this.enterOffline('socket_closed');
      this.schedule('socket_closed');
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    };

    socket.onmessage = (event) => {
      if (stale()) return;
      this.lastInboundAt = this.now();
      let raw: unknown;
      try {
        raw = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      let message: ServerMsg;
      if (isFrameChunkMessage(raw)) {
        const applied = applyFrameChunkFrame(frameChunks, raw);
        if (!applied.ok) {
          dropFrameChunk();
          return;
        }
        frameChunks = applied.state;
        if (applied.payload === undefined) return;
        try {
          message = JSON.parse(applied.payload) as ServerMsg;
        } catch {
          dropFrameChunk();
          return;
        }
      } else if (typeof raw === 'object' && raw !== null && (raw as { type?: unknown }).type === 'frame_chunk') {
        dropFrameChunk();
        return;
      } else {
        if (!raw || typeof raw !== 'object') return;
        message = raw as ServerMsg;
      }
      if (message.type === 'ping') {
        if (socket.readyState === SOCKET_OPEN) {
          try {
            socket.send(JSON.stringify({ type: 'pong', t: message.t } satisfies ClientMsg));
          } catch {
            /* ignore */
          }
        }
        return;
      }
      if (message.type === 'pong') {
        // Only the answer to this exact probe proves the socket is alive; a
        // late pong for an earlier probe or any other frame does not.
        if (this.probe && message.t === this.probe.t) this.clearProbe();
        return;
      }
      if (message.type === 'hello') {
        if (!attempt.helloReceived) {
          attempt.helloReceived = true;
          attempt.deadline = null;
          this.clearAttemptDeadline();
          this.protocolReady = true;
          this.connectionGeneration += 1;
          try {
            this.deps.onHello?.(this.connectionGeneration);
          } catch {
            /* a refresh hook must never fail the hello handshake */
          }
          if (typeof message.connectionId === 'string') {
            this.deps.onConnectionId?.(message.connectionId);
            if (!attempt.openLogged) {
              attempt.openLogged = true;
              this.log('info', 'ws_open', {
                openedOnce: this.hasBeenOnline,
                attempt: attempt.openAttempt,
              });
            }
          }
        }
        try {
          this.deps.onMessage(message);
        } catch (error) {
          this.deps.onHandlerError?.(error);
          this.failAttempt(attempt, 'hello_handler_failed');
          return;
        }
        if (!attempt.onlineScheduled) {
          attempt.onlineScheduled = true;
          this.defer(() => {
            if (this.disposed || this.revoked) return;
            if (this.attempt !== attempt || attempt.settled || attempt.socket !== socket) return;
            this.markOnline();
          });
        }
        return;
      }
      try {
        this.deps.onMessage(message);
      } catch (error) {
        this.deps.onHandlerError?.(error);
      }
    };
  }

  private markOnline(): void {
    const attempt = this.attempt;
    if (!attempt || attempt.settled || !attempt.helloReceived) return;
    attempt.phase = 'online';
    this.hasBeenOnline = true;
    this.onlineAt = this.now();
    this.setStatus('online', 'hello');
    this.clearStable();
    this.stableTimer = this.setTimer(() => {
      this.stableTimer = null;
      if (this.status === 'online' && this.onlineAt !== null) {
        this.retry = 0;
        this.onlineAt = null;
      }
    }, STABLE_ONLINE_MS);
  }

  private socketUrl(ticket: string): string {
    const capabilities = this.deps.capabilities ? `&capabilities=${encodeURIComponent(this.deps.capabilities)}` : '';
    return serverWsUrl(`/ws?ticket=${encodeURIComponent(ticket)}${capabilities}`);
  }

  private detachSocket(attempt: Attempt): void {
    this.attempt = null;
    attempt.settled = true;
    this.protocolReady = false;
    const socket = attempt.socket;
    if (socket) {
      socket.onopen = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      if (this.socket === socket) this.socket = null;
    }
    this.clearHeartbeat();
    this.clearProbe();
    this.clearStable();
    this.clearAttemptDeadline();
  }

  private finishAttempt(attempt: Attempt): void {
    if (this.attempt !== attempt) return;
    this.detachSocket(attempt);
    if (attempt.ticketGeneration !== null) this.ticketGate.cancel(attempt.ticketGeneration);
  }

  private cancelAttempt(reason: string): void {
    const attempt = this.attempt;
    if (!attempt) return;
    this.detachSocket(attempt);
    if (attempt.ticketGeneration !== null) this.ticketGate.cancel(attempt.ticketGeneration);
    try {
      attempt.socket?.close();
    } catch {
      /* ignore */
    }
    if (this.status === 'online') {
      this.enterOffline(reason);
    }
  }

  private failAttempt(attempt: Attempt, reason: string): void {
    if (this.attempt !== attempt) return;
    this.detachSocket(attempt);
    if (attempt.ticketGeneration !== null) this.ticketGate.cancel(attempt.ticketGeneration);
    try {
      attempt.socket?.close();
    } catch {
      /* ignore */
    }
    this.enterOffline(reason);
    this.schedule(reason);
  }

  private schedule(reason: string): void {
    if (this.disposed || this.revoked || this.attempt) return;
    if (this.retryAt !== null) return;
    const delay = reconnectDelay(this.retry, this.deps.random ?? Math.random);
    this.retry += 1;
    const attemptNumber = this.retry;
    this.retryAt = this.now() + delay;
    this.log('debug', 'ws_reconnect', { attempt: attemptNumber, delayMs: delay, reason });
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = null;
      this.retryAt = null;
      this.startAttempt('retry_timer');
    }, delay);
  }
}
