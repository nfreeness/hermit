/**
 * Supervisor-side API write-lease lifecycle: legal transitions, epoch bumps
 * on holder changes, ordering (persist `supervisor.json` then push), timeout
 * supervision and the control requests owned by the holder.
 *
 * The state machine and recovery planner live in `write-lease.ts`; this module
 * wires them to persistence, IPC push/commands and timers.
 */
import type { WriteLease, WriteLeaseHolder } from './schema.js';
import {
  cloneWriteLease,
  fenceRequest,
  holderChanged,
  transition,
  writeLeasePush,
  type FenceDeniedReason,
  type WriteLeasePush,
} from './write-lease.js';

export type LeaseLog = (event: string, detail: Record<string, unknown>) => void;

export interface WriteLeaseManagerOptions {
  initialLease: WriteLease;
  /** Persist the lease (supervisor.json first, then server.json). */
  persist: (lease: WriteLease) => Promise<void>;
  /** Push `api.writeLease` to every connected API/Runner. */
  push: (message: WriteLeasePush) => void;
  /** Send a targeted command (`api.grantWrite` / `api.drainWrite`) to a holder. */
  sendCommand: (holder: WriteLeaseHolder, message: Record<string, unknown>) => boolean;
  log: LeaseLog;
  onTimeout?: (kind: 'activate' | 'release', holder: WriteLeaseHolder, epoch: number) => void | Promise<void>;
  activateTimeoutMs?: number;
  releaseTimeoutMs?: number;
}

export type LeaseCommandResult =
  | { ok: true; duplicated?: boolean; lease: WriteLease }
  | { ok: false; reason: FenceDeniedReason | 'not_free' | 'illegal_transition'; lease: WriteLease };

export interface WriteLeaseRequestIdentity {
  apiBootId: string;
  writeEpoch: number;
}

const DEFAULT_ACTIVATE_TIMEOUT_MS = 15_000;
const DEFAULT_RELEASE_TIMEOUT_MS = 15_000;

