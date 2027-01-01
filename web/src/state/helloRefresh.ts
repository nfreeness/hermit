/**
 * Decisions for the work a WebSocket `hello` asks the client to repeat.
 *
 * The initial page load already reads the list and prompt library. The first
 * hello arrives while those requests are in flight or after they finish, so
 * refetching unconditionally duplicates the whole first screen; a reconnect
 * still has to catch up because broadcasts may have been missed.
 */

export interface HelloListRefreshState {
  completedRevision: number | null;
  helloRevision: number | undefined;
  hasInFlight: boolean;
  hasPendingDelta: boolean;
  hasPendingChanges: boolean;
}

/** Whether a hello must start a new full list read. */
export function helloNeedsListRefresh(state: HelloListRefreshState): boolean {
  if (state.hasInFlight || state.hasPendingDelta || state.hasPendingChanges) return true;
  if (typeof state.helloRevision !== 'number' || state.completedRevision === null) return true;
  return state.completedRevision < state.helloRevision;
}

export type SystemPromptsFetchState = 'idle' | 'pending' | 'done';

/**
 * Whether a hello should refetch the prompt library. The first hello reuses
 * the mount-time read unless it failed; every reconnect reads again because
 * another window may have changed the library while the socket was down.
 */
export function helloNeedsSystemPromptRefresh(helloCount: number, fetchState: SystemPromptsFetchState): boolean {
  return helloCount > 1 || fetchState === 'idle';
}
