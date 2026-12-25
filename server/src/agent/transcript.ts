import type { GoalState, PermissionMode, ProjectInfo, SessionDetail, SessionSummary } from '@hermit/protocol';

/** Authoritative transcript goal read with revision/generation metadata. */
export interface GoalTranscriptSnapshot {
  goal: GoalState | null;
  revision: number;
  generation: number;
  version: string;
}
import type { SessionPulse } from './turn-pulse.js';

/** Mode facts a transcript read can supply for a session without app state. */
export interface SessionModeInfo {
  mode: PermissionMode | null;
  planBaseMode: PermissionMode | null;
  bypassAvailable: boolean;
}

/**
 * The read-only view of a harness's conversation history that the rest of the
 * server is allowed to see.
 *
 * `claude/store.ts` implements this by parsing the jsonl files under
 * `~/.claude/projects`.
 * A second harness brings its own implementation; the WebSocket hub and the
 * HTTP API only ever talk to this interface, so neither has to know how a
 * harness lays its transcripts out on disk.
 *
 * This is deliberately narrower than what the store can do. Row-level helpers
 * (`parseSessionFile`, fork points, search indexing) stay inside `claude/`:
 * they encode that harness's file format and have no meaning elsewhere.
 */
export interface TranscriptSource {
  listSessions(): SessionSummary[];
  /**
   * Summary for one listed conversation without building the full ordered
   * list; optional for test doubles, which fall back to `listSessions()`.
   */
  listedSummary?(id: string): SessionSummary | null;
  getSession(id: string): SessionDetail | null;
  /** Whether this harness has a transcript for the session. */
  hasSession(id: string): boolean;
  /**
   * The file holding this session's transcript, when the harness stores one
   * as a file. The desktop shell's "show in file manager" action needs a real
   * path; a harness without files leaves this method undefined.
   */
  transcriptFile?(id: string): string | null;
  listProjects(): ProjectInfo[];
  /**
   * Project list for HTTP responses: live directory existence checks are
   * async. Optional for test doubles; callers fall back to `listProjects()`.
   */
  listProjectsAsync?(): Promise<ProjectInfo[]>;
  sessionsForProject(projectPath: string): SessionSummary[];
  /** Async main-thread counterpart used by HTTP list filtering. */
  sessionsForProjectAsync?(projectPath: string): Promise<SessionSummary[]>;
  /** Stable id for a project directory, as used in HTTP routes. */
  projectIdFor(projectPath: string): string;
  projectPathFromId(id: string): string | null;
  /** Directories this harness knows about; used to validate a requested cwd. */
  knownProjectPaths(): Set<string>;
  /**
   * Goal recorded in the transcript. `undefined` means the transcript is not
   * readable yet, as opposed to `null` for "no goal".
   */
  readGoal(id: string): Promise<GoalState | null | undefined>;
  /**
   * Incremental transcript goal read used by the run manager's goal cache.
   * Present only for harnesses whose goal lives in a readable transcript.
   */
  readGoalTranscript?(id: string): GoalTranscriptSnapshot | undefined;
  readSessionPermissionMode(id: string): Promise<PermissionMode | null>;
  /**
   * Mode, plan base and bypass history recorded in the transcript. Typed
   * transcript port so callers never parse a runtime file directly and the
   * registry spy counts the read.
   */
  readSessionModeInfo(id: string): SessionModeInfo | null;
  /**
   * 回合边界，供外部回合追踪使用。只有 transcript 会被外部写入者的
   * harness 才需要实现；读取失败返回 null，由调用方重试。
   */
  readPulse?(id: string): Promise<SessionPulse | null>;
}
