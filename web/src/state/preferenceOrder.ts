import type { Preferences } from '@hermit/protocol';

export type PreferenceSource = 'hello' | 'command' | 'failure' | 'external' | 'refresh';

export interface PreferenceRevision {
  epoch: string | null;
  revision: number;
}

export function preferenceRevision(preferences: Preferences | null | undefined): PreferenceRevision {
  return {
    epoch: typeof preferences?.preferencesEpoch === 'string' ? preferences.preferencesEpoch : null,
    revision: typeof preferences?.preferencesRevision === 'number' ? preferences.preferencesRevision : -1,
  };
}

/** Non-command snapshots never run while any preference write is in flight. */
export function shouldDeferForPending(source: PreferenceSource, pendingWrites: number): boolean {
  return source !== 'command' && source !== 'failure' && pendingWrites > 0;
}

/**
 * Whether a snapshot may replace account state. An epoch change is always
 * fresh. Without a usable revision (legacy `-1`) nothing is deduplicated.
 * A command response may share the revision of the broadcast it echoes; a
 * broadcast may not go backwards or repeat a revision already applied.
 */
export function shouldAcceptPreference(
  source: PreferenceSource,
  next: PreferenceRevision,
  lastEpoch: string | null | undefined,
  lastRevision: number,
): boolean {
  if (lastEpoch === undefined) return true;
  if (next.epoch !== lastEpoch) return true;
  if (next.revision < 0) return true;
  // A failed-write refetch is authoritative exactly like a command response:
  // when the server revision did not move it is still the rollback snapshot.
  if (source === 'command' || source === 'failure') return next.revision >= lastRevision;
  return next.revision > lastRevision;
}

/** Keep the newest snapshot seen while preference writes were pending. */
export function shouldReplaceDeferred(current: Preferences | null, next: Preferences): boolean {
  if (!current) return true;
  const previous = preferenceRevision(current);
  const incoming = preferenceRevision(next);
  return incoming.epoch !== previous.epoch || incoming.revision >= previous.revision;
}

/** What to do with a response when its ticket settles. */
export function settlePreferenceAction(
  optimistic: boolean,
  ticket: number,
  latestTicket: number,
  hasOptimisticPending: boolean,
): 'apply' | 'defer' {
  if (optimistic) return ticket === latestTicket ? 'apply' : 'defer';
  return hasOptimisticPending ? 'defer' : 'apply';
}

/** What to do with the refetched snapshot after a write failure. */
export function failurePreferenceAction(
  ticket: number,
  latestTicket: number,
  hasOtherOptimisticPending: boolean,
): 'apply' | 'defer' {
  return ticket === latestTicket && !hasOtherOptimisticPending ? 'apply' : 'defer';
}
