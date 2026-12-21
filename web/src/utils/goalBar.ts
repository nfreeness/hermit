import type { GoalState, SessionControl } from '@hermit/protocol';
import type { RunActivity } from './runActivity';
import { controlGoalTitleKey, type ControlPhaseKey } from './sessionControl';

export type GoalBarTitleKey =
  | 'blocked'
  | 'limited-budget'
  | 'limited-usage'
  | 'generating'
  | 'waiting-background'
  | 'external'
  | 'idle'
  | ControlPhaseKey;

export interface GoalBarView {
  blocked: boolean;
  /** The runtime's limited reason while this window is the writer. */
  limited: GoalState['limited'] | null;
  /** A session control owns the conversation: read-only, including cancel. */
  controlled: boolean;
  titleKey: GoalBarTitleKey;
  className: string;
  icon: {
    className: string;
    role?: 'img';
    ariaLabelKey?: 'blocked' | 'usageLimited' | 'budgetLimited';
    ariaHidden?: true;
  };
  showCancel: boolean;
  showEdit: boolean;
  showStop: boolean;
  showContinue: boolean;
  showClear: boolean;
  showEditMark: boolean;
  showReason: boolean;
  showTokenProgress: boolean;
}

/**
 * Format used / budget for the goal chip in the active locale, matching how
 * the runtime's own desktop client abbreviates large token counts.
 */
export function formatTokenProgress(tokens: number | undefined, budget: number, locale: string): string {
  const formatter = new Intl.NumberFormat(locale, {
    notation: 'compact',
    maximumFractionDigits: 1,
  });
  return `${formatter.format(Math.max(0, tokens ?? 0))} / ${formatter.format(budget)}`;
}

/**
 * Everything the goal chip displays, derived once. A blocked or limited goal
 * is distinguishable from an ordinary pause by its title, class and accessible
 * icon label. When another writer owns the session (`control`), every goal
 * action is hidden — including cancelling a local edit draft — while the
 * editing marker stays so the draft resumes intact once control leaves.
 */
export function goalBarView(input: {
  goal: GoalState;
  activity: RunActivity;
  editing: boolean;
  canCancelEdit: boolean;
  control?: SessionControl | null;
}): GoalBarView {
  const { goal, activity, editing, canCancelEdit, control = null } = input;
  const controlled = control !== null;
  const external = activity === 'external' || controlled;
  const blocked = !controlled && Boolean(goal.paused && goal.blocked);
  const limited = !controlled ? (goal.limited ?? null) : null;
  const titleKey: GoalBarTitleKey = control
    ? controlGoalTitleKey(control)
    : blocked
      ? 'blocked'
      : limited === 'budget'
        ? 'limited-budget'
        : limited === 'usage'
          ? 'limited-usage'
          : activity === 'generating'
            ? 'generating'
            : activity === 'waiting-background'
              ? 'waiting-background'
              : external
                ? 'external'
                : 'idle';
  const showCancel = !controlled && editing && canCancelEdit;
  const className = [
    'interaction-bar',
    'goal-bar',
    activity === 'idle' ? 'goal-paused' : null,
    blocked ? 'goal-blocked' : null,
    limited ? 'goal-limited' : null,
    limited ? `goal-limited-${limited}` : null,
    controlled ? 'goal-controlled' : null,
    editing ? 'goal-editing' : null,
  ]
    .filter(Boolean)
    .join(' ');
  const warningLabel: GoalBarView['icon']['ariaLabelKey'] | null = blocked
    ? 'blocked'
    : limited === 'usage'
      ? 'usageLimited'
      : limited === 'budget'
        ? 'budgetLimited'
        : null;
  return {
    blocked,
    limited,
    controlled,
    titleKey,
    className,
    icon: warningLabel
      ? { className: 'interaction-icon goal-warning-icon', role: 'img', ariaLabelKey: warningLabel }
      : { className: 'interaction-icon', ariaHidden: true },
    showCancel,
    showEdit: !controlled && !showCancel && !external,
    showStop: !controlled && !external && activity === 'generating',
    // A run waiting on background tasks is still active: the runtime wakes a
    // new turn when the work settles, so offering "continue" there suggests a
    // pause that does not exist and nudges the user into an extra turn.
    // A budget-limited goal refuses resume in the runtime, so the button would
    // only be a dead end; clearing and starting a new goal is the way out.
    showContinue: !controlled && !external && activity === 'idle' && !(goal.paused && goal.limited === 'budget'),
    showClear: !controlled && !external,
    showEditMark: editing,
    showReason: Boolean(goal.reason) && (Boolean(goal.paused) || Boolean(goal.blocked) || goal.limited != null),
    showTokenProgress:
      goal.tokenBudget != null && (goal.limited === 'budget' || (!goal.paused && !goal.blocked && !goal.limited)),
  };
}
