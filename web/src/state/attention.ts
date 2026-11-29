import type { SessionSummary } from '@hermit/protocol';

/**
 * Who deserves the user's attention, and whether an event is worth
 * interrupting for.
 *
 * Both are pure functions of the current view, the window's focus state and the
 * sidebar's contents. They live here rather than inline in App's WebSocket
 * handler so they can be tested without a browser, a server or a real turn.
 */

type AppView = 'chat' | 'settings' | 'costs' | 'extensions' | 'remote';

interface NotificationGateInput {
  /** The session the event belongs to; `null` before a run has a session. */
  sessionId: string | null;
  activeSessionId: string | null;
  view: AppView;
  /** `document.visibilityState === 'hidden'`. */
  documentHidden: boolean;
  /** `document.hasFocus() === false` — another app is in front. */
  windowBlurred: boolean;
  /**
   * The transcript is actually mounted. A phone keeps the chat view selected
   * underneath its conversation list, but the list is what the reader sees.
   */
  transcriptVisible?: boolean;
}

interface NotificationGate {
  /** The window is not in front of the user, so a system toast can be seen. */
  hidden: boolean;
  /** The result is not on screen, so a chime is worth playing. */
  away: boolean;
}

/**
 * A finished turn is only news if the user is not already reading it. The
 * settings page unmounts the transcript, so it counts as "not looking" even
 * though the session stays active.
 */
export function notificationGate(input: NotificationGateInput): NotificationGate {
  const isActive = input.sessionId ? input.sessionId === input.activeSessionId : input.activeSessionId === null;
  const hidden = input.documentHidden || input.windowBlurred;
  const watching = input.view === 'chat' && isActive && (input.transcriptVisible ?? true);
  return { hidden, away: hidden || !watching };
}

/* ------------------------------ status model ----------------------------- */

export type SessionStatus = 'waiting' | 'running' | 'queued' | 'unread' | 'idle';

interface SessionStatusInput {
  running: boolean;
  waiting: boolean;
  queued: boolean;
  unread: boolean;
}

/**
 * One attention state per conversation, highest priority first. Waiting beats
 * running: a turn blocked on a permission/question is still the thing the user
 * must act on, even if the CLI is also generating in the background.
 */
export function sessionStatus(input: SessionStatusInput): SessionStatus {
  if (input.waiting) return 'waiting';
  if (input.running) return 'running';
  if (input.queued) return 'queued';
  if (input.unread) return 'unread';
  return 'idle';
}

/**
 * A terminal or Claude Desktop process owns the turn and is blocked on the
 * reader. SDK rows are excluded by `heldBy`: Hermit is itself `sdk-ts`, so a
 * generic external row is not something we can claim is waiting for the user.
 */
export function isExternalWaiting(session: SessionSummary): boolean {
  return (
    session.held === true && session.running !== true && (session.heldBy === 'terminal' || session.heldBy === 'desktop')
  );
}

/**
 * The reminder layer, as opposed to the conversation's own status. Once a
 * visible window has shown this stay on the prompt, the sidebar dot, Dock
 * badge, title count and notification are no longer news; the in-page
 * "等待你处理" line stays. A new prompt is a new episode and lights again.
 */
export function isUnseenExternalWaiting(session: SessionSummary): boolean {
  return isExternalWaiting(session) && session.waitingAcked !== true;
}

/** The strongest state a collapsed group can show without drawing a row. */
export type GroupAttention = 'waiting' | 'unread' | null;

interface GroupAttentionInput {
  /** Conversations finished while the reader was elsewhere. */
  unread: ReadonlySet<string>;
  /** Pending requests per session (permissions, questions, plan approvals). */
  pending: Readonly<Record<string, number>>;
  /** Messages held for a session whose CLI is running. */
  queued?: Readonly<Record<string, number>>;
  /** Sessions whose writer is generating right now. */
  running: ReadonlySet<string>;
}

