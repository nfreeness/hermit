/**
 * Pure write-lease state machine, epoch rules, fencing and crash-recovery
 * planning for the P2a Supervisor. No filesystem, process or IPC side effects.
 *
 * State graph: free -> granted -> held -> releasing -> free, plus the failure
 * edges granted -> free and held -> free (holder lost/revoked, epoch + 1).
 * Epoch changes only when the holder changes; held -> releasing and
 * granted -> held keep the epoch. Epochs are never reused.
 */
import type { WriteLease, WriteLeaseHolder, WriteLeaseState } from './schema.js';

export type LeaseEvent =
  | { type: 'grant'; holder: WriteLeaseHolder }
  | { type: 'activate' }
  | { type: 'drain' }
  | { type: 'release' }
  | { type: 'grant_failed' }
  | { type: 'revoke' };

export type LeaseTransitionResult = { ok: true; lease: WriteLease } | { ok: false; reason: 'illegal_transition' };

export function initialWriteLease(): WriteLease {
  return { epoch: 0, state: 'free', holder: null };
}

function cloneHolder(holder: WriteLeaseHolder | null): WriteLeaseHolder | null {
  return holder ? { apiBootId: holder.apiBootId, pid: holder.pid, buildKey: holder.buildKey } : null;
}

export function cloneWriteLease(lease: WriteLease): WriteLease {
  return { epoch: lease.epoch, state: lease.state, holder: cloneHolder(lease.holder) };
}

export function holderChanged(previous: WriteLeaseHolder | null, next: WriteLeaseHolder | null): boolean {
  if (previous === null || next === null) return previous !== next;
  return previous.apiBootId !== next.apiBootId || previous.pid !== next.pid || previous.buildKey !== next.buildKey;
}

/**
 * Apply one state-machine event. Illegal transitions are rejected unchanged;
 * the Supervisor only advances the lease through legal edges.
 */
export function transition(lease: WriteLease, event: LeaseEvent): LeaseTransitionResult {
  switch (event.type) {
    case 'grant': {
      if (lease.state !== 'free') return { ok: false, reason: 'illegal_transition' };
      return {
        ok: true,
        lease: { epoch: lease.epoch + 1, state: 'granted', holder: cloneHolder(event.holder) },
      };
    }
    case 'activate': {
      if (lease.state !== 'granted' || lease.holder === null) {
        return { ok: false, reason: 'illegal_transition' };
      }
      return { ok: true, lease: { epoch: lease.epoch, state: 'held', holder: cloneHolder(lease.holder) } };
    }
    case 'drain': {
      if (lease.state !== 'held' || lease.holder === null) {
        return { ok: false, reason: 'illegal_transition' };
      }
      return { ok: true, lease: { epoch: lease.epoch, state: 'releasing', holder: cloneHolder(lease.holder) } };
    }
    case 'release': {
      if (lease.state !== 'releasing') return { ok: false, reason: 'illegal_transition' };
      return { ok: true, lease: { epoch: lease.epoch + 1, state: 'free', holder: null } };
    }
    case 'grant_failed': {
      if (lease.state !== 'granted') return { ok: false, reason: 'illegal_transition' };
      return { ok: true, lease: { epoch: lease.epoch + 1, state: 'free', holder: null } };
    }
    case 'revoke': {
      if (lease.state !== 'held') return { ok: false, reason: 'illegal_transition' };
      return { ok: true, lease: { epoch: lease.epoch + 1, state: 'free', holder: null } };
    }
  }
}

export interface WriteLeasePush {
  type: 'api.writeLease';
  epoch: number;
  holder: WriteLeaseHolder | null;
  state: WriteLeaseState;
}

/**
 * Push value for a lease. `granted` carries the new holder; for that holder
 * it is equivalent to `api.grantWrite(G)`. `free` never carries a holder.
 */
export function writeLeasePush(lease: WriteLease): WriteLeasePush {
  return {
    type: 'api.writeLease',
    epoch: lease.epoch,
    holder: lease.state === 'free' ? null : cloneHolder(lease.holder),
    state: lease.state,
  };
}

export function isGrantWritePush(push: { state?: unknown; epoch?: unknown; holder?: unknown }): boolean {
  return (
    push.state === 'granted' &&
    typeof push.epoch === 'number' &&
    push.holder !== null &&
    typeof push.holder === 'object'
  );
}

export type FenceDeniedReason = 'stale_epoch' | 'not_holder' | 'not_activated';

export interface FenceRequestIdentity {
  apiBootId: string;
  writeEpoch: number;
}

export type FenceResult = { ok: true } | { ok: false; reason: FenceDeniedReason };

/**
 * Edge fencing: the request must carry the cached epoch, match the current
 * holder, and be in `held` or `releasing`. `granted` (not activated yet) is
 * rejected with `not_activated`. With `requireHeld`, only `held` passes (used
 * by holder-only control-plane requests such as interrupted.ack).
 */
