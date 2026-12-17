import type { GoalState } from '@hermit/protocol';
import type { RunActivity } from './runActivity';

export type GoalBarTitleKey = 'blocked' | 'generating' | 'waiting-background' | 'external' | 'idle';

export interface GoalBarView {
  blocked: boolean;
  titleKey: GoalBarTitleKey;
  className: string;
  icon: {
    className: string;
    role?: 'img';
    ariaLabelKey?: 'blocked';
    ariaHidden?: true;
  };
  showCancel: boolean;
  showEdit: boolean;
  showStop: boolean;
  showContinue: boolean;
  showClear: boolean;
  showEditMark: boolean;
}

/**
 * Everything the goal chip displays, derived once. A blocked goal is
 * distinguishable from an ordinary pause by its title, class and accessible
 * icon label; on a narrow layout that hides the title, the icon label keeps
 * the difference announced and visible.
 */
export function goalBarView(input: {
  goal: GoalState;
  activity: RunActivity;
  editing: boolean;
  canCancelEdit: boolean;
}): GoalBarView {
  const { goal, activity, editing, canCancelEdit } = input;
  const external = activity === 'external';
  const blocked = Boolean(goal.paused && goal.blocked);
  const titleKey: GoalBarTitleKey = blocked
    ? 'blocked'
    : activity === 'generating'
      ? 'generating'
      : activity === 'waiting-background'
        ? 'waiting-background'
        : external
          ? 'external'
          : 'idle';
  const showCancel = editing && canCancelEdit;
  const className = [
    'interaction-bar',
    'goal-bar',
    activity === 'idle' ? 'goal-paused' : null,
    blocked ? 'goal-blocked' : null,
    editing ? 'goal-editing' : null,
  ]
    .filter(Boolean)
    .join(' ');
  return {
    blocked,
    titleKey,
    className,
    icon: blocked
      ? { className: 'interaction-icon goal-blocked-icon', role: 'img', ariaLabelKey: 'blocked' }
      : { className: 'interaction-icon', ariaHidden: true },
    showCancel,
    showEdit: !showCancel && !external,
    showStop: !external && activity === 'generating',
    // A run waiting on background tasks is still active: the runtime wakes a
    // new turn when the work settles, so offering "continue" there suggests a
    // pause that does not exist and nudges the user into an extra turn.
    showContinue: !external && activity === 'idle',
    showClear: !external,
    showEditMark: editing,
  };
}
