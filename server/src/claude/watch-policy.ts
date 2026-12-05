/**
 * Which reader a transcript write wakes.
 *
 * Every write is observed: a live run's transcript can gain a title row the
 * run itself does not report, so staying out of its way entirely would leave
 * that title stale. The read model then decides from the appended bytes
 * whether the write needs a parse (`read-model/freshness.ts`); ordinary turn
 * content still refreshes at adoption and `turn_end`, not on every row.
 *
 * A subagent file never changes the parent transcript, so it only wakes the
 * agent list — and never while the parent run owns its own refreshes.
 */
type WatchTarget = 'skip' | 'subagent' | 'session';

export function watchTarget(input: { running: boolean; subagentFile: boolean }): WatchTarget {
  if (input.subagentFile) return input.running ? 'skip' : 'subagent';
  return 'session';
}
