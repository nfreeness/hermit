import type {
  AgentBackend,
  Capabilities,
  ContextUsage,
  EffortLevel,
  GoalState,
  ImageRef,
  PermissionMode,
  PlanApprovalOption,
  PromptKind,
  ServerMsg,
  TaskOutput,
} from '@hermit/protocol';

/**
 * The contract a harness implements so the run manager can drive a turn
 * without knowing which agent backend is behind it.
 *
 * `claude-runner.ts` is the Claude Code implementation. A second harness only
 * has to translate its own events into `ServerMsg`, report capabilities as
 * protocol types, and honour the controls below. Nothing in this file may
 * import a harness SDK: that is what keeps the run manager, the WebSocket hub
 * and the UI free of backend-specific types.
 */

/** Model/command/agent lists as the UI consumes them, already mapped. */
export type CapabilitiesPayload = Pick<Capabilities, 'models' | 'commands' | 'agents'>;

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
  cwd: string;
  text: string;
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
  effort?: EffortLevel | null;
  /**
   * Resume only up to this message id (used by edit-and-resend). Harnesses
   * without message-level resume may ignore it.
   */
  resumeSessionAt?: string;
  /**
   * Prepare the extra context one submitted prompt needs because it references
   * other conversations. Returning null adds nothing; the user's text is never
   * rewritten. A harness without prompt hooks may ignore this.
   */
  referenceContext?: (text: string, sessionId: string | null) => Promise<string | null>;
  emit: (msg: ServerMsg) => void;
  onSession: (sessionId: string) => void;
  /**
   * The backend process that ran this turn has exited (its final transcript
   * writes, including Claude Code's leaf checkpoint, are on disk). Edit-and-
   * resend uses this to re-read the branch before letting another run start.
   */
  onProcessExit?: () => void;
  /**
   * The backend wrote a new title into a session Hermit did not name itself
   * (currently: the CLI's native AI title for a skill-first turn). The manager
   * re-reads that session so the UI picks up the new title.
   */
  onSessionTitle?: (sessionId: string) => void;
  onCapabilities: (cwd: string, data: Partial<CapabilitiesPayload>) => void;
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
  /** Kill the run and every process it owns. */
  abort: () => void;
  /**
   * Close the backend even after `turn_end`, when `abort` has already become
   * a no-op. The edit gate uses this to reap a process that outlived its
   * turn; a harness whose process ends with the turn can leave it unset.
   */
  forceClose?: () => void;
  /**
   * Stop the current turn without killing work the harness still owns in the
   * background. A harness without background work may simply abort.
   */
  interrupt: () => void;
  /**
   * Stop one background task. Returns false when the task is gone or the
   * handle can no longer talk to its backend.
   */
  stopTask: (taskId: string) => Promise<boolean>;
  /**
   * Read the end of one shell or Monitor task's output on demand. Returns null
   * when the harness cannot read this task's output (an agent, an external
   * session, or a process that is already gone).
   */
  taskOutput: (taskId: string) => Promise<TaskOutput | null>;
  /**
   * Send a message while a turn is running: the in-flight request is cut and
   * this message opens a new turn of its own in the same process, so the
   * handle moves its turn id before the next assistant event.
   *
   * Returns the turn id the message landed in, or null once the stream is
   * closed.
   */
  steer: (input: { text: string; images: ImageRef[]; uuid: string }) => string | null;
  setPermissionMode: (mode: PermissionMode) => Promise<void>;
  setModel: (model?: string) => Promise<void>;
  /**
   * Change the session effort. `null` clears Hermit's override and lets the
   * CLI fall back to the model default. Returns the applied level, or
   * `undefined` when the harness cannot read it back.
   */
  setEffort?: (effort: EffortLevel | null) => Promise<EffortLevel | null | undefined>;
  /** Read the effort the CLI will apply on its next request. */
  getEffort?: () => Promise<EffortLevel | null | undefined>;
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
  /**
   * Background agents/shells/monitors the harness still owns, for health and
   * quit confirmation. Non-activity watchers should be left out.
   */
  backgroundTaskCount: () => number;
}

/** Starts one turn on a harness. `RunManager` is constructed with one. */
export type StartRun = (options: RunOptions) => RunHandle;
