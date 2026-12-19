import type { GoalState, SessionControl } from '@hermit/protocol';
import type { RunActivity } from './runActivity';
import { controlGoalTitleKey, type ControlPhaseKey } from './sessionControl';

export type GoalBarTitleKey = 'blocked' | 'generating' | 'waiting-background' | 'external' | 'idle' | ControlPhaseKey;

export interface GoalBarView {
  blocked: boolean;
  /** A session control owns the conversation: read-only, including cancel. */
  controlled: boolean;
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
 * the difference announced and visible. When another writer owns the session
 * (`control`), every goal action is hidden — including cancelling a local
 * edit draft — while the editing marker stays so the draft resumes intact
 * once control leaves.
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
  const titleKey: GoalBarTitleKey = control
    ? controlGoalTitleKey(control)
    : blocked
      ? 'blocked'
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
    controlled ? 'goal-controlled' : null,
    editing ? 'goal-editing' : null,
  ]
    .filter(Boolean)
    .join(' ');
  return {
    blocked,
    controlled,
    titleKey,
    className,
    icon: blocked
      ? { className: 'interaction-icon goal-blocked-icon', role: 'img', ariaLabelKey: 'blocked' }
      : { className: 'interaction-icon', ariaHidden: true },
    showCancel,
    showEdit: !controlled && !showCancel && !external,
    showStop: !controlled && !external && activity === 'generating',
    // A run waiting on background tasks is still active: the runtime wakes a
    // new turn when the work settles, so offering "continue" there suggests a
    // pause that does not exist and nudges the user into an extra turn.
    showContinue: !controlled && !external && activity === 'idle',
    showClear: !controlled && !external,
    showEditMark: editing,
  };
}
