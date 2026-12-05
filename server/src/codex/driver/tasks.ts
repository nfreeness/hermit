import type { BackgroundTaskInfo } from '@hermit/protocol';

/**
 * One entry of `thread/backgroundTerminals/list`. The runtime hands a shell
 * that outlived its exec call to the thread; `processId` is what terminate
 * takes, `itemId` is the tool call that started it.
 */
interface CodexTerminal {
  processId: string;
  itemId?: string;
  command: string;
  cwd?: string;
  osPid?: number | null;
}

/** The list is a level signal; a record that leaves it ended. */
const MAX_COMMAND_CHARS = 8 * 1024;
const MAX_DESCRIPTION_CHARS = 160;
const MAX_SETTLED = 100;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function firstLine(value: string): string {
  const line = value.split('\n')[0]?.trim() ?? '';
  return line.length > MAX_DESCRIPTION_CHARS ? `${line.slice(0, MAX_DESCRIPTION_CHARS)}…` : line;
}

/**
 * Map one runtime terminal to the task shape the panel already renders.
 * `startedAt` is the first moment Hermit saw it; the runtime does not report
 * a start time here.
 */
export function taskFromTerminal(terminal: CodexTerminal, startedAt: string): BackgroundTaskInfo {
  const command =
    terminal.command.length > MAX_COMMAND_CHARS ? `${terminal.command.slice(0, MAX_COMMAND_CHARS)}…` : terminal.command;
  return {
    taskId: terminal.processId,
    taskType: 'local_bash',
    description: firstLine(terminal.command) || `后台终端 ${terminal.processId}`,
    ...(command ? { command } : {}),
    status: 'running',
    startedAt,
    ...(terminal.itemId ? { toolUseId: terminal.itemId } : {}),
  };
}

/** `thread/backgroundTerminals/list` entries, dropping frames without an id. */
export function terminalsFromResponse(value: unknown): CodexTerminal[] {
  const data = (value as { data?: unknown } | null | undefined)?.data;
  if (!Array.isArray(data)) return [];
  const terminals: CodexTerminal[] = [];
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const processId = text(entry.processId);
    if (!processId) continue;
    const command = text(entry.command);
    const itemId = text(entry.itemId);
    const cwd = text(entry.cwd);
    const osPid = typeof entry.osPid === 'number' && Number.isFinite(entry.osPid) ? entry.osPid : null;
    terminals.push({
      processId,
      ...(itemId ? { itemId } : {}),
      command,
      ...(cwd ? { cwd } : {}),
      osPid,
    });
  }
  return terminals;
}

/**
 * The Codex run's task inventory. The runtime has no task edge notifications:
 * `thread/backgroundTerminals/list` is the level signal, so the runner polls
 * it and reconciles here.
 *
 * A terminal that disappears from the list ended. Hermit cannot tell a clean
 * exit from a crash, so a natural disappearance reads `completed` and one the
 * user terminated reads `stopped`. Settled records stay as history; the panel
 * shows what ran and when it ended.
 */
export class CodexTaskBook {
  private tasks = new Map<string, BackgroundTaskInfo>();
  private orders = new Map<string, number>();
  private terminated = new Set<string>();
  private nextOrder = 0;

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  /** Reconcile one level read; returns whether anything observable changed. */
  reconcile(terminals: readonly CodexTerminal[]): boolean {
    const seen = new Set<string>();
    let changed = false;
    for (const terminal of terminals) {
      seen.add(terminal.processId);
      const existing = this.tasks.get(terminal.processId);
      if (!existing) {
        this.tasks.set(terminal.processId, taskFromTerminal(terminal, this.now()));
        this.orders.set(terminal.processId, this.nextOrder++);
        changed = true;
        continue;
      }
      if (existing.status !== 'running') {
        // A list that lags a confirmed terminate must not revive the row.
        if (this.terminated.has(terminal.processId)) continue;
        // The same process id is live again: the runtime reused the handle.
        existing.status = 'running';
        existing.endedAt = null;
        existing.terminalReason = undefined;
        this.terminated.delete(terminal.processId);
        changed = true;
      }
      const mapped = taskFromTerminal(terminal, existing.startedAt ?? this.now());
      if (mapped.command !== existing.command || mapped.description !== existing.description) {
        existing.command = mapped.command;
        existing.description = mapped.description;
        changed = true;
      }
      if (mapped.toolUseId && mapped.toolUseId !== existing.toolUseId) {
        existing.toolUseId = mapped.toolUseId;
        changed = true;
      }
    }

    for (const [taskId, task] of this.tasks) {
      if (task.status !== 'running' || seen.has(taskId)) continue;
      const stopped = this.terminated.has(taskId);
      task.status = stopped ? 'stopped' : 'completed';
      task.terminalReason = stopped ? 'stopped' : 'completed';
      task.endedAt = this.now();
      changed = true;
    }
    return changed;
  }

  /** Record a terminate the runtime confirmed. */
  markTerminated(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') return false;
    task.status = 'stopped';
    task.terminalReason = 'stopped';
    task.endedAt = this.now();
    this.terminated.add(taskId);
    return true;
  }

  /** The run is closing; nothing this process started can still be live. */
  settleAll(status: 'stopped' | 'completed' = 'stopped'): boolean {
    let changed = false;
    for (const task of this.tasks.values()) {
      if (task.status !== 'running') continue;
      task.status = status;
      task.terminalReason = status;
      task.endedAt = this.now();
      changed = true;
    }
    return changed;
  }

  get(taskId: string): BackgroundTaskInfo | undefined {
    return this.tasks.get(taskId);
  }

  runningCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) if (task.status === 'running') count += 1;
    return count;
  }

  liveCount(): number {
    return this.runningCount();
  }

  /** Running first in discovery order, then settled newest-first. */
  list(): BackgroundTaskInfo[] {
    const running: BackgroundTaskInfo[] = [];
    const settled: BackgroundTaskInfo[] = [];
    for (const task of this.tasks.values()) {
      (task.status === 'running' ? running : settled).push(task);
    }
    const order = (task: BackgroundTaskInfo) => this.orders.get(task.taskId) ?? 0;
    running.sort((a, b) => order(a) - order(b));
    settled.sort((a, b) => {
      const ended = (b.endedAt ?? '').localeCompare(a.endedAt ?? '');
      return ended !== 0 ? ended : order(b) - order(a);
    });
    return [...running, ...settled.slice(0, MAX_SETTLED)].map((task) => ({ ...task }));
  }
}
