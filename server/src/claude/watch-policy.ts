/**
 * Which reader a transcript write wakes.
 *
 * A live run refreshes its own session at adoption and at `turn_end`, and the
 * watcher staying out of its way is what keeps a streaming turn from being
 * reparsed on every write. The exception is a run the projection does not list
 * yet: until its first substantive rows are parsed the sidebar has nothing to
 * show, and no later notification is guaranteed before the turn ends.
 *
 * A subagent file never changes the parent transcript, so it only wakes the
 * agent list — and never while the parent run owns its own refreshes.
 */
export type WatchTarget = 'skip' | 'subagent' | 'session';

export function watchTarget(input: { running: boolean; subagentFile: boolean; listed: boolean }): WatchTarget {
  if (input.subagentFile) return input.running ? 'skip' : 'subagent';
  if (input.running && input.listed) return 'skip';
  return 'session';
}
