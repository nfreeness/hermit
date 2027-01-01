import type {
  AgentBackend,
  Capabilities,
  ContextUsage,
  GoalState,
  ImageRef,
  InputPart,
  PermissionMode,
  PlanApprovalOption,
  PromptKind,
  RunStage,
  ServerMsg,
  SkillRef,
} from '@hermit/protocol';
import type { BackgroundTaskSource } from './task-source.js';
import type { SessionReferenceContextOptions, SessionReferenceContextResult } from './session-reference.js';

/**
 * The contract a harness implements so the run manager can drive a turn
 * without knowing which agent backend is behind it.
 *
 * `claude-runner.ts` is the Claude Code implementation. A second harness only
 * has to translate its own events into `ServerMsg`, report capabilities as
 * protocol types, and honour the controls below. Nothing in this file may
 * import a harness SDK: that is what keeps the run manager, the WebSocket hub
 * and the UI free of backend-specific types.
 *
 * Connection lifetime: one execution connection belongs to one session and is
 * never shared across sessions. A harness may keep it alive across turns
 * (an app-server connection, a long-lived process), so a turn ending does not
 * close it; `interrupt` stops the current turn while the connection stays
 * usable, and `abort` only tears down what this turn owns. Connections that
 * only serve inventory or extension reads may live separately and stay warm;
 * Hermit never runs a global execution pool. This stage defines the semantics
 * only — no connection layer is implemented here.
 */

/** Model/command/agent/skill lists as the UI consumes them, already mapped. */
export type CapabilitiesPayload = Pick<Capabilities, 'models' | 'commands' | 'agents'> & {
  /** Absent means this report did not include skills; keep the previous list. */
  skills?: SkillRef[];
};

/**
 * One builtin system prompt a harness offers. The contract carries only the id
 * and the kind it resolves to here; how that kind becomes a request (a preset
 * name, no base instructions) stays inside the harness's own prompt mapping.
 */
export interface BuiltinPromptDeclaration {
  id: string;
  kind: 'preset' | 'none';
}

/** A prompt fixed to one session when it was created. */
export interface SessionPromptBinding {
  backend: AgentBackend;
  kind: PromptKind;
  /** Library id at creation time; may dangle after deletion. */
  promptId?: string;
  /** Display name captured at creation time; builtins omit it. */
  name?: string;
  /** SHA-256 of the text for custom/append bindings. */
  textHash?: string;
  createdAt: string;
}

/** What a harness should send for one turn. */
export type ResolvedPrompt =
  | { kind: 'preset' }
  | { kind: 'none' }
  | { kind: 'custom'; text: string }
  | { kind: 'append'; text: string };

