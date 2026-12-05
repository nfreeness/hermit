import type { BackgroundTaskInfo, BackgroundTaskStatus } from '@hermit/protocol';

/**
 * The CLI's task state for one run.
 *
 * `background_tasks_changed` is a level signal with replace semantics, so it is
 * the source of truth for the live set. It lacks the metadata the edges carry
 * (`tool_use_id`, `run_id`, settlement status), so the tracker also observes
 * `task_started` / `task_updated` / `task_progress` / `task_notification`.
 *
 * Settled tasks are retained: the tasks panel must be able to say what finished
 * and how. Only `running` tasks keep the run open; history never does.
 */
interface TaskRecord extends BackgroundTaskInfo {
  /** False for a foreground task that never moved to the background. */
  background: boolean;
  /** Insertion order, so records without timestamps still sort stably. */
  order: number;
  /**
   * Where the CLI wrote a shell/Monitor task's output. The notification names
   * it once the task settles; it is read on demand and never broadcast.
   */
  outputFile?: string;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Commands ride every task snapshot; a huge heredoc must not do so whole. */
const MAX_COMMAND_CHARS = 8 * 1024;

function commandText(value: unknown): string {
  const command = text(value);
  return command.length > MAX_COMMAND_CHARS ? `${command.slice(0, MAX_COMMAND_CHARS)}…` : command;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isoFromEpoch(value: unknown): string | null {
  const ms = finite(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function statusFrom(value: unknown): BackgroundTaskStatus | null {
  if (value === 'completed') return 'completed';
  if (value === 'failed' || value === 'error') return 'failed';
  if (value === 'stopped' || value === 'killed') return 'stopped';
  if (value === 'running' || value === 'pending' || value === 'paused') return 'running';
  return null;
}

function countFrom(value: unknown): number | null {
  return finite(value);
}

function publicTask(record: TaskRecord): BackgroundTaskInfo {
  const { background: _background, order: _order, outputFile: _outputFile, ...task } = record;
  return { ...task };
}

/**
 * The SDK guarantees run ids of one task sort in the order the runs opened.
 * A frame naming an older run is late and must not overwrite a resumed run.
 */
function isOlderRun(record: TaskRecord, runId: string): boolean {
  return Boolean(record.runId && runId && runId < record.runId);
}

/** A newer run starts clean: no stale terminal fields from the previous run. */
function beginRun(record: TaskRecord, runId: string): void {
  if (!runId || record.runId === runId) return;
  record.runId = runId;
  record.status = 'running';
  record.endedAt = null;
  record.summary = undefined;
  record.error = undefined;
  record.exitCode = null;
  record.outputFile = undefined;
}

function inferTaskType(summary: string): string | null {
  if (/^Background command\b/i.test(summary)) return 'local_bash';
  if (/^Monitor\b/i.test(summary)) return 'monitor';
  if (/^Agent\b/i.test(summary)) return 'local_agent';
  if (/^Workflow\b/i.test(summary)) return 'local_workflow';
  return null;
}

function inferDescription(summary: string): string {
  const quoted = /"([^"]+)"/.exec(summary)?.[1]?.trim();
  return quoted || summary;
}

/** Level entries carry the live set but not the edge metadata. */
function infoFrom(raw: unknown): {
  taskId: string;
  taskType: string;
  description: string;
  subagentType?: string;
  parentTaskId?: string;
  ambient?: boolean;
  runId?: string;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const task = raw as Record<string, unknown>;
  const taskId = text(task.task_id);
  if (!taskId) return null;
  const subagentType = text(task.subagent_type);
  const parentTaskId = text(task.parent_task_id);
  const runId = text(task.run_id);
  return {
    taskId,
    taskType: text(task.task_type) || (subagentType ? 'local_agent' : 'task'),
    description: text(task.description),
    ...(subagentType ? { subagentType } : {}),
    ...(parentTaskId ? { parentTaskId } : {}),
    ...(runId ? { runId } : {}),
    ...(task.ambient === true ? { ambient: true } : {}),
  };
}

export class BackgroundTaskTracker {
  private known = new Map<string, TaskRecord>();
  private live = new Set<string>();
  /**
   * Commands seen on a tool call before the CLI named its task. A task's
   * `task_started` carries `tool_use_id`, not the input; this map bridges the
   * two so the panel can show `$ ping -c 380 127.0.0.1`.
   */
  private commands = new Map<string, string>();
  /** Commands keyed by task id, learned from the launch result. */
  private taskCommands = new Map<string, string>();
  private level = false;
  private nextOrder = 0;

  /**
   * A launch result names the task id before the task itself starts. The
   * command travels with the tool call, so join them here when the CLI's
   * `task_started` does not repeat `tool_use_id`.
   */
  observeTaskCommand(taskId: unknown, command: unknown): boolean {
    const id = text(taskId);
    const value = commandText(command);
    if (!id || !value) return false;
    this.taskCommands.delete(id);
    this.taskCommands.set(id, value);
    while (this.taskCommands.size > 500) {
      const oldest = this.taskCommands.keys().next().value;
      if (oldest === undefined) break;
      this.taskCommands.delete(oldest);
    }
    const record = this.known.get(id);
    if (!record || record.command === value) return false;
    record.command = value;
    return true;
  }

  /** A tool call's command; later `task_started` frames attach it by tool id. */
  observeCommand(toolUseId: unknown, command: unknown): boolean {
    const id = text(toolUseId);
    const value = commandText(command);
    if (!id || !value) return false;
    this.commands.delete(id);
    this.commands.set(id, value);
    while (this.commands.size > 500) {
      const oldest = this.commands.keys().next().value;
      if (oldest === undefined) break;
      this.commands.delete(oldest);
    }
    let changed = false;
    for (const record of this.known.values()) {
      if (record.toolUseId !== id || record.command === value) continue;
      record.command = value;
      changed = true;
    }
    return changed;
  }

  /** A `background_tasks_changed` payload replaces the live set. */
  replace(raw: unknown): void {
    const next = new Set<string>();
    for (const entry of Array.isArray(raw) ? raw : []) {
      const info = infoFrom(entry);
      if (!info) continue;
      let record = this.known.get(info.taskId);
      if (!record) {
        record = {
          taskId: info.taskId,
          taskType: info.taskType,
          description: info.description,
          status: 'running',
          background: true,
          order: this.nextOrder++,
          startedAt: new Date().toISOString(),
          ...(info.subagentType ? { subagentType: info.subagentType } : {}),
          ...(info.parentTaskId ? { parentTaskId: info.parentTaskId } : {}),
          ...(info.runId ? { runId: info.runId } : {}),
          ...(info.ambient ? { ambient: true } : {}),
        };
        this.known.set(info.taskId, record);
      } else {
        // The level is authoritative for membership, but it does not repeat
        // edge metadata. Keep what the edges taught us.
        if (info.description) record.description = info.description;
        if (info.subagentType) record.subagentType = info.subagentType;
        if (info.parentTaskId) record.parentTaskId = info.parentTaskId;
        if (info.ambient) record.ambient = true;
        if (info.runId && !isOlderRun(record, info.runId)) beginRun(record, info.runId);
        // The level is a set of task ids, not a status: a stop's own
        // bookkeeping frame still carries the task it just settled, so
        // membership must not revive a terminal record (and wipe its summary)
        // before the frame drops it. A genuine restart arrives as a new run id
        // (`beginRun`) or as a fresh `task_started`.
      }
      record.background = true;
      next.add(info.taskId);
    }

    for (const taskId of this.live) {
      if (next.has(taskId)) continue;
      const record = this.known.get(taskId);
      if (!record) continue;
      // A task leaves the level after its notification. If no notification
      // arrived, the process-level disappearance is the only evidence we have.
      if (record.ambient) {
        // A watcher is not history; nothing shows its terminal state.
        this.known.delete(taskId);
        continue;
      }
      if (record.status === 'running') {
        record.status = 'stopped';
        record.endedAt = new Date().toISOString();
      }
    }
    this.live = next;
    this.level = true;
  }

  /**
   * `task_started` always updates metadata, even after the level signal made
   * the live set authoritative. Returns whether anything observable changed.
   */
  observeStart(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const task = raw as Record<string, unknown>;
    const taskId = text(task.task_id);
    if (!taskId) return false;
    const runId = text(task.run_id);
    const subagentType = text(task.subagent_type);
    const parentTaskId = text(task.parent_task_id);
    const toolUseId = text(task.tool_use_id);
    const command = commandText(
      text(task.command) || (toolUseId ? this.commands.get(toolUseId) : '') || this.taskCommands.get(taskId) || '',
    );
    const background = task.is_backgrounded !== false;
    const description = text(task.description);

    let record = this.known.get(taskId);
    if (!record) {
      record = {
        taskId,
        taskType: text(task.task_type) || (subagentType ? 'local_agent' : 'task'),
        description,
        status: 'running',
        background,
        order: this.nextOrder++,
        startedAt: new Date().toISOString(),
        ...(runId ? { runId } : {}),
        ...(subagentType ? { subagentType } : {}),
        ...(parentTaskId ? { parentTaskId } : {}),
        ...(task.ambient === true ? { ambient: true } : {}),
        ...(toolUseId ? { toolUseId } : {}),
        ...(command ? { command } : {}),
      };
      this.known.set(taskId, record);
    } else {
      if (isOlderRun(record, runId)) return false;
      if (runId && record.runId !== runId) beginRun(record, runId);
      if (description) record.description = description;
      if (subagentType) record.subagentType = subagentType;
      if (parentTaskId) record.parentTaskId = parentTaskId;
      if (text(task.task_type)) record.taskType = text(task.task_type);
      if (toolUseId) record.toolUseId = toolUseId;
      if (command) record.command = command;
      if (task.ambient === true) record.ambient = true;
      record.background = background || record.background;
      record.status = 'running';
      record.endedAt = null;
    }
    if (record.background) this.live.add(taskId);
    else this.live.delete(taskId);
    return true;
  }

  /** `task_updated.patch` merged into the record. */
  observeUpdate(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const task = raw as Record<string, unknown>;
    const taskId = text(task.task_id);
    const patch = task.patch as Record<string, unknown> | undefined;
    if (!taskId || !patch) return false;
    const runId = text(task.run_id);
    let record = this.known.get(taskId);
    if (!record) {
      // A backgrounded foreground task can arrive as an update after its
      // start was seen but not stored. Only promote when the patch says so.
      if (patch.is_backgrounded !== true) return false;
      record = {
        taskId,
        taskType: 'task',
        description: text(patch.description),
        status: 'running',
        background: true,
        order: this.nextOrder++,
        startedAt: new Date().toISOString(),
        ...(runId ? { runId } : {}),
      };
      this.known.set(taskId, record);
    } else {
      if (isOlderRun(record, runId)) return false;
      if (runId && record.runId !== runId) beginRun(record, runId);
    }

    if (typeof patch.description === 'string' && patch.description.trim()) {
      record.description = patch.description.trim();
    }
    if (typeof patch.error === 'string' && patch.error.trim()) {
      record.error = patch.error.trim();
    }
    const endTime = isoFromEpoch(patch.end_time);
    if (endTime) record.endedAt = endTime;
    const nextStatus = statusFrom(patch.status);
    if (nextStatus) {
      record.status = nextStatus;
      if (nextStatus !== 'running') {
        record.endedAt = record.endedAt ?? new Date().toISOString();
        this.live.delete(taskId);
        // An ambient watcher is a panel note, not history: a settle through an
        // update (the notification may be lost) removes it entirely.
        if (record.ambient) {
          this.known.delete(taskId);
          return true;
        }
      } else if (record.background) {
        this.live.add(taskId);
      }
    }
    if (patch.is_backgrounded === true) {
      record.background = true;
      if (record.status === 'running') this.live.add(taskId);
    }
    return true;
  }

  /** `task_progress` is advisory; it never changes the lifecycle. */
  observeProgress(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const task = raw as Record<string, unknown>;
    const taskId = text(task.task_id);
    if (!taskId) return false;
    const record = this.known.get(taskId);
    if (!record) return false;
    const runId = text(task.run_id);
    if (isOlderRun(record, runId)) return false;
    if (runId && record.runId !== runId) beginRun(record, runId);

    let changed = false;
    const progress = text(task.summary) || text(task.last_tool_name);
    if (progress && progress !== record.progress) {
      record.progress = progress;
      changed = true;
    }
    const usage = task.usage as Record<string, unknown> | undefined;
    if (usage) {
      const tokens = countFrom(usage.total_tokens);
      const toolUses = countFrom(usage.tool_uses);
      const durationMs = countFrom(usage.duration_ms);
      if (tokens !== null && tokens !== record.tokens) {
        record.tokens = tokens;
        changed = true;
      }
      if (toolUses !== null && toolUses !== record.toolUses) {
        record.toolUses = toolUses;
        changed = true;
      }
      if (durationMs !== null && durationMs !== record.durationMs) {
        record.durationMs = durationMs;
        changed = true;
      }
    }
    return changed;
  }

  /** `task_notification` settles a task; the record stays as history. */
  observeSettle(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const task = raw as Record<string, unknown>;
    const taskId = text(task.task_id);
    if (!taskId) return false;
    const runId = text(task.run_id);
    const toolUseId = text(task.tool_use_id);
    const command = commandText((toolUseId ? this.commands.get(toolUseId) : '') || this.taskCommands.get(taskId) || '');
    let record = this.known.get(taskId);
    if (!record) {
      const summary = text(task.summary);
      const taskType = inferTaskType(summary);
      // A notification without a start is usually a foreground subagent. Only
      // rebuild the ones the summary can identify as background work.
      if (!taskType || taskType === 'local_agent') return false;
      record = {
        taskId,
        taskType,
        description: inferDescription(summary),
        status: 'running',
        background: true,
        order: this.nextOrder++,
        startedAt: new Date().toISOString(),
        ...(runId ? { runId } : {}),
        ...(toolUseId ? { toolUseId } : {}),
        ...(command ? { command } : {}),
      };
      this.known.set(taskId, record);
    } else if (isOlderRun(record, runId)) {
      return false;
    }

    if (runId && record.runId !== runId) beginRun(record, runId);
    if (command) record.command = command;
    const status = task.reason === 'worker_restart' ? 'stopped' : (statusFrom(task.status) ?? 'stopped');
    record.status = status;
    const summary = text(task.summary);
    if (summary) record.summary = summary;
    if (typeof task.error === 'string' && task.error.trim()) record.error = task.error.trim();
    const usage = task.usage as Record<string, unknown> | undefined;
    if (usage) {
      const tokens = countFrom(usage.total_tokens);
      const toolUses = countFrom(usage.tool_uses);
      const durationMs = countFrom(usage.duration_ms);
      if (tokens !== null) record.tokens = tokens;
      if (toolUses !== null) record.toolUses = toolUses;
      if (durationMs !== null) record.durationMs = durationMs;
    }
    record.endedAt = new Date().toISOString();
    const exit = /exit code (-?\d+)/.exec(summary)?.[1];
    if (exit !== undefined) record.exitCode = Number(exit);
    const outputFile = text(task.output_file);
    if (outputFile) record.outputFile = outputFile;
    this.live.delete(taskId);
    if (record.ambient) this.known.delete(taskId);
    return true;
  }

  /** Shell and Monitor tasks are the only ones with a command output stream. */
  supportsOutput(taskId: unknown): boolean {
    const record = this.known.get(text(taskId));
    return record?.taskType === 'local_bash' || record?.taskType === 'monitor';
  }

  /** The output file the CLI named when a shell or Monitor task settled. */
  outputFileOf(taskId: unknown): string | null {
    const record = this.known.get(text(taskId));
    return record?.outputFile ?? null;
  }

  /** Mark a task the user stopped, without racing a natural completion. */
  markStopped(taskId: unknown): boolean {
    const id = text(taskId);
    if (!id) return false;
    const record = this.known.get(id);
    if (!record || record.status !== 'running') return false;
    record.status = 'stopped';
    record.endedAt = new Date().toISOString();
    return true;
  }

  /** The run is closing; no task can still be live after this. */
  finalizeAll(status: BackgroundTaskStatus = 'stopped'): boolean {
    let changed = false;
    const endedAt = new Date().toISOString();
    for (const taskId of this.live) {
      const record = this.known.get(taskId);
      if (!record || record.ambient || record.status !== 'running') continue;
      record.status = status;
      record.endedAt = endedAt;
      changed = true;
    }
    // Ambient watchers are never part of the panel's history; removing them
    // is observable, because the panel named them while live.
    for (const [taskId, record] of [...this.known]) {
      if (!record.ambient) continue;
      this.known.delete(taskId);
      changed = true;
    }
    this.live.clear();
    return changed;
  }

  /** Whether the CLI sends the level signal, i.e. edges are redundant. */
  get levelAware(): boolean {
    return this.level;
  }

  /** Every task keeping the process alive, ambient ones included. */
  get size(): number {
    return this.live.size;
  }

  has(taskId: string): boolean {
    return this.live.has(taskId);
  }

  /** The type recorded at start or rebuilt from the settlement summary. */
  taskTypeOf(taskId: string): string | undefined {
    return this.known.get(taskId)?.taskType;
  }

  /** Whether the record belongs in the background-task panel. */
  isBackground(taskId: string): boolean {
    return this.known.get(taskId)?.background === true;
  }

  /** Running tasks that count as activity, in the CLI's order. */
  visible(): BackgroundTaskInfo[] {
    return [...this.live]
      .map((id) => this.known.get(id))
      .filter((record): record is TaskRecord => Boolean(record && !record.ambient))
      .map(publicTask);
  }

  /** Every live task, ambient included and flagged. */
  all(): BackgroundTaskInfo[] {
    return [...this.live]
      .map((id) => this.known.get(id))
      .filter((record): record is TaskRecord => Boolean(record))
      .map(publicTask);
  }

  /**
   * Running tasks first, then settled history newest-first. The tasks panel
   * reads this; `backgroundTaskCount` uses `liveCount`, not this snapshot.
   * Ambient records are included and flagged: the panel names how many
   * watchers keep the run alive, and its counters skip them.
   */
  snapshot(): BackgroundTaskInfo[] {
    const running: TaskRecord[] = [];
    const settled: TaskRecord[] = [];
    for (const record of this.known.values()) {
      if (!record.background) continue;
      if (record.status === 'running') running.push(record);
      else settled.push(record);
    }
    running.sort((a, b) => a.order - b.order);
    settled.sort((a, b) => {
      const ended = (b.endedAt ?? '').localeCompare(a.endedAt ?? '');
      return ended !== 0 ? ended : b.order - a.order;
    });
    return [...running, ...settled.slice(0, 100)].map(publicTask);
  }

  /** Tasks that count as activity right now. */
  runningCount(): number {
    let count = 0;
    for (const taskId of this.live) {
      const record = this.known.get(taskId);
      if (record && !record.ambient && record.status === 'running') count += 1;
    }
    return count;
  }

  /** Legacy name used by the run's activity indicators. */
  count(): number {
    return this.runningCount();
  }

  /** Tasks the process still owns, even if they are already marked stopped. */
  liveCount(): number {
    let count = 0;
    for (const taskId of this.live) {
      const record = this.known.get(taskId);
      if (record && !record.ambient) count += 1;
    }
    return count;
  }
}
