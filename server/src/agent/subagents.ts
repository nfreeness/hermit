import type { SubagentDetail, SubagentInfo } from '@hermit/protocol';

/**
 * What a harness must implement so the server can read its subagent tree
 * without knowing the runtime's file layout.
 *
 * A subagent is a child thread the runtime runs beside the parent turn. The
 * provider answers from whatever the runtime persists (transcripts, a local
 * database, an app-server snapshot); the HTTP routes, the change watcher and
 * the UI only see `SubagentInfo` / `SubagentDetail`. Nothing in this file may
 * import a harness module: that is what keeps the read side backend-neutral.
 */
export interface SubagentReadContext {
  /**
   * When the run (or external writer) that currently owns the session started.
   * A child that predates it is history even while a new run is live.
   */
  ownerStartedAt?: string | null;
  /** Agent ids the live run itself reports as running, when it has a task set. */
  liveAgentIds?: ReadonlySet<string>;
}

export interface SubagentProvider {
  /** The child threads this session spawned, newest first. */
  list(sessionId: string, context?: SubagentReadContext): SubagentInfo[];
  /** One child thread and its transcript; null when it is not this session's. */
  detail(sessionId: string, agentId: string, context?: SubagentReadContext): SubagentDetail | null;
  /**
   * The session whose subagent list a write to `threadId` affects: the
   * top-level ancestor for a child thread, or null for a session's own file.
   * Watchers use this to route `subagents_changed` without knowing the
   * runtime's layout. `file` is the already-resolved transcript path when the
   * caller has one.
   */
  ownerOf?(threadId: string, file?: string | null, options?: { allowSyncLookup?: boolean }): string | null;
  /** Async variant of `ownerOf` for watcher callbacks (no sync file reads). */
  ownerOfAsync?(threadId: string, file?: string | null): Promise<string | null>;
  /**
   * Subscribe to this provider's incremental events. Returns an unsubscribe
   * function. Backends whose writes already reach the transcript watcher leave
   * this out; readers then refresh on those notifications.
   */
  watch?(sessionId: string, onChange: () => void): () => void;
}
