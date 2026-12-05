/**
 * What the conversation is doing right now, for the goal bar.
 *
 * The four states carry different user intents, so one boolean cannot express
 * them: a turn can be generating, a run can be waiting on its background tasks,
 * the session can be idle, or another process can own it. Only the first two
 * are work this window is driving; `external` is honest observation, not a
 * pause the user can resume.
 */
export type RunActivity = 'generating' | 'waiting-background' | 'idle' | 'external';

interface RunActivityInput {
  /** A run of this server currently owns the session. */
  hasRun: boolean;
  /** The turn is over but the run stays open on background work. */
  paused: boolean;
  /**
   * Another process's hold on the session. Only consulted when this instance
   * has no run; a local run always wins.
   */
  external?: { running?: boolean; held?: boolean } | null;
}

export function sessionActivity({ hasRun, paused, external }: RunActivityInput): RunActivity {
  if (hasRun) return paused ? 'waiting-background' : 'generating';
  if (external && (external.running || external.held)) return 'external';
  return 'idle';
}

/**
 * Whether the goal is still moving: a generating turn, background work owned
 * by this run, or another process's turn. Idle is the only resting state.
 */
export function activityIsWork(activity: RunActivity): boolean {
  return activity !== 'idle';
}
