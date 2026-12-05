import type { BackgroundTaskInfo, TaskOutput } from '@hermit/protocol';

/** What a harness can say about a request to stop one task. */
export type TaskStopOutcome =
  /** The runtime accepted the stop; the task is marked stopped right away. */
  | 'stopped'
  /** The runtime does not own this task any more; there is nothing to stop. */
  | 'gone'
  /** This runtime has no way to stop the task (for example, no live process). */
  | 'unsupported';

/**
 * One harness's background-task inventory.
 *
 * Live changes travel as `background_tasks` messages: every message replaces
 * the reader's list, so the run manager already has a level signal for clients.
 * This source is the read side of the same inventory. `snapshot` is the
 * in-memory level state; `refresh` asks the runtime again and is what a
 * reconnect (or a restarted server with a live run) reads.
 *
 * A harness that starts no background work leaves the field off its
 * `RunHandle`; the run manager then reports `unsupported` for a stop and no
 * tasks for the panel.
 */
export interface BackgroundTaskSource {
  /** Every task this run has seen, settled history included, in panel order. */
  snapshot(): BackgroundTaskInfo[];

  /**
   * Ask the runtime again (a level read). Returns null when it cannot be
   * queried right now — no live process, or a runtime without the method.
   * Callers fall back to `snapshot` and mark the records stale.
   */
  refresh(): Promise<BackgroundTaskInfo[] | null>;

  /** Stop one task through the runtime's own stop method. */
  stop(taskId: string): Promise<TaskStopOutcome>;

  /** Read the end of one task's output, when the runtime keeps a stream. */
  output(taskId: string): Promise<TaskOutput | null>;

  /** Running tasks that count as activity, ambient watchers excluded. */
  runningCount(): number;

  /** Tasks the process still owns, including ones already marked stopped. */
  liveCount(): number;
}