export interface RunOptions {
  runId: string;
  sessionId: string | null;
  /**
   * With `sessionId` set: start a fresh conversation under that caller-chosen
   * id instead of resuming an existing one. Only passed when the harness
   * declares `presetSessionId`; the runtime has no persisted session for the
   * id yet.
   */
  freshSession?: boolean;
  /** The runtime this turn runs on. Fixed when the session was created. */
  backend: AgentBackend;
  cwd: string;
  text: string;
  /**
   * Tokens the composer parsed and lowering resolved. A harness that accepts
   * structured input (Codex's skill items) builds its request from these; one
   * whose runtime reads sigils from the text ignores them. The user's text is
   * still the truth of what was written.
   */
  parts?: InputPart[];
  /** The prompt fixed for this turn; `none` means send no systemPrompt. */
  prompt: ResolvedPrompt;
  /**
   * Client-minted id for this prompt. It is the turn id both sides agree on:
   * the harness should stamp it on the user message it creates and echo it on
   * the events of that turn.
   */
  turnUuid: string;
  permissionMode: PermissionMode;
  images: ImageRef[];
  model?: string;
  /** Desired session effort; omit to let the CLI resolve it. */
  effort?: string | null;
  /** Desired fast mode; null/absent lets the runtime's own settings decide. */
  fastMode?: boolean | null;
  /** Desired Ultracode; null/absent lets the runtime's own settings decide. */
  ultracode?: boolean | null;
  /**
   * The cut point for an edit-and-resend: a message id for a harness with a
   * message chain, or a turn id for one that can only truncate by turn.
   * Harnesses without either may ignore it.
   */
  resumeSessionAt?: string;
  /**
   * Prepare the extra context one submitted prompt needs because it references
   * other conversations. Returning null means the message has no canonical
   * mentions, so no snapshot is attached and the user's text is never rewritten.
   */
  referenceContext?: (
    text: string,
    sessionId: string | null,
    options?: SessionReferenceContextOptions,
  ) => Promise<SessionReferenceContextResult | null>;
  /** Best-effort read deadline for referenced snapshots; tests inject a shorter one. */
  referenceContextTimeoutMs?: number;
  emit: (msg: ServerMsg) => void;
  onSession: (sessionId: string) => void;
  /**
   * The run reached a new observable startup stage. Harnesses report only real
   * forward progress (no repeats, no going back); a harness that reports
   * nothing leaves the stage unknown.
   */
  onStage?: (stage: RunStage) => void;
  /**
   * How long the harness may take from launch until it hands the prompt to
   * the runtime. A harness that does not wait before handing the prompt over
   * can ignore this. Claude Code defaults to a value covering the whole
   * startup window; tests inject a shorter one.
   */
  startupTimeoutMs?: number;
  /**
   * Total best-effort budget for waiting on runtime readiness (Claude Code's
   * MCP servers). Kept overridable for deterministic tests; the default stays
   * 5 seconds.
   */
  mcpTotalTimeoutMs?: number;
  /**
   * Ceiling for one readiness probe (Claude Code's `mcpServerStatus()`),
   * capped by the remaining total budget.
   */
  mcpStatusTimeoutMs?: number;
  /**
   * The transcript writes of this turn are on disk (including Claude Code's
   * leaf checkpoint). Edit-and-resend uses this to re-read the branch before
   * letting another run start.
   *
   * This is a write-barrier, not a process-exit signal: a harness with a
   * long-lived per-session connection fires it when the turn's writes have
   * landed while the connection stays open and usable for the next turn.
   */
  onProcessExit?: () => void;
  /**
   * The backend wrote a new title into a session Hermit did not name itself
   * (currently: the CLI's native AI title for a skill-first turn). The manager
   * re-reads that session so the UI picks up the new title.
   */
  onSessionTitle?: (sessionId: string) => void;
  onCapabilities: (cwd: string, data: Partial<CapabilitiesPayload>) => CapabilitiesPayload['models'] | void;
  onContext: (sessionId: string, usage: ContextUsage) => void;
  onGoal: (sessionId: string, goal: GoalState | null) => void;
  /**
   * The affirmative choices a plan card may offer. The harness reports whether
   * the CLI's raw plan was empty when it raises the approval; the manager owns
   * the target modes because they depend on the session's bypass fact and the
   * settings that disable auto/bypass.
   */
  planApprovalOptions?: (planEmpty: boolean) => PlanApprovalOption[];
}

