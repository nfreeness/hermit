import type { AgentBackend, ContextUsage, PermissionMode } from '@hermit/protocol';
import { summarizeSessionTitle } from '../agent/session-title.js';
import { STATE_FILE, readJson, withFileLock, writeJsonAtomic } from '../config.js';

export interface SessionState {
  pinnedAt?: string;
  archivedAt?: string;
  /**
   * The runtime this conversation runs on. Recorded when Hermit starts the
   * session, so the backend is known before the first transcript row exists
   * and never has to be guessed from an id. A session cannot change it.
   */
  backend?: AgentBackend;
  /**
   * How Hermit learned of this session. `run` means one of Hermit's own runs
   * adopted the id; the record keeps the session listed and resumable until the
   * runtime's transcript has substantive content. External sessions have no
   * record.
   */
  origin?: 'run';
  /** The directory the session was started in; the transcript may not exist yet. */
  projectPath?: string;
  /** The opening prompt's one-line title until the transcript supplies its own. */
  titleSeed?: string;
  /** When Hermit's run adopted the session id (ISO). */
  createdAt?: string;
  /** Present means the session has something the reader has not acknowledged. */
  unreadAt?: string;
  /**
   * The external waiting episode a visible window has already shown. The
   * reminder (sidebar dot, Dock badge, notification) is suppressed for exactly
   * this stay on the prompt; a new episode asks for attention again.
   */
  waitingAck?: string;
  model?: string | null;
  /** The effort the CLI was last observed to apply. */
  effort?: string | null;
  /** The effort the user picked in Hermit; null means no override. */
  preferredEffort?: string | null;
  /**
   * The session's permission mode, owned by Hermit. The transcript is a
   * fallback for sessions that predate this record; it cannot represent a
   * runtime switch or a plan approval's target, so it must not win once a
   * Hermit choice exists.
   */
  permissionMode?: PermissionMode | null;
  /** The mode plan is layered on; only meaningful while mode is `plan`. */
  planBaseMode?: PermissionMode | null;
  /** This session has used bypass, so plan approval may offer it. */
  bypassAvailable?: boolean;
  context?: ContextUsage | null;
  updatedAt?: string;
}

interface AppState {
  sessions: Record<string, SessionState>;
}

function load(): AppState {
  const state = readJson<AppState>(STATE_FILE, { sessions: {} });
  if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
  return state;
}

function save(state: AppState): void {
  writeJsonAtomic(STATE_FILE, state);
}

export function getSessionState(sessionId: string): SessionState {
  return load().sessions[sessionId] ?? {};
}

export function allSessionStates(): Record<string, SessionState> {
  return load().sessions;
}

