import type { BackgroundTaskInfo } from '@hermit/protocol';

/** Who can still own a transcript task, and therefore prove it is alive. */
export interface TaskLiveness {
  /** A writer holds the session: a Hermit run or a live external process. */
  alive: boolean;
  /** When the writer that owns the session started: a Hermit run, or the live
   * external process named by the registry. */
  ownerStartedAt: string | null;
  /** When the current session last resumed each agent, by task id. */
  resumedAt?: ReadonlyMap<string, string>;
}

/**
 * The start of the writer that owns a session. A Hermit run is the precise
 * boundary; for an external process the registry's start time plays the same
 * role.
 */
export function writerStartedAt(
  runStartedAt: string | null,
  external: { alive: boolean; startedAt: number | null } | null,
): string | null {
  if (runStartedAt) return runStartedAt;
  const startedAt = external?.alive ? external.startedAt : null;
  if (!startedAt || !Number.isFinite(startedAt) || startedAt <= 0) return null;
  return new Date(startedAt).toISOString();
}

/** Whether `at` is at or after `owner`; null when either time is unusable. */
function atOrAfter(at: string | null | undefined, owner: string | null): boolean | null {
  if (!at || !owner) return null;
  const value = Date.parse(at);
  const boundary = Date.parse(owner);
  if (!Number.isFinite(value) || !Number.isFinite(boundary)) return null;
  return value >= boundary;
}

/**
 * The transcript keeps saying `running` after the process is gone. Settle those
 * records in a copy for this response only: the parser cache is shared across
 * requests, so rewriting it here would leak one reader's liveness into the
 * next reader's view.
 *
 * A task is live only when the current writer can own it — it started at or
 * after the run/process start, or that writer resumed it with SendMessage. An
 * earlier writer's process is gone, so its tasks are stopped even while the
 * session itself has a new writer. When ownership cannot be established, the
 * task becomes `unknown`, which is honest about the process having outlived the
 * evidence.
 */
export function settleStaleTasks(
  tasks: BackgroundTaskInfo[] | undefined,
  liveness: TaskLiveness,
): BackgroundTaskInfo[] | undefined {
  if (!tasks) return tasks;
  const { alive, ownerStartedAt, resumedAt } = liveness;
  let changed = false;
  const settled = tasks.map((task) => {
    if (task.status !== 'running') return task;

    // A resumed local agent is a new run of the same task; its transcript start
    // still points at the old run, so the resume time is the only ownership
    // evidence for it.
    const resume = task.taskType === 'local_agent' ? (resumedAt?.get(task.taskId) ?? null) : null;
    const resumeOwned = atOrAfter(resume, ownerStartedAt);
    if (alive && resumeOwned === true) return task;

    const startedOwned = atOrAfter(task.startedAt, ownerStartedAt);
    if (alive && startedOwned === true) return task;

    changed = true;
    // A resume exists but cannot be dated: it may well own the task now.
    if (alive && resume && resumeOwned === null) {
      return { ...task, status: 'unknown' as const, terminalReason: 'unknown' as const };
    }
    // The writer is gone, or this task predates the writer that owns the
    // session now; either way its process cannot still be running it.
    if (!alive || startedOwned === false) {
      return {
        ...task,
        status: 'stopped' as const,
        terminalReason: 'stopped' as const,
        endedAt: task.endedAt ?? new Date().toISOString(),
      };
    }
    // No owner, no start time, an unparseable time, or a resume we cannot
    // attribute: nothing proves either end.
    return { ...task, status: 'unknown' as const, terminalReason: 'unknown' as const };
  });
  return changed ? settled : tasks;
}
