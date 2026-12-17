/**
 * Pure transitions for the composer's goal editing mode. The composer is the
 * only place a goal is edited: these helpers hold the draft protection and
 * exit rules so the UI and tests share one decision table.
 */

export type GoalStartMessage = 'clear_input' | 'goal_draft_conflict' | 'clear_for_command';

export type GoalStartPlan =
  | { kind: 'toast'; message: GoalStartMessage }
  | { kind: 'focus' }
  | { kind: 'fill'; rest: string; editing: boolean };

/**
 * Decide what clicking edit (condition present) or new goal (condition absent)
 * does with the current composer text. A non-goal draft is never overwritten.
 */
export function planGoalStart(text: string, condition?: string): GoalStartPlan {
  const current = text.trim();
  const alreadyGoal = /^\/goal(?:\s|$)/.test(current);
  if (condition !== undefined) {
    if (current && !alreadyGoal) return { kind: 'toast', message: 'clear_input' };
    const typed = current.replace(/^\/goal\s*/, '').trim();
    if (typed && typed !== condition.trim()) return { kind: 'toast', message: 'goal_draft_conflict' };
    return { kind: 'fill', rest: ` ${condition}`, editing: true };
  }
  if (!current) return { kind: 'fill', rest: ' ', editing: false };
  if (alreadyGoal) return { kind: 'focus' };
  if (current.startsWith('/')) return { kind: 'toast', message: 'clear_for_command' };
  return { kind: 'fill', rest: ` ${current}`, editing: false };
}

export type GoalEditEvent =
  | { type: 'edit-condition' }
  | { type: 'input'; text: string }
  | { type: 'cancel' }
  | { type: 'submit' }
  | { type: 'session-change' }
  | { type: 'goal-inactive' };

export interface GoalEditEffect {
  editing: boolean;
  /** Text replacement to apply locally; absent means leave the draft alone. */
  fill?: string;
}

/**
 * State change for goal editing. Cancel/clear only drop the local goal-edit
 * draft: there is no send or clear action here, so the active goal stays put.
 */
export function applyGoalEditEvent(editing: boolean, event: GoalEditEvent): GoalEditEffect {
  switch (event.type) {
    case 'edit-condition':
      return { editing: true };
    case 'input':
      return { editing: editing && event.text.trim() !== '' };
    case 'cancel':
      return { editing: false, fill: '' };
    case 'submit':
    case 'session-change':
    case 'goal-inactive':
      return { editing: false };
  }
}
