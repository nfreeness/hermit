/**
 * Aggregate counters for `POST /api/sessions/changes`.
 *
 * Multiple windows receive the same `sessions_changed` broadcast and ask for
 * the same ids at the same revision. Requests that arrive while a build is in
 * flight share that build instead of repeating the projection and project
 * listing. Counters stay numeric and aggregate-only for the perf snapshot.
 */
export interface SessionsChangesStats {
  requests: number;
  builds: number;
  coalesced: number;
  projectsCalls: number;
  inFlight: number;
  maxInFlight: number;
}

const stats: SessionsChangesStats = {
  requests: 0,
  builds: 0,
  coalesced: 0,
  projectsCalls: 0,
  inFlight: 0,
  maxInFlight: 0,
};

export function recordSessionsChangesRequest(): void {
  stats.requests += 1;
}

export function recordSessionsChangesBuildStart(): void {
  stats.builds += 1;
  stats.inFlight += 1;
  if (stats.inFlight > stats.maxInFlight) stats.maxInFlight = stats.inFlight;
}

export function recordSessionsChangesBuildEnd(): void {
  stats.inFlight = Math.max(0, stats.inFlight - 1);
}

export function recordSessionsChangesCoalesced(): void {
  stats.coalesced += 1;
}

export function recordSessionsChangesProjectsCall(): void {
  stats.projectsCalls += 1;
}

export function sessionsChangesStats(): SessionsChangesStats {
  return { ...stats };
}

/**
 * Unambiguous in-flight key for a revision + id set. JSON quoting keeps ids
 * that contain the old delimiter (NUL) from colliding with another set.
 */
export function sessionsChangesFlightKey(revision: number, ids: readonly string[]): string {
  return JSON.stringify([revision, [...ids].sort()]);
}

export function __resetSessionsChangesStatsForTests(): void {
  stats.requests = 0;
  stats.builds = 0;
  stats.coalesced = 0;
  stats.projectsCalls = 0;
  stats.inFlight = 0;
  stats.maxInFlight = 0;
}