export interface RunHandle {
  runId: string;
  /** Kept in sync by the run manager once the harness reports a session id. */
  sessionId: string | null;
  /**
   * Kill the run and every process this turn owns. A harness that keeps one
   * connection per session must not tear that connection down here: the turn
   * ends, the session stays resumable in the same connection. `forceClose`
   * is the teardown path.
   */
  abort: () => void;
  /**
   * Close the session's backend after `turn_end`, when `abort` has already
   * become a no-op. The edit gate uses this to reap a connection that outlived
   * its turn; a harness whose connection ends with the turn can leave it unset.
   */
  forceClose?: () => void;
  /**
   * Whether this run's edit-and-resend already landed in the runtime, without
   * waiting for a transcript checkpoint. A runtime that truncates the branch
   * synchronously (its own revert method answered before the new turn) says so
   * here; the edit gate then releases the session without re-reading rows.
   * Absent means the manager verifies the transcript itself.
   */
  editApplied?: () => boolean;
  /**
   * Stop the current turn without killing work the harness still owns in the
   * background. A per-session connection stays open; the next turn reuses it.
   */
  interrupt: () => void;
  /**
   * Background tasks this harness owns. The manager reads the inventory here
   * and routes stops and output reads through it; leave it off when the
   * harness starts no background work.
   */
  tasks?: BackgroundTaskSource;
  /**
   * Send a message while a turn is running. Returns the turn id the message
   * landed in, or null once the stream is closed or the runtime refused the
   * steer. A promise lets a harness that answers over the wire finish
   * delivering before the manager shows the message and acks the client; a
   * synchronous harness returns its id.
   *
   * Whether the message starts a turn of its own or joins the running one is
   * the runtime's own semantics; `steerOpensTurn` declares it so the manager
   * moves its turn id and clock to match what the transcript will record.
   */
  steer: (input: {
    text: string;
    images: ImageRef[];
    uuid: string;
    parts?: InputPart[];
  }) => string | null | Promise<string | null>;
  /**
   * True when `steer` cuts the running request and opens a new turn in the
   * transcript (Claude Code's priority `now` prompt). False or absent when
   * the runtime folds the message into the running turn (Codex's
   * `turn/steer`); the manager then keeps the current turn id and clock.
   */
  steerOpensTurn?: boolean;
  /**
   * Which clock owns this run's finished worked time. `'hermit'` means the
   * manager's activity clock is authoritative (it pauses on background work,
   * and a wake-up resumes on the first model frame), so the settled value is
   * recorded per UI turn and outranks the transcript's own duration/span.
   * `'native'` means the runtime reports its own turn duration (Codex's
   * `duration_ms`); the manager lets that pass through and records nothing.
   * Absent behaves like `'native'`.
   */
  workedTime?: 'hermit' | 'native';
  setPermissionMode: (mode: PermissionMode) => Promise<void>;
  setModel: (model?: string) => Promise<void>;
  /**
   * Change the session effort. `null` clears Hermit's override and lets the
   * CLI fall back to the model default. Returns the applied level, or
   * `undefined` when the harness cannot read it back.
   */
  setEffort?: (effort: string | null) => Promise<string | null | undefined>;
  /** Read the effort the CLI will apply on its next request. */
  getEffort?: () => Promise<string | null | undefined>;
  /** Change fast mode; null clears Hermit's override. Returns the applied value when known. */
  setFastMode?: (fastMode: boolean | null) => Promise<boolean | undefined>;
  /** Change Ultracode; null clears Hermit's override. Returns the applied value when known. */
  setUltracode?: (ultracode: boolean | null) => Promise<boolean | undefined>;
  getContextUsage: (detail?: 'summary' | 'full') => Promise<ContextUsage | null>;
  /** Re-run the harness's capability handshake, already mapped. */
  reinitialize: () => Promise<CapabilitiesPayload | null>;
  answerPermission: (requestId: string, allow: boolean, remember: boolean, message?: string) => boolean;
  answerQuestion: (
    requestId: string,
    answers: Record<string, string> | null,
    annotations?: Record<string, { preview?: string; notes?: string }>,
  ) => boolean;
  /**
   * Decline an AskUserQuestion. With `answers` this is "Chat about this": the
   * deny message carries what was picked so far back to the model.
   */
  rejectQuestion: (
    requestId: string,
    kind?: 'chat',
    answers?: Record<string, string> | null,
    annotations?: Record<string, { preview?: string; notes?: string }>,
  ) => boolean;
  answerApproval: (approvalId: string, approved: boolean, message?: string, targetMode?: PermissionMode) => boolean;
}

/**
 * Starts one turn on a harness. `RunManager` is constructed with one.
 *
 * A harness that keeps a per-session connection may open or reuse it here;
 * one turn is not one process. A turn may end while the connection stays open
 * for the session's next turn, and a harness may serve inventory or extension
 * reads over a separate long-lived connection. Execution connections are never
 * shared between sessions and never pooled globally.
 */
export type StartRun = (options: RunOptions) => RunHandle;
