import type { BackgroundTaskInfo } from '@hermit/protocol';

/** Tasks that count as activity right now. */
export function runningTaskCount(tasks: BackgroundTaskInfo[] | undefined): number {
  return (tasks ?? []).filter((task) => task.status === 'running' && !task.ambient).length;
}

/** The run is over: nothing it owned can still be running. */
export function settleRunningTasks(tasks: BackgroundTaskInfo[], endedAt: string): BackgroundTaskInfo[] {
  let changed = false;
  const settled = tasks.map((task) => {
    if (task.status !== 'running') return task;
    changed = true;
    return { ...task, status: 'stopped' as const, endedAt: task.endedAt ?? endedAt };
  });
  return changed ? settled : tasks;
}

function timestamp(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(value);
}

/**
 * A resumed task keeps its taskId and opens a new run. The live record is not
 * the same run as a terminal transcript record, so the old end must not make
 * the new run look finished.
 *
 * Transcript tasks never carry a run id: the CLI only reports one on the live
 * task frames. A live running record therefore outranks a terminal transcript
 * record, which may be the previous run of the same agent. When both sides
 * name a run, the ids decide; timestamps are the last resort.
 */
function isNewerRun(live: BackgroundTaskInfo, transcript: BackgroundTaskInfo): boolean {
  if (live.runId && !transcript.runId) return true;
  if (live.runId && transcript.runId && live.runId !== transcript.runId) {
    return live.runId > transcript.runId;
  }
  const started = timestamp(live.startedAt);
  const ended = timestamp(transcript.endedAt);
  return Number.isFinite(started) && Number.isFinite(ended) && started > ended;
}

/** Which record owns the lifecycle state when the two disagree. */
function preferLive(live: BackgroundTaskInfo, transcript: BackgroundTaskInfo): boolean {
  const liveRunning = live.status === 'running';
  const transcriptRunning = transcript.status === 'running';
  if (liveRunning && !transcriptRunning) {
    // A stop receipt is stronger evidence than a level frame that missed it.
    // For a shell task there is no run id, so compare clocks: a terminal
    // record that ends after the live record began cannot be the live
    // record's earlier run. A live record with a run id is a resume and
    // keeps its own precedence.
    const ended = timestamp(transcript.endedAt);
    const started = timestamp(live.startedAt);
    if (!live.runId && Number.isFinite(ended) && (!Number.isFinite(started) || ended >= started)) return false;
    return isNewerRun(live, transcript);
  }
  if (!liveRunning && transcriptRunning) return true;
  if (liveRunning && transcriptRunning) return true;
  // Two terminal records: the later end is the one that happened last.
  const liveEnded = timestamp(live.endedAt);
  const transcriptEnded = timestamp(transcript.endedAt);
  if (Number.isFinite(liveEnded) && Number.isFinite(transcriptEnded)) {
    return liveEnded >= transcriptEnded;
  }
  return true;
}

function mergeTask(live: BackgroundTaskInfo, transcript: BackgroundTaskInfo): BackgroundTaskInfo {
  const useLive = preferLive(live, transcript);
  const winner = useLive ? live : transcript;
  const loser = useLive ? transcript : live;
  const merged: BackgroundTaskInfo = { ...winner };
  // Identity and launch metadata describe the same tool call across runs.
  if (!merged.toolUseId && loser.toolUseId) merged.toolUseId = loser.toolUseId;
  if (!merged.subagentType && loser.subagentType) merged.subagentType = loser.subagentType;
  if (!merged.parentTaskId && loser.parentTaskId) merged.parentTaskId = loser.parentTaskId;
  if (!merged.description && loser.description) merged.description = loser.description;
  if (!merged.command && loser.command) merged.command = loser.command;
  if (merged.ambient !== true && loser.ambient === true) merged.ambient = true;
  // Run-scoped counters stay with the winner: an old run's summary, exit code
  // or usage must not describe the new one.
  return merged;
}

/**
 * The run's live task list and the transcript's rebuilt list describe the same
 * objects from different sources. Deduplicate by taskId, let the newer run own
 * the lifecycle, and fill the metadata one side knows and the other does not.
 */
export function mergeTasks(
  live: BackgroundTaskInfo[] | undefined,
  transcript: BackgroundTaskInfo[] | undefined,
): BackgroundTaskInfo[] {
  const liveTasks = live ?? [];
  const transcriptTasks = transcript ?? [];
  if (transcriptTasks.length === 0) return liveTasks;
  if (liveTasks.length === 0) return transcriptTasks;

  const byId = new Map<string, { live?: BackgroundTaskInfo; transcript?: BackgroundTaskInfo }>();
  const order: string[] = [];
  const add = (task: BackgroundTaskInfo, side: 'live' | 'transcript') => {
    let entry = byId.get(task.taskId);
    if (!entry) {
      entry = {};
      byId.set(task.taskId, entry);
      order.push(task.taskId);
    }
    entry[side] = task;
  };
  for (const task of liveTasks) add(task, 'live');
  for (const task of transcriptTasks) add(task, 'transcript');

  const merged = order.map((taskId) => {
    const entry = byId.get(taskId)!;
    if (entry.live && entry.transcript) return mergeTask(entry.live, entry.transcript);
    return entry.live ?? entry.transcript!;
  });

  const running = merged.filter((task) => task.status === 'running');
  const settled = merged
    .filter((task) => task.status !== 'running')
    .sort((a, b) => {
      const at = timestamp(a.endedAt);
      const bt = timestamp(b.endedAt);
      if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return bt - at;
      return 0;
    });
  return [...running, ...settled];
}
