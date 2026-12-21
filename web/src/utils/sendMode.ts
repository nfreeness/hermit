import type { GoalState } from '@hermit/protocol';

export type ComposerSendMode = 'send' | 'queue' | 'now';

/**
 * Whether the goal loop takes user input immediately. Mirrors the server's
 * interject rule: an active, unpaused, unblocked goal loop (Codex native goal
 * or a confirmed Claude slash goal) is steered as `now`; a paused or blocked
 * goal keeps the ordinary queue rules.
 */
export function goalLoopTakesInputNow(goal: GoalState | null): boolean {
  return Boolean(goal?.active && !goal.paused && !goal.blocked && !goal.limited);
}

/**
 * What the composer's send button actually does in this state, so its hint
 * matches the runtime's behavior instead of one fixed label. A paused run
 * opens the next turn inside the live process; an active goal loop steers
 * immediately; an ordinary running turn queues. Another writer's control
 * replaces the composer entirely, so no external branch lives here.
 */
export function composerSendMode(input: {
  running: boolean;
  paused: boolean;
  goal: GoalState | null;
}): ComposerSendMode {
  if (input.paused) return 'now';
  if (input.running) return goalLoopTakesInputNow(input.goal) ? 'now' : 'queue';
  return 'send';
}
