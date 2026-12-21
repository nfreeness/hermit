import type { GoalState } from '@hermit/protocol';

export type SlashGoalCommand = { kind: 'clear' } | { kind: 'set'; condition: string };

/** The parser's own clear-command rule; shared with goal-only readers. */
export function isGoalClearCommand(command: string): boolean {
  return /^\/goal\s+clear\b/i.test(command);
}

/** Normalize a goal condition for matching a pending command against a row. */
export function normalizeGoalCondition(condition: string): string {
  return condition.trim().replace(/\s+/g, ' ');
}

/**
 * Classify a user-typed slash goal command for a transcript-readable runtime.
 * Slash runtimes only have `/goal clear` and `/goal <condition>`; resume and
 * continue are native-driver control words and never control commands here.
 */
export function parseSlashGoalCommand(text: string): SlashGoalCommand | null {
  const trimmed = text.trim();
  if (!/^\/goal(?:\s|$)/i.test(trimmed)) return null;
  if (isGoalClearCommand(trimmed)) return { kind: 'clear' };
  const condition = trimmed.replace(/^\/goal\s*/i, '').trim();
  return condition ? { kind: 'set', condition: normalizeGoalCondition(condition) } : null;
}

/**
 * Whether an authoritative goal satisfies the pending slash command. Any real
 * state (active, met, failed, paused, blocked) confirms a set; clearing needs
 * an authoritative `null`.
 */
export function goalMatchesPendingCommand(command: SlashGoalCommand, goal: GoalState | null): boolean {
  if (command.kind === 'clear') return goal === null;
  if (!goal) return false;
  if (normalizeGoalCondition(goal.condition) !== command.condition) return false;
  return (
    goal.active === true || goal.met === true || goal.failed === true || goal.paused === true || goal.blocked === true
  );
}

/**
 * Merge a newly read goal over the cached one. A transcript summary is
 * simpler than a live `active_goal` event; when the lifecycle agrees, the
 * richer live fields win. A confirmed clear is `null` and always replaces.
 */
export function mergeGoalState(
  existing: GoalState | null | undefined,
  incoming: GoalState | null,
  incomingIsLive: boolean,
): GoalState | null {
  if (incoming === null) return null;
  if (existing && sameGoalLifecycleState(existing, incoming)) {
    if (!incomingIsLive) return existing;
    return { ...existing, ...incoming };
  }
  return incoming;
}

function sameGoalLifecycleState(a: GoalState, b: GoalState): boolean {
  return (
    a.condition === b.condition &&
    a.active === b.active &&
    Boolean(a.met) === Boolean(b.met) &&
    Boolean(a.failed) === Boolean(b.failed) &&
    Boolean(a.paused) === Boolean(b.paused) &&
    Boolean(a.blocked) === Boolean(b.blocked) &&
    a.limited === b.limited &&
    a.tokenBudget === b.tokenBudget
  );
}
