import {
  parseInstanceLock as platformParseInstanceLock,
  recordedProcessStatus as platformRecordedProcessStatus,
  type ClaimLookup,
  type ClaimStatus,
  type InstanceLockRecord,
  type RecordedOwner,
} from '@hermit/platform/identity';

/**
 * Thin re-export of the shared process identity implementation.
 *
 * The single implementation lives in `@hermit/platform/identity`; the desktop
 * main bundle and `desktop/scripts/install.mjs` (direct Node import, type
 * stripping) both resolve it here so there is no second copy of `ps` / `/proc`
 * / CIM parsing or ownership-file classification.
 */
export {
  IDENTITY_START_SLACK_MS,
  clearStaleInstanceLock,
  isHermitServerCommand,
  /** @public Retained desktop re-export surface. */
  isProcessAlive,
  parseLstart,
  processIdentityOf,
} from '@hermit/platform/identity';
export type { ProcessIdentity } from '@hermit/platform/identity';

export type { ClaimLookup, ClaimStatus, InstanceLockRecord, RecordedOwner };

export function recordedProcessStatus(
  record: RecordedOwner,
  options: { requireHermitCommand: boolean },
  lookup?: ClaimLookup,
): ClaimStatus {
  return platformRecordedProcessStatus(record, options, lookup);
}

export function parseInstanceLock(raw: unknown): InstanceLockRecord | null {
  return platformParseInstanceLock(raw);
}