export function fenceRequest(
  lease: WriteLease,
  request: FenceRequestIdentity,
  options: { requireHeld?: boolean } = {},
): FenceResult {
  if (request.writeEpoch !== lease.epoch) return { ok: false, reason: 'stale_epoch' };
  if (lease.holder === null || request.apiBootId !== lease.holder.apiBootId) {
    return { ok: false, reason: 'not_holder' };
  }
  if (lease.state === 'granted') return { ok: false, reason: 'not_activated' };
  if (lease.state === 'free') return { ok: false, reason: 'not_holder' };
  if (options.requireHeld && lease.state !== 'held') return { ok: false, reason: 'not_activated' };
  return { ok: true };
}

/** API-side writer gate predicate: holder, epoch and state in held/releasing. */
export function isWriterAllowed(lease: WriteLease, apiBootId: string, cachedEpoch?: number): boolean {
  const epochMatches = cachedEpoch === undefined || lease.epoch === cachedEpoch;
  return (
    epochMatches &&
    lease.holder !== null &&
    lease.holder.apiBootId === apiBootId &&
    (lease.state === 'held' || lease.state === 'releasing')
  );
}

/** API-side predicate used when accepting a lease push to raise write paths. */
export function canActivateLease(lease: WriteLease, apiBootId: string, expectedEpoch?: number): boolean {
  return (
    lease.state === 'granted' &&
    lease.holder !== null &&
    lease.holder.apiBootId === apiBootId &&
    (expectedEpoch === undefined || lease.epoch === expectedEpoch)
  );
}

export interface RecoveryApi {
  apiBootId: string;
  pid: number;
  buildKey?: string;
  role?: 'active' | 'trial' | 'draining';
  alive: boolean;
  /** pid + processStart + command role + apiBootId/buildKey all match. */
  identityMatches: boolean;
  /** False when the process is alive but unresponsive (wedged). */
  responsive?: boolean;
}

export interface RecoveryContext {
  /** Recorded active API (supervisor.json.api), if any. */
  recordedActiveApi?: { apiBootId: string; pid?: number; buildKey?: string } | null;
  /** Whether the recorded/attempt target release api+web directories are usable. */
  activeReleaseUsable?: boolean;
  /** Pending trial/switch attempt record; usable=false fails a granted collision. */
  attempt?: { apiBootId?: string; usable?: boolean } | null;
}

export type RecoveryAction = 'keep_held' | 'resume_releasing' | 'regrant_active' | 'start_new_api' | 'resume_granted';

export interface RecoveryCleanup {
  apiBootId: string;
  pid: number;
  action: 'terminate' | 'skip_identity_mismatch';
}

export interface RecoveryPlan {
  action: RecoveryAction;
  /** Lease to persist as the recovery result before further transitions. */
  lease: WriteLease;
  /** API targeted by keep/regrant/resume/spawn (null when spawning a new one). */
  targetApiBootId: string | null;
  /** A1: resend api.grantWrite(G) and api.writeLease(G, holder, 'granted'). */
  resendGrantWrite: boolean;
  /** Re-drain an alive releasing holder and wait for matching releaseWrite(E). */
  resendDrainWrite: boolean;
  /** Other live APIs to clean up; identity mismatches are never signalled. */
  cleanup: RecoveryCleanup[];
  releaseSource: 'recorded' | 'anchor';
}

function findApi(liveApis: RecoveryApi[], apiBootId: string | null): RecoveryApi | null {
  if (!apiBootId) return null;
  return liveApis.find((api) => api.apiBootId === apiBootId) ?? null;
}

function isUsableHolder(api: RecoveryApi | null): api is RecoveryApi {
  return api !== null && api.alive && api.identityMatches && api.responsive !== false;
}

function releaseSourceOf(context: RecoveryContext): 'recorded' | 'anchor' {
  return context.activeReleaseUsable === false ? 'anchor' : 'recorded';
}

function legacyCleanup(
  liveApis: RecoveryApi[],
  keepApiBootId: string | null,
  preserveApiBootIds: Array<string | null> = [],
): RecoveryCleanup[] {
  const preserved = new Set(preserveApiBootIds.filter((id): id is string => id !== null));
  return liveApis
    .filter((api) => api.alive && api.apiBootId !== keepApiBootId && !preserved.has(api.apiBootId))
    .map((api) => ({
      apiBootId: api.apiBootId,
      pid: api.pid,
      action: api.identityMatches ? 'terminate' : 'skip_identity_mismatch',
    }));
}

/**
 * Free branch recovery (F): a live recorded active API is re-granted through
 * grant F+1 -> reload -> activateWriter -> held; otherwise a new API is spawned
 * under the resolved activeRelease. Never treats a cached holder as held.
 */