/**
 * What a group head should show for the rows it is hiding.
 *
 * Callers pass only the conversations the sidebar is not rendering: a
 * collapsed project hides everything, an expanded one hides whatever the
 * five-row preview cut off. Rows already on screen carry their own dot, and a
 * second one on the heading above would signal the same thing twice.
 *
 * The aggregate replays `sessionStatus`, so a running writer (which shows a
 * spinner, not a dot, when expanded) never turns into a group badge it would
 * not show on its own row. Queued messages suppress the unread dot the same
 * way: the row has a queue, so the group must not claim a dot the expanded
 * list would not draw.
 */
export function hiddenGroupAttention(sessions: readonly SessionSummary[], input: GroupAttentionInput): GroupAttention {
  let unread = false;
  for (const session of sessions) {
    const status = sessionStatus({
      running: input.running.has(session.id) || session.running === true,
      waiting: (input.pending[session.id] ?? 0) > 0 || isUnseenExternalWaiting(session),
      queued: (input.queued?.[session.id] ?? 0) > 0,
      unread: input.unread.has(session.id),
    });
    // Waiting is the one state worth acting on, so it outranks any unread
    // sibling no matter where it sits in the list.
    if (status === 'waiting') return 'waiting';
    if (status === 'unread') unread = true;
  }
  return unread ? 'unread' : null;
}

interface AttentionInput {
  /** The sessions the sidebar can see. */
  sessions: readonly SessionSummary[];
  /** Sessions that finished while the user was elsewhere. */
  unread: readonly string[];
  /** Pending requests per session (permissions, questions, plan approvals). */
  pendingCounts: Record<string, number>;
  /** Messages held for a session whose CLI is running. */
  queuedCounts?: Record<string, number>;
  /** Sessions whose writer is generating right now. */
  running: ReadonlySet<string>;
  /** Known ids the sidebar does not show: archived, or their project is gone. */
  invisible: ReadonlySet<string>;
}

/**
 * Conversations that need the user: waiting for an answer, or finished while
 * they were elsewhere. It is a set of conversations, not a sum of requests:
 * one conversation with two pending questions is still one place to go, and a
 * conversation can be both pending and unread.
 *
 * Running and queued conversations are deliberately absent: a spinner is not
 * something to badge. Ids the sidebar cannot show are left out too — a badge
 * that points at nothing is worse than no badge.
 */
export function attentionSessionIds(input: AttentionInput): string[] {
  const unread = new Set(input.unread);
  const ids = new Set<string>();
  const listed = new Set<string>();
  for (const session of input.sessions) {
    listed.add(session.id);
    if (input.invisible.has(session.id)) continue;
    const status = sessionStatus({
      running: input.running.has(session.id),
      waiting: (input.pendingCounts[session.id] ?? 0) > 0 || isUnseenExternalWaiting(session),
      queued: (input.queuedCounts?.[session.id] ?? 0) > 0,
      unread: unread.has(session.id),
    });
    if (status === 'waiting' || status === 'unread') ids.add(session.id);
  }
  // A mark can arrive before the sidebar's list contains its session: the
  // read model is partial, or the current filter hides the project. Those ids
  // still deserve a badge. Status priority only has to be replayed for the one
  // state that outranks unread — a running writer — and pending beats running,
  // so pending ids are always counted.
  for (const id of unread) {
    if (listed.has(id) || input.invisible.has(id)) continue;
    if (input.running.has(id)) continue;
    ids.add(id);
  }
  for (const [id, count] of Object.entries(input.pendingCounts)) {
    if (count <= 0 || listed.has(id) || input.invisible.has(id)) continue;
    ids.add(id);
  }
  return [...ids];
}

/** Ids this client knows about minus the ones the sidebar renders. */
export function invisibleSessionIds(known: Iterable<string>, visible: Iterable<string>): Set<string> {
  const visibleIds = new Set(visible);
  const result = new Set<string>();
  for (const id of known) {
    if (!visibleIds.has(id)) result.add(id);
  }
  return result;
}
