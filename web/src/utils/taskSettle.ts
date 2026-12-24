/**
 * Which tasks just left the running set in the panel on screen.
 *
 * A task changes lists when it settles, so the settled row is a fresh mount;
 * only a task this panel saw running enters with the settle mark. The first
 * observation and a session switch seed from the current list, so tasks that
 * were already finished before the panel opened never settle.
 */
export interface TaskSettleItem {
  id: string;
  status: string;
}

export interface TaskSettleState {
  sessionId: string | null;
  runningIds: ReadonlySet<string>;
}

export interface TaskSettleStep {
  sessionId: string | null;
  items: readonly TaskSettleItem[];
}

export interface TaskSettleResult {
  state: TaskSettleState;
  /** Ids that moved from running to a terminal status in this step. */
  settle: string[];
  /** The state was seeded (first observation or session switch). */
  reset: boolean;
}

export function stepTaskSettle(previous: TaskSettleState | null, step: TaskSettleStep): TaskSettleResult {
  const current = new Map<string, string>();
  for (const item of step.items) current.set(item.id, item.status);
  const running = new Set<string>();
  for (const item of step.items) {
    if (item.status === 'running') running.add(item.id);
  }
  if (!previous || previous.sessionId !== step.sessionId) {
    return { state: { sessionId: step.sessionId, runningIds: running }, settle: [], reset: true };
  }
  const settle: string[] = [];
  for (const id of previous.runningIds) {
    const status = current.get(id);
    if (status !== undefined && status !== 'running') settle.push(id);
  }
  return { state: { sessionId: step.sessionId, runningIds: running }, settle, reset: false };
}
