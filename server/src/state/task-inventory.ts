import { rmSync } from 'node:fs';
import path from 'node:path';
import type { BackgroundTaskInfo } from '@hermit/protocol';
import { DATA_DIR, readJson, writeJsonAtomic } from '../config.js';

/**
 * The last task inventory each session reported, kept outside the transcript
 * (Codex writes none) so a restarted server can answer what was running.
 *
 * This is a memory, not evidence: after a restart the runtime that owned the
 * tasks is gone. Readers mark running records stale and let the runtime answer
 * first whenever it still can.
 */
interface StoredTaskInventory {
  tasks: BackgroundTaskInfo[];
  updatedAt: string;
}

const INVENTORY_DIR = path.join(DATA_DIR, 'task-inventory');
/** Session ids are UUIDs; the pattern also keeps the path from escaping. */
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_SETTLED = 100;
const WRITE_THROTTLE_MS = 500;

const lastWriteAt = new Map<string, number>();
const pendingWrite = new Map<string, { tasks: BackgroundTaskInfo[]; timer: NodeJS.Timeout }>();

function fileFor(sessionId: string): string | null {
  return SAFE_SESSION_ID.test(sessionId) ? path.join(INVENTORY_DIR, `${sessionId}.json`) : null;
}

/** Running tasks are never dropped; settled history is capped like the panel. */
function bounded(tasks: readonly BackgroundTaskInfo[]): BackgroundTaskInfo[] {
  const running: BackgroundTaskInfo[] = [];
  const settled: BackgroundTaskInfo[] = [];
  for (const task of tasks) (task.status === 'running' ? running : settled).push(task);
  settled.sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''));
  return [...running, ...settled.slice(0, MAX_SETTLED)];
}

function writeNow(sessionId: string, tasks: BackgroundTaskInfo[]): void {
  const file = fileFor(sessionId);
  if (!file || tasks.length === 0) return;
  // The inventory is a memory, not evidence: a failed write (read-only state
  // dir, full disk) must not escape a throttle timer and take the server down
  // with every session it is running. The next frame tries again.
  try {
    writeJsonAtomic(file, { tasks: bounded(tasks), updatedAt: new Date().toISOString() });
    lastWriteAt.set(sessionId, Date.now());
  } catch {
    /* best effort */
  }
}

/**
 * Remember the level snapshot a run just reported. Writes are throttled: a
 * busy task list must not turn every progress frame into a disk write.
 */
export function recordTaskInventory(sessionId: string | null | undefined, tasks: BackgroundTaskInfo[]): void {
  if (!sessionId || !fileFor(sessionId) || tasks.length === 0) return;
  const pending = pendingWrite.get(sessionId);
  if (pending) {
    pending.tasks = tasks;
    return;
  }
  const wait = WRITE_THROTTLE_MS - (Date.now() - (lastWriteAt.get(sessionId) ?? 0));
  if (wait > 0) {
    const timer = setTimeout(() => {
      const latest = pendingWrite.get(sessionId);
      if (!latest) return;
      pendingWrite.delete(sessionId);
      writeNow(sessionId, latest.tasks);
    }, wait);
    timer.unref?.();
    pendingWrite.set(sessionId, { tasks, timer });
    return;
  }
  writeNow(sessionId, tasks);
}

/** Write every throttled inventory now; tests read the files right after. */
export function flushTaskInventory(): void {
  for (const [sessionId, pending] of [...pendingWrite]) {
    clearTimeout(pending.timer);
    pendingWrite.delete(sessionId);
    writeNow(sessionId, pending.tasks);
  }
}

export function readTaskInventory(sessionId: string): StoredTaskInventory | null {
  const file = fileFor(sessionId);
  if (!file) return null;
  const stored = readJson<StoredTaskInventory | null>(file, null);
  if (!stored || !Array.isArray(stored.tasks) || typeof stored.updatedAt !== 'string') return null;
  return stored;
}

/**
 * A new run owns the session; tasks the previous writer reported running
 * cannot outlive it. They stay as history with an honest terminal state.
 */
export function settleTaskInventory(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const pending = pendingWrite.get(sessionId);
  if (pending) {
    clearTimeout(pending.timer);
    pendingWrite.delete(sessionId);
  }
  const stored = readTaskInventory(sessionId);
  if (!stored || !stored.tasks.some((task) => task.status === 'running')) return;
  const endedAt = new Date().toISOString();
  const tasks = stored.tasks.map((task) =>
    task.status === 'running'
      ? { ...task, status: 'stopped' as const, terminalReason: 'stopped' as const, endedAt }
      : task,
  );
  writeNow(sessionId, tasks);
}

export function clearTaskInventory(sessionId: string): void {
  const pending = pendingWrite.get(sessionId);
  if (pending) {
    clearTimeout(pending.timer);
    pendingWrite.delete(sessionId);
  }
  lastWriteAt.delete(sessionId);
  const file = fileFor(sessionId);
  if (!file) return;
  try {
    rmSync(file, { force: true });
  } catch {
    /* best effort: a leftover inventory is stale, not harmful */
  }
}

/**
 * The runtime could not be asked. A running record is a memory that may have
 * ended with the process; `unknown` says exactly that and never blocks the
 * session's finished state.
 */
export function markStaleTasks(tasks: readonly BackgroundTaskInfo[]): BackgroundTaskInfo[] {
  return tasks.map((task) =>
    task.status === 'running' ? { ...task, status: 'unknown' as const, terminalReason: 'unknown' as const } : task,
  );
}

/** Running first in their existing order, then settled newest-first. */
export function sortTaskList(tasks: readonly BackgroundTaskInfo[]): BackgroundTaskInfo[] {
  const running: BackgroundTaskInfo[] = [];
  const settled: BackgroundTaskInfo[] = [];
  for (const task of tasks) (task.status === 'running' ? running : settled).push(task);
  settled.sort((a, b) => {
    const ended = (b.endedAt ?? '').localeCompare(a.endedAt ?? '');
    return ended !== 0 ? ended : 0;
  });
  return [...running, ...settled];
}

/**
 * Two views of the same inventory. `primary` owns the lifecycle (it is the
 * fresher evidence); `secondary` only fills metadata the primary omitted.
 */
export function mergeTaskLists(
  primary: readonly BackgroundTaskInfo[] | undefined,
  secondary: readonly BackgroundTaskInfo[] | undefined,
): BackgroundTaskInfo[] | undefined {
  if (!primary?.length) return secondary?.length ? [...secondary] : undefined;
  if (!secondary?.length) return [...primary];
  const merged = new Map<string, BackgroundTaskInfo>();
  for (const task of secondary) merged.set(task.taskId, task);
  for (const task of primary) {
    const older = merged.get(task.taskId);
    if (!older) {
      merged.set(task.taskId, task);
      continue;
    }
    const next: BackgroundTaskInfo = { ...older, ...task };
    if (!next.toolUseId && older.toolUseId) next.toolUseId = older.toolUseId;
    if (!next.subagentType && older.subagentType) next.subagentType = older.subagentType;
    if (!next.parentTaskId && older.parentTaskId) next.parentTaskId = older.parentTaskId;
    if (!next.command && older.command) next.command = older.command;
    if (!next.description && older.description) next.description = older.description;
    merged.set(task.taskId, next);
  }
  return sortTaskList([...merged.values()]);
}