function recoverFree(
  lease: WriteLease,
  liveApis: RecoveryApi[],
  context: RecoveryContext,
  excludeApiBootIds: string[] = [],
): RecoveryPlan {
  const recordedId = context.recordedActiveApi?.apiBootId ?? null;
  const candidate = findApi(liveApis, recordedId);
  const source = releaseSourceOf(context);
  if (
    recordedId &&
    isUsableHolder(candidate) &&
    !excludeApiBootIds.includes(candidate.apiBootId) &&
    candidate.role !== 'trial' &&
    candidate.role !== 'draining'
  ) {
    return {
      action: 'regrant_active',
      lease: cloneWriteLease(lease),
      targetApiBootId: candidate.apiBootId,
      resendGrantWrite: false,
      resendDrainWrite: false,
      cleanup: legacyCleanup(liveApis, candidate.apiBootId),
      releaseSource: source,
    };
  }
  return {
    action: 'start_new_api',
    lease: cloneWriteLease(lease),
    targetApiBootId: null,
    resendGrantWrite: false,
    resendDrainWrite: false,
    cleanup: legacyCleanup(liveApis, null),
    releaseSource: source,
  };
}

/**
 * Crash/restart recovery planner (architecture §3.3 write-lease table).
 *
 * Inputs are the recorded lease (or null when missing), all live API
 * processes with their identity verification result, and release/attempt
 * context. The planner never turns `releasing`, `free` or `granted` directly
 * into `held`; only `held` with a verified live holder stays held.
 */
export function planRecovery(
  recordedWriteLease: WriteLease | null,
  liveApis: RecoveryApi[],
  activeRelease: RecoveryContext = {},
): RecoveryPlan {
  const lease = recordedWriteLease ? cloneWriteLease(recordedWriteLease) : initialWriteLease();
  const holder = lease.holder;
  const holderApi = findApi(liveApis, holder?.apiBootId ?? null);
  const source = releaseSourceOf(activeRelease);

  if (lease.state === 'held') {
    if (holder && isUsableHolder(holderApi)) {
      return {
        action: 'keep_held',
        lease,
        targetApiBootId: holder.apiBootId,
        resendGrantWrite: false,
        resendDrainWrite: false,
        cleanup: legacyCleanup(liveApis, holder.apiBootId),
        releaseSource: source,
      };
    }
    // Holder dead, mismatched or wedged: revoke the old epoch, then run the
    // free branch for the remaining live APIs / activeRelease.
    const freed: WriteLease = { epoch: lease.epoch + 1, state: 'free', holder: null };
    return recoverFree(freed, liveApis, activeRelease);
  }

  if (lease.state === 'releasing') {
    if (holder && isUsableHolder(holderApi)) {
      return {
        action: 'resume_releasing',
        lease,
        targetApiBootId: holder.apiBootId,
        resendGrantWrite: false,
        resendDrainWrite: true,
        cleanup: legacyCleanup(liveApis, holder.apiBootId),
        releaseSource: source,
      };
    }
    const freed: WriteLease = { epoch: lease.epoch + 1, state: 'free', holder: null };
    return recoverFree(freed, liveApis, activeRelease);
  }

  if (lease.state === 'granted') {
    const attemptUsable = activeRelease.attempt?.usable !== false;
    // While a granted handoff is pending, the old active API may still be
    // alive as a read-only fallback; it is preserved (not signalled) unless
    // it is dead/mismatched/unresponsive, while only the granted holder is
    // the resend target (A1).
    const oldActiveId = activeRelease.recordedActiveApi?.apiBootId ?? null;
    const oldActiveApi = findApi(liveApis, oldActiveId);
    const preserveOldActive =
      oldActiveId !== null && oldActiveId !== holder?.apiBootId && isUsableHolder(oldActiveApi) ? [oldActiveId] : [];
    if (holder && isUsableHolder(holderApi) && attemptUsable) {
      return {
        action: 'resume_granted',
        lease,
        targetApiBootId: holder.apiBootId,
        resendGrantWrite: true,
        resendDrainWrite: false,
        cleanup: legacyCleanup(liveApis, holder.apiBootId, preserveOldActive),
        releaseSource: source,
      };
    }
    // Failure path: confirm the pending holder no longer writes (terminate if
    // alive & verified), commit free(G+1), then recover the old active API or
    // spawn a new API from activeRelease.
    const freed: WriteLease = { epoch: lease.epoch + 1, state: 'free', holder: null };
    const failedHolderId = holder?.apiBootId ?? null;
    // If the pending holder is also the recorded active API, it is excluded
    // from re-grant selection in this failure (confirm it stopped writing).
    return recoverFree(freed, liveApis, activeRelease, failedHolderId ? [failedHolderId] : []);
  }

  // free branch
  return recoverFree(lease, liveApis, activeRelease);
}

/** Required holder change check for tests / lifecycle assertions. */
export function assertEpochMonotonic(previous: WriteLease, next: WriteLease): boolean {
  const changed = holderChanged(previous.holder, next.holder);
  if (next.epoch < previous.epoch) return false;
  if (changed) return next.epoch === previous.epoch + 1;
  return next.epoch === previous.epoch;
}
