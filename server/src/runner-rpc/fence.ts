/**
 * Fencing predicate for API<->Runner RPC frames (pure).
 *
 * Every request/reverse frame carries the sender's cached `writeLease` epoch
 * and `apiBootId`. A frame is accepted only when:
 * - `writeEpoch` equals the cached lease epoch (otherwise `stale_epoch`),
 * - the cached lease holder matches `apiBootId` (otherwise `not_holder`),
 * - the lease is activated: `held` or `releasing` for API->Runner requests,
 *   strictly `held` for Runner->API reverse frames (`granted` and non-held
 *   reverse states are `not_activated`).
 *
 * `free` has no holder, so it fails with `not_holder`; `granted` has the new
 * holder but is not activated yet, so it fails with `not_activated`.
 */
import type { FenceRunnerRequestInput, FenceRunnerRequestResult, RunnerRpcFenceReason } from './types.js';

function deny(reason: RunnerRpcFenceReason): FenceRunnerRequestResult {
  return { ok: false, errorCode: 'write_lease_stale', reason };
}

export function fenceRunnerRequest(input: FenceRunnerRequestInput): FenceRunnerRequestResult {
  const { cachedLease, writeEpoch, apiBootId, direction } = input;
  if (writeEpoch !== cachedLease.epoch) return deny('stale_epoch');
  if (cachedLease.holder === null || cachedLease.holder.apiBootId !== apiBootId) return deny('not_holder');
  if (cachedLease.state === 'granted') return deny('not_activated');
  if (cachedLease.state === 'free') return deny('not_holder');
  if (direction === 'reverse' && cachedLease.state !== 'held') return deny('not_activated');
  return { ok: true };
}
