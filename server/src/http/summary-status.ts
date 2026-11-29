import type { SessionSummary } from '@hermit/protocol';
import { externalWaitingEpisode, isInteractiveWaiting } from '../claude/waiting.js';

/** What the session registry knows about a session's external writer. */
export interface ExternalOwnerState {
  /** The writer is generating right now. */
  busy?: boolean;
  /** A turn is open: generating, or blocked on a permission/question prompt. */
  held?: boolean;
  source?: string;
  /** Identifies one stay on a prompt; see `externalWaitingEpisode`. */
  pid?: number;
  statusUpdatedAt?: number;
  waitingFor?: string | null;
}

/**
 * Fold a Hermit run and the registry's external owner into the three live
 * fields of a session summary.
 *
 * - `running`: someone is generating. A Hermit run paused on background tasks
 *   does not count (the caller passes `running = false`), and neither does a
 *   CLI waiting on the reader.
 * - `held`: the turn is still open. Broader than `running` — a CLI on
 *   `waiting` has not finished its turn, it is waiting on the reader — and the
 *   transcript fold follows this, so the process does not collapse under them.
 * - `runningSource`: who owns it. `sdk-ts`/`sdk-py` only say the Agent SDK
 *   started the writer (Hermit is one such app), so an unclassifiable row stays
 *   the generic `external`.
 *
 * `turnEnded` is the transcript's verdict on an SDK writer. Those processes
 * publish a process-scoped `busy` that can stay true between turns, so a
 * finished turn would otherwise spin forever. Interactive writers are left to
 * the external turn tracker: their registry state is per-turn already.
 */
export function mergeRunStatus(
  localWorking: boolean,
  localHeld: boolean,
  external: ExternalOwnerState | undefined,
  turnEnded = false,
): Pick<SessionSummary, 'running' | 'held' | 'runningSource' | 'heldBy'> {
  // A local run owns the session even when it is paused on background work.
  // The registry may still hold an `sdk-ts` row for the same process; folding
  // that row back in would turn a paused run into `running` again.
  if (localHeld) {
    return {
      running: localWorking,
      held: true,
      ...(localWorking ? { runningSource: 'hermit' as const } : {}),
      heldBy: 'hermit' as const,
    };
  }
  const source = external?.source;
  // Only the transcript can close an SDK turn; `held` stays true because the
  // process still owns the file and a second writer must not start.
  const sdkLike = source === 'external' || source === 'unknown';
  const externallyRunning = external?.busy === true && !(turnEnded && sdkLike);
  const externallyHeld = external?.held === true;
  const runningSource =
    externallyRunning || externallyHeld
      ? source && source !== 'unknown'
        ? (source as NonNullable<SessionSummary['runningSource']>)
        : ('external' as const)
      : undefined;
  // Only interactive writers are something the user can be reminded about.
  const heldBy = source === 'terminal' || source === 'desktop' ? source : undefined;
  return {
    running: localWorking || externallyRunning,
    held: localWorking || externallyHeld,
    ...(runningSource ? { runningSource } : {}),
    ...(heldBy ? { heldBy } : {}),
  };
}

/**
 * The reminder layer only exists while an interactive writer is blocked and
 * not generating. `status` is the result of `mergeRunStatus` for the same row:
 * reading `heldBy` from it (rather than from the registry row directly) keeps
 * a local run from inheriting a stale external waiting row.
 *
 * `ack` is the episode a visible window has already shown. It is surfaced so
 * every client agrees on whether the reminder was dismissed; the status line
 * in the conversation ignores it.
 */
export function mergeWaitingState(
  status: Pick<SessionSummary, 'running' | 'held' | 'heldBy'>,
  external: ExternalOwnerState | undefined,
  ack: string | undefined,
): Pick<SessionSummary, 'waitingEpisode' | 'waitingAcked'> {
  if (!external || !isInteractiveWaiting(external)) return {};
  if (status.held !== true || status.running === true) return {};
  if (status.heldBy !== 'terminal' && status.heldBy !== 'desktop') return {};
  const episode = externalWaitingEpisode(external);
  return { waitingEpisode: episode, waitingAcked: ack === episode };
}