function holderRef(holder: WriteLeaseHolder | null): Record<string, unknown> {
  return holder ? { apiBootId: holder.apiBootId, pid: holder.pid, buildKey: holder.buildKey } : { apiBootId: null };
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export class WriteLeaseManager {
  private lease: WriteLease;
  private chain: Promise<unknown> = Promise.resolve();
  private activateTimer: NodeJS.Timeout | null = null;
  private releaseTimer: NodeJS.Timeout | null = null;
  private lastReleased: { apiBootId: string; epoch: number } | null = null;
  private activateTimeoutMs: number;
  private releaseTimeoutMs: number;

  constructor(private readonly options: WriteLeaseManagerOptions) {
    this.lease = cloneWriteLease(options.initialLease);
    this.activateTimeoutMs =
      options.activateTimeoutMs ?? envMs('HERMIT_WRITE_LEASE_ACTIVATE_TIMEOUT_MS', DEFAULT_ACTIVATE_TIMEOUT_MS);
    this.releaseTimeoutMs =
      options.releaseTimeoutMs ?? envMs('HERMIT_WRITE_LEASE_RELEASE_TIMEOUT_MS', DEFAULT_RELEASE_TIMEOUT_MS);
  }

  get current(): WriteLease {
    return cloneWriteLease(this.lease);
  }

  private enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private clearTimers(): void {
    if (this.activateTimer) {
      clearTimeout(this.activateTimer);
      this.activateTimer = null;
    }
    if (this.releaseTimer) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
  }

  private armActivateTimer(holder: WriteLeaseHolder, epoch: number): void {
    if (this.activateTimer) clearTimeout(this.activateTimer);
    this.activateTimer = setTimeout(() => {
      this.activateTimer = null;
      if (this.lease.state === 'granted' && this.lease.epoch === epoch) {
        void this.options.onTimeout?.('activate', holder, epoch);
      }
    }, this.activateTimeoutMs);
    this.activateTimer.unref?.();
  }

  private armReleaseTimer(holder: WriteLeaseHolder, epoch: number): void {
    if (this.releaseTimer) clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null;
      if (this.lease.state === 'releasing' && this.lease.epoch === epoch) {
        void this.options.onTimeout?.('release', holder, epoch);
      }
    }, this.releaseTimeoutMs);
    this.releaseTimer.unref?.();
  }

  private logLease(
    action: string,
    previous: WriteLease | null,
    next: WriteLease,
    extra: Record<string, unknown> = {},
  ): void {
    try {
      const changed = previous ? holderChanged(previous.holder, next.holder) : next.holder !== null;
      this.options.log('api_write_lease', {
        action,
        epoch: next.epoch,
        state: next.state,
        apiBootId: next.holder?.apiBootId ?? null,
        apiPid: next.holder?.pid ?? null,
        holder: holderRef(next.holder),
        holderChanged: changed,
        previousEpoch: previous?.epoch ?? null,
        previousState: previous?.state ?? null,
        result: 'ok',
        ...extra,
      });
    } catch {
      /* logging must never break lease transitions */
    }
  }

  private async apply(next: WriteLease, action: string, extra: Record<string, unknown> = {}): Promise<void> {
    const previous = this.lease;
    // Persist first: `supervisor.json` is authoritative and `server.json` is
    // reconciled after it, before anything is pushed to API/Runner.
    await this.options.persist(cloneWriteLease(next));
    this.lease = cloneWriteLease(next);
    this.logLease(action, previous, this.lease, extra);
    this.options.push(writeLeasePush(this.lease));
  }

  private denied(reason: FenceDeniedReason, request: WriteLeaseRequestIdentity, method: string): LeaseCommandResult {
    try {
      this.options.log('api_write_lease', {
        action: 'denied',
        method,
        epoch: this.lease.epoch,
        state: this.lease.state,
        apiBootId: request.apiBootId,
        apiPid: this.lease.holder?.pid ?? null,
        holder: holderRef(this.lease.holder),
        request: { apiBootId: request.apiBootId, writeEpoch: request.writeEpoch },
        reason,
        result: 'denied',
      });
    } catch {
      /* ignore */
    }
    return { ok: false, reason, lease: this.current };
  }

  /** free -> granted: holder change, epoch +1. Duplicate grant to the same holder is idempotent. */
  grant(holder: WriteLeaseHolder, reason = 'initial'): Promise<LeaseCommandResult> {
    return this.enqueue(async () => {
      if (
        this.lease.state === 'granted' &&
        this.lease.holder !== null &&
        this.lease.holder.apiBootId === holder.apiBootId
      ) {
        this.options.push(writeLeasePush(this.lease));
        this.options.sendCommand(holder, { type: 'api.grantWrite', epoch: this.lease.epoch });
        this.armActivateTimer(holder, this.lease.epoch);
        return { ok: true as const, duplicated: true, lease: this.current };
      }
      if (this.lease.state !== 'free') {
        this.denied('stale_epoch', { apiBootId: holder.apiBootId, writeEpoch: this.lease.epoch }, 'grantWrite');
        return { ok: false as const, reason: 'not_free' as const, lease: this.current };
      }
      const moved = transition(this.lease, { type: 'grant', holder });
      if (!moved.ok) {
        return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
      }
      this.lastReleased = null;
      await this.apply(moved.lease, 'grant', { reason });
      this.options.sendCommand(holder, { type: 'api.grantWrite', epoch: moved.lease.epoch });
      this.armActivateTimer(holder, moved.lease.epoch);
      return { ok: true as const, lease: this.current };
    });
  }

  /** Resend grant for A1 recovery (granted state, holder unchanged). */
  resendGrant(): Promise<LeaseCommandResult> {
    return this.enqueue(async () => {
      if (this.lease.state !== 'granted' || !this.lease.holder) {
        return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
      }
      const holder = this.lease.holder;
      this.options.push(writeLeasePush(this.lease));
      this.options.sendCommand(holder, { type: 'api.grantWrite', epoch: this.lease.epoch });
      this.armActivateTimer(holder, this.lease.epoch);
      this.logLease('grant_resend', this.lease, this.lease, { reason: 'recovery' });
      return { ok: true as const, lease: this.current };
    });
  }

  /** granted -> held (holder unchanged, epoch unchanged). */
  activateWriter(request: WriteLeaseRequestIdentity): Promise<LeaseCommandResult> {
    return this.enqueue(async () => {
      if (
        this.lease.state === 'held' &&
        this.lease.epoch === request.writeEpoch &&
        this.lease.holder?.apiBootId === request.apiBootId
      ) {
        return { ok: true as const, duplicated: true, lease: this.current };
      }
      if (request.writeEpoch !== this.lease.epoch) {
        return this.denied('stale_epoch', request, 'api.activateWriter');
      }
      if (this.lease.holder === null || request.apiBootId !== this.lease.holder.apiBootId) {
        return this.denied('not_holder', request, 'api.activateWriter');
      }
      if (this.lease.state !== 'granted') {
        return this.denied('not_activated', request, 'api.activateWriter');
      }
      const moved = transition(this.lease, { type: 'activate' });
      if (!moved.ok) return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
      this.clearTimers();
      await this.apply(moved.lease, 'activate');
      return { ok: true as const, lease: this.current };
    });
  }

  /** held -> releasing (holder unchanged, epoch unchanged); send drainWrite. */
  drain(epoch?: number): Promise<LeaseCommandResult> {
    return this.enqueue(async () => {
      if (this.lease.state === 'releasing' && this.lease.holder) {
        // Idempotent duplicate drain: resend the command, keep the epoch.
        if (epoch !== undefined && epoch !== this.lease.epoch) {
          return { ok: false as const, reason: 'stale_epoch' as const, lease: this.current };
        }
        this.options.sendCommand(this.lease.holder, { type: 'api.drainWrite', epoch: this.lease.epoch });
        this.armReleaseTimer(this.lease.holder, this.lease.epoch);
        return { ok: true as const, duplicated: true, lease: this.current };
      }
      if (this.lease.state !== 'held' || !this.lease.holder) {
        return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
      }
      if (epoch !== undefined && epoch !== this.lease.epoch) {
        return { ok: false as const, reason: 'stale_epoch' as const, lease: this.current };
      }
      const holder = this.lease.holder;
      const moved = transition(this.lease, { type: 'drain' });
      if (!moved.ok) return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
      this.clearTimers();
      await this.apply(moved.lease, 'drain');
      this.options.sendCommand(holder, { type: 'api.drainWrite', epoch: moved.lease.epoch });
      this.armReleaseTimer(holder, moved.lease.epoch);
      return { ok: true as const, lease: this.current };
    });
  }

  /** releasing -> free (holder change, epoch +1). Duplicate release is idempotent. */
  releaseWriter(request: WriteLeaseRequestIdentity): Promise<LeaseCommandResult> {
    return this.enqueue(async () => {
      if (
        this.lease.state === 'free' &&
        this.lastReleased &&
        this.lastReleased.apiBootId === request.apiBootId &&
        this.lastReleased.epoch === request.writeEpoch
      ) {
        return { ok: true as const, duplicated: true, lease: this.current };
      }
      const fence = fenceRequest(this.lease, request);
      if (!fence.ok) return this.denied(fence.reason, request, 'api.releaseWrite');
      if (this.lease.state !== 'releasing') {
        return this.denied('not_activated', request, 'api.releaseWrite');
      }
      const releasedEpoch = this.lease.epoch;
      const moved = transition(this.lease, { type: 'release' });
      if (!moved.ok) return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
      this.clearTimers();
      this.lastReleased = { apiBootId: request.apiBootId, epoch: releasedEpoch };
      await this.apply(moved.lease, 'release');
      return { ok: true as const, lease: this.current };
    });
  }

  /** granted -> free on activation failure (epoch +1). */
  abandonGrant(request?: Partial<WriteLeaseRequestIdentity>, reason = 'activate_failed'): Promise<LeaseCommandResult> {
    return this.enqueue(async () => {
      if (this.lease.state !== 'granted') {
        return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
      }
      if (request?.apiBootId !== undefined && this.lease.holder && request.apiBootId !== this.lease.holder.apiBootId) {
        return { ok: false as const, reason: 'not_holder' as const, lease: this.current };
      }
      if (request?.writeEpoch !== undefined && request.writeEpoch !== this.lease.epoch) {
        return { ok: false as const, reason: 'stale_epoch' as const, lease: this.current };
      }
      const moved = transition(this.lease, { type: 'grant_failed' });
      if (!moved.ok) return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
      this.clearTimers();
      await this.apply(moved.lease, 'grant_failed', { reason });
      return { ok: true as const, lease: this.current };
    });
  }

  /**
   * Holder died / was revoked while held, releasing or granted. Advances along
   * the legal failure/release edge and clears the holder (epoch +1).
   */
  revokeHolder(apiBootId: string, reason: string): Promise<LeaseCommandResult> {
    return this.enqueue(async () => {
      if (!this.lease.holder || this.lease.holder.apiBootId !== apiBootId) {
        return { ok: false as const, reason: 'not_holder' as const, lease: this.current };
      }
      let next: WriteLease;
      let action: string;
      if (this.lease.state === 'held') {
        const moved = transition(this.lease, { type: 'revoke' });
        if (!moved.ok) return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
        next = moved.lease;
        action = 'revoke';
      } else if (this.lease.state === 'releasing') {
        const moved = transition(this.lease, { type: 'release' });
        if (!moved.ok) return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
        next = moved.lease;
        action = 'release';
      } else if (this.lease.state === 'granted') {
        const moved = transition(this.lease, { type: 'grant_failed' });
        if (!moved.ok) return { ok: false as const, reason: 'illegal_transition' as const, lease: this.current };
        next = moved.lease;
        action = 'grant_failed';
      } else {
        return { ok: false as const, reason: 'not_holder' as const, lease: this.current };
      }
      this.clearTimers();
      await this.apply(next, action, { reason });
      return { ok: true as const, lease: this.current };
    });
  }

  /** Apply a recovery-plan lease directly (only used before granting). */
  restore(lease: WriteLease, reason: string): Promise<LeaseCommandResult> {
    return this.enqueue(async () => {
      // Direct restore is legal only for validated recovery plans (free/held/
      // releasing/granted already produced by planRecovery).
      await this.apply(cloneWriteLease(lease), 'recover', { reason });
      if (lease.state === 'granted' && lease.holder) {
        this.armActivateTimer(lease.holder, lease.epoch);
      }
      if (lease.state === 'releasing' && lease.holder) {
        this.armReleaseTimer(lease.holder, lease.epoch);
      }
      return { ok: true as const, lease: this.current };
    });
  }

  pushCurrent(): Promise<void> {
    return this.enqueue(() => {
      this.options.push(writeLeasePush(this.lease));
    });
  }

  stopTimers(): void {
    this.clearTimers();
  }
}

