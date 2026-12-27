/**
 * One page-visibility question shared by the list, transcript and app shells.
 * Hidden pages keep their socket and state, but stop starting background
 * reads: every read deferred here is covered by the single visible catch-up
 * (ETag list refresh, tail watch reconfirmation, run snapshot, subagent
 * refetch).
 */
export function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}
