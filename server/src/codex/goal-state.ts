import type { GoalState } from '@hermit/protocol';

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * A runtime goal in Hermit's shared shape. Codex timestamps are epoch seconds
 * and `timeUsedSeconds` is its own running clock, not wall time since creation.
 *
 * Both the live driver and the rollout reader map through this: the runtime
 * writes the same goal object into `thread/goal/updated` and into the
 * `tools.update_goal` tool output, and a second mapping would let the bar and
 * the transcript disagree about the same goal.
 */
export function codexGoalState(raw: unknown): GoalState | null {
  const goal = asObject(raw);
  const objective = asString(goal?.objective)?.trim();
  if (!goal || !objective) return null;
  const status = asString(goal.status) ?? 'active';
  const createdAt = asNumber(goal.createdAt);
  const updatedAt = asNumber(goal.updatedAt);
  const tokensUsed = asNumber(goal.tokensUsed);
  const tokenBudget = asNumber(goal.tokenBudget);
  const timeUsedSeconds = asNumber(goal.timeUsedSeconds);
  const reason = asString(goal.reason);
  const limited: GoalState['limited'] =
    status === 'usageLimited' ? 'usage' : status === 'budgetLimited' ? 'budget' : undefined;
  // The bar counts from `setAt` while the goal is moving. Codex's own clock
  // excludes pauses, so anchor it to the last snapshot: `updatedAt` minus the
  // time already used is the instant that clock was last at zero. Falling back
  // to `createdAt` keeps the older goal shape readable.
  const clockStart =
    updatedAt !== undefined && updatedAt > 0 && timeUsedSeconds !== undefined && updatedAt > timeUsedSeconds
      ? updatedAt - timeUsedSeconds
      : createdAt;
  return {
    condition: objective,
    active: status !== 'complete',
    // paused / blocked / usageLimited / budgetLimited keep the condition but
    // start no turns; blocked and the two runtime limits stay distinguishable
    // from a user pause, and an unknown status falls back to a plain pause.
    ...(status === 'blocked'
      ? { paused: true, blocked: true }
      : status !== 'active' && status !== 'complete'
        ? { paused: true, ...(limited ? { limited } : {}) }
        : {}),
    ...(reason ? { reason } : {}),
    ...(status === 'complete' ? { met: true } : {}),
    // Codex reports seconds; Hermit's clock and duration are milliseconds.
    ...(clockStart !== undefined ? { setAt: clockStart * 1000 } : {}),
    ...(tokensUsed !== undefined ? { tokens: tokensUsed } : {}),
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(timeUsedSeconds !== undefined ? { durationMs: timeUsedSeconds * 1000 } : {}),
  };
}