async function update(
  sessionId: string,
  patch: Partial<SessionState>,
  stillWanted?: () => boolean,
): Promise<SessionState> {
  // The whole read-modify-write is one critical section: a dev instance
  // sharing `state.json` with the packaged app must not overwrite an
  // acknowledgement the other side just wrote.
  return withFileLock(STATE_FILE, () => {
    const state = load();
    // A queued write can be overtaken while it waits for the lock. Writing
    // its stale value then would silently revert the newer one, so the
    // caller decides inside the same critical section whether it still wants
    // this write.
    if (stillWanted && !stillWanted()) return { ...(state.sessions[sessionId] ?? {}) };
    const next: SessionState = {
      ...(state.sessions[sessionId] ?? {}),
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    if (patch.pinnedAt === undefined && 'pinnedAt' in patch) delete next.pinnedAt;
    if (patch.archivedAt === undefined && 'archivedAt' in patch) delete next.archivedAt;
    if (patch.unreadAt === undefined && 'unreadAt' in patch) delete next.unreadAt;
    if (patch.waitingAck === undefined && 'waitingAck' in patch) delete next.waitingAck;
    state.sessions[sessionId] = next;
    save(state);
    return next;
  });
}

export async function setPinned(sessionId: string, pinned: boolean): Promise<SessionState> {
  return update(sessionId, { pinnedAt: pinned ? new Date().toISOString() : undefined });
}

export async function setArchived(sessionId: string, archived: boolean): Promise<SessionState> {
  return update(sessionId, {
    archivedAt: archived ? new Date().toISOString() : undefined,
    // An archived conversation is out of the sidebar; a badge for it would
    // come back the moment it is restored. Archive clears the mark.
    ...(archived ? { unreadAt: undefined, waitingAck: undefined } : {}),
  });
}

export async function setUnread(sessionId: string, unread: boolean): Promise<SessionState> {
  return update(sessionId, { unreadAt: unread ? new Date().toISOString() : undefined });
}

/**
 * Remember that a visible window has shown this waiting episode. Passing
 * `null` clears the acknowledgement, which makes an episode the user is still
 * looking at reminder-worthy again.
 */
export async function setWaitingAck(sessionId: string, episode: string | null): Promise<SessionState> {
  return update(sessionId, { waitingAck: episode ?? undefined });
}

/**
 * Clear only the mark the caller saw. An acknowledgement can be in flight
 * while a newer turn lands; clearing unconditionally would drop that turn.
 * Returns whether the stored mark was the expected one.
 */
export async function clearUnreadIfMatches(sessionId: string, at: string): Promise<boolean> {
  return withFileLock(STATE_FILE, () => {
    const state = load();
    const entry = state.sessions[sessionId];
    if (!entry?.unreadAt || entry.unreadAt !== at) return false;
    delete entry.unreadAt;
    entry.updatedAt = new Date().toISOString();
    save(state);
    return true;
  });
}

/** Clear many marks in one read/write; removing a project touches every row. */
export async function clearUnreadForSessions(sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  await withFileLock(STATE_FILE, () => {
    const state = load();
    let changed = false;
    for (const sessionId of sessionIds) {
      const entry = state.sessions[sessionId];
      if (!entry?.unreadAt) continue;
      delete entry.unreadAt;
      entry.updatedAt = new Date().toISOString();
      changed = true;
    }
    if (changed) save(state);
  });
}

/** Clear waiting acknowledgements for conversations that left the sidebar. */
export async function clearWaitingAckForSessions(sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  await withFileLock(STATE_FILE, () => {
    const state = load();
    let changed = false;
    for (const sessionId of sessionIds) {
      const entry = state.sessions[sessionId];
      if (!entry?.waitingAck) continue;
      delete entry.waitingAck;
      entry.updatedAt = new Date().toISOString();
      changed = true;
    }
    if (changed) save(state);
  });
}

export async function setSessionModel(sessionId: string, model: string | null): Promise<SessionState> {
  return update(sessionId, { model });
}

export async function setSessionEffort(sessionId: string, preferredEffort: string | null): Promise<SessionState> {
  return update(sessionId, { preferredEffort });
}

/**
 * Fix the session's backend the first time Hermit runs it. A session keeps
 * this answer for life: its transcript format, resume id and permission model
 * belong to the runtime that wrote them.
 */
export async function setSessionBackend(sessionId: string, backend: AgentBackend): Promise<SessionState> {
  return update(sessionId, { backend });
}

/**
 * Remember a session Hermit's own run adopted. Written as soon as the runtime
 * names the id, before the transcript has anything the read model lists, so the
 * sidebar, detail and resume paths can find the session. The stored seed is
 * already the one-line title, never the raw prompt. The first title and start
 * time win; a later adoption of the same id only fills gaps, unless the
 * session is being restarted fresh under the same id (`replaceTitle`).
 */
export async function recordSessionOrigin(
  sessionId: string,
  input: {
    backend: AgentBackend;
    projectPath: string;
    titleSeed: string;
    startedAt: string;
    replaceTitle?: boolean;
  },
): Promise<SessionState> {
  const titleSeed = summarizeSessionTitle(input.titleSeed);
  return withFileLock(STATE_FILE, () => {
    const state = load();
    const current = state.sessions[sessionId] ?? {};
    const next: SessionState = {
      ...current,
      origin: 'run',
      backend: input.backend,
      projectPath: input.projectPath,
      titleSeed: input.replaceTitle ? titleSeed : current.titleSeed || titleSeed,
      createdAt: input.replaceTitle ? input.startedAt : (current.createdAt ?? input.startedAt),
      updatedAt: new Date().toISOString(),
    };
    state.sessions[sessionId] = next;
    save(state);
    return next;
  });
}

/**
 * Drop the origin fields of a session Hermit's run no longer owns (it moved to
 * another id after `/clear` / a reset, or an empty record is being discarded).
 * Other Hermit state (backend, pin, archive, model, mode, unread) belongs to
 * the session id and stays; if nothing but `updatedAt` was left, the entry is
 * removed.
 */
export async function clearSessionOrigin(sessionId: string): Promise<boolean> {
  return withFileLock(STATE_FILE, () => {
    const state = load();
    const current = state.sessions[sessionId];
    if (!current || current.origin !== 'run') return false;
    delete current.origin;
    delete current.projectPath;
    delete current.titleSeed;
    delete current.createdAt;
    if (Object.keys(current).every((key) => key === 'updatedAt')) {
      delete state.sessions[sessionId];
    } else {
      current.updatedAt = new Date().toISOString();
    }
    save(state);
    return true;
  });
}

/**
 * Persist the session's current mode as one atomic value. `planBaseMode` is
 * null outside plan; storing it here (rather than deriving it from the
 * transcript later) keeps a runtime switch or an approval target intact across
 * refresh and restart.
 */
export async function setSessionModeState(
  sessionId: string,
  value: {
    permissionMode: PermissionMode;
    planBaseMode: PermissionMode | null;
    bypassAvailable: boolean;
  },
  stillWanted?: () => boolean,
): Promise<SessionState> {
  return update(
    sessionId,
    {
      permissionMode: value.permissionMode,
      planBaseMode: value.planBaseMode,
      bypassAvailable: value.bypassAvailable,
    },
    stillWanted,
  );
}

export async function setSessionAppliedEffort(sessionId: string, effort: string | null): Promise<SessionState> {
  return update(sessionId, { effort });
}

export async function setSessionContext(sessionId: string, context: ContextUsage | null): Promise<SessionState> {
  const now = new Date().toISOString();
  return update(sessionId, {
    context: context
      ? {
          ...context,
          source: context.source ?? 'sdk',
          contextAt: context.contextAt ?? now,
        }
      : null,
  });
}

export async function deleteSessionState(sessionId: string): Promise<void> {
  await withFileLock(STATE_FILE, () => {
    const state = load();
    if (!state.sessions[sessionId]) return;
    delete state.sessions[sessionId];
    save(state);
  });
}