/** Holder-only control request fencing (requires state === 'held'). */
export function fenceHolderControlRequest(
  lease: WriteLease,
  request: WriteLeaseRequestIdentity,
): { ok: true } | { ok: false; reason: FenceDeniedReason } {
  return fenceRequest(lease, request, { requireHeld: true });
}

export type SupervisorLostAction = 'wait_bounded' | 'retry_exit';

/**
 * S-e classification when the API's IPC connection to the Supervisor drops:
 * - trial and draining non-holder APIs exit after bounded retries;
 * - a holder in held/releasing/granted waits bounded (never self-downgrades
 *   or self-activates) for a new Supervisor;
 * - a free active API (no holder) also waits bounded.
 */
export function classifySupervisorLost(input: {
  lease: WriteLease | null;
  apiBootId: string;
  role: 'trial' | 'active';
  draining: boolean;
}): SupervisorLostAction {
  if (input.role === 'trial') return 'retry_exit';
  const lease = input.lease;
  const me = lease?.holder?.apiBootId === input.apiBootId;
  if (me && (lease?.state === 'held' || lease?.state === 'releasing' || lease?.state === 'granted')) {
    return 'wait_bounded';
  }
  if (lease?.state === 'free' && !input.draining) return 'wait_bounded';
  return 'retry_exit';
}
