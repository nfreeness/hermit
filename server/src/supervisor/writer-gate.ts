/**
 * Process-local writer gate shared by every persistent write path in the API
 * role. Legacy (non-supervised) processes never install the gate and stay
 * writable. A supervised API installs it before boot; from then on writes are
 * allowed only while this apiBootId is the current holder of the write lease
 * in `held`/`releasing`, or during the short local grant-startup window after
 * `api.grantWrite(epoch)` while the holder reloads state before replying
 * `api.activateWriter(epoch)`.
 *
 * HTTP routes distinguish the normal draining path of an old holder
 * (`api_draining`) from a trial / never-authorized API (`api_not_writer`).
 */
import type { WriteLease } from './schema.js';
import { cloneWriteLease, isWriterAllowed } from './write-lease.js';

export type WriterGateDeniedCode = 'api_draining' | 'api_not_writer';

export class WriterGateError extends Error {
  readonly code: WriterGateDeniedCode;

  constructor(code: WriterGateDeniedCode = 'api_not_writer') {
    super(code);
    this.name = 'WriterGateError';
    this.code = code;
  }
}

interface GateState {
  installed: boolean;
  apiBootId: string | null;
  lease: WriteLease | null;
  /** This process has been holder at least once (`held`/`releasing`). */
  hasHeld: boolean;
  /** Normal draining/ex-holder path: HTTP writes answer api_draining. */
  draining: boolean;
  /** Local grant epoch accepted for reload before activateWriter. */
  grantEpoch: number | null;
}

const state: GateState = {
  installed: false,
  apiBootId: null,
  lease: null,
  hasHeld: false,
  draining: false,
  grantEpoch: null,
};

export function installWriterGate(apiBootId: string): void {
  state.installed = true;
  state.apiBootId = apiBootId;
  state.lease = null;
  state.hasHeld = false;
  state.draining = false;
  state.grantEpoch = null;
}

export function resetWriterGateForTests(): void {
  state.installed = false;
  state.apiBootId = null;
  state.lease = null;
  state.hasHeld = false;
  state.draining = false;
  state.grantEpoch = null;
}

export function isWriterGateInstalled(): boolean {
  return state.installed;
}

export function getWriterLease(): WriteLease | null {
  return state.lease ? cloneWriteLease(state.lease) : null;
}

/**
 * Accept the authoritative lease from a Supervisor handshake/push. Older
 * epochs are ignored (epochs are never reused); a mismatched holder clears any
 * local grant window. Returns the lease now in effect.
 */
export function acceptWriteLease(next: WriteLease): WriteLease {
  const current = state.lease;
  if (current && next.epoch < current.epoch) return cloneWriteLease(current);
  const lease = cloneWriteLease(next);
  state.lease = lease;
  const me = state.apiBootId;
  const isMe = me !== null && lease.holder !== null && lease.holder.apiBootId === me;
  if (isMe && (lease.state === 'held' || lease.state === 'releasing')) {
    state.hasHeld = true;
  }
  if (isMe && (lease.state === 'held' || lease.state === 'granted')) {
    // Reclaiming the lease in the same process (regrant / keep_held) resets
    // the sticky draining flag; HTTP still refuses granted until activated.
    state.draining = false;
  } else if (isMe && lease.state === 'releasing') {
    state.draining = true;
  } else if (state.hasHeld && (lease.state === 'free' || !isMe)) {
    // Once an old holder has been drained/released/revoked it stays on the
    // draining response path, never api_not_writer.
    state.draining = true;
  }
  if (!(isMe && lease.state === 'granted') || state.grantEpoch !== lease.epoch) {
    state.grantEpoch = null;
  }
  if (lease.state === 'free' || !isMe) state.grantEpoch = null;
  return cloneWriteLease(lease);
}

/** Mark the local reload window for a granted lease to this process. */
export function beginGrantAcceptance(epoch: number): boolean {
  const lease = state.lease;
  if (
    !state.installed ||
    !lease ||
    lease.epoch !== epoch ||
    lease.state !== 'granted' ||
    lease.holder === null ||
    lease.holder.apiBootId !== state.apiBootId
  ) {
    return false;
  }
  state.grantEpoch = epoch;
  return true;
}

export function clearGrantAcceptance(): void {
  state.grantEpoch = null;
}

export function markWriterDraining(): void {
  state.draining = true;
}

/** True only when `held` or `releasing` and matching holder/epoch. */
export function isActiveWriter(): boolean {
  if (!state.installed) return true;
  const lease = state.lease;
  const me = state.apiBootId;
  if (!lease || !me) return false;
  return isWriterAllowed(lease, me);
}

/** True when `held` (not releasing) for this process. */
export function isHeldWriter(): boolean {
  if (!state.installed) return true;
  const lease = state.lease;
  const me = state.apiBootId;
  return lease !== null && me !== null && lease.state === 'held' && lease.holder?.apiBootId === me;
}

/** True once this process has held the lease and is draining/released. */
export function isWriterGateDraining(): boolean {
  if (!state.installed) return false;
  if (state.draining) return true;
  if (!state.hasHeld) return false;
  const lease = state.lease;
  if (!lease) return false;
  // Historical holder only maps to api_draining while it is actually
  // releasing or already free; a fresh grant/held to this process clears it.
  if (lease.state === 'free') return true;
  return lease.state === 'releasing' && lease.holder?.apiBootId === state.apiBootId;
}

/**
 * Gate predicate for persistent writes (files, SQLite writers, outbox ack,
 * audit, boot marker). Legacy processes are always allowed.
 */
export function canWritePersistentState(): boolean {
  if (!state.installed) return true;
  if (isActiveWriter()) return true;
  const lease = state.lease;
  return (
    lease !== null &&
    lease.state === 'granted' &&
    lease.holder?.apiBootId === state.apiBootId &&
    state.grantEpoch === lease.epoch
  );
}

/** Throws WriterGateError unless persistent writes are currently allowed. */
export function assertCanWritePersistentState(): void {
  if (canWritePersistentState()) return;
  throw new WriterGateError(isWriterGateDraining() ? 'api_draining' : 'api_not_writer');
}

/**
 * HTTP/new-write rejection code; null means the write is allowed.
 * Normal public draining (old holder in releasing or already released) is
 * `api_draining`; a trial or never-authorized API is `api_not_writer`.
 */
export function writerGateDeniedCode(): WriterGateDeniedCode | null {
  if (!state.installed) return null;
  if (isHeldWriter() && !state.draining) return null;
  if (isWriterGateDraining()) return 'api_draining';
  return 'api_not_writer';
}

/** Whether a request from this process carries the current control identity. */
export function currentWriteIdentity(): { apiBootId: string; writeEpoch: number } | null {
  if (!state.installed || !state.apiBootId || !state.lease) return null;
  return { apiBootId: state.apiBootId, writeEpoch: state.lease.epoch };
}
