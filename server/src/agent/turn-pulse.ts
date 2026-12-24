/**
 * Turn boundary facts read from a transcript.
 *
 * They are neutral to the runtime: every harness's parser produces the same
 * shape, and the external-turn tracker consumes it without knowing which
 * backend wrote the file. The Claude parser re-exports these names so existing
 * importers keep their path.
 */

export interface TurnEndPulse {
  key: string;
  /** Transcript turn id of the turn that ended (not the marker row id). */
  turnId?: string;
  at: string | null;
  durationMs?: number;
  pendingAgents: number;
  pendingWorkflows: number;
  /** The CLI still owned background work when it stamped the end. */
  open: boolean;
  aborted: boolean;
  hadContent: boolean;
  entrypoint?: string;
}

export interface LiveTaskPulse {
  taskId: string;
  turnId?: string;
  segmentId?: string;
  startedAt?: string | null;
  expiresAt?: number;
  outputPath?: string;
  taskType?: string;
}

export interface TurnPulse {
  /** A `[Request interrupted by user]` row is still the latest event. */
  interrupted: boolean;
  /** The current turn has produced assistant output. */
  turnHadContent: boolean;
  /** Last prompt/assistant row the parser saw; the registry-only path uses it. */
  lastActivityAt: string | null;
  /** One-line preview of the newest assistant reply on the active branch. */
  lastAssistantPreview?: string;
  lastTurnEnd: TurnEndPulse | null;
  /**
   * The newest turn was closed by the CLI's own terminal marker (a
   * `turn_duration` with no open work, a stop-hook summary, or a terminal
   * assistant stop_reason) and no newer prompt has arrived. A registry row
   * can stay `busy` between turns; this is the transcript evidence that
   * overrides it.
   */
  turnEnded: boolean;
  /**
   * Worker→main only: background tasks still running in the transcript,
   * with the turn/segment that launched them. Never persisted or returned to
   * clients.
   */
  liveTasks?: LiveTaskPulse[];
}

export interface SessionPulse extends TurnPulse {
  messageCount: number;
}
