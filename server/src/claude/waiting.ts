/**
 * Waiting is described by the CLI registry, but the values are interpreted in
 * two places that must agree: the turn tracker (for notifications) and the
 * summary merge (for the reminder the UI shows). Those helpers live here,
 * without a dependency on either, so a status calculation cannot pull in the
 * notification state machine.
 */

export type WaitKind = 'input' | 'approval' | 'dialog';

/** Classify the registry's `waitingFor`. Unknown reasons are not notified. */
export function classifyWaiting(waitingFor: string | null): WaitKind | null {
  // Claude Code 2.1.x writes these exact strings; its own notification layer
  // maps every `permission*` value to a permission prompt and `input needed`
  // to a question. Keep the same split so the common tool approval is not
  // silently dropped.
  if (waitingFor === 'input needed') return 'input';
  if (
    waitingFor === 'permission prompt' ||
    waitingFor === 'sandbox request' ||
    waitingFor === 'worker request' ||
    waitingFor === 'goal proposal'
  ) {
    return 'approval';
  }
  if (waitingFor === 'dialog open') return 'dialog';
  return null;
}

/** The registry fields an episode is derived from. */
export interface WaitingEpisodeFields {
  pid?: number;
  statusUpdatedAt?: number;
  waitingFor?: string | null;
}

/**
 * One continuous stay on one prompt.
 *
 * `updatedAt` moves on every registry write — a CLI blocked on a prompt keeps
 * heartbeating — so acknowledging with it would make the reminder come back
 * without the CLI asking anything new. `statusUpdatedAt` only moves when the
 * status or its reason changes. The pid keeps two processes that reused the
 * same transcript state apart, and the reason separates two prompts in the
 * same process.
 *
 * The registry has no per-prompt id: two prompts answered inside one
 * continuous `waiting` state (no busy/idle in between, same reason) share an
 * episode. That is the narrowest boundary the CLI exposes; a status change
 * before the next prompt always starts a new one.
 */
export function externalWaitingEpisode(fields: WaitingEpisodeFields): string {
  return `${fields.pid ?? 0}:${fields.statusUpdatedAt ?? 0}:${fields.waitingFor ?? ''}`;
}

/**
 * An interactive writer blocked on the reader. SDK rows are excluded: Hermit
 * is itself an SDK app, so a generic row is not a turn the user can act on.
 */
export function isInteractiveWaiting(
  external: { source?: string; held?: boolean; busy?: boolean } | undefined,
): boolean {
  if (!external || external.held !== true || external.busy === true) return false;
  return external.source === 'terminal' || external.source === 'desktop';
}
