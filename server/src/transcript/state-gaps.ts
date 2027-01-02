/**
 * Server-side dirty-gap markers for the independent state plane. A state
 * notification that could not be delivered or assembled marks its session;
 * the next state frame or HTTP state snapshot for that session carries
 * `stateGap: true` so the client refetches once. In-memory only: a process
 * restart resets orders and reconnect reconciliation takes over.
 */
const gaps = new Set<string>();

export function markStateGap(sessionId: string): void {
  if (sessionId) gaps.add(sessionId);
}

export function hasStateGap(sessionId: string): boolean {
  return gaps.has(sessionId);
}

/** Read and clear the session's gap marker (the caller carries it once). */
export function consumeStateGap(sessionId: string): boolean {
  if (!gaps.has(sessionId)) return false;
  gaps.delete(sessionId);
  return true;
}

export function clearAllStateGapsForTests(): void {
  gaps.clear();
}
