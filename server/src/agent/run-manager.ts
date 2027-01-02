import { randomUUID } from 'node:crypto';
import type {
  AgentBackend,
  ApprovalRequest,
  BackgroundTaskInfo,
  ContextUsage,
  GoalState,
  ImageRef,
  InputPart,
  Item,
  LoweredInput,
  LowerInputRequest,
  PendingPermission,
  PendingQuestion,
  PermissionMode,
  QueuedMessage,
  QueueState,
  RunSnapshot,
  RunStage,
  ServerErrorCode,
  ServerMsg,
  SessionActivity,
  SessionControl,
  SessionTurnState,
  TaskOutput,
} from '@hermit/protocol';
import { sessionReferenceSegments } from '@hermit/protocol/session-reference';
import { getCapabilities, mergeModelCapabilities, setCapabilities } from './capabilities.js';
import type { PermissionModeAvailability } from '../claude/settings.js';
import { isPermissionMode, readJson, writeJsonAtomic } from '../config.js';
import { CodedError } from '../coded-error.js';
import { createLogger, type Logger } from '../logging/index.js';
import type { ConnectionOrigin } from '../logging/connection-log.js';
import { getSessionState } from '../state/app-state.js';
import { attachmentsByIdsAsync } from '../state/attachments.js';
import { markRunEnded, markRunStarted } from '../state/run-state.js';
import {
  clearTaskInventory as clearSessionInventory,
  markStaleTasks as markStaleTaskList,
  recordTaskInventory,
  settleTaskInventory,
  taskDisplayKey,
} from '../state/task-inventory.js';
import { queueFilePath, runSpoolStateDir } from '../runner/paths.js';
import { createLegacyRunnerWriteback, type RunnerWriteback } from '../runner/writeback.js';
import {
  RunLiveAccumulator,
  isRunItemEvent,
  type LiveGapReport,
  type PersistedTranscriptSnapshot,
  type TranscriptVersion,
} from './run-transition.js';
import {
  RunSpoolManager,
  type RunResyncSink,
  type RunSpoolFailure,
  type RunSpoolOptions,
  type RunSpoolStats,
} from './run-spool.js';
import type { RunResyncErrorCode } from '@hermit/protocol';
import type { CapabilitiesPayload, ResolvedPrompt, RunHandle, SessionPromptBinding, StartRun } from './harness.js';
import type { SessionReferenceContextOptions, SessionReferenceContextResult } from './session-reference.js';
import {
  buildPlanApprovalOptions,
  normalizeStartMode,
  planResumeMode,
  resolveReleaseBoolean,
  resolveReleaseEffort,
  resolveReleaseMode,
  resolveSessionMode,
  sameGoalLifecycle,
  startBypassAvailable,
  type ObservedSessionMode,
} from './mode-policy.js';
import { findTaskOutputFile, readTaskOutputFile, rememberedTaskOutputFile } from './task-outputs.js';
import type { TaskStopOutcome } from './task-source.js';
import {
  effortAllowedForBackend,
  harnessForBackend,
  permissionModesFor,
  runtimeInfoFor,
  supportsFeature,
} from './registry.js';
import { isCompactCommand, localCommandName, lowerComposerInput } from './input.js';
import {
  goalMatchesPendingCommand,
  mergeGoalState,
  parseSlashGoalCommand,
  type SlashGoalCommand,
} from './goal-control.js';
import type { GoalTranscriptSnapshot } from './transcript.js';
import {
  applyStepEvent,
  createRunStepState,
  currentStepActivity,
  sameSessionActivity,
  type RunStepState,
} from './run-activity.js';

// Kept on this module because the release policy has always been part of the
// run manager's public surface; the pure rules live in `mode-policy.ts`.
export { resolveReleaseBoolean, resolveReleaseEffort, resolveReleaseMode } from './mode-policy.js';
import { PromptStoreError, type PromptStore } from './system-prompts.js';
import {
  activeMsAt,
  beginTurnClock,
  resumeTurnClock,
  settleTurnClock,
  startTurnClock,
  type TurnClock,
} from './turn-clock.js';

/** A queue item carries the prompt fixed when it was queued (server-only). */
interface QueuedPromptMessage extends QueuedMessage {
  prompt?: SessionPromptBinding;
  /** Image refs resolved at submit time; avoids re-reading attachment files on release. */
  resolvedImages?: ImageRef[];
  /** Tokens parsed when the message was submitted; lowering still owns them. */
  parts?: InputPart[];
  /**
   * The runtime the turn it waited behind was running on. A draft's first turn
   * can fail before it adopts a session id; without this the released item
   * would fall back to the default runtime and start a different conversation.
   * A session id, when there is one, still wins.
   */
  backend?: AgentBackend;
  /**
   * Draft only: id preallocated by the connection that submitted this item,
   * kept until the item starts a run so the originating connection owns the
   * new run's frames even when the release happens later.
   */
  newRunId?: string;
  /** The connection that submitted the item, carried into its eventual run. */
  origin?: ConnectionOrigin;
}

interface StartRunInput {
  runId: string;
  sessionId: string | null;
  /**
   * Draft only: the runtime this conversation should start on. An existing
   * session keeps the backend it was created with.
   */
  backend?: AgentBackend;
  cwd: string;
  text: string;
  /** Parsed when the client had the tokens; absent means parse the text. */
  parts?: InputPart[];
  /**
   * Client-minted uuid for this prompt; becomes the turn id. Falls back to a
   * server uuid for runs the client did not mint one for (queued retries).
   */
  turnUuid?: string;
  permissionMode: PermissionMode;
  /** Draft only: the mode a plan is layered on. Existing sessions ignore it. */
  planBaseMode?: PermissionMode | null;
  images: ImageRef[];
  model?: string;
  effort?: string | null;
  fastMode?: boolean | null;
  ultracode?: boolean | null;
  /** Draft only: the prompt picked for this first turn. */
  systemPromptId?: string;
  /** Already-resolved binding from a queue item, interject, or fork/clear. */
  promptBinding?: SessionPromptBinding;
  /**
   * The session choice to persist and re-apply later, when it differs from the
   * effort this turn launches with. A released queue item carries the effort
   * captured when it was queued; the session's latest preference still wins
   * for the next turn and for app-state.
   */
  sessionPreferredEffort?: string | null;
  sessionPreferredFastMode?: boolean | null;
  sessionPreferredUltracode?: boolean | null;
  resumeSessionAt?: string;
  /**
   * The user message this run replaces. Only passed together with
   * `resumeSessionAt` and a session id; it gates the session until the CLI
   * writes and stamps the new branch.
   */
  editFrom?: string;
  /** The replaced row's timestamp, broadcast for windows without that row. */
  editFromAt?: string;
  /** The key that started this run; revocation aborts every run it owns. */
  deviceId?: string | null;
  /** The connection that asked for this run; diagnostics only. */
  origin?: ConnectionOrigin;
}

export type RunControlGuard =
  | { status: 'clear' }
  | { status: 'held'; control: SessionControl }
  | { status: 'unknown'; reason: string };

export interface RunManagerControlPort {
  current(sessionId: string): SessionControl | null;
  guardSync(sessionId: string): RunControlGuard;
  assertWritable(sessionId: string): Promise<RunControlGuard>;
  /** Occupancy + fork refresh for asynchronous recovery after `unknown`. */
  refresh?(sessionId: string): Promise<RunControlGuard>;
}

const HELD_MESSAGE = '会话正在被占用，暂时不能在这里继续。';
const UNKNOWN_MESSAGE = '暂时无法确认会话状态，请稍后再试。';

export interface RunManagerCallbacks {
  broadcast: (message: ServerMsg) => void;
  onSessionChanged: (ids: string[]) => void;
  /** Dynamic session state changed (tasks/context); tail watchers refresh state. */
  onSessionStateChanged?: (sessionId: string) => void;
  /**
   * A live run's lightweight current-step summary changed (`null` when the
   * run ended). The hub coalesces and broadcasts it to every window so a
   * background session still shows what it is doing without streaming items.
   */
  onSessionActivity?: (sessionId: string, activity: SessionActivity | null) => void;
  /**
   * A turn ended. Runs before the session refresh so a listener that writes
   * application state (the unread mark) is visible to the list the client
   * fetches in response. `aborted` lets the listener skip a turn the user
   * stopped or the server interrupted on shutdown.
   */
  onTurnEnd?: (sessionId: string, info: { aborted: boolean; error?: string; turnId?: string; runId?: string }) => void;
  /**
   * Goal recorded in the session transcript. `/goal clear` and other local
   * commands change it without an `active_goal` event, so the manager reads it
   * after each turn. `undefined` means the transcript is not readable yet.
   */
  readGoal?: (sessionId: string) => Promise<GoalState | null | undefined>;
  /**
   * Authoritative incremental transcript goal read (revision/generation).
   * Only harnesses whose goal lives in a readable transcript provide it.
   */
  readGoalTranscript?: (sessionId: string) => GoalTranscriptSnapshot | undefined;
  /** Latest read-model summary goal with its file version. */
  readGoalSummary?: (sessionId: string) => { goal: GoalState | null; version: string } | undefined;
  /** Current transcript file version `${mtimeMs}:${size}`, or null. */
  currentGoalVersion?: (sessionId: string) => string | null;
  /**
   * Mode facts recorded in the session transcript. Used as a fallback for
   * sessions that predate Hermit's own mode record; app-state wins when it
   * exists.
   */
  readSessionModeInfo?: (sessionId: string) => ObservedSessionMode | null;
  /** Which modes the project's Claude settings disable; drives plan targets. */
  readModeAvailability?: (cwd: string, backend?: AgentBackend) => PermissionModeAvailability;
  /** The session's project directory, for an idle mode change with no run. */
  readSessionCwd?: (sessionId: string) => string | null;
  /**
   * Await worker-backed session metadata when the in-memory projection misses.
   * Exact entry points (run start, permission writes) call this first.
   */
  refreshSessionMeta?: (
    sessionId: string,
  ) => Promise<{ cwd: string | null; modeInfo: ObservedSessionMode | null } | null>;
  /** The effort the session last ran with, for a restart fallback. */
  readSessionEffort?: (sessionId: string) => string | null | undefined;
  /** The fast-mode choice the session last ran with. */
  readSessionFastMode?: (sessionId: string) => boolean | null | undefined;
  /** The Ultracode choice the session last ran with. */
  readSessionUltracode?: (sessionId: string) => boolean | null | undefined;
  /**
   * Whether the session's current view now contains the turn a pending edit
   * started. Reads the transcript after the CLI exits; false means the new
   * branch is not on disk (yet), so the gate must not release the session.
   */
  verifyEditCheckpoint?: (sessionId: string, turnUuid: string) => boolean | Promise<boolean>;
  /** Persist the effort the CLI actually applied and tell the read model. */
  onEffortChanged?: (sessionId: string, value: { preferredEffort?: string | null; effort?: string | null }) => void;
  /** Persist fast-mode/Ultracode choices and observed values. */
  onOptionsChanged?: (
    sessionId: string,
    value: {
      preferredFastMode?: boolean | null;
      fastMode?: boolean;
      preferredUltracode?: boolean | null;
      ultracode?: boolean;
    },
  ) => void;
  /**
   * Build the additional context for a prompt that names other conversations.
   * The harness calls it per submitted prompt; the run manager only forwards it.
   */
  referenceContext?: (
    text: string,
    sessionId: string | null,
    options?: SessionReferenceContextOptions,
  ) => Promise<SessionReferenceContextResult | null>;
  /**
   * The runtime a run should use. An existing session's recorded backend wins
   * over what the client asked for; a draft uses the requested one.
   */
  resolveBackend?: (sessionId: string | null, requested?: AgentBackend) => AgentBackend;
  /**
   * A run learned its session id: record the backend before the first
   * transcript row can arrive, so the read model never has to guess.
   */
  onSessionBackend?: (sessionId: string, backend: AgentBackend) => void;
  /**
   * A draft became a real session: remember the selection the user created it
   * with, per runtime, for the next new draft. This is intent, not what the
   * runtime actually applied, and in-session changes do not touch it.
   */
  onSessionCreated?: (
    sessionId: string,
    selection: {
      backend: AgentBackend;
      model: string | null;
      effort: string | null;
      fastMode: boolean | null;
      ultracode: boolean | null;
    },
  ) => void;
  /**
   * A new session's first turn is under way. A runtime may use the opening
   * prompt to fill in a title now; called at most once per session, and a
   * failed or aborted first turn that never produced an assistant event does
   * not call it. Fire-and-forget: it must not affect the run.
   */
  onSessionFirstTurn?: (info: {
    sessionId: string;
    backend: AgentBackend;
    cwd: string;
    text: string;
    model?: string;
  }) => void;
  /**
   * A run adopted a session id: a draft's first real id, or a new id after
   * `/clear` or a conversation reset. Hermit records the session's directory
   * and opening prompt here, before the runtime has written anything the
   * transcript read model considers substantive. `replaceTitle` is set when an
   * origin record that never reached the runtime is being restarted fresh
   * under the same id.
   */
  onSessionAdopted?: (
    sessionId: string,
    origin: {
      backend: AgentBackend;
      cwd: string;
      titleSeed: string;
      startedAt: string;
      runId: string;
      replaceTitle?: boolean;
    },
  ) => void;
  /**
   * A run stopped owning a session id: `/clear` / a reset moved it to another
   * id, or an origin record turned out to have no runtime session behind it.
   * The origin fields may be dropped; other Hermit state stays.
   */
  onSessionReleased?: (sessionId: string) => void;
  /**
   * Whether the runtime has a persisted session (transcript/thread) for this
   * id that a resume can find. Absent means assume yes (a test or a harness
   * that keeps its own state); false with an origin record means the record is
   * an empty shell left by a run that never delivered its first prompt.
   */
  hasRuntimeSession?: (sessionId: string) => boolean;
  /**
   * Whether another in-process writer owns this session right now (a `/btw`
   * side question resumes the same transcript with its own Claude process).
   * Every start path goes through `start()`, so the check belongs there; the
   * side-question manager itself lives outside the run lifecycle.
   */
  isSessionBusy?: (sessionId: string) => boolean;
}

interface InterjectInput {
  /** Client-minted uuid of this send; becomes the turn id once it runs. */
  clientId?: string;
  sessionId: string | null;
  runId?: string;
  cwd: string;
  text: string;
  /** Parsed tokens, when the client had them. */
  parts?: InputPart[];
  images: ImageRef[];
  permissionMode: PermissionMode;
  planBaseMode?: PermissionMode | null;
  model?: string;
  effort?: string | null;
  fastMode?: boolean | null;
  ultracode?: boolean | null;
  /** Draft only, when no RunEntry survives to inherit the binding from. */
  systemPromptId?: string;
  mode: 'now' | 'queue';
  /**
   * Draft only: id preallocated by the connection so it owns the run before
   * the first frame is sent. When the message queues instead of starting now,
   * the item keeps it and the connection keeps ownership until release.
   */
  newRunId?: string;
  /** The key that sent it; a queued message keeps this until it runs. */
  deviceId?: string | null;
  /** The connection that asked for it; carried into the eventual run's log. */
  origin?: ConnectionOrigin;
}

interface PendingGoalState {
  token: number;
  command: SlashGoalCommand;
  baselineRevision: number;
  generation: number | null;
  backend: AgentBackend;
  /** The run that dispatched the command; only it may finalize this pending. */
  ownerRunId: string | null;
}

interface PreparedGoalDispatch {
  sessionId: string | null;
  backend: AgentBackend;
  command: SlashGoalCommand;
  baselineRevision: number;
  generation: number | null;
}

interface AuthoritativeGoalRead {
  goal: GoalState | null;
  version?: string;
  snapshot?: GoalTranscriptSnapshot;
}

interface QueueEntry {
  sessionId: string | null;
  runId?: string;
  items: QueuedPromptMessage[];
  paused: boolean;
}

interface StoredQueue {
  sessionId: string | null;
  runId?: string;
  items: QueuedPromptMessage[];
  paused: boolean;
}

interface QueueFile {
  queues: StoredQueue[];
}

interface RunEntry {
  handle: RunHandle;
  runId: string;
  sessionId: string | null;
  /** The runtime this conversation runs on; fixed for the session's life. */
  backend: AgentBackend;
  cwd: string;
  startedAt: string;
  /** The key that started it, including queued messages it later released. */
  deviceId: string | null;
  /** The connection that asked for it; diagnostics only. */
  origin?: ConnectionOrigin;
  /** The turn the run is on now; a "send now" message moves it forward. */
  turnUuid: string;
  /**
   * The runtime's latest turn id, for a native goal loop. The runtime starts
   * turns by itself there, and the transcript groups by these ids; the live
   * view follows the same ids instead of folding every automatic turn into
   * the run's first prompt.
   */
  runtimeTurnId?: string;
  /**
   * Turn ids this run has already adopted or seen: a native goal loop's late
   * automatic turn must not be mistaken for a new one and take the live view
   * back.
   */
  seenTurnIds?: Set<string>;
  /** One goal-queue drain is in flight for this run; see `flushGoalQueue`. */
  goalFlush?: boolean;
  /** A draft's goal command waiting for the runtime to assign its session id. */
  pendingGoalDraft?: SlashGoalCommand;
  /**
   * The UI turn's clock: its start and the working time banked so far. A
   * message sent while the run is working joins this turn; one sent after the
   * previous turn ended starts a new clock.
   */
  clock: TurnClock;
  status: 'running' | 'requires_action' | 'idle';
  /**
   * Observable startup progress reported by the runner. Absent means unknown:
   * the harness reports nothing, or the stage was cleared by a pause/end.
   */
  stage?: RunStage;
  events: ServerMsg[];
  seq: number;
  /**
   * The latest `background_tasks` snapshot. It is the live authority for what
   * this process is running now; a transcript rebuild can lag a resume or keep
   * a stop that a later message reopened. Cleared by `endedAt`, not by hand.
   */
  tasks?: BackgroundTaskInfo[];
  approvals: Map<string, ApprovalRequest>;
  questions: Map<string, PendingQuestion>;
  permissions: Map<string, PendingPermission>;
  permissionMode?: PermissionMode;
  /** While in plan, the mode the plan is layered on. */
  planBaseMode?: PermissionMode | null;
  /** This session has run bypass, so plan approval may offer it. */
  bypassAvailable?: boolean;
  model?: string;
  preferredEffort?: string | null;
  effort?: string | null;
  preferredFastMode?: boolean | null;
  fastMode?: boolean;
  preferredUltracode?: boolean | null;
  ultracode?: boolean;
  ultracodeAvailable?: boolean;
  /** The prompt fixed for this run; persisted when the session id is adopted. */
  promptBinding?: SessionPromptBinding;
  /** What the harness was told to send for this run. */
  resolvedPrompt?: ResolvedPrompt;
  /**
   * The turn is over but the CLI still owns background work. The run stays
   * open (and keeps the process), yet it is not working: the prompt is free.
   */
  paused: boolean;
  aborted?: boolean;
  /** Latest context usage reported by this run; snapshot catch-up for `context_update`. */
  context?: ContextUsage;
  /** Small projection of the current turn's newest concrete step. */
  activityState: RunStepState;
  /** Session the last published activity belongs to; may change on `/clear`. */
  activitySessionId?: string;
  /** Last activity announced to the hub, for dedupe. */
  publishedActivity?: SessionActivity | null;
  costUsd?: number;
  durationMs?: number;
  error?: string;
  endedAt?: string;
  /** Live materialization was released (turn ended, aborted, deleted or shutdown). */
  liveRunClosed?: boolean;
  cleanupTimer?: NodeJS.Timeout;
  /** How many snapshot windows a live background task has postponed cleanup. */
  cleanupDeferrals?: number;
  /**
   * Bounded list re-notifications after the session id is known. The CLI
   * writes the transcript lazily after init, so the first notification can
   * lose the race with that write; a single loss used to leave the sidebar
   * without the session until `turn_end`.
   */
  sessionRefreshTimers?: NodeJS.Timeout[];
  /** Set for an edit-and-resend: the user row it replaced. */
  editFrom?: string;
  /** That row's timestamp; a window that did not load the row cuts by time. */
  editFromAt?: string;
  /** The opening prompt, kept outside the bounded event log. */
  seedItem?: Extract<Item, { kind: 'user' }>;
  /**
   * The first prompt of a session this run created. A runtime that names
   * sessions with its own model uses it once, while the first turn is under
   * way; an existing session never gets a seed and is never renamed.
   */
  titleSeed?: string;
  /** The title callback already ran (or had nothing to do) for this run. */
  titleRequested?: boolean;
  /**
   * The submitted prompt text. Kept separately from `seedItem`: native goal
   * controls are not echoed into the transcript but still carry the user's
   * opening words for the session's record.
   */
  seedText?: string;
  /**
   * The session id came from an origin record with no runtime session behind
   * it, and the harness can start a fresh conversation under that id instead
   * of resuming.
   */
  freshSession?: boolean;
  /** The CLI process exited; onExit can arrive before turn_end. */
  processExitSeen?: boolean;
}

/**
 * A session held after an edit run ends, until the CLI exits and the new
 * branch is readable. No run may start from the old leaf while this exists.
 */
interface EditGate {
  runId: string;
  editFrom: string;
  turnUuid: string;
  phase: 'awaiting-exit' | 'verifying' | 'aborted-wait' | 'done';
  exitSeen: boolean;
  aborted: boolean;
  attempts: number;
  timeout?: NodeJS.Timeout;
  retry?: NodeJS.Timeout;
  exitResolve?: () => void;
}

const EVENT_LIMIT = 4000;
/**
 * Default per-frame byte budget for replay content (`events` + `seedItems`)
 * of wire snapshots. `hello` and `run_snapshot` are global frames, so the
 * budget is shared by all runs in the frame; full state still travels through
 * the chunked `run_resync` replacement channel.
 */
export const WIRE_SNAPSHOT_BUDGET_BYTES = 512 * 1024;
const SNAPSHOT_TTL_MS = 30_000;
/**
 * How many snapshot windows a live background task may postpone run cleanup.
 * A resident harness keeps its terminals after `turn_end`; the handle must stay
 * reachable so the panel can still stop them. 120 × 30s is a wide ceiling — the
 * connection settles the tasks when its process ends, so this only guards a
 * handle that never reports them settled.
 */
const CLEANUP_DEFERRAL_LIMIT = 120;
/** No live run reports tasks for this session: history or an external writer. */
const NO_LIVE_AGENTS: ReadonlySet<string> = new Set();
/** Bounded verify retries after the CLI process exits. */
const EDIT_GATE_RETRY_MS = [200, 500, 1000] as const;
/** Hard cap on holding the session; failure release still reaps the process. */
const EDIT_GATE_MAX_MS = 10_000;
/** How long a failed edit waits for the process group to exit. */
const EDIT_GATE_EXIT_MS = 2_000;

export class RunManager {
  private runs = new Map<string, RunEntry>();
  /** W2.3a: live item materialization for active Hermit runs only. */
  private liveRuns = new Map<string, RunLiveAccumulator>();
  /** W4: spool files, hard ceilings and worker-backed resync serialization. */
  private spool: RunSpoolManager;
  private runBySession = new Map<string, string>();
  /**
   * Ended runs whose background work is still live. The turn is over, so the
   * session no longer has an active run, but the panel still needs the run's
   * task source to list and stop those terminals.
   */
  private taskOwners = new Map<string, string>();
  private editGates = new Map<string, EditGate>();
  /** Sessions reserved for a native relocation; no run may start meanwhile. */
  private relocating = new Set<string>();
  private callbacks: RunManagerCallbacks;
  private controls: RunManagerControlPort | null = null;
  private queues = new Map<string, QueueEntry>();
  private queueSaveTimer: NodeJS.Timeout | null = null;
  /** In-flight attachment resolution for pre-`resolvedImages` queue items. */
  private queuedImageResolutions = new WeakMap<QueuedPromptMessage, Promise<ImageRef[]>>();
  /** Last confirmed/known goal per session (never used for native pending). */
  private shutdownDone = false;
  private sessionGoals = new Map<string, GoalState | null>();
  /**
   * Slash goal commands accepted by the runtime whose transcript row has not
   * confirmed yet. Native harnesses never appear here.
   */
  private goalPending = new Map<string, PendingGoalState>();
  /** Monotonic per-session token; pending create/confirm/clear all bump it. */
  private goalTokens = new Map<string, number>();
  /**
   * The permission mode each conversation last ran under. A queued message is
   * released into a fresh CLI process, so its launch mode has to be the one in
   * force for the conversation, not the one it was typed under — the user may
   * have changed the mode while it waited.
   */
  private sessionModes = new Map<string, PermissionMode>();
  /**
   * The order in which this process issued mode writes. Writes wait for a
   * file lock, so an older one can acquire it after a newer one; the sequence
   * lets the older write skip itself instead of reverting the newer choice.
   */
  private sessionModeWrites = new Map<string, number>();
  /**
   * One ticket per goal source: every write/trigger (event, seed, post-turn
   * reconciliation, run end/cleanup/delete) bumps it. An async reader claims a
   * ticket before awaiting and may write only when its ticket is still latest.
   */
  private goalGenerations = new Map<string, number>();
  /** The effort each conversation last ran under, for queued release. */
  private sessionEfforts = new Map<string, string | null>();
  /** The fast-mode/Ultracode choices each conversation last ran under. */
  private sessionFastModes = new Map<string, boolean | null>();
  private sessionUltracodes = new Map<string, boolean | null>();
  private baseLog: Logger;
  private writeback: RunnerWriteback;
  private unsubscribeDispatchResumed: (() => void) | null = null;
  private resumeDispatchScheduled = false;

  constructor(
    callbacks: RunManagerCallbacks,
    /** The harness every turn runs on. The manager never imports one itself. */
    private startRun: StartRun,
    /** System-prompt content and per-session bindings. */
    private prompts: PromptStore,
    /**
     * The one seam a draft crosses before it reaches a harness. The manager
     * never parses sigils or compares runtime names; the implementation reads
     * the runtime's `InputProfile`.
     */
    private lower: (request: LowerInputRequest) => LoweredInput = lowerComposerInput,
    options: { spool?: RunSpoolOptions; log?: Logger; writeback?: RunnerWriteback } = {},
  ) {
    this.baseLog = options.log ? options.log.child({}, 'run') : createLogger({}, 'run');
    this.callbacks = callbacks;
    this.writeback = options.writeback ?? createLegacyRunnerWriteback(prompts);
    this.unsubscribeDispatchResumed = this.writeback.onDispatchResumed(() => this.scheduleDispatchResume());
    this.spool = new RunSpoolManager({
      stateDir: runSpoolStateDir(),
      ...options.spool,
      onFailure: (runId, reason) => this.terminateRunForResourceLimit(runId, reason),
    });
    this.restoreQueues();
  }

  /** Injected by the server after both pieces exist, avoiding a service import here. */
  setControls(controls: RunManagerControlPort): void {
    this.controls = controls;
  }

  /**
   * Whether a local writer owns this session right now: live/paused run,
   * retained background task owner, pending edit gate, or a side question.
   * Local queues alone do not count.
   */
  isLocallyHeld(sessionId: string): boolean {
    if (this.hasPendingEditGate(sessionId)) return true;
    const runId = this.runBySession.get(sessionId);
    if (runId) {
      const entry = this.runs.get(runId);
      if (entry && !entry.endedAt) return true;
    }
    if (this.taskOwners.has(sessionId)) return true;
    if (this.callbacks.isSessionBusy?.(sessionId)) return true;
    return false;
  }

  pauseQueueForControl(sessionId: string): void {
    const queue = this.queues.get(`s:${sessionId}`);
    if (!queue || queue.paused) return;
    queue.paused = true;
    this.broadcastQueue(queue);
    this.scheduleQueueSave();
  }

  /**
   * A log line about this run carries its identity, so the diagnostics query
   * (`?runId=`) can reconstruct the story without joining anything.
   */
  private runLog(entry: RunEntry) {
    return this.baseLog.child({
      runId: entry.runId,
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      backend: entry.backend,
      turnId: entry.turnUuid,
    });
  }

  private queueKey(sessionId: string | null, runId?: string | null): string | null {
    if (sessionId) return `s:${sessionId}`;
    if (runId) return `d:${runId}`;
    return null;
  }

  /**
   * Writer activation reload: the queue file may have been created/moved by
   * the F1 migration after this process loaded it in read-only mode. On a
   * same-process re-grant, queues already held in memory are authoritative and
   * must survive; only keys missing in memory are restored from disk (paused,
   * never auto-run).
   */
  reloadQueuesForWriterActivation(): void {
    this.spool.cleanupOrphanSpools();
    const kept = new Map(this.queues);
    this.queues.clear();
    this.restoreQueues();
    for (const [key, entry] of kept) {
      if (!this.queues.has(key)) this.queues.set(key, entry);
    }
  }

  private restoreQueues(): void {
    const value = readJson<QueueFile>(queueFilePath(), { queues: [] });
    if (!value || !Array.isArray(value.queues)) return;
    for (const stored of value.queues) {
      if (!stored || !Array.isArray(stored.items) || stored.items.length === 0) continue;
      const key = this.queueKey(stored.sessionId, stored.runId);
      if (!key) continue;
      const items = stored.items.filter((item) => item && typeof item.id === 'string');
      this.queues.set(key, {
        sessionId: stored.sessionId ?? null,
        ...(stored.runId ? { runId: stored.runId } : {}),
        items,
        // Never auto-run work that was queued before a restart.
        paused: true,
      });
      // Older queue files only carry `imageIds`; warm the refs off the event
      // loop so a later resume or synchronous release has them ready.
      for (const item of items) {
        if (this.queuedImagesPending(item)) void this.resolveQueuedImages(item);
      }
    }
  }

  private queuedImagesPending(item: QueuedPromptMessage): boolean {
    return item.resolvedImages === undefined && item.imageIds.length > 0;
  }

  private queuedLog(item: QueuedPromptMessage): Logger {
    return this.baseLog.child({
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      ...(item.runId ? { runId: item.runId } : {}),
    });
  }

  /**
   * Resolve image ids for queue items restored from an older queue file that
   * predates `resolvedImages`. Attachment reads are async, so callers that
   * must start immediately await this; the synchronous dispatcher schedules it
   * and retries after resolution.
   */
  private resolveQueuedImages(item: QueuedPromptMessage): Promise<ImageRef[]> {
    if (item.resolvedImages !== undefined) return Promise.resolve(item.resolvedImages);
    if (item.imageIds.length === 0) {
      item.resolvedImages = [];
      return Promise.resolve(item.resolvedImages);
    }
    const pending = this.queuedImageResolutions.get(item);
    if (pending) return pending;
    const promise = (async () => {
      let images: ImageRef[] = [];
      let failure: string | null = null;
      try {
        images = await attachmentsByIdsAsync(item.imageIds);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      item.resolvedImages = images;
      try {
        if (failure !== null) {
          this.queuedLog(item).error('queue_images_failed', {
            itemId: item.id,
            requested: item.imageIds.length,
            error: failure,
          });
        } else if (images.length === item.imageIds.length) {
          this.queuedLog(item).info('queue_images_restored', { itemId: item.id, resolved: images.length });
        } else {
          this.queuedLog(item).warn('queue_images_incomplete', {
            itemId: item.id,
            requested: item.imageIds.length,
            resolved: images.length,
          });
        }
      } catch {
        /* Logging is diagnostic only and must not block queue release. */
      }
      return images;
    })().finally(() => {
      this.queuedImageResolutions.delete(item);
    });
    this.queuedImageResolutions.set(item, promise);
    return promise;
  }

  /** Serialize the queue map to `queue.json` (used by the debounce timer and by shutdown). */
  private persistQueues(): void {
    const queues: StoredQueue[] = [];
    for (const entry of this.queues.values()) {
      if (entry.items.length === 0) continue;
      queues.push({
        sessionId: entry.sessionId,
        ...(entry.sessionId ? {} : entry.runId ? { runId: entry.runId } : {}),
        // The connection-owned reservation and origin do not survive a restart.
        items: entry.items.map(({ newRunId: _newRunId, origin: _origin, ...item }) => item),
        paused: entry.paused,
      });
    }
    try {
      writeJsonAtomic(queueFilePath(), { queues } satisfies QueueFile);
    } catch (error) {
      this.baseLog.warn('queue_persist_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private scheduleQueueSave(): void {
    if (this.queueSaveTimer) clearTimeout(this.queueSaveTimer);
    this.queueSaveTimer = setTimeout(() => {
      this.queueSaveTimer = null;
      this.persistQueues();
    }, 150);
    this.queueSaveTimer.unref?.();
  }

  private ensureQueue(sessionId: string | null, runId?: string | null): QueueEntry | null {
    const key = this.queueKey(sessionId, runId);
    if (!key) return null;
    let entry = this.queues.get(key);
    if (!entry) {
      entry = {
        sessionId: sessionId ?? null,
        ...(sessionId ? {} : runId ? { runId } : {}),
        items: [],
        paused: false,
      };
      this.queues.set(key, entry);
    }
    return entry;
  }

  queueState(sessionId: string | null, runId?: string | null): QueueState | null {
    const key = this.queueKey(sessionId, runId);
    if (!key) return null;
    const entry = this.queues.get(key);
    if (!entry) return null;
    return this.publicQueueState(entry, sessionId, runId);
  }

  private publicQueueState(entry: QueueEntry, sessionId: string | null, runId?: string | null): QueueState {
    return {
      sessionId,
      ...(sessionId ? {} : runId ? { runId } : {}),
      items: entry.items.map(
        ({
          deviceId: _deviceId,
          prompt: _prompt,
          parts: _parts,
          backend: _backend,
          newRunId: _newRunId,
          origin: _origin,
          resolvedImages: _resolvedImages,
          ...item
        }) => item,
      ),
      paused: entry.paused,
    };
  }

  allQueues(): QueueState[] {
    return [...this.queues.values()].map((entry) => this.publicQueueState(entry, entry.sessionId, entry.runId));
  }

  private broadcastQueue(entry: QueueEntry): void {
    this.callbacks.broadcast({
      type: 'queue_state',
      state: this.publicQueueState(entry, entry.sessionId, entry.runId),
    });
    if (entry.items.length === 0) {
      const key = this.queueKey(entry.sessionId, entry.runId);
      if (key) this.queues.delete(key);
    }
    this.scheduleQueueSave();
  }

  private activeEntry(sessionId: string | null, runId?: string | null): RunEntry | null {
    let activeId: string | undefined;
    if (sessionId) activeId = this.runBySession.get(sessionId);
    if (!activeId && runId) {
      const candidate = this.runs.get(runId);
      // The client-supplied run id is only a fallback for the same session
      // (or the same draft); it must never steer a run owned by another one.
      if (candidate && !candidate.endedAt && candidate.sessionId === sessionId) activeId = runId;
    }
    if (!activeId) return null;
    const entry = this.runs.get(activeId);
    return entry && !entry.endedAt ? entry : null;
  }

  /**
   * True while an edit run has ended but its new branch is not confirmed on
   * disk. The session is held until the gate is released.
   */
  private hasPendingEditGate(sessionId: string | null): boolean {
    if (!sessionId) return false;
    const gate = this.editGates.get(sessionId);
    return Boolean(gate && gate.phase !== 'done');
  }

  /**
   * Move a draft run's queue (keyed by runId) and, when the session id itself
   * changed, any queue already keyed by the previous id onto the new session.
   */
  private migrateQueue(fromRunId: string, sessionId: string, fromSessionId?: string | null): void {
    const toKey = this.queueKey(sessionId);
    if (!toKey) return;
    const sourceKeys = [this.queueKey(null, fromRunId)];
    if (fromSessionId && fromSessionId !== sessionId) {
      sourceKeys.push(this.queueKey(fromSessionId));
    }
    const sources = sourceKeys
      .filter((key): key is string => !!key && key !== toKey)
      .map((key) => this.queues.get(key))
      .filter((entry): entry is QueueEntry => !!entry);
    if (sources.length === 0) return;
    const target = this.queues.get(toKey) ?? {
      sessionId,
      items: [] as QueuedPromptMessage[],
      paused: sources[0]?.paused ?? false,
    };
    target.items = [
      ...sources.flatMap((source) => source.items.map((item) => ({ ...item, sessionId }))),
      ...target.items,
    ];
    this.queues.set(toKey, target);
    for (const key of sourceKeys) {
      if (key && key !== toKey) this.queues.delete(key);
    }
    this.broadcastQueue(target);
  }

  /**
   * Point the run at the id the CLI actually used. `conversation_reset` and
   * `/clear` can change it mid-run, so the old mapping must go with it rather
   * than linger as a session that is forever "running".
   */
  private adoptSession(entry: RunEntry, sessionId: string): void {
    const previous = entry.sessionId;
    const fresh = entry.freshSession === true;
    entry.freshSession = false;
    const idChanged = previous !== sessionId;
    if (idChanged && previous) {
      if (this.runBySession.get(previous) === entry.runId) {
        this.runBySession.delete(previous);
      }
      this.migrateQueue(entry.runId, sessionId, previous);
    } else {
      this.migrateQueue(entry.runId, sessionId);
    }
    entry.sessionId = sessionId;
    entry.handle.sessionId = sessionId;
    if (entry.pendingGoalDraft && this.usesTranscriptGoal(entry.backend)) {
      const command = entry.pendingGoalDraft;
      entry.pendingGoalDraft = undefined;
      this.beginPendingGoal(
        sessionId,
        {
          sessionId,
          backend: entry.backend,
          command,
          baselineRevision: 0,
          generation: null,
        },
        entry.runId,
      );
    }
    this.liveRuns.get(entry.runId)?.adoptSession(sessionId);
    // The old id is no longer owned by this run. Dropping only its origin
    // fields keeps the sidebar from holding a ghost row when `/clear` left a
    // control-only (or empty) transcript behind; its transcript, if
    // substantive, lists it on its own and other Hermit state stays put.
    if (idChanged && previous) this.callbacks.onSessionReleased?.(previous);
    if (idChanged || fresh) {
      // A draft just got its real id: fix the backend before any transcript
      // row can land, so the read model never has to guess from the id.
      this.callbacks.onSessionBackend?.(sessionId, entry.backend);
      // Only creation, not `/clear` or `conversation_reset` moving an existing
      // session: a draft had no id before this point.
      if (!previous && idChanged) {
        this.callbacks.onSessionCreated?.(sessionId, {
          backend: entry.backend,
          model: entry.model ?? null,
          effort: entry.preferredEffort ?? null,
          fastMode: entry.preferredFastMode ?? null,
          ultracode: entry.preferredUltracode ?? null,
        });
      }
      // Whoever got this id (a draft, or `/clear` moving to a fresh one) owns
      // it before its transcript can be read; record what the list and resume
      // paths need. A cleared conversation starts without a title seed: the
      // prompt that triggered it was the control command, not a first message.
      // A fresh conversation reusing a stale record's id gets the new prompt's
      // title instead, replacing the abandoned one.
      const carriesSeed = !previous || fresh;
      this.callbacks.onSessionAdopted?.(sessionId, {
        backend: entry.backend,
        cwd: entry.cwd,
        titleSeed: carriesSeed ? this.titleSeedFor(entry.backend, entry.seedText ?? '') : '',
        startedAt: entry.startedAt,
        runId: entry.runId,
        ...(fresh ? { replaceTitle: true } : {}),
      });
    }
    // A draft learns its id here, and `/clear` moves it: persist the prompt
    // binding before the turn can end, so a resume never falls back to none.
    if ((idChanged || fresh) && entry.promptBinding) {
      try {
        this.writeback.savePromptBinding(sessionId, entry.promptBinding, {
          runId: entry.runId,
          turn: entry.turnUuid,
        });
      } catch (error) {
        const code = error instanceof PromptStoreError ? error.code : 'system_prompt_binding_write_failed';
        this.callbacks.broadcast({
          type: 'error',
          message: error instanceof Error ? error.message : '系统提示词绑定写入失败',
          code,
          runId: entry.runId,
          sessionId,
        });
        try {
          entry.handle.abort();
        } catch {
          /* ignore */
        }
      }
    }
    // A draft run learns its session id here; its launch mode and plan base
    // become the session's stored authority from now on.
    if (entry.permissionMode) {
      this.sessionModes.set(sessionId, entry.permissionMode);
      this.persistMode(
        sessionId,
        entry.permissionMode,
        entry.planBaseMode ?? null,
        entry.bypassAvailable === true,
      ).catch((error) => {
        this.callbacks.broadcast({
          type: 'error',
          message: error instanceof Error ? error.message : '保存会话权限模式失败',
          code: 'permission_mode_persist_failed',
          sessionId,
          runId: entry.runId,
        });
      });
      this.callbacks.broadcast({
        type: 'session_mode',
        sessionId,
        permissionMode: entry.permissionMode,
        planBaseMode: entry.planBaseMode ?? null,
      });
    }
    if (entry.preferredEffort !== undefined) {
      this.sessionEfforts.set(sessionId, entry.preferredEffort);
      this.callbacks.onEffortChanged?.(sessionId, {
        preferredEffort: entry.preferredEffort,
        ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
      });
    }
    if (entry.preferredFastMode !== undefined) {
      this.sessionFastModes.set(sessionId, entry.preferredFastMode);
    }
    if (entry.preferredUltracode !== undefined) {
      this.sessionUltracodes.set(sessionId, entry.preferredUltracode);
    }
    if (entry.preferredFastMode !== undefined || entry.preferredUltracode !== undefined) {
      this.callbacks.onOptionsChanged?.(sessionId, {
        ...(entry.preferredFastMode !== undefined ? { preferredFastMode: entry.preferredFastMode } : {}),
        ...(entry.preferredUltracode !== undefined ? { preferredUltracode: entry.preferredUltracode } : {}),
      });
    }
    this.runBySession.set(sessionId, entry.runId);
    markRunStarted(entry.runId, sessionId, entry.cwd);
    this.scheduleSessionRefresh(entry, sessionId);
  }

  private scheduleSessionRefresh(entry: RunEntry, sessionId: string): void {
    this.clearSessionRefresh(entry);
    entry.sessionRefreshTimers = [200, 800, 2000].map((delay) => {
      const timer = setTimeout(() => {
        if (this.runBySession.get(sessionId) !== entry.runId) return;
        this.callbacks.onSessionChanged([sessionId]);
      }, delay);
      timer.unref?.();
      return timer;
    });
  }

  private clearSessionRefresh(entry: RunEntry): void {
    for (const timer of entry.sessionRefreshTimers ?? []) clearTimeout(timer);
    entry.sessionRefreshTimers = undefined;
  }

  private forgetRunSessions(runId: string): void {
    for (const [sessionId, mapped] of this.runBySession) {
      if (mapped === runId) this.runBySession.delete(sessionId);
    }
  }

  /** Keep an ended run reachable by session while its background work lives. */
  private retainTaskOwner(entry: RunEntry): void {
    if (!entry.sessionId || this.liveTaskCount(entry) === 0) return;
    this.taskOwners.set(entry.sessionId, entry.runId);
  }

  private forgetTaskOwner(runId: string): void {
    for (const [sessionId, mapped] of this.taskOwners) {
      if (mapped === runId) this.taskOwners.delete(sessionId);
    }
  }

  /** The run whose task source owns a session's background work. */
  private taskEntry(sessionId: string): RunEntry | undefined {
    const runId = this.runBySession.get(sessionId) ?? this.taskOwners.get(sessionId);
    return runId ? this.runs.get(runId) : undefined;
  }

  private startQueued(input: {
    /** Preallocated when the caller already owns the run before it starts. */
    runId?: string;
    sessionId: string | null;
    /** Draft only: the runtime the queued turn was headed for. */
    backend?: AgentBackend;
    cwd: string;
    text: string;
    /** Parsed tokens from the queued submission. */
    parts?: InputPart[];
    images: ImageRef[];
    permissionMode: PermissionMode;
    planBaseMode?: PermissionMode | null;
    model?: string;
    effort?: string | null;
    fastMode?: boolean | null;
    ultracode?: boolean | null;
    sessionPreferredEffort?: string | null;
    sessionPreferredFastMode?: boolean | null;
    sessionPreferredUltracode?: boolean | null;
    /** Reuse the queue item's id as the turn uuid so the transcript agrees. */
    turnUuid?: string;
    deviceId?: string | null;
    /** Prompt fixed when the item was queued; never re-resolved on release. */
    promptBinding?: SessionPromptBinding;
    /** The connection that asked for this run; diagnostics only. */
    origin?: ConnectionOrigin;
  }): { ok: true; runId: string } | { ok: false; error: string; code?: ServerErrorCode } {
    const images = [...input.images];
    const runId = input.runId ?? randomUUID();
    const result = this.start({
      runId,
      sessionId: input.sessionId,
      ...(input.backend ? { backend: input.backend } : {}),
      cwd: input.cwd,
      text: input.text,
      ...(input.parts && input.parts.length > 0 ? { parts: input.parts } : {}),
      permissionMode: input.permissionMode,
      ...(input.planBaseMode !== undefined ? { planBaseMode: input.planBaseMode } : {}),
      images,
      ...(input.turnUuid ? { turnUuid: input.turnUuid } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
      ...(input.ultracode !== undefined ? { ultracode: input.ultracode } : {}),
      ...(input.sessionPreferredEffort !== undefined ? { sessionPreferredEffort: input.sessionPreferredEffort } : {}),
      ...(input.sessionPreferredFastMode !== undefined
        ? { sessionPreferredFastMode: input.sessionPreferredFastMode }
        : {}),
      ...(input.sessionPreferredUltracode !== undefined
        ? { sessionPreferredUltracode: input.sessionPreferredUltracode }
        : {}),
      ...(input.promptBinding ? { promptBinding: input.promptBinding } : {}),
      deviceId: input.deviceId ?? null,
      ...(input.origin ? { origin: input.origin } : {}),
    });
    if (!result.ok) return result;
    return { ok: true, runId };
  }

  /**
   * Deliver a message while a turn is running. `now` is the CLI's Ctrl+Enter:
   * the in-flight request is cut and the message opens the next turn at once,
   * inside the same process. `queue` waits for the running turn to finish.
   *
   * Sending now used to mean `interrupt()` plus an `abort()` fallback, which
   * killed the run and restarted it from the queue: the session lost its
   * provider state and the cut turn could hang for three seconds. The SDK's
   * input stream carries the same message with `priority: 'now'`, which is the
   * mechanism the CLI itself uses, so the turn ends where the CLI ends it.
   */
  async interject(
    input: InterjectInput,
  ): Promise<{ ok: true; itemId?: string; runId?: string } | { ok: false; error: string; code?: ServerErrorCode }> {
    const active = this.activeEntry(input.sessionId, input.runId);
    // A draft run learns its session id while running; queue items follow it.
    const sessionId = input.sessionId ?? active?.sessionId ?? null;
    const itemId = typeof input.clientId === 'string' && input.clientId ? input.clientId : randomUUID();
    // The back end the text is headed for decides whether a local command is
    // real; catching it here keeps `/compact` or `/goal` out of an interject
    // or the queue instead of sending them to a model that cannot run them.
    // A draft's first turn can end before it adopts a session id, so a message
    // queued behind it must remember the runtime that turn actually used.
    const backend =
      active?.backend ??
      (input.runId ? this.runs.get(input.runId)?.backend : undefined) ??
      (sessionId ? this.backendFor(sessionId) : 'claude-code');
    const lowered = this.lowerFor(input.text, input.parts, backend, input.cwd, sessionId);
    if (lowered.unsupported) {
      return { ok: false, error: lowered.unsupported.message, code: lowered.unsupported.code as ServerErrorCode };
    }
    const goalRefusal = this.goalInputRefusal(backend, input.text, input.images.length > 0);
    if (goalRefusal) return { ok: false, ...goalRefusal };
    if (!effortAllowedForBackend(backend, input.effort)) {
      return { ok: false, error: '未知的推理等级', code: 'effort_level_unknown' };
    }
    let inheritedPrompt = active?.promptBinding;
    if (!inheritedPrompt && input.runId) {
      inheritedPrompt = this.runs.get(input.runId)?.promptBinding;
    }
    let promptError: { ok: false; error: string; code: ServerErrorCode } | null = null;
    if (!active && !inheritedPrompt) {
      try {
        inheritedPrompt = this.prompts.bindingForRun({
          sessionId,
          draftSystemPromptId: input.systemPromptId,
          backend,
        }).binding;
      } catch (error) {
        promptError = {
          ok: false,
          error: error instanceof Error ? error.message : '提示词解析失败',
          code: error instanceof PromptStoreError ? error.code : 'system_prompt_unknown',
        };
      }
    }

    if (promptError) return promptError;

    // A native goal keeps one run alive across the runtime's own turns, so a
    // queued message would wait for a `turn_end` that only comes when the goal
    // stops. Send it into the running turn instead; the driver starts a turn
    // itself when the goal is between automatic turns. A paused goal is not a
    // loop: its run is an ordinary one and keeps the queue's semantics.
    const nativeGoalLoop = active ? this.nativeGoalLoopActive(active) : false;
    const goalLoopSteer = active ? this.goalLoopSteer(active) : false;
    const mode = nativeGoalLoop || goalLoopSteer ? ('now' as const) : input.mode;

    if (mode === 'now') {
      if (active) {
        const goalDispatch = this.prepareGoalDispatch(active.sessionId, active.backend, input.text);
        if (input.effort !== undefined) {
          active.preferredEffort = input.effort;
          void active.handle.setEffort?.(input.effort).catch((error) => {
            console.warn('[effort] 运行中切换失败', error);
          });
        }
        if (input.fastMode !== undefined) {
          active.preferredFastMode = input.fastMode;
          void active.handle.setFastMode?.(input.fastMode).catch((error) => {
            console.warn('[options] 运行中切换快速模式失败', error);
          });
        }
        if (input.ultracode !== undefined) {
          active.preferredUltracode = input.ultracode;
          void active.handle.setUltracode?.(input.ultracode).catch((error) => {
            console.warn('[options] 运行中切换 Ultracode 失败', error);
          });
        }
        const wasPaused = active.paused;
        // Await delivery before showing the bubble: a refused steer falls
        // through to the queue instead of leaving a message the runtime never
        // received.
        let turnId: string | null = null;
        try {
          turnId = await active.handle.steer({
            text: lowered.text,
            images: input.images,
            uuid: itemId,
            ...(lowered.parts.length > 0 ? { parts: lowered.parts } : {}),
          });
        } catch (error) {
          // A coded refusal is a final answer (the runtime cannot take this
          // message now), not a delivery failure to hide behind the queue.
          if (error instanceof CodedError) return { ok: false, error: error.message, code: error.code };
          this.runLog(active).warn('steer_failed', { error });
        }
        if (turnId) {
          const now = Date.now();
          this.runLog(active).info('turn_start', { source: 'steer' });
          if (goalDispatch) this.commitGoalDispatch(goalDispatch, active);
          // Whether this opens a turn of its own is the runtime's call: a
          // paused run starts one, and so does a steer that cuts the running
          // request (Claude's `now`); a runtime that folds the message into
          // the current turn keeps its turn id and open activity segment.
          this.adoptSteerTurn(active, turnId, wasPaused, now);
          // The transcript row for this message carries the uuid we minted, so
          // the live bubble and the row it becomes are the same item. The clock
          // is read after the adopt so a new turn starts at zero while a
          // folded steer still carries its open segment. A native goal
          // condition has no row but is still the prompt the user sent, so it
          // keeps its bubble; only goal controls are not echoed.
          if (!this.isNativeGoalControlCommand(active.backend, input.text)) {
            this.emit(active, {
              type: 'user_item',
              runId: active.runId,
              turnStartedAt: active.clock.turnStartedAt,
              turnActiveMs: activeMsAt(active.clock, now),
              item: {
                kind: 'user',
                id: itemId,
                turnId: active.turnUuid,
                text: input.text,
                timestamp: new Date().toISOString(),
                ...(input.images.length > 0 ? { images: input.images } : {}),
                ...(this.isLiveOnlyPrompt(active.backend, input.text) ? { local: true as const } : {}),
              },
            });
          }
          if (wasPaused) this.setStage(active, 'running');
          return { ok: true, itemId, runId: active.runId };
        }
        // The stream is already closed and the run is settling: queue it and
        // let the pending dispatch start it once the run has ended.
      } else {
        if (sessionId && this.hasPendingEditGate(sessionId)) {
          return { ok: false, error: '正在确认编辑结果，请稍候', code: 'edit_confirming' };
        }
        const started = this.startQueued({
          ...(input.newRunId ? { runId: input.newRunId } : {}),
          sessionId,
          backend,
          cwd: input.cwd,
          text: input.text,
          ...(input.parts && input.parts.length > 0 ? { parts: input.parts } : {}),
          images: input.images,
          permissionMode: input.permissionMode,
          ...(input.planBaseMode !== undefined ? { planBaseMode: input.planBaseMode } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
          ...(input.ultracode !== undefined ? { ultracode: input.ultracode } : {}),
          turnUuid: itemId,
          ...(inheritedPrompt ? { promptBinding: inheritedPrompt } : {}),
          deviceId: input.deviceId ?? null,
          ...(input.origin ? { origin: input.origin } : {}),
        });
        return started.ok ? { ok: true, runId: started.runId } : started;
      }
    }

    const queue = this.ensureQueue(sessionId, input.runId ?? active?.runId);
    if (!queue) return { ok: false, error: '找不到会话队列', code: 'queue_missing' };
    const item: QueuedPromptMessage = {
      id: itemId,
      sessionId,
      ...(sessionId ? {} : input.runId ? { runId: input.runId } : {}),
      cwd: input.cwd,
      text: input.text,
      ...(input.parts && input.parts.length > 0 ? { parts: input.parts } : {}),
      backend,
      imageIds: input.images.map((image) => image.id),
      resolvedImages: input.images,
      permissionMode: input.permissionMode,
      ...(input.planBaseMode !== undefined ? { planBaseMode: input.planBaseMode } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
      ...(input.ultracode !== undefined ? { ultracode: input.ultracode } : {}),
      ...(inheritedPrompt ? { prompt: inheritedPrompt } : {}),
      ...(input.newRunId ? { newRunId: input.newRunId } : {}),
      createdAt: new Date().toISOString(),
      deviceId: input.deviceId ?? null,
      ...(input.origin ? { origin: input.origin } : {}),
    };
    queue.items.push(item);
    this.broadcastQueue(queue);
    const startedRunId = this.dispatchNext(sessionId, input.runId ?? active?.runId);
    return { ok: true, itemId: item.id, ...(startedRunId ? { runId: startedRunId } : {}) };
  }

  /**
   * A side question finishes and the local writer is gone; let any queue the
   * user had already un-paused run if no control or local writer holds it.
   * Control disappearing never auto-resumes a paused queue.
   */
  flushLocalQueuesAfterSideQuestion(sessionId: string): void {
    const key = `s:${sessionId}`;
    const queue = this.queues.get(key);
    if (!queue || queue.items.length === 0 || queue.paused) return;
    if (this.hasPendingEditGate(sessionId) || this.callbacks.isSessionBusy?.(sessionId)) return;
    this.dispatchNext(sessionId);
  }

  /**
   * Writeback backpressure cleared: retry every unpaused queue that still has
   * pending work. Deferred to a microtask so the outbox update that cleared
   * backpressure finishes first.
   */
  private scheduleDispatchResume(): void {
    if (this.shutdownDone || this.resumeDispatchScheduled) return;
    this.resumeDispatchScheduled = true;
    queueMicrotask(() => {
      this.resumeDispatchScheduled = false;
      if (this.shutdownDone) return;
      this.resumeDispatch();
    });
  }

  private resumeDispatch(): void {
    if (this.writeback.isDispatchPaused()) return;
    for (const queue of [...this.queues.values()]) {
      if (queue.items.length === 0 || queue.paused) continue;
      this.dispatchNext(queue.sessionId, queue.runId ?? null);
    }
  }

  private availability(cwd: string, backend?: AgentBackend): PermissionModeAvailability {
    try {
      return this.callbacks.readModeAvailability?.(cwd, backend) ?? { autoDisabled: false, bypassDisabled: false };
    } catch {
      return { autoDisabled: false, bypassDisabled: false };
    }
  }

  private cwdFor(sessionId: string): string {
    return this.sessionCwd(sessionId) ?? this.callbacks.readSessionCwd?.(sessionId) ?? '';
  }

  /** The backend a session runs on, for callbacks whose answer depends on it. */
  private backendFor(sessionId: string): AgentBackend {
    return this.sessionBackend(sessionId) ?? this.callbacks.resolveBackend?.(sessionId) ?? 'claude-code';
  }

  /** Whether a transcript-readable harness owns this goal (slash runtimes). */
  private usesTranscriptGoal(backend: AgentBackend): boolean {
    return harnessForBackend(backend)?.goalControl !== 'native';
  }

  /**
   * Whether this run is the owner of a live native goal loop right now.
   * Native only: slash goal loops use `goalLoopSteer` and never adopt native
   * turn/clock semantics.
   */
  private nativeGoalLoopActive(entry: RunEntry): boolean {
    if (!entry.sessionId) return false;
    const goal = this.sessionGoals.get(entry.sessionId);
    return (
      goal?.active === true &&
      goal.paused !== true &&
      goal.blocked !== true &&
      harnessForBackend(entry.backend)?.goalControl === 'native'
    );
  }

  /** Whether a native goal automatic turn id has already been seen by this run. */
  private turnIdSeen(entry: RunEntry, turnId: string): boolean {
    if (!entry.seenTurnIds) {
      entry.seenTurnIds = new Set([entry.turnUuid, ...(entry.runtimeTurnId ? [entry.runtimeTurnId] : [])]);
    }
    return entry.seenTurnIds.has(turnId);
  }

  private markTurnSeen(entry: RunEntry, turnId: string): void {
    this.turnIdSeen(entry, turnId);
    entry.seenTurnIds!.add(turnId);
  }

  /** Whether this frame opens a never-seen native goal automatic turn. */
  private nativeAutoTurnAdvance(entry: RunEntry, turnId: string | undefined): boolean {
    if (!turnId) return false;
    if (!this.nativeGoalLoopActive(entry)) return false;
    if (turnId === entry.runtimeTurnId) return false;
    return !this.turnIdSeen(entry, turnId);
  }

  private normalizeEmittedTurn(entry: RunEntry, message: ServerMsg): void {
    if (message.type === 'user_item') {
      message.currentTurnId = entry.turnUuid;
      return;
    }
    if (message.type !== 'assistant_started') return;
    const nativeLoop = this.nativeGoalLoopActive(entry);
    if (this.nativeAutoTurnAdvance(entry, message.turnId)) {
      // A never-seen native automatic goal turn keeps its runtime id as the
      // new UI turn; track adopts it right after this normalization.
      message.currentTurnId = message.turnId!;
      return;
    }
    if (!nativeLoop && entry.handle.steerOpensTurn !== true) {
      // A folding runtime (Codex turn/steer): the runner's runtime turn id is
      // not a UI turn id. Normalize before materialization, spool or replay so
      // items, events and snapshots all name the same Hermit prompt uuid.
      message.turnId = entry.turnUuid;
      message.currentTurnId = entry.turnUuid;
      return;
    }
    if (!message.turnId) message.turnId = entry.turnUuid;
    message.currentTurnId = entry.turnUuid;
  }

  /**
   * A confirmed, active slash goal loop has no reliable `turn_end` between its
   * automatic turns: user input steers into the live process so it does not
   * wait in the queue forever. Ordinary runs and paused/blocked goals keep the
   * caller's mode.
   */
  private goalLoopSteer(entry: RunEntry): boolean {
    if (!entry.sessionId) return false;
    if (!this.usesTranscriptGoal(entry.backend)) return false;
    if (this.goalPending.has(entry.sessionId)) return false;
    const goal = this.sessionGoals.get(entry.sessionId);
    return goal?.active === true && goal.paused !== true && goal.blocked !== true;
  }

  private nextGoalToken(sessionId: string): number {
    const token = (this.goalTokens.get(sessionId) ?? 0) + 1;
    this.goalTokens.set(sessionId, token);
    return token;
  }

  private readTranscriptGoal(sessionId: string): GoalTranscriptSnapshot | undefined {
    return this.callbacks.readGoalTranscript?.(sessionId);
  }

  private currentGoalVersion(sessionId: string): string | null | undefined {
    if (!this.callbacks.currentGoalVersion) return undefined;
    try {
      return this.callbacks.currentGoalVersion(sessionId);
    } catch {
      return null;
    }
  }

  private readAuthoritativeGoal(sessionId: string): AuthoritativeGoalRead | undefined {
    const summary = this.callbacks.readGoalSummary?.(sessionId);
    const current = this.currentGoalVersion(sessionId);
    // A summary is only authoritative when it describes the current file
    // version. A missing version source (older embedders/tests) still trusts
    // the summary; a failed stat (null) must fall through to the transcript.
    if (summary && (current === undefined || (current !== null && summary.version === current))) {
      return { goal: summary.goal, version: summary.version };
    }
    const snapshot = this.readTranscriptGoal(sessionId);
    if (!snapshot) return undefined;
    return {
      goal: snapshot.goal,
      version: snapshot.version || current || undefined,
      snapshot,
    };
  }

  /**
   * Prepare a pending goal command disclosure before the runtime accepts the
   * dispatch. Reading the transcript builds the independent goal cache and
   * gives the authoritative baseline revision; summary-only data is never
   * enough for a baseline.
   */
  private prepareGoalDispatch(
    sessionId: string | null,
    backend: AgentBackend,
    text: string,
  ): PreparedGoalDispatch | null {
    if (!this.usesTranscriptGoal(backend)) return null;
    const command = parseSlashGoalCommand(text);
    if (!command) return null;
    if (!sessionId) {
      return { sessionId: null, backend, command, baselineRevision: 0, generation: null };
    }
    const snapshot = this.readTranscriptGoal(sessionId);
    if (!snapshot) {
      return { sessionId, backend, command, baselineRevision: 0, generation: null };
    }
    return {
      sessionId,
      backend,
      command,
      baselineRevision: snapshot.revision,
      generation: snapshot.generation,
    };
  }

  private beginPendingGoal(sessionId: string, dispatch: PreparedGoalDispatch, ownerRunId: string | null = null): void {
    const token = this.nextGoalToken(sessionId);
    this.goalPending.set(sessionId, {
      token,
      command: dispatch.command,
      baselineRevision: dispatch.baselineRevision,
      generation: dispatch.generation,
      backend: dispatch.backend,
      ownerRunId,
    });
    this.callbacks.broadcast({ type: 'goal_state', sessionId, pending: true, hasGoal: false });
    this.checkPendingGoal(sessionId, token);
  }

  private commitGoalDispatch(dispatch: PreparedGoalDispatch, entry?: RunEntry): void {
    if (!this.usesTranscriptGoal(dispatch.backend)) return;
    const sessionId = dispatch.sessionId ?? entry?.sessionId ?? null;
    if (sessionId) {
      this.beginPendingGoal(sessionId, { ...dispatch, sessionId }, entry?.runId ?? null);
      return;
    }
    if (entry) entry.pendingGoalDraft = dispatch.command;
  }

  private clearPendingGoal(sessionId: string, token?: number): void {
    const pending = this.goalPending.get(sessionId);
    if (!pending) return;
    if (token !== undefined && pending.token !== token) return;
    this.goalPending.delete(sessionId);
    this.nextGoalToken(sessionId);
  }

  /** `goal_state hasGoal:true` must be immediately followed by the same `goal_update`. */
  private broadcastGoalConfirmed(sessionId: string, goal: GoalState | null): void {
    this.callbacks.broadcast({ type: 'goal_state', sessionId, pending: false, hasGoal: true, goal });
    this.callbacks.broadcast({ type: 'goal_update', sessionId, goal });
  }

  private releaseGoalQueue(sessionId: string, goal: GoalState | null): void {
    if (!goal || goal.active !== true || goal.paused === true || goal.blocked === true) return;
    let entry = this.activeEntry(sessionId);
    if (!entry) {
      // A run that just adopted its session id or is still finishing start()
      // may not be in `runBySession` yet; it still owns the session's queue.
      for (const candidate of this.runs.values()) {
        if (!candidate.endedAt && candidate.sessionId === sessionId) {
          entry = candidate;
          break;
        }
      }
    }
    if (!entry) return;
    // A session adopted during startRun's onSession callback can confirm before
    // start() stores the returned handle; flush on the next microtask then.
    if (typeof (entry.handle as { steer?: unknown } | undefined)?.steer !== 'function') {
      const target = entry;
      queueMicrotask(() => {
        const steer = (target.handle as { steer?: unknown } | undefined)?.steer;
        if (this.runs.get(target.runId) === target && typeof steer === 'function' && target.sessionId === sessionId) {
          this.flushGoalQueue(sessionId, target);
        }
      });
      return;
    }
    this.flushGoalQueue(sessionId, entry);
  }

  /**
   * Evaluate a pending slash command against an incremental transcript read.
   * An undefined read keeps pending. A mismatched value only updates the
   * internal cache; only a matching change past the baseline confirms.
   */
  private checkPendingGoal(
    sessionId: string,
    token?: number,
  ): 'none' | 'stale' | 'undefined' | 'pending' | 'confirmed' {
    const pending = this.goalPending.get(sessionId);
    if (!pending) return 'none';
    if (token !== undefined && (pending.token !== token || this.goalTokens.get(sessionId) !== token)) {
      return 'stale';
    }
    const snapshot = this.readTranscriptGoal(sessionId);
    if (!snapshot) return 'undefined';
    const current = this.goalPending.get(sessionId);
    if (
      !current ||
      current.token !== pending.token ||
      (token !== undefined && this.goalTokens.get(sessionId) !== token)
    ) {
      return 'stale';
    }
    if (current.generation === null) {
      current.generation = snapshot.generation;
    } else if (snapshot.generation !== current.generation) {
      // A truncation/replacement/reorder rebuilt the cache: re-anchor at 0.
      current.generation = snapshot.generation;
      current.baselineRevision = 0;
    }
    const merged = mergeGoalState(this.sessionGoals.get(sessionId), snapshot.goal, false);
    this.sessionGoals.set(sessionId, merged);
    if (goalMatchesPendingCommand(current.command, snapshot.goal) && snapshot.revision > current.baselineRevision) {
      const confirmed = mergeGoalState(this.sessionGoals.get(sessionId), snapshot.goal, false);
      this.sessionGoals.set(sessionId, confirmed);
      this.clearPendingGoal(sessionId, current.token);
      this.broadcastGoalConfirmed(sessionId, confirmed);
      this.releaseGoalQueue(sessionId, confirmed);
      return 'confirmed';
    }
    return 'pending';
  }

  /**
   * Final convergence exception: the last authoritative read of a run (or a
   * legacy pending found at start) clears pending with whatever the actual
   * value is, matching the command or not. Undefined leaves pending.
   */
  private finalizePendingGoal(sessionId: string, ownerRunId?: string): boolean {
    const pending = this.goalPending.get(sessionId);
    if (!pending) return false;
    if (ownerRunId !== undefined && pending.ownerRunId !== ownerRunId) return false;
    const token = pending.token;
    const authority = this.readAuthoritativeGoal(sessionId);
    if (!authority) return false;
    const current = this.goalPending.get(sessionId);
    if (!current || current.token !== token) return false;
    const displayed = mergeGoalState(this.sessionGoals.get(sessionId), authority.goal, false);
    this.sessionGoals.set(sessionId, displayed);
    this.clearPendingGoal(sessionId, current.token);
    this.broadcastGoalConfirmed(sessionId, displayed);
    this.releaseGoalQueue(sessionId, displayed);
    return true;
  }

  /** Start always calibrates a transcript-readable session's goal cache. */
  private calibrateGoalOnStart(sessionId: string, backend: AgentBackend): void {
    if (!this.usesTranscriptGoal(backend)) return;
    const pending = this.goalPending.get(sessionId);
    if (pending) {
      // A legacy pending (its owner run is gone or ended) converges on this
      // start read; a pending owned by a still-live run belongs to that run.
      const owner = pending.ownerRunId ? this.runs.get(pending.ownerRunId) : undefined;
      if (!owner || owner.endedAt) this.finalizePendingGoal(sessionId);
      return;
    }
    const authority = this.readAuthoritativeGoal(sessionId);
    if (!authority) return;
    const had = this.sessionGoals.has(sessionId);
    const current = had ? (this.sessionGoals.get(sessionId) ?? null) : undefined;
    const merged = mergeGoalState(current, authority.goal, false);
    this.sessionGoals.set(sessionId, merged);
    // First discovery of an authoritative goal is a real transition from the
    // "no goal" state and must be announced as the paired confirmation frames;
    // a truly empty transcript (null vs null) stays silent.
    if (sameGoalLifecycle(had ? (current ?? null) : null, merged)) return;
    this.broadcastGoalConfirmed(sessionId, merged);
  }

  /**
   * Watcher-driven goal refresh: pending sessions evaluate their command;
   * sessions with a known/active goal read incrementally and broadcast real
   * external changes; sessions with no goal and no pending read nothing.
   */
  refreshGoalsFromWatcher(ids: string[]): void {
    for (const sessionId of new Set(ids)) {
      const backend = this.sessionBackend(sessionId) ?? this.callbacks.resolveBackend?.(sessionId) ?? 'claude-code';
      if (!this.usesTranscriptGoal(backend)) continue;
      if (this.goalPending.has(sessionId)) {
        this.checkPendingGoal(sessionId);
        continue;
      }
      const cached = this.sessionGoals.get(sessionId);
      if (cached === undefined || cached === null) continue;
      const snapshot = this.readTranscriptGoal(sessionId);
      if (!snapshot) continue;
      if (this.goalPending.has(sessionId)) continue;
      const current = this.sessionGoals.get(sessionId) ?? null;
      const merged = mergeGoalState(current, snapshot.goal, false);
      this.sessionGoals.set(sessionId, merged);
      if (sameGoalLifecycle(current, merged)) continue;
      this.broadcastGoalConfirmed(sessionId, merged);
      this.releaseGoalQueue(sessionId, merged);
    }
  }

  /** Sessions whose slash goal command is waiting for its transcript row. */
  pendingGoalSessionIds(): string[] {
    return [...this.goalPending.keys()];
  }

  /**
   * Frames a connection needs when starting to view a session. Native
   * harnesses use live events and `thread/goal/get`, so nothing is sent from a
   * cached session goal there. Transcript-readable sessions verify against the
   * latest summary/file version before claiming a goal.
   */
  viewingGoalFrames(sessionId: string): ServerMsg[] {
    const backend = this.sessionBackend(sessionId) ?? this.callbacks.resolveBackend?.(sessionId) ?? 'claude-code';
    if (!this.usesTranscriptGoal(backend)) return [];
    if (this.goalPending.has(sessionId)) {
      const result = this.checkPendingGoal(sessionId);
      if (result === 'confirmed') return [];
      if (this.goalPending.has(sessionId)) {
        return [{ type: 'goal_state', sessionId, pending: true, hasGoal: false }];
      }
      return [{ type: 'goal_state', sessionId, pending: false, hasGoal: false }];
    }
    const summary = this.callbacks.readGoalSummary?.(sessionId);
    const current = this.currentGoalVersion(sessionId);
    let authoritative: GoalState | null | undefined;
    if (summary && (current === undefined || (current !== null && summary.version === current))) {
      authoritative = summary.goal;
    } else {
      const snapshot = this.readTranscriptGoal(sessionId);
      if (snapshot) authoritative = snapshot.goal;
    }
    if (authoritative === undefined) {
      return [{ type: 'goal_state', sessionId, pending: false, hasGoal: false }];
    }
    const had = this.sessionGoals.has(sessionId);
    const currentValue = had ? (this.sessionGoals.get(sessionId) ?? null) : null;
    const merged = mergeGoalState(had ? currentValue : undefined, authoritative, false);
    this.sessionGoals.set(sessionId, merged);
    return [
      { type: 'goal_state', sessionId, pending: false, hasGoal: true, goal: merged },
      { type: 'goal_update', sessionId, goal: merged },
    ];
  }

  /**
   * Deliver queued messages into a live goal loop. Native loops emit no
   * `turn_end` between automatic turns; a confirmed slash loop has the same
   * gap. One drain at a time, shared by both paths; native turn/clock adoption
   * stays gated on `nativeGoalLoopActive` inside the send path.
   */
  private flushGoalQueue(sessionId: string, entry: RunEntry): void {
    if (entry.goalFlush) return;
    entry.goalFlush = true;
    void (async () => {
      try {
        while (
          this.runs.get(entry.runId) === entry &&
          (this.nativeGoalLoopActive(entry) || this.goalLoopSteer(entry))
        ) {
          const key = this.queueKey(sessionId);
          const queue = key ? this.queues.get(key) : null;
          const first = queue?.items[0];
          if (!queue || queue.paused || !first) break;
          const result = await this.queueSendNow(sessionId, entry.runId, first.id);
          if (!result.ok) break;
        }
      } finally {
        entry.goalFlush = false;
      }
    })();
  }

  /**
   * Close the current activity segment and, when Hermit's activity clock owns
   * this runtime, persist the turn's final worked time. Called at every turn
   * boundary before the new turn (or the end) is announced, so a reader
   * refreshed by that notification already sees the stored value.
   */
  private settleAndRecordTurn(entry: RunEntry, now: number, overrideMs?: number): number {
    settleTurnClock(entry.clock, now);
    const hermit = entry.handle.workedTime === 'hermit';
    // Hermit's activity clock is the single measure for a Hermit-clock runtime:
    // the live clock and the finished line must agree, so a runner-provided
    // native duration never replaces it. Native-clock runtimes keep their own
    // duration and write no Hermit record.
    const workedMs = hermit ? entry.clock.activeMs : (overrideMs ?? entry.clock.activeMs);
    if (entry.sessionId && entry.turnUuid && hermit) {
      this.writeback.recordTurnDuration(entry.sessionId, entry.turnUuid, workedMs);
    }
    return workedMs;
  }

  /**
   * Move the run's UI turn to the turn a steer landed in. A native goal loop
   * starts turns by itself; each one is a separate turn in the transcript, so
   * the live view adopts its runtime id (and restarts the clock) instead of
   * folding every automatic turn into the prompt that set the goal. A steer
   * into the turn already on screen keeps that turn.
   */
  private adoptSteerTurn(entry: RunEntry, turnId: string, wasPaused: boolean, now: number): void {
    // A paused run starts a new turn, and so does a runtime whose steer cuts
    // the running request into its own turn (Claude Code's `now` prompt: the
    // CLI changes `promptId` and gives the new turn no duration). Keeping the
    // old turn id here would make the live clock span both turns while the
    // transcript splits them.
    if (wasPaused || entry.handle.steerOpensTurn === true) {
      this.settleAndRecordTurn(entry, now);
      entry.turnUuid = turnId;
      this.markTurnSeen(entry, turnId);
      beginTurnClock(entry.clock, now);
      return;
    }
    if (this.nativeGoalLoopActive(entry) && turnId !== entry.runtimeTurnId) {
      this.settleAndRecordTurn(entry, now);
      entry.runtimeTurnId = turnId;
      entry.turnUuid = turnId;
      this.markTurnSeen(entry, turnId);
      beginTurnClock(entry.clock, now);
      return;
    }
    resumeTurnClock(entry.clock, now);
  }

  /**
   * A native goal control command (`resume`, `clear`) moves the runtime's goal
   * but carries no message of its own: it has no transcript row and nothing
   * was said to the model. Echoing it live would leave a bubble that vanishes
   * on reload. A condition is different: it is the prompt that started the
   * goal and reads like one, so the run echoes it.
   */
  private isNativeGoalControlCommand(backend: AgentBackend, text: string): boolean {
    return (
      harnessForBackend(backend)?.goalControl === 'native' &&
      localCommandName(text) === 'goal' &&
      // A condition may itself start with `clear` or `resume`; only the exact
      // control words are commands (the driver parses the same shape).
      /^\/goal\s+(?:resume|clear|continue)\s*$/i.test(text.trim())
    );
  }

  /**
   * A native goal condition is the prompt that starts the goal, so the run
   * echoes it live; the runtime consumes it as a control (`thread/goal/set`)
   * and writes no transcript row. A native `/compact` likewise goes through
   * the runtime's compaction RPC instead of the model. Such live-only echoes
   * carry `local: true`: they stay in the live view but never count as an
   * unpersisted item in the export live gap.
   */
  private isLiveOnlyPrompt(backend: AgentBackend, text: string): boolean {
    if (harnessForBackend(backend)?.goalControl !== 'native') return false;
    if (isCompactCommand(text)) return true;
    const command = localCommandName(text);
    if (command !== 'goal' || this.isNativeGoalControlCommand(backend, text)) return false;
    const body = /^\s*\/goal(?:\s+([\s\S]*))?$/i.exec(text)?.[1]?.trim() ?? '';
    return body.length > 0;
  }

  /**
   * What the sidebar should call the session until its transcript supplies a
   * title. A native goal's condition is the user's first message; the `/goal`
   * command syntax is not, and control words carry no title at all.
   */
  private titleSeedFor(backend: AgentBackend, text: string): string {
    if (harnessForBackend(backend)?.goalControl !== 'native' || localCommandName(text) !== 'goal') return text;
    const body = /^\s*\/goal(?:\s+([\s\S]*))?$/i.exec(text)?.[1]?.trim() ?? '';
    return /^(?:resume|clear|continue)$/i.test(body) ? '' : body;
  }

  /**
   * The turn-level entries that depend on a runtime capability. A client can
   * hide these buttons, but the server must not deliver work the bound runtime
   * cannot do: an edit would lose the cut point, `/compact` and `/goal` would
   * reach the model as plain text. Rejecting here covers direct sends, queue
   * releases and an interject that opens a new turn.
   */
  private unsupportedRunInput(
    input: StartRunInput,
    backend: AgentBackend,
    launchMode: PermissionMode,
    editFrom: string | undefined,
  ): { error: string; code: ServerErrorCode } | null {
    if (!permissionModesFor(backend).includes(launchMode)) {
      return { error: '这个运行时不支持该权限模式', code: 'permission_mode_unknown' };
    }
    // The wire accepts any well-formed token; the runtime may still have a
    // fixed vocabulary (Claude Code's five). Codex takes the model catalog's.
    if (!effortAllowedForBackend(backend, input.effort)) {
      return { error: '未知的推理等级', code: 'effort_level_unknown' };
    }
    if ((editFrom || input.resumeSessionAt) && !supportsFeature(backend, 'editResend')) {
      return { error: '这个运行时不支持编辑重发', code: 'edit_resend_unsupported' };
    }
    return this.goalInputRefusal(backend, input.text, input.images.length > 0);
  }

  /**
   * A goal command is a runtime mutation, not a prompt: its condition is text
   * and either runtime would drop the images and session references without
   * telling anyone. Refuse at every entry that can reach the runtime, including
   * interject and the queue's "send now", which steer without going through the
   * send path. An empty `/goal` is refused earlier by lowering on the same
   * dispatch paths (`goal_condition_missing`).
   */
  private goalInputRefusal(
    backend: AgentBackend,
    text: string,
    hasImages: boolean,
  ): { error: string; code: ServerErrorCode } | null {
    const goalCommand =
      supportsFeature(backend, 'goal') && localCommandName(text) === 'goal' && /^\/goal\s+\S/.test(text.trim());
    if (!goalCommand) return null;
    if (hasImages) {
      return {
        error: '目标是完成条件，只接受文字；请先移除图片',
        code: 'goal_attachments_unsupported',
      };
    }
    if (sessionReferenceSegments(text).some((segment) => segment.kind === 'reference')) {
      return {
        error: '目标条件不能引用其他会话，请改为文字描述',
        code: 'goal_session_reference_unsupported',
      };
    }
    return null;
  }

  /**
   * Lower one draft for the runtime that will receive it. Commands and skills
   * come from the same capability projection the panel reads; a draft whose
   * inventory has not been read yet simply has no structured skills and keeps
   * its text, exactly like an old client.
   */
  private lowerFor(
    text: string,
    parts: InputPart[] | undefined,
    backend: AgentBackend,
    cwd: string,
    sessionId?: string | null,
  ): LoweredInput {
    const capabilities = getCapabilities(cwd, backend);
    return this.lower({
      draft: { text, ...(parts && parts.length > 0 ? { parts } : {}) },
      runtime: runtimeInfoFor(backend),
      cwd,
      ...(sessionId !== undefined ? { sessionId } : {}),
      commands: capabilities.commands,
      skills: capabilities.skills ?? [],
    });
  }

  /** A mode the runtime can actually run; leaving plan falls back to default. */
  private supportedMode(backend: AgentBackend, mode: PermissionMode): PermissionMode {
    const modes = permissionModesFor(backend);
    if (modes.includes(mode)) return mode;
    return modes.includes('default') ? 'default' : (modes[0] ?? 'default');
  }

  private observedMode(sessionId: string): ObservedSessionMode | null {
    try {
      return this.callbacks.readSessionModeInfo?.(sessionId) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Persist a mode write and report whether it was still the newest one when
   * it landed. A caller that announces the mode only announces a write that
   * won; a skipped write's newer sibling owns the broadcast.
   */
  private async persistMode(
    sessionId: string,
    permissionMode: PermissionMode,
    planBaseMode: PermissionMode | null,
    bypassAvailable: boolean,
  ): Promise<boolean> {
    const write = (this.sessionModeWrites.get(sessionId) ?? 0) + 1;
    this.sessionModeWrites.set(sessionId, write);
    await this.writeback.setSessionMode(
      sessionId,
      { permissionMode, planBaseMode, bypassAvailable },
      () => this.sessionModeWrites.get(sessionId) === write,
    );
    return this.sessionModeWrites.get(sessionId) === write;
  }

  /** One run_status shape for every broadcast point; stage rides along when known. */
  private runStatusMessage(
    entry: RunEntry,
    state: RunEntry['status'] = entry.status,
  ): Extract<ServerMsg, { type: 'run_status' }> {
    return {
      type: 'run_status',
      runId: entry.runId,
      sessionId: entry.sessionId,
      state,
      ...(entry.permissionMode ? { permissionMode: entry.permissionMode } : {}),
      planBaseMode: entry.planBaseMode ?? null,
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.editFrom ? { editFrom: entry.editFrom } : {}),
      ...(entry.editFromAt ? { editFromAt: entry.editFromAt } : {}),
      queuedCount: entry.sessionId ? this.queuedCount(entry.sessionId) : 0,
      ...(entry.stage ? { stage: entry.stage } : {}),
    };
  }

  private broadcastRunStatus(entry: RunEntry, state?: RunEntry['status']): void {
    this.callbacks.broadcast(this.runStatusMessage(entry, state));
  }

  /**
   * A runner reported startup progress. Late callbacks after the run ended or
   * was removed are dropped: stage belongs to this entry only.
   */
  private onRunnerStage(entry: RunEntry, stage: RunStage): void {
    if (this.runs.get(entry.runId) !== entry || entry.endedAt) return;
    this.setStage(entry, stage);
  }

  private setStage(entry: RunEntry, stage: RunStage | undefined): void {
    if (entry.stage === stage) return;
    entry.stage = stage;
    // Before startRun returns (no handle yet) the opening run_status carries it.
    if (!entry.handle) return;
    this.broadcastRunStatus(entry);
    this.syncSessionActivity(entry);
  }

  /** Tell every window the run's mode moved; the run feed carries the base. */
  private broadcastRunMode(entry: RunEntry): void {
    if (!entry.permissionMode) return;
    this.broadcastRunStatus(entry);
  }

  /**
   * Apply a mode to a live run and persist it. A failed SDK switch is not
   * persisted: the CLI is still running under the old mode, and the stored
   * value must describe what actually happened.
   */
  private async applyEntryMode(entry: RunEntry, mode: PermissionMode): Promise<boolean> {
    const previous = entry.permissionMode;
    const base =
      mode === 'plan'
        ? previous && previous !== 'plan'
          ? previous
          : entry.planBaseMode && entry.planBaseMode !== 'plan'
            ? entry.planBaseMode
            : 'default'
        : null;
    try {
      await entry.handle.setPermissionMode(mode);
    } catch {
      return false;
    }
    entry.permissionMode = mode;
    entry.planBaseMode = base;
    if (mode === 'bypassPermissions') entry.bypassAvailable = true;
    if (entry.sessionId) {
      this.sessionModes.set(entry.sessionId, mode);
      try {
        await this.persistMode(entry.sessionId, mode, base, entry.bypassAvailable === true);
      } catch (error) {
        this.callbacks.broadcast({
          type: 'error',
          message: error instanceof Error ? error.message : '保存会话权限模式失败',
          code: 'permission_mode_persist_failed',
          sessionId: entry.sessionId,
          runId: entry.runId,
        });
      }
    }
    this.broadcastRunMode(entry);
    return true;
  }

  /**
   * The target a plan approval would switch to when the approval carries no
   * options (an older client). Kept identical to the primary option the CLI
   * shows.
   */
  private approvalTarget(entry: RunEntry): PermissionMode {
    return planResumeMode(entry.bypassAvailable === true, this.availability(entry.cwd, entry.backend));
  }

  private releaseMode(sessionId: string | null, fallback: PermissionMode | undefined): PermissionMode {
    const stored = sessionId ? getSessionState(sessionId).permissionMode : null;
    const observed = sessionId ? this.observedMode(sessionId)?.mode : null;
    return resolveReleaseMode(
      sessionId ? this.sessionModes.get(sessionId) : undefined,
      fallback,
      isPermissionMode(stored) ? stored : isPermissionMode(observed) ? observed : null,
    );
  }

  private releaseEffort(sessionId: string | null, queued: string | null | undefined): string | null {
    return resolveReleaseEffort(
      sessionId ? this.sessionEfforts.get(sessionId) : undefined,
      queued,
      sessionId ? this.callbacks.readSessionEffort?.(sessionId) : undefined,
    );
  }

  /** The session's latest stored choice, for a release that runs another one. */
  private storedEffort(sessionId: string | null): string | null | undefined {
    return sessionId ? this.callbacks.readSessionEffort?.(sessionId) : undefined;
  }

  private releaseFastMode(sessionId: string | null, queued: boolean | null | undefined): boolean | null {
    return resolveReleaseBoolean(
      sessionId ? this.sessionFastModes.get(sessionId) : undefined,
      queued,
      sessionId ? this.callbacks.readSessionFastMode?.(sessionId) : undefined,
    );
  }

  private releaseUltracode(sessionId: string | null, queued: boolean | null | undefined): boolean | null {
    return resolveReleaseBoolean(
      sessionId ? this.sessionUltracodes.get(sessionId) : undefined,
      queued,
      sessionId ? this.callbacks.readSessionUltracode?.(sessionId) : undefined,
    );
  }

  private storedFastMode(sessionId: string | null): boolean | null | undefined {
    return sessionId ? this.callbacks.readSessionFastMode?.(sessionId) : undefined;
  }

  private storedUltracode(sessionId: string | null): boolean | null | undefined {
    return sessionId ? this.callbacks.readSessionUltracode?.(sessionId) : undefined;
  }

  private dispatchNext(sessionId: string | null, runId?: string | null): string | null {
    const key = this.queueKey(sessionId, runId);
    if (!key) return null;
    if (this.writeback.isDispatchPaused()) return null;
    if (sessionId && this.hasPendingEditGate(sessionId)) return null;
    // A side question can start after `turn_end` released the session but
    // before this timer runs; starting now would put two Claude processes on
    // the same transcript. The queue stays put and the side-question owner
    // flushes it when that writer is done.
    if (sessionId && this.callbacks.isSessionBusy?.(sessionId)) return null;
    const queue = this.queues.get(key);
    if (!queue || queue.items.length === 0) return null;
    if (sessionId && this.controls) {
      const guard = this.controls.guardSync(sessionId);
      if (guard.status === 'held') {
        this.pauseQueueForHeldControl(sessionId);
        return null;
      }
      if (guard.status === 'unknown') {
        const controls = this.controls;
        const refreshed = controls.refresh ? controls.refresh(sessionId) : controls.assertWritable(sessionId);
        void refreshed.then((next) => this.retryDispatchAfterUnknown(sessionId, next)).catch(() => {});
        return null;
      }
    }
    if (queue.paused) return null;
    if (this.activeEntry(sessionId, runId)) return null;
    const item = queue.items[0]!;
    if (this.queuedImagesPending(item)) {
      void this.resolveQueuedImages(item).then(() => this.dispatchNext(sessionId, runId));
      return null;
    }
    queue.items.shift();
    this.broadcastQueue(queue);
    const target = item.sessionId ?? sessionId;
    const storedEffort = this.storedEffort(target);
    const storedFastMode = this.storedFastMode(target);
    const storedUltracode = this.storedUltracode(target);
    const result = this.startQueued({
      ...(item.newRunId ? { runId: item.newRunId } : {}),
      sessionId: target,
      ...(item.backend ? { backend: item.backend } : {}),
      cwd: item.cwd,
      text: item.text,
      ...(item.parts && item.parts.length > 0 ? { parts: item.parts } : {}),
      images: item.resolvedImages ?? [],
      permissionMode: this.releaseMode(target, item.permissionMode),
      ...(!target && item.planBaseMode !== undefined ? { planBaseMode: item.planBaseMode } : {}),
      effort: this.releaseEffort(target, item.effort),
      fastMode: this.releaseFastMode(target, item.fastMode),
      ultracode: this.releaseUltracode(target, item.ultracode),
      ...(storedEffort !== undefined ? { sessionPreferredEffort: storedEffort } : {}),
      ...(storedFastMode !== undefined ? { sessionPreferredFastMode: storedFastMode } : {}),
      ...(storedUltracode !== undefined ? { sessionPreferredUltracode: storedUltracode } : {}),
      turnUuid: item.id,
      ...(item.model ? { model: item.model } : {}),
      ...(item.prompt ? { promptBinding: item.prompt } : {}),
      deviceId: item.deviceId ?? null,
      ...(item.origin ? { origin: item.origin } : {}),
    });
    if (!result.ok) {
      queue.items.unshift(item);
      queue.paused = true;
      this.queues.set(key, queue);
      this.broadcastQueue(queue);
      this.callbacks.broadcast({
        type: 'error',
        message: `队列启动失败：${result.error}`,
        code: result.code ?? 'queue_start_failed',
        detail: result.error,
        ...(target ? { sessionId: target } : {}),
      });
      return null;
    }
    return result.runId;
  }

  private pauseQueueForHeldControl(sessionId: string): void {
    this.pauseQueueForControl(sessionId);
    void this.controls?.assertWritable(sessionId).catch(() => {});
  }

  /**
   * A `dispatchNext` that skipped an `unknown` guard wakes up when its
   * occupancy refresh resolves: pause if the session is now held, stay put if
   * still unknown (no spin), and re-check all local conditions before
   * dispatching when it is clear. A paused queue is never auto-resumed here.
   */
  private retryDispatchAfterUnknown(sessionId: string, refreshed: RunControlGuard): void {
    const queue = this.queues.get(`s:${sessionId}`);
    if (!queue || queue.items.length === 0) return;
    let guard = refreshed;
    if (guard.status !== 'held') {
      const latest = this.controls?.guardSync(sessionId);
      if (latest?.status === 'held') guard = latest;
      else if (latest?.status === 'unknown') guard = latest;
    }
    if (guard.status === 'held') {
      this.pauseQueueForHeldControl(sessionId);
      return;
    }
    if (guard.status === 'unknown') return;
    this.dispatchNext(sessionId);
  }

  queueEdit(sessionId: string | null, runId: string | null, itemId: string, text: string): boolean {
    const queue = this.queueOrExisting(this.resolveSession(sessionId, runId), runId);
    const item = queue?.items.find((entry) => entry.id === itemId);
    if (!queue || !item) return false;
    item.text = text;
    // The edit may replace a skill or command token; a stale parse would send
    // a part that is no longer in the text.
    item.parts = undefined;
    this.broadcastQueue(queue);
    return true;
  }

  queueRemove(sessionId: string | null, runId: string | null, itemId: string): boolean {
    const queue = this.queueOrExisting(this.resolveSession(sessionId, runId), runId);
    if (!queue) return false;
    const index = queue.items.findIndex((entry) => entry.id === itemId);
    if (index < 0) return false;
    queue.items.splice(index, 1);
    this.broadcastQueue(queue);
    return true;
  }

  async queueSendNow(
    sessionId: string | null,
    runId: string | null,
    itemId?: string,
  ): Promise<{ ok: true; runId?: string } | { ok: false; error: string; code: ServerErrorCode }> {
    const sid = this.resolveSession(sessionId, runId);
    // Keep the item in the queue: the transcript is still being confirmed.
    if (sid && this.hasPendingEditGate(sid)) {
      return { ok: false, error: '正在确认编辑结果，请稍候', code: 'edit_confirming' };
    }
    const queue = this.queueOrExisting(sid, runId);
    if (!queue) return { ok: false, error: '队列为空或消息已失效', code: 'queue_empty' };
    if (sid && this.controls) {
      const guard = await this.controls.assertWritable(sid);
      if (guard.status === 'held') {
        this.pauseQueueForControl(sid);
        return { ok: false, error: HELD_MESSAGE, code: 'session_controlled' };
      }
      if (guard.status === 'unknown') {
        return { ok: false, error: UNKNOWN_MESSAGE, code: 'session_state_unknown' };
      }
    }
    queue.paused = false;
    const active = this.activeEntry(sid, runId);
    if (itemId) {
      const index = queue.items.findIndex((entry) => entry.id === itemId);
      if (index < 0) return { ok: false, error: '这条排队消息已失效', code: 'queued_message_expired' };
      const item = queue.items[index]!;
      if (active) {
        // Steer delivers into the live turn, which the send path's own
        // boundary check never sees. Refuse before removing the item so the
        // user keeps the queued text.
        const lowered = this.lowerFor(item.text, item.parts, active.backend, item.cwd ?? active.cwd, sid);
        if (lowered.unsupported) {
          return {
            ok: false,
            error: lowered.unsupported.message,
            code: lowered.unsupported.code as ServerErrorCode,
          };
        }
        const goalRefusal = this.goalInputRefusal(active.backend, item.text, item.imageIds.length > 0);
        if (goalRefusal) return { ok: false, ...goalRefusal };
        // "Send now" is Ctrl+Enter: the running request is cut and this queued
        // message becomes the next turn, in the process that is already alive.
        // The item's captured effort governs this turn; the session keeps its
        // latest choice for the next one, so do not overwrite preferredEffort.
        if (item.effort !== undefined) {
          void active.handle.setEffort?.(item.effort).catch((error) => {
            console.warn('[effort] 运行中切换失败', error);
          });
        }
        if (item.fastMode !== undefined) {
          void active.handle.setFastMode?.(item.fastMode).catch((error) => {
            console.warn('[options] 运行中切换快速模式失败', error);
          });
        }
        if (item.ultracode !== undefined) {
          void active.handle.setUltracode?.(item.ultracode).catch((error) => {
            console.warn('[options] 运行中切换 Ultracode 失败', error);
          });
        }
        const wasPaused = active.paused;
        const goalDispatch = this.prepareGoalDispatch(active.sessionId, active.backend, item.text);
        // Take the item out first so a second window cannot steer the same
        // text while this request is in flight (the queue is shared). The
        // await below decides whether it stays out; a refusal puts the same
        // item back where it was.
        queue.items.splice(index, 1);
        let turnId: string | null = null;
        try {
          turnId = await active.handle.steer({
            text: lowered.text,
            images: item.resolvedImages ?? (await this.resolveQueuedImages(item)),
            uuid: item.id,
            ...(lowered.parts.length > 0 ? { parts: lowered.parts } : {}),
          });
        } catch (error) {
          if (error instanceof CodedError) {
            queue.items.splice(index, 0, item);
            this.broadcastQueue(queue);
            return { ok: false, error: error.message, code: error.code };
          }
          this.runLog(active).warn('steer_failed', { error });
        }
        if (!turnId) {
          queue.items.splice(index, 0, item);
          this.broadcastQueue(queue);
          return { ok: false, error: '当前运行已结束，请重新发送', code: 'run_not_active' };
        }
        const now = Date.now();
        this.runLog(active).info('turn_start', { source: 'queued-now' });
        if (goalDispatch) this.commitGoalDispatch(goalDispatch, active);
        // Whether this opens a turn of its own is the runtime's call: a
        // paused run starts one, and so does a steer that cuts the running
        // request (Claude's `now`); a runtime that folds the message into
        // the current turn keeps its turn id and open activity segment.
        this.adoptSteerTurn(active, turnId, wasPaused, now);
        if (!this.isNativeGoalControlCommand(active.backend, item.text)) {
          this.emit(active, {
            type: 'user_item',
            runId: active.runId,
            turnStartedAt: active.clock.turnStartedAt,
            // Read after the adopt: a new turn starts at zero, a folded steer
            // still carries its open segment.
            turnActiveMs: activeMsAt(active.clock, now),
            item: {
              kind: 'user',
              id: item.id,
              turnId: active.turnUuid,
              text: item.text,
              timestamp: new Date().toISOString(),
              ...(this.isLiveOnlyPrompt(active.backend, item.text) ? { local: true as const } : {}),
            },
          });
        }
        if (wasPaused) this.setStage(active, 'running');
        this.broadcastQueue(queue);
        return { ok: true, runId: active.runId };
      }
      let images = item.resolvedImages;
      let removeAt = index;
      if (this.queuedImagesPending(item)) {
        images = await this.resolveQueuedImages(item);
        removeAt = queue.items.indexOf(item);
        if (removeAt < 0) return { ok: false, error: '这条排队消息已失效', code: 'queued_message_expired' };
      }
      queue.items.splice(removeAt, 1);
      const target = item.sessionId ?? sid;
      const storedEffort = this.storedEffort(target);
      const storedFastMode = this.storedFastMode(target);
      const storedUltracode = this.storedUltracode(target);
      const started = this.startQueued({
        ...(item.newRunId ? { runId: item.newRunId } : {}),
        sessionId: target,
        ...(item.backend ? { backend: item.backend } : {}),
        cwd: item.cwd,
        text: item.text,
        ...(item.parts && item.parts.length > 0 ? { parts: item.parts } : {}),
        images: images ?? [],
        permissionMode: this.releaseMode(target, item.permissionMode),
        ...(!target && item.planBaseMode !== undefined ? { planBaseMode: item.planBaseMode } : {}),
        effort: this.releaseEffort(target, item.effort),
        fastMode: this.releaseFastMode(target, item.fastMode),
        ultracode: this.releaseUltracode(target, item.ultracode),
        ...(storedEffort !== undefined ? { sessionPreferredEffort: storedEffort } : {}),
        ...(storedFastMode !== undefined ? { sessionPreferredFastMode: storedFastMode } : {}),
        ...(storedUltracode !== undefined ? { sessionPreferredUltracode: storedUltracode } : {}),
        turnUuid: item.id,
        ...(item.model ? { model: item.model } : {}),
        ...(item.prompt ? { promptBinding: item.prompt } : {}),
        deviceId: item.deviceId ?? null,
        ...(item.origin ? { origin: item.origin } : {}),
      });
      if (!started.ok) {
        queue.items.unshift(item);
        queue.paused = true;
        this.broadcastQueue(queue);
        return { ...started, code: started.code ?? 'queue_start_failed' };
      }
      this.broadcastQueue(queue);
      return { ok: true, runId: started.runId };
    }
    const head = queue.items[0];
    if (head && this.queuedImagesPending(head)) {
      await this.resolveQueuedImages(head);
      if (this.queueOrExisting(sid, runId) !== queue) {
        return { ok: false, error: '队列为空或消息已失效', code: 'queue_empty' };
      }
    }
    this.broadcastQueue(queue);
    const startedRunId = this.dispatchNext(sid, runId);
    return { ok: true, ...(startedRunId ? { runId: startedRunId } : {}) };
  }

  async queueResume(sessionId: string | null, runId: string | null): Promise<boolean> {
    const sid = this.resolveSession(sessionId, runId);
    const queue = this.queueOrExisting(sid, runId);
    if (!queue) return false;
    if (sid && this.controls) {
      const guard = await this.controls.assertWritable(sid);
      if (guard.status === 'held') {
        this.pauseQueueForControl(sid);
        return false;
      }
      if (guard.status === 'unknown') return false;
    }
    const head = queue.items[0];
    if (head && this.queuedImagesPending(head)) {
      await this.resolveQueuedImages(head);
      if (this.queueOrExisting(sid, runId) !== queue) return false;
    }
    queue.paused = false;
    this.broadcastQueue(queue);
    this.dispatchNext(sid, runId);
    return true;
  }

  queueClear(sessionId: string | null, runId: string | null): boolean {
    const sid = this.resolveSession(sessionId, runId);
    const key = this.queueKey(sid, runId);
    if (!key || !this.queues.has(key)) return false;
    this.queues.delete(key);
    this.callbacks.broadcast({
      type: 'queue_state',
      state: {
        sessionId: sid,
        ...(sid ? {} : runId ? { runId } : {}),
        items: [],
        paused: false,
      },
    });
    this.scheduleQueueSave();
    return true;
  }

  private resolveSession(sessionId: string | null, runId: string | null): string | null {
    if (sessionId) return sessionId;
    if (!runId) return null;
    return this.runs.get(runId)?.sessionId ?? null;
  }

  private queueOrExisting(sessionId: string | null, runId: string | null): QueueEntry | null {
    const key = this.queueKey(sessionId, runId);
    return key ? (this.queues.get(key) ?? null) : null;
  }

  queuedCount(sessionId: string): number {
    return this.queueState(sessionId)?.items.length ?? 0;
  }

  activeRunId(sessionId: string): string | null {
    return this.runBySession.get(sessionId) ?? null;
  }

  isRunning(sessionId: string): boolean {
    // A pending edit gate owns the session's transcript even though its run
    // has already ended: it must not be deleted or restarted underneath.
    if (this.hasPendingEditGate(sessionId)) return true;
    const entry = this.runs.get(this.runBySession.get(sessionId) ?? '');
    return !!entry && !entry.endedAt;
  }

  /**
   * Reserve a session for native relocation. Refuses when a local run, edit
   * gate, retained background task or side question already owns it. The
   * caller must release with `endRelocation` in a finally.
   */
  beginRelocation(sessionId: string): boolean {
    if (this.relocating.has(sessionId) || this.isLocallyHeld(sessionId) || this.isRunning(sessionId)) return false;
    this.relocating.add(sessionId);
    return true;
  }

  endRelocation(sessionId: string): void {
    this.relocating.delete(sessionId);
  }

  isRelocating(sessionId: string): boolean {
    return this.relocating.has(sessionId);
  }

  /**
   * Working directory of the live run that owns this session, if any. The hub
   * checks a message's session id against the transcript, but the CLI announces
   * the id at init and writes the jsonl at prompt delivery, so a client that
   * already adopted the id can address a session the read layer cannot resolve
   * yet. The run still knows where it is running; that is enough to accept it.
   */
  sessionCwd(sessionId: string): string | null {
    const entry = this.runs.get(this.runBySession.get(sessionId) ?? '');
    return entry && !entry.endedAt ? entry.cwd : null;
  }

  /**
   * The backend a live run holds. A run owns its session before any projection
   * row exists, so this is the first answer the hub can trust.
   */
  sessionBackend(sessionId: string): AgentBackend | null {
    const entry = this.runs.get(this.runBySession.get(sessionId) ?? '');
    return entry && !entry.endedAt ? entry.backend : null;
  }

  /** The runtime a run is (or was last) executing on, for input checks. */
  runBackend(runId: string): AgentBackend | null {
    return this.runs.get(runId)?.backend ?? null;
  }

  /**
   * When the run that currently owns this session started. A subagent's
   * lifecycle is bounded by the run that spawned it: an agent left over from
   * an earlier run is history, not activity. External sessions have no Hermit
   * run, so this returns null; the HTTP layer then uses the external process's
   * own start time as the same boundary.
   */
  runStartedAt(sessionId: string): string | null {
    const entry = this.runs.get(this.runBySession.get(sessionId) ?? '');
    return entry && !entry.endedAt ? entry.startedAt : null;
  }

  /**
   * Agent ids the live run reports as running. While Hermit owns the session,
   * the SDK's task set is the authority for current state: a transcript rebuilt
   * from jsonl can lag a resume, or still carry a stop that a later SendMessage
   * reopened. Ended runs own nothing.
   */
  liveAgentIds(sessionId: string): ReadonlySet<string> {
    const entry = this.runs.get(this.runBySession.get(sessionId) ?? '');
    if (!entry || entry.endedAt) return NO_LIVE_AGENTS;
    const ids = new Set<string>();
    for (const task of entry.tasks ?? []) {
      if (task.taskType !== 'local_agent' || task.status !== 'running' || task.ambient === true) continue;
      ids.add(task.taskId);
    }
    return ids;
  }

  /**
   * Whether a turn is actually being worked on. A run paused on background
   * tasks still owns its session (isRunning) and must be steered into, but it
   * is not working: the CLI's prompt is free and it does not show the session
   * as busy. This is what the session list's `running` flag means.
   */
  isWorking(sessionId: string): boolean {
    const entry = this.runs.get(this.runBySession.get(sessionId) ?? '');
    return !!entry && !entry.endedAt && !entry.paused;
  }

  /**
   * Runs whose exit would lose work — streaming, or paused with a background
   * task still live. A paused run that is only waiting for the CLI's wake-up
   * turn owns no background work: the CLI keeps the notification queued and
   * answers it in its next process, so the dev supervisor can drain without it.
   */
  drainableRunCount(): number {
    let count = 0;
    for (const entry of this.runs.values()) {
      if (entry.endedAt) continue;
      if (!entry.paused || this.liveTaskCount(entry) > 0) count++;
    }
    return count;
  }

  /** Every run this process still owns, waiting for its wake-up turn included. */
  openRunCount(): number {
    let count = 0;
    for (const entry of this.runs.values()) {
      if (!entry.endedAt) count++;
    }
    return count;
  }

  /** Background agents/shells owned by live runs. */
  activeTaskCount(): number {
    let count = 0;
    for (const entry of this.runs.values()) {
      if (entry.endedAt) continue;
      count += this.liveTaskCount(entry);
    }
    return count;
  }

  private liveTaskCount(entry: RunEntry): number {
    try {
      return entry.handle.tasks?.liveCount() ?? 0;
    } catch {
      /* a dying handle is not worth failing health over */
      return 0;
    }
  }

  /**
   * Live background tasks across every run record, including ended runs that
   * still retain background work for their session (the idle criterion).
   */
  backgroundTaskCount(): number {
    let count = 0;
    for (const entry of this.runs.values()) {
      count += this.liveTaskCount(entry);
    }
    return count;
  }

  /** Live Monitor tasks: each still owes the run an expiry wake-up. */
  monitorTaskCount(): number {
    let count = 0;
    for (const entry of this.runs.values()) {
      for (const task of entry.tasks ?? []) {
        if (task.taskType === 'monitor' && task.status === 'running') count += 1;
      }
    }
    return count;
  }

  /** Unanswered approval, question and plan-confirmation cards on open runs. */
  pendingCardCount(): number {
    let count = 0;
    for (const entry of this.runs.values()) {
      if (entry.endedAt) continue;
      count += entry.approvals.size + entry.questions.size + entry.permissions.size;
    }
    return count;
  }

  /** Queued messages waiting for a turn in any session queue (paused or not). */
  queuedMessageCount(): number {
    let count = 0;
    for (const queue of this.queues.values()) count += queue.items.length;
    return count;
  }

  /**
   * Abort every run and wait for the turn_end that follows, so shutdown can
   * reap whatever the CLI did not. Whatever is still alive after `graceMs` is
   * the process sweep's problem.
   */
  async abortAllAndWait(graceMs = 5000): Promise<void> {
    const active = this.openRunCount();
    if (active > 0) this.baseLog.warn('abort_all', { reason: 'shutdown', active });
    for (const entry of this.runs.values()) {
      this.closeLiveRun(entry);
      try {
        entry.handle.abort();
      } catch {
        /* ignore */
      }
    }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      if (this.openRunCount() === 0) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
  }

  sessionForRun(runId: string): string | null {
    return this.runs.get(runId)?.sessionId ?? null;
  }

  isRunRunning(runId: string): boolean {
    const entry = this.runs.get(runId);
    if (!entry) return false;
    return entry.status !== 'idle' && !entry.endedAt;
  }

  start(input: StartRunInput): { ok: true } | { ok: false; error: string; code: ServerErrorCode } {
    if (this.runs.has(input.runId)) {
      return { ok: false, error: '这次运行已存在', code: 'run_exists' };
    }
    if (this.writeback.isDispatchPaused()) {
      return { ok: false, error: '写回队列已满，暂时无法开始新的运行', code: 'server_busy' };
    }
    if (input.sessionId && this.hasPendingEditGate(input.sessionId)) {
      return {
        ok: false,
        error: '正在确认编辑结果，请稍候',
        code: 'edit_confirming',
      };
    }
    // Every start path funnels through here (direct send, interject, a queued
    // message released now or by dispatch). Local conflicts keep their own
    // codes before occupancy control is consulted.
    if (input.sessionId && this.callbacks.isSessionBusy?.(input.sessionId)) {
      return {
        ok: false,
        error: '当前会话有侧边提问正在进行，请稍候',
        code: 'session_side_question_busy',
      };
    }
    if (input.sessionId && this.relocating.has(input.sessionId)) {
      return { ok: false, error: '会话正在移动，请稍后再试', code: 'session_relocating' };
    }
    if (input.sessionId) {
      const existing = this.runBySession.get(input.sessionId);
      if (existing && this.runs.has(existing)) {
        return { ok: false, error: '这个会话正在运行，先停止或等它结束', code: 'session_busy' };
      }
    }

    // An edit only makes sense with a resumable session and a cut point.
    const editFrom = input.sessionId && input.resumeSessionAt && input.editFrom ? input.editFrom : undefined;
    const editFromAt = editFrom && typeof input.editFromAt === 'string' ? input.editFromAt : undefined;

    // The server owns an existing session's mode: a client value is only the
    // request for this turn, and a draft has nothing stored yet. Resolving here
    // also restores plan's base across a refresh or a server restart.
    const backend = this.callbacks.resolveBackend?.(input.sessionId, input.backend) ?? input.backend ?? 'claude-code';
    if (input.sessionId && this.controls) {
      const guard = this.controls.guardSync(input.sessionId);
      if (guard.status === 'held') {
        return { ok: false, error: HELD_MESSAGE, code: 'session_controlled' };
      }
      if (guard.status === 'unknown') {
        return { ok: false, error: UNKNOWN_MESSAGE, code: 'session_state_unknown' };
      }
    }
    // An origin record without a runtime transcript/thread behind it is an
    // empty shell (a run stopped before its first prompt reached the runtime).
    // Resuming it would ask the runtime for a session it never wrote. A harness
    // that can name a fresh conversation with the caller's id reuses the id so
    // the sidebar entry stays where the reader left it; otherwise the shell is
    // dropped and the send is refused instead of failing on every retry.
    let freshSession = false;
    if (input.sessionId) {
      const persisted = this.callbacks.hasRuntimeSession?.(input.sessionId) ?? true;
      if (!persisted && getSessionState(input.sessionId).origin === 'run') {
        if (harnessForBackend(backend)?.presetSessionId) {
          freshSession = true;
        } else {
          this.callbacks.onSessionReleased?.(input.sessionId);
          return { ok: false, error: '会话还没有可续聊的内容，请重新发送', code: 'session_missing' };
        }
      }
    }
    // An explicit request the runtime cannot run is refused. A mode that only
    // survives in stored/observed state is not a request: upgraded sessions
    // may still carry one their backend has dropped, and it is corrected below.
    if (!permissionModesFor(backend).includes(input.permissionMode)) {
      return { ok: false, error: '这个运行时不支持该权限模式', code: 'permission_mode_unknown' };
    }
    const availability = this.availability(input.cwd, backend);
    let launchMode: PermissionMode;
    let launchBase: PermissionMode | null;
    let bypassAvailable: boolean;
    let persistLaunch = false;
    if (input.sessionId) {
      const stored = getSessionState(input.sessionId);
      const observed = this.observedMode(input.sessionId);
      const resolved = resolveSessionMode({
        stored,
        // A mode change this process already accepted but may not have
        // written yet must beat the file; otherwise the next send races the
        // persistence and relaunches under the old mode.
        known: this.sessionModes.get(input.sessionId) ?? null,
        observed,
        requested: input.permissionMode,
        requestedBase: input.planBaseMode ?? null,
        availability,
        supportedModes: permissionModesFor(backend),
      });
      launchMode = resolved.mode;
      launchBase = resolved.base;
      bypassAvailable = resolved.bypassAvailable;
      persistLaunch = true;
    } else {
      launchMode = normalizeStartMode(input.permissionMode, availability);
      const requestedBase = input.planBaseMode && input.planBaseMode !== 'plan' ? input.planBaseMode : 'default';
      launchBase = launchMode === 'plan' ? normalizeStartMode(requestedBase, availability) : null;
      bypassAvailable = startBypassAvailable(launchMode, launchBase);
    }

    // 运行边界按后端声明的能力拒绝，而不是让驱动内部以别的错误失败。
    const unsupported = this.unsupportedRunInput(input, backend, launchMode, editFrom);
    if (unsupported) return { ok: false, ...unsupported };

    // One seam between the draft and the harness. Unknown tokens stay text;
    // a command the runtime cannot run is refused here, before it can reach a
    // model through a queue release or a steer.
    const lowered = this.lowerFor(input.text, input.parts, backend, input.cwd, input.sessionId);
    if (lowered.unsupported) {
      return {
        ok: false,
        error: lowered.unsupported.message,
        code: lowered.unsupported.code as ServerErrorCode,
      };
    }

    let prompt: { resolved: ResolvedPrompt; binding?: SessionPromptBinding };
    try {
      prompt = this.prompts.bindingForRun({
        sessionId: input.sessionId,
        explicit: input.promptBinding,
        draftSystemPromptId: input.systemPromptId,
        backend,
      });
    } catch (error) {
      const code = error instanceof PromptStoreError ? error.code : 'system_prompt_unknown';
      return { ok: false, error: error instanceof Error ? error.message : '提示词解析失败', code };
    }

    const now = Date.now();
    const initialTurnUuid = input.turnUuid ?? randomUUID();
    const entry: RunEntry = {
      // Assigned right after startRun returns; callbacks cannot fire before
      // the current synchronous block finishes.
      handle: null as unknown as RunHandle,
      runId: input.runId,
      sessionId: input.sessionId,
      backend,
      cwd: input.cwd,
      startedAt: new Date(now).toISOString(),
      deviceId: input.deviceId ?? null,
      ...(input.origin ? { origin: input.origin } : {}),
      turnUuid: initialTurnUuid,
      seenTurnIds: new Set([initialTurnUuid]),
      clock: startTurnClock(now),
      status: 'running',
      paused: false,
      events: [],
      seq: 0,
      activityState: createRunStepState(),
      approvals: new Map(),
      questions: new Map(),
      permissions: new Map(),
      permissionMode: launchMode,
      planBaseMode: launchBase,
      bypassAvailable,
      model: input.model,
      ...(prompt.binding ? { promptBinding: prompt.binding } : {}),
      resolvedPrompt: prompt.resolved,
      preferredEffort:
        input.sessionPreferredEffort !== undefined
          ? input.sessionPreferredEffort
          : input.effort !== undefined
            ? input.effort
            : input.sessionId
              ? this.callbacks.readSessionEffort?.(input.sessionId)
              : undefined,
      preferredFastMode:
        input.sessionPreferredFastMode !== undefined
          ? input.sessionPreferredFastMode
          : input.fastMode !== undefined
            ? input.fastMode
            : input.sessionId
              ? this.callbacks.readSessionFastMode?.(input.sessionId)
              : undefined,
      preferredUltracode:
        input.sessionPreferredUltracode !== undefined
          ? input.sessionPreferredUltracode
          : input.ultracode !== undefined
            ? input.ultracode
            : input.sessionId
              ? this.callbacks.readSessionUltracode?.(input.sessionId)
              : undefined,
      ...(editFrom ? { editFrom } : {}),
      ...(editFromAt ? { editFromAt } : {}),
      // A draft has no session id yet; the opening prompt is what the runtime
      // gets to name it with. An existing session keeps its native name.
      ...(input.sessionId === null && lowered.text.trim() ? { titleSeed: lowered.text } : {}),
      seedText: input.text,
      ...(freshSession ? { freshSession: true } : {}),
      processExitSeen: false,
    };
    this.runs.set(input.runId, entry);
    // No previous writer can still own this session: a task the last snapshot
    // left running belongs to the process this run replaces.
    settleTaskInventory(input.sessionId);

    // Start always calibrates a transcript-readable session's cached goal so
    // stale values from an earlier writer are corrected before the run can
    // reuse them. A legacy pending converges on this authoritative read.
    if (input.sessionId) {
      this.calibrateGoalOnStart(input.sessionId, backend);
      // Without an incremental transcript snapshot port, the async callback is
      // the only goal source: seed it with a generation ticket so a late read
      // cannot overwrite a newer live goal.
      if (!this.callbacks.readGoalTranscript && !this.callbacks.readGoalSummary && this.callbacks.readGoal) {
        const sessionId = input.sessionId;
        const ticket = this.bumpGoalGeneration(sessionId);
        void (async () => {
          let recorded: GoalState | null | undefined;
          try {
            recorded = await this.callbacks.readGoal?.(sessionId);
          } catch {
            return;
          }
          if (recorded === undefined) return;
          if (this.goalGenerations.get(sessionId) !== ticket) return;
          if (this.runs.get(input.runId) !== entry || this.sessionGoals.has(sessionId)) return;
          this.sessionGoals.set(sessionId, recorded);
          this.emit(entry, { type: 'goal_update', sessionId, goal: recorded });
          if (recorded?.active && recorded.paused !== true) this.flushGoalQueue(sessionId, entry);
        })();
      }
    }
    const preparedGoal = this.prepareGoalDispatch(input.sessionId, backend, input.text);

    // The turn id the harness will stamp on this prompt's user message.
    const turnUuid = entry.turnUuid;

    const createdLog = entry.origin ? this.runLog(entry).child({ ...entry.origin }) : this.runLog(entry);
    createdLog.info('run_created', {
      cwd: input.cwd,
      permissionMode: launchMode,
      planBaseMode: launchBase,
      model: input.model,
      resume: Boolean(input.sessionId) && !freshSession,
      deviceId: input.deviceId ?? null,
      ...(entry.origin ? { origin: entry.origin } : {}),
    });

    const handle = this.startRun({
      runId: input.runId,
      sessionId: input.sessionId,
      backend,
      cwd: input.cwd,
      text: lowered.text,
      ...(lowered.parts.length > 0 ? { parts: lowered.parts } : {}),
      prompt: prompt.resolved,
      turnUuid,
      permissionMode: launchMode,
      images: input.images,
      model: input.model,
      planApprovalOptions: (planEmpty) =>
        buildPlanApprovalOptions(planEmpty, entry.bypassAvailable === true, availability),
      // A released queue item runs with the effort captured at queue time even
      // though the session preference (and therefore app-state) is newer.
      effort: input.effort !== undefined ? input.effort : entry.preferredEffort,
      fastMode: input.fastMode !== undefined ? input.fastMode : entry.preferredFastMode,
      ultracode: input.ultracode !== undefined ? input.ultracode : entry.preferredUltracode,
      ...(input.resumeSessionAt ? { resumeSessionAt: input.resumeSessionAt } : {}),
      ...(freshSession ? { freshSession: true } : {}),
      ...(this.callbacks.referenceContext ? { referenceContext: this.callbacks.referenceContext } : {}),
      emit: (message) => this.emit(entry, message),
      onSession: (sessionId) => {
        this.adoptSession(entry, sessionId);
        this.syncSessionActivity(entry);
        this.callbacks.onSessionChanged([sessionId]);
      },
      onProcessExit: () => this.handleProcessExit(entry),
      onStage: (stage) => this.onRunnerStage(entry, stage),
      onSessionTitle: (sessionId) => {
        // The harness only calls this after the backend wrote a title itself;
        // re-read that session so the list and header pick it up.
        this.callbacks.onSessionChanged([sessionId]);
      },
      onCapabilities: (cwd, data) => {
        // `commands_changed` only carries commands; keep the models/agents we
        // already learned from the init handshake instead of wiping them.
        const previous = getCapabilities(cwd, backend);
        const models = data.models ? mergeModelCapabilities(previous.models, data.models) : previous.models;
        setCapabilities(
          cwd,
          models,
          data.commands ?? previous.commands,
          data.agents ?? previous.agents,
          backend,
          data.skills,
        );
        return models;
      },
      onContext: (sessionId, usage) => {
        entry.context = usage;
        void this.writeback
          .setSessionContext(sessionId, usage)
          .then(() => {
            this.callbacks.onSessionStateChanged?.(sessionId);
          })
          .catch((error) => {
            console.warn('[state] 保存上下文用量失败', error);
          });
        this.emit(entry, { type: 'context_update', sessionId, usage });
      },
      onGoal: (sessionId, goal) => {
        this.bumpGoalGeneration(sessionId);
        if (!this.usesTranscriptGoal(entry.backend)) {
          this.sessionGoals.set(sessionId, goal);
          this.emit(entry, { type: 'goal_update', sessionId, goal });
          if (!goal?.active || goal.paused === true || goal.blocked === true) return;
          this.flushGoalQueue(sessionId, entry);
          return;
        }
        const pending = this.goalPending.get(sessionId);
        if (pending) {
          // A live goal event from an older run must not confirm the pending
          // command the current run owns.
          if (pending.ownerRunId !== entry.runId) return;
          const merged = mergeGoalState(this.sessionGoals.get(sessionId), goal, true);
          this.sessionGoals.set(sessionId, merged);
          if (!goalMatchesPendingCommand(pending.command, goal)) return;
          const current = this.goalPending.get(sessionId);
          if (!current || current.token !== pending.token) return;
          this.clearPendingGoal(sessionId, current.token);
          this.broadcastGoalConfirmed(sessionId, merged);
          this.releaseGoalQueue(sessionId, merged);
          return;
        }
        const merged = mergeGoalState(this.sessionGoals.get(sessionId), goal, true);
        this.sessionGoals.set(sessionId, merged);
        this.emit(entry, { type: 'goal_update', sessionId, goal: merged });
        if (!merged?.active || merged.paused === true || merged.blocked === true) return;
        this.flushGoalQueue(sessionId, entry);
      },
    });
    entry.handle = handle;
    if (preparedGoal) this.commitGoalDispatch(preparedGoal, entry);
    this.runLog(entry).info('run_spawned', { backend: entry.backend });

    if (input.sessionId) {
      const sessionId = input.sessionId;
      this.runBySession.set(sessionId, input.runId);
      this.sessionModes.set(sessionId, launchMode);
      if (persistLaunch) {
        this.persistMode(sessionId, launchMode, launchBase, bypassAvailable).catch((error) => {
          this.callbacks.broadcast({
            type: 'error',
            message: error instanceof Error ? error.message : '保存会话权限模式失败',
            code: 'permission_mode_persist_failed',
            sessionId,
            runId: input.runId,
          });
        });
      }
      if (entry.preferredEffort !== undefined) {
        this.sessionEfforts.set(sessionId, entry.preferredEffort);
      }
      if (entry.preferredFastMode !== undefined) {
        this.sessionFastModes.set(sessionId, entry.preferredFastMode);
      }
      if (entry.preferredUltracode !== undefined) {
        this.sessionUltracodes.set(sessionId, entry.preferredUltracode);
      }
      markRunStarted(input.runId, sessionId, input.cwd);
    }

    // Echo the prompt before any harness event so a reconnecting client can
    // rebuild the current turn from the run snapshot. The id is the turn uuid,
    // so the live bubble and the jsonl row it becomes are the same item. A
    // native goal condition has no jsonl row but is the prompt that starts the
    // goal, so it is echoed too; only goal controls stay out of the transcript.
    if (!this.isNativeGoalControlCommand(backend, input.text)) {
      const seedItem = {
        kind: 'user' as const,
        id: turnUuid,
        turnId: turnUuid,
        text: input.text,
        timestamp: entry.startedAt,
        ...(input.images.length > 0 ? { images: input.images } : {}),
        ...(this.isLiveOnlyPrompt(backend, input.text) ? { local: true as const } : {}),
      };
      entry.seedItem = seedItem;
      this.emit(entry, {
        type: 'user_item',
        runId: input.runId,
        turnStartedAt: entry.clock.turnStartedAt,
        turnActiveMs: entry.clock.activeMs,
        item: seedItem,
      });
    }
    this.runLog(entry).info('turn_start', { source: 'start' });
    this.broadcastRunStatus(entry, 'running');

    return { ok: true };
  }

  private emit(entry: RunEntry, message: ServerMsg): void {
    if (!this.runs.has(entry.runId)) return;
    // The permission card is the only event whose producer cannot know the
    // session's backend (the harness does, but the card is built at the
    // manager's boundary). Fill it once here so every client and every replay
    // sees the runtime that asked.
    if (message.type === 'permission_request') message.backend = entry.backend;
    if (message.type === 'error') {
      this.runLog(entry).warn('run_error', {
        code: message.code,
        message: message.message,
        detail: message.detail,
      });
    }
    this.normalizeEmittedTurn(entry, message);
    if (message.type !== 'hello') {
      entry.events.push(message);
      entry.seq += 1;
      if (entry.events.length > EVENT_LIMIT) {
        entry.events.splice(0, 1000);
      }
    }
    // Track before live materialization: track writes clock/turn fields that
    // events, spool, accumulator and broadcast must all see identically.
    this.track(entry, message);
    this.applyLiveRunEvent(entry, message);
    applyStepEvent(this.ensureStepState(entry), message, entry.turnUuid);
    this.callbacks.broadcast(message);
    this.syncSessionActivity(entry);
    if (message.type === 'turn_end') {
      if (message.errorCode === 'session_controlled' && entry.sessionId && this.controls) {
        void this.controls.assertWritable(entry.sessionId).catch(() => {});
      }
      markRunEnded(entry.runId);
      const { sessionId, runId } = entry;
      const timer = setTimeout(() => this.dispatchNext(sessionId, runId), 0);
      timer.unref?.();
      this.reconcileGoal(entry);
    }
  }

  /**
   * `/goal` is a Claude Code local command: setting or clearing it appends a
   * `goal_status` row to the transcript and does not always produce an
   * `active_goal` event. The transcript is also what the session summary
   * reads, so after every turn settle on it — otherwise a cleared goal would
   * keep the goal bar and the goal mode chip on screen.
   *
   * Only a change of condition or life cycle is settled here: an ordinary
   * iteration update carries richer fields (`iterations`, `last_reason`) in
   * the `active_goal` event than the matching summary row has.
   */
  private bumpGoalGeneration(sessionId: string): number {
    const next = (this.goalGenerations.get(sessionId) ?? 0) + 1;
    this.goalGenerations.set(sessionId, next);
    return next;
  }

  /**
   * Exact metadata refresh for entry points. Projection hits return without a
   * worker job; a miss awaits the typed metadata read and never parses here.
   */
  async ensureSessionMeta(sessionId: string): Promise<void> {
    if (!this.callbacks.refreshSessionMeta) return;
    try {
      await this.callbacks.refreshSessionMeta(sessionId);
    } catch {
      // The next exact read retries; the projection stays authoritative.
    }
  }

  private reconcileGoal(entry: RunEntry): void {
    const sessionId = entry.sessionId;
    if (!sessionId) return;
    if (!this.usesTranscriptGoal(entry.backend)) return;
    const pending = this.goalPending.get(sessionId);
    if (pending) {
      if (pending.ownerRunId === entry.runId) this.finalizePendingGoal(sessionId, entry.runId);
      return;
    }
    if (!this.callbacks.readGoalTranscript && !this.callbacks.readGoalSummary && this.callbacks.readGoal) {
      const ticket = this.bumpGoalGeneration(sessionId);
      void (async () => {
        let recorded: GoalState | null | undefined;
        try {
          recorded = await this.callbacks.readGoal?.(sessionId);
        } catch {
          return;
        }
        if (recorded === undefined) return;
        if (this.goalGenerations.get(sessionId) !== ticket) return;
        if (this.runs.get(entry.runId) !== entry) return;
        const current = this.sessionGoals.get(sessionId) ?? null;
        if (sameGoalLifecycle(current, recorded)) return;
        this.sessionGoals.set(sessionId, recorded);
        this.emit(entry, { type: 'goal_update', sessionId, goal: recorded });
      })();
      return;
    }
    this.calibrateGoalOnStart(sessionId, entry.backend);
  }

  /** Current lightweight activity of a live Hermit run, for list merges. */
  sessionActivity(sessionId: string): SessionActivity | null {
    const runId = this.runBySession.get(sessionId);
    const entry = runId ? this.runs.get(runId) : undefined;
    if (!entry || entry.endedAt) return null;
    return this.currentActivity(entry);
  }

  /**
   * Authoritative turn working time/phase for the independent state plane.
   * `working` includes the open activity segment; `waiting` freezes the banked
   * working time (background/approval/user wait is not counted). A just-ended
   * run reports its final settled value until the entry is released.
   */
  turnState(sessionId: string): SessionTurnState | null {
    const runId = this.runBySession.get(sessionId);
    const entry = runId ? this.runs.get(runId) : undefined;
    if (!entry) return null;
    if (entry.endedAt) {
      const endedMs = Date.parse(entry.endedAt);
      const workedMs = entry.durationMs ?? activeMsAt(entry.clock, Number.isFinite(endedMs) ? endedMs : Date.now());
      return {
        turnId: entry.turnUuid,
        phase: entry.error || entry.aborted ? 'failed' : 'completed',
        workedMs: Math.max(0, Math.round(workedMs)),
        updatedAt: Number.isFinite(endedMs) ? endedMs : Date.now(),
      };
    }
    const now = Date.now();
    const backgroundRunning = this.liveTaskCount(entry) > 0;
    const waitingForUser = entry.permissions.size > 0 || entry.questions.size > 0 || entry.approvals.size > 0;
    const phase: SessionTurnState['phase'] = entry.paused || waitingForUser ? 'waiting' : 'working';
    return {
      turnId: entry.turnUuid,
      phase,
      workedMs: Math.max(0, Math.round(activeMsAt(entry.clock, now))),
      updatedAt: now,
      backgroundRunning,
      ...(entry.paused && !backgroundRunning ? { backgroundComplete: true } : {}),
    };
  }

  private applyLiveRunEvent(entry: RunEntry, message: ServerMsg): void {
    if (entry.endedAt || entry.liveRunClosed || message.type === 'turn_end') return;
    let accumulator = this.liveRuns.get(entry.runId);
    if (!accumulator) {
      // A draft run has no session id yet when its opening user item is
      // emitted; keep materializing it so resync carries the opening message.
      accumulator = new RunLiveAccumulator({
        runId: entry.runId,
        sessionId: entry.sessionId ?? '',
        backend: entry.backend,
        startedAt: entry.startedAt,
      });
      this.liveRuns.set(entry.runId, accumulator);
    }
    const wasSpilled = accumulator.isSpilled;
    accumulator.apply(message);
    if (!accumulator.isSpilled && accumulator.weightBytes > this.spool.memoryLimitBytes) {
      // Crossed the per-run in-memory ceiling: hand the full item bodies to
      // the spool worker and keep only identities in the main thread.
      const bytesHint = accumulator.weightBytes;
      const snapshot = accumulator.spill();
      this.spool.openRun(entry.runId, snapshot, bytesHint);
      return;
    }
    if ((wasSpilled || accumulator.isSpilled) && isRunItemEvent(message)) {
      this.spool.append(entry.runId, accumulator.lastSeq, message);
    }
  }

  private clearLiveRun(runId: string): void {
    // A finished, canceled or deleted run drops its spool; a disconnected
    // client leaves the run active and therefore keeps it for resync.
    this.spool.closeRun(runId);
    const accumulator = this.liveRuns.get(runId);
    if (!accumulator) return;
    accumulator.clear();
    this.liveRuns.delete(runId);
  }

  /**
   * Stop a run whose spool hit a hard ceiling, failed to write or filled the
   * disk. Goes through the normal stop path and broadcasts an explicit error;
   * the run is not silently truncated and no longer claims to be resyncable.
   */
  private terminateRunForResourceLimit(runId: string, reason: RunSpoolFailure): void {
    const entry = this.runs.get(runId);
    if (!entry || entry.liveRunClosed) return;
    this.runLog(entry).warn('run_resource_limit', { reason });
    this.emit(entry, {
      type: 'error',
      runId,
      message: '运行占用的资源超过上限，已停止',
      code: 'run_resource_limit',
      detail: reason,
    });
    this.abort(runId, { hard: true, reason: 'run_resource_limit' });
  }

  /** Start streaming a complete run state/items replacement for resync. */
  startRunResync(
    runId: string,
    resyncId: string,
    sink: RunResyncSink,
    options: { flowControl?: boolean } = {},
  ): RunResyncErrorCode | null {
    const entry = this.runs.get(runId);
    if (!entry || entry.endedAt || entry.liveRunClosed) return 'run_not_active';
    const accumulator = this.liveRuns.get(runId);
    const boundarySeq = accumulator?.lastSeq ?? 0;
    const snapshot = this.snapshotOf(entry);
    const { seedItems, ...rest } = snapshot;
    const runState: RunSnapshot = { ...rest, events: [], seq: boundarySeq };
    // A run with no accumulated events yet still has its opening prompt in the
    // snapshot; hand it over inline instead of asking the spool for it.
    const inlineItems =
      accumulator && !accumulator.isSpilled ? accumulator.snapshotItems() : accumulator ? undefined : (seedItems ?? []);
    return this.spool.startResync(
      {
        resyncId,
        runId,
        runState,
        boundarySeq,
        ...(options.flowControl ? { flowControl: true } : {}),
        ...(inlineItems ? { items: inlineItems } : {}),
      },
      sink,
    );
  }

  cancelRunResync(resyncId: string): void {
    this.spool.cancelResync(resyncId);
  }

  ackRunResync(resyncId: string, index: number): void {
    this.spool.ackResync(resyncId, index);
  }

  runSpoolStats(): RunSpoolStats {
    return this.spool.stats();
  }

  /** Release a run's live items and refuse any late events for it. */
  private closeLiveRun(entry: RunEntry): void {
    entry.liveRunClosed = true;
    this.clearLiveRun(entry.runId);
  }

  /**
   * Release live materialization for a session whose deletion is confirmed
   * (or whose run is no longer owned by Hermit).
   */
  releaseLiveRun(sessionId: string): void {
    for (const [runId, accumulator] of this.liveRuns) {
      if (accumulator.sessionId !== sessionId) continue;
      const entry = this.runs.get(runId);
      if (entry) entry.liveRunClosed = true;
      this.spool.closeRun(runId);
      accumulator.clear();
      this.liveRuns.delete(runId);
    }
  }

  /**
   * W2.3a export/prepare read: live item materialization and gap against a
   * persisted transcript snapshot. Returns null when no active Hermit run
   * materialization exists (ended, canceled, deleted, or external writer).
   */
  liveRunGap(sessionId: string, persisted: PersistedTranscriptSnapshot): LiveGapReport | null {
    const runId = this.runBySession.get(sessionId);
    const entry = runId ? this.runs.get(runId) : undefined;
    if (!entry || entry.endedAt || entry.liveRunClosed) return null;
    const accumulator = this.liveRuns.get(entry.runId);
    if (!accumulator) return null;
    return accumulator.liveGap(persisted);
  }

  /** Read-only copy of one active run's materialized items for S4 export. */
  liveRunMaterialization(sessionId: string) {
    const runId = this.runBySession.get(sessionId);
    const entry = runId ? this.runs.get(runId) : undefined;
    if (!entry || entry.endedAt || entry.liveRunClosed) return null;
    const accumulator = this.liveRuns.get(entry.runId);
    return accumulator ? accumulator.snapshot() : null;
  }

  /** Align the flush watermark with a persisted transcript snapshot identity. */
  markLiveRunFlushed(sessionId: string, seq: number, transcriptVersion: TranscriptVersion): void {
    const runId = this.runBySession.get(sessionId);
    const entry = runId ? this.runs.get(runId) : undefined;
    if (!entry || entry.endedAt || entry.liveRunClosed) return;
    const accumulator = this.liveRuns.get(entry.runId);
    accumulator?.markFlushed(seq, transcriptVersion);
  }

  /** Memory ledger input for live run materialization. */
  liveRunStats(): { runs: number; items: number; bytes: number } {
    let items = 0;
    let bytes = 0;
    for (const accumulator of this.liveRuns.values()) {
      items += accumulator.itemCount;
      bytes += accumulator.weightBytes;
    }
    return { runs: this.liveRuns.size, items, bytes };
  }

  private ensureStepState(entry: RunEntry): RunStepState {
    if (!entry.activityState) entry.activityState = createRunStepState();
    return entry.activityState;
  }

  private currentActivity(entry: RunEntry): SessionActivity {
    if (entry.paused) {
      return {
        kind: 'waiting',
        reason: this.liveTaskCount(entry) > 0 ? 'background' : 'resume',
      };
    }
    if (entry.permissions.size > 0 || entry.questions.size > 0 || entry.approvals.size > 0) {
      return { kind: 'waiting', reason: 'user' };
    }
    return (
      currentStepActivity(this.ensureStepState(entry)) ?? {
        kind: 'waiting',
        reason: 'model',
        ...(entry.stage ? { stage: entry.stage } : {}),
      }
    );
  }

  /**
   * Publish the run's lightweight activity only when it actually changed. The
   * hub coalesces bursts; the manager dedupes so a token stream does not call
   * the hub on every delta.
   */
  private syncSessionActivity(entry: RunEntry): void {
    const sessionId = entry.sessionId;
    if (entry.activitySessionId && entry.activitySessionId !== sessionId) {
      const previous = entry.activitySessionId;
      const previousActivity = entry.publishedActivity;
      entry.activitySessionId = undefined;
      entry.publishedActivity = undefined;
      if (previousActivity !== null && previousActivity !== undefined) {
        this.callbacks.onSessionActivity?.(previous, null);
      }
    }
    if (!sessionId) return;
    const next = entry.endedAt ? null : this.currentActivity(entry);
    if (entry.activitySessionId === sessionId && sameSessionActivity(entry.publishedActivity, next)) return;
    entry.activitySessionId = sessionId;
    entry.publishedActivity = next;
    this.callbacks.onSessionActivity?.(sessionId, next);
  }

  private track(entry: RunEntry, message: ServerMsg): void {
    let assistantStartedCurrent = false;
    switch (message.type) {
      case 'session_started':
        this.adoptSession(entry, message.sessionId);
        break;
      case 'session_init':
        this.adoptSession(entry, message.sessionId);
        // The handshake echoes the launch mode; it is not a new choice, so it
        // must not overwrite the mode this run was started with.
        if (!entry.permissionMode && message.permissionMode) {
          entry.permissionMode = message.permissionMode as PermissionMode;
        }
        if (message.model) entry.model = message.model;
        break;
      case 'run_status':
        entry.status = message.state;
        if (message.permissionMode) entry.permissionMode = message.permissionMode;
        if (message.planBaseMode !== undefined) entry.planBaseMode = message.planBaseMode;
        if (message.permissionMode === 'bypassPermissions') entry.bypassAvailable = true;
        if (message.model) entry.model = message.model;
        break;
      case 'background_tasks': {
        // Level state: the newest snapshot owns what the run is running now.
        const previousTasks = entry.tasks;
        entry.tasks = message.tasks;
        // The persisted copy is what a restarted server can answer with.
        if (entry.sessionId) {
          recordTaskInventory(entry.sessionId, message.tasks);
          if (taskDisplayKey(previousTasks) !== taskDisplayKey(message.tasks)) {
            this.callbacks.onSessionStateChanged?.(entry.sessionId);
          }
        }
        break;
      }
      case 'effort_update':
        if (message.effort !== undefined) entry.effort = message.effort;
        if (message.fastMode !== undefined) entry.fastMode = message.fastMode;
        if (message.ultracode !== undefined) entry.ultracode = message.ultracode;
        if (message.ultracodeAvailable !== undefined) entry.ultracodeAvailable = message.ultracodeAvailable;
        if (entry.preferredEffort !== undefined) {
          message.preferredEffort = entry.preferredEffort;
        }
        if (entry.preferredFastMode !== undefined) {
          message.preferredFastMode = entry.preferredFastMode;
        }
        if (entry.preferredUltracode !== undefined) {
          message.preferredUltracode = entry.preferredUltracode;
        }
        if (entry.sessionId) {
          if (entry.preferredEffort !== undefined) {
            this.sessionEfforts.set(entry.sessionId, entry.preferredEffort);
          }
          if (entry.preferredFastMode !== undefined) {
            this.sessionFastModes.set(entry.sessionId, entry.preferredFastMode);
          }
          if (entry.preferredUltracode !== undefined) {
            this.sessionUltracodes.set(entry.sessionId, entry.preferredUltracode);
          }
          const effortUpdate: { preferredEffort?: string | null; effort?: string | null } = {};
          if (entry.preferredEffort !== undefined) effortUpdate.preferredEffort = entry.preferredEffort;
          if (message.effort !== undefined) effortUpdate.effort = message.effort;
          if (Object.keys(effortUpdate).length > 0) {
            this.callbacks.onEffortChanged?.(entry.sessionId, effortUpdate);
          }
          const optionsUpdate: {
            preferredFastMode?: boolean | null;
            fastMode?: boolean;
            preferredUltracode?: boolean | null;
            ultracode?: boolean;
          } = {};
          if (entry.preferredFastMode !== undefined) optionsUpdate.preferredFastMode = entry.preferredFastMode;
          if (message.fastMode !== undefined) optionsUpdate.fastMode = message.fastMode;
          if (entry.preferredUltracode !== undefined) optionsUpdate.preferredUltracode = entry.preferredUltracode;
          if (message.ultracode !== undefined) optionsUpdate.ultracode = message.ultracode;
          if (Object.keys(optionsUpdate).length > 0) {
            this.callbacks.onOptionsChanged?.(entry.sessionId, optionsUpdate);
          }
        }
        break;
      case 'approval_request':
        for (const approval of message.approvals) entry.approvals.set(approval.id, approval);
        this.runLog(entry).info('approval_requested', {
          approvalIds: message.approvals.map((approval) => approval.id),
          kinds: message.approvals.map((approval) => approval.kind),
        });
        break;
      case 'approval_resolved':
        entry.approvals.delete(message.approvalId);
        break;
      case 'question_request':
        entry.questions.set(message.requestId, {
          requestId: message.requestId,
          runId: entry.runId,
          toolUseId: message.toolUseId,
          questions: message.questions,
        });
        this.runLog(entry).info('question_requested', {
          requestId: message.requestId,
          questions: message.questions.length,
        });
        break;
      case 'question_resolved':
        entry.questions.delete(message.requestId);
        break;
      case 'permission_request':
        entry.permissions.set(message.requestId, {
          requestId: message.requestId,
          runId: entry.runId,
          backend: message.backend ?? entry.backend,
          toolName: message.toolName,
          toolUseId: message.toolUseId,
          input: message.input,
          ...(message.title ? { title: message.title } : {}),
          ...(message.description ? { description: message.description } : {}),
          ...(message.canPersistAllow === false ? { canPersistAllow: false } : {}),
          ...(message.decisionReason ? { decisionReason: message.decisionReason } : {}),
          ...(message.persistScope ? { persistScope: message.persistScope } : {}),
        });
        this.runLog(entry).info('permission_requested', {
          requestId: message.requestId,
          toolName: message.toolName,
        });
        break;
      case 'permission_resolved':
        entry.permissions.delete(message.requestId);
        break;
      case 'turn_pause':
        // The reply is done; only background work keeps the run open. The
        // turn's clock stops here: waiting on tasks is not working time.
        settleTurnClock(entry.clock, Date.now());
        message.turnActiveMs = entry.clock.activeMs;
        entry.paused = true;
        entry.aborted = message.aborted === true;
        entry.stage = undefined;
        break;
      case 'user_item': {
        const current = message.currentTurnId ?? entry.turnUuid;
        const itemTurn = message.item.turnId;
        if (!itemTurn || itemTurn === current) {
          // A message joining the running turn or opening the next one means
          // the run is working again. A late repeated item of an old turn
          // must not touch the clock or clear a pause.
          resumeTurnClock(entry.clock, Date.now());
          entry.paused = false;
        } else {
          this.runLog(entry).info('late_turn_frame', {
            kind: 'user_item',
            frameTurnId: itemTurn,
            currentTurnId: current,
            itemId: message.item.id,
          });
        }
        break;
      }
      case 'assistant_started': {
        // A wake-up turn continues the same UI turn, so the clock keeps its
        // origin and only the activity segment restarts. The value is read at
        // this instant, not from the bank: for a regular mid-turn model message
        // the segment is already open, and the client re-bases its clock on
        // every event that carries the field. After a pause the segment starts
        // here, so the value is just the bank.
        const now = Date.now();
        const nativeLoop = this.nativeGoalLoopActive(entry);
        // A late frame of an old turn keeps its old turn id and has no clock,
        // pause or title side effects; the current turn still shows through
        // the stamped `currentTurnId`.
        let currentAssistant = false;
        if (this.nativeAutoTurnAdvance(entry, message.turnId)) {
          // A new automatic goal turn: give it its own UI turn and clock so
          // the live view matches the transcript's turn boundaries. Settle and
          // record the turn being left before its id is gone.
          this.settleAndRecordTurn(entry, now);
          entry.runtimeTurnId = message.turnId!;
          entry.turnUuid = message.turnId!;
          this.markTurnSeen(entry, message.turnId!);
          beginTurnClock(entry.clock, now);
          message.currentTurnId = message.turnId;
          message.turnActiveMs = activeMsAt(entry.clock, now);
          entry.paused = false;
          this.requestSessionTitle(entry);
          currentAssistant = true;
        } else {
          if ((!nativeLoop && entry.handle.steerOpensTurn !== true) || !message.turnId) {
            message.turnId = entry.turnUuid;
          }
          if (message.currentTurnId === undefined) message.currentTurnId = entry.turnUuid;
          const turn = message.turnId;
          if (turn != null && turn !== entry.turnUuid) {
            delete message.turnActiveMs;
            this.runLog(entry).info('late_turn_frame', {
              kind: 'assistant_started',
              frameTurnId: turn,
              currentTurnId: entry.turnUuid,
              itemId: message.itemId,
            });
            currentAssistant = false;
          } else {
            resumeTurnClock(entry.clock, now);
            message.turnId = entry.turnUuid;
            message.turnActiveMs = activeMsAt(entry.clock, now);
            entry.paused = false;
            this.requestSessionTitle(entry);
            currentAssistant = true;
          }
        }
        if (!currentAssistant) delete message.turnActiveMs;
        assistantStartedCurrent = currentAssistant;
        break;
      }
      case 'turn_end': {
        const now = Date.now();
        const workedMs = this.settleAndRecordTurn(entry, now, message.durationMs);
        // A Hermit-clock runtime's finished line is the settled activity time,
        // matching the live clock; a native-clock runtime keeps its reported
        // duration and falls back to the clock only when it reported none.
        if (entry.handle.workedTime === 'hermit' || message.durationMs === undefined) {
          message.durationMs = workedMs;
        }
        entry.status = 'idle';
        entry.paused = false;
        entry.stage = undefined;
        entry.aborted = message.aborted === true;
        entry.endedAt = new Date().toISOString();
        entry.costUsd = message.costUsd;
        entry.durationMs = message.durationMs;
        entry.error = message.error;
        // The turn is over; live items are no longer an active gap source and
        // must not be retained while the ended run waits for snapshot cleanup
        // or a background task settles.
        this.closeLiveRun(entry);
        // The turn is over, so no card in this run can still be answered. The
        // harness resolves its own resolver maps on abort without emitting a
        // `*_resolved` event, which used to leave the RunManager copies alive
        // for the 30s snapshot window; `hello` then replayed them to new
        // windows. Clear them here regardless of how the turn ended.
        entry.approvals.clear();
        entry.questions.clear();
        entry.permissions.clear();
        // The runner sends its final task snapshot before this frame; keep the
        // settled version as the session's last known inventory.
        if (entry.sessionId && entry.tasks) recordTaskInventory(entry.sessionId, entry.tasks);
        this.runLog(entry).info('turn_end', {
          status: message.aborted === true ? 'aborted' : message.error ? 'failed' : 'completed',
          durationMs: message.durationMs,
          costUsd: message.costUsd,
          error: message.error,
          errorCode: message.errorCode,
          aborted: message.aborted === true,
          runElapsedMs: Date.now() - Date.parse(entry.startedAt),
        });
        this.writeback.recordTurn(entry.sessionId, message.costUsd, message.durationMs);
        // A turn can finish without a live assistant block (a tool-only turn
        // or a runtime that reports only the completed turn). A clean end is
        // still early enough to name a new session; a failed or stopped first
        // turn is not.
        if (message.aborted !== true && !message.error) this.requestSessionTitle(entry);
        // An edit run is not released here: its new branch is only on disk
        // once the CLI exits and stamps the leaf. Hold the session until then
        // so no queued or follow-up run resumes the old branch.
        if (entry.editFrom && entry.sessionId) {
          this.callbacks.onSessionChanged([entry.sessionId]);
          this.beginEditGate(entry, message.aborted === true || Boolean(message.error));
          break;
        }
        this.retainTaskOwner(entry);
        this.forgetRunSessions(entry.runId);
        this.clearSessionRefresh(entry);
        if (entry.sessionId) {
          this.callbacks.onTurnEnd?.(entry.sessionId, {
            aborted: message.aborted === true,
            ...(message.error ? { error: message.error } : {}),
            turnId: entry.turnUuid,
            runId: entry.runId,
          });
          this.callbacks.onSessionChanged([entry.sessionId]);
        }
        this.scheduleCleanup(entry);
        break;
      }
      default:
        break;
    }
    // A turn just opened (or the start sequence finally issued its prompt):
    // a queue flush refused during startup can be delivered into this turn.
    if (message.type === 'assistant_started' && entry.sessionId && assistantStartedCurrent) {
      this.flushGoalQueue(entry.sessionId, entry);
    }
    this.recomputeStatus(entry);
  }

  /**
   * Hand a new session's opening prompt to the title worker once. The runtime
   * decides whether it can actually name the session; the manager only knows
   * that this run started with no session id, so the title belongs to a
   * session the user just created.
   */
  private requestSessionTitle(entry: RunEntry): void {
    if (entry.titleRequested || entry.titleSeed === undefined) return;
    const sessionId = entry.sessionId;
    const text = entry.titleSeed.trim();
    if (!sessionId || !text) return;
    entry.titleRequested = true;
    const callback = this.callbacks.onSessionFirstTurn;
    if (!callback) return;
    try {
      callback({
        sessionId,
        backend: entry.backend,
        cwd: entry.cwd,
        text,
        ...(entry.model ? { model: entry.model } : {}),
      });
    } catch (error) {
      this.runLog(entry).warn('session_title_request_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private recomputeStatus(entry: RunEntry): void {
    if (entry.endedAt) return;
    const next =
      entry.approvals.size > 0 || entry.questions.size > 0 || entry.permissions.size > 0
        ? 'requires_action'
        : 'running';
    if (next === entry.status) return;
    entry.status = next;
    this.broadcastRunStatus(entry, next);
  }

  /**
   * Hold the session after an edit run's turn_end. The CLI writes the new
   * branch while it runs, but its `last-prompt` leaf stamp lands on exit; the
   * normal turn_end path would release the queue before that write, letting
   * the next prompt resume the old branch.
   */
  private beginEditGate(entry: RunEntry, aborted: boolean): void {
    const sessionId = entry.sessionId;
    if (!sessionId) return;
    const gate: EditGate = {
      runId: entry.runId,
      editFrom: entry.editFrom ?? '',
      // `entry.turnUuid` moves when a steer opens another turn; the edit
      // anchor is the prompt this run opened with.
      turnUuid: entry.seedItem?.id ?? entry.turnUuid,
      phase: aborted ? 'aborted-wait' : 'awaiting-exit',
      exitSeen: entry.processExitSeen === true,
      aborted,
      attempts: 0,
    };
    this.editGates.set(sessionId, gate);
    if (aborted) {
      void this.failEditGate(entry, gate, 'aborted');
      return;
    }
    gate.timeout = setTimeout(() => {
      if (this.editGates.get(sessionId) === gate) {
        void this.failEditGate(entry, gate, 'timeout');
      }
    }, EDIT_GATE_MAX_MS);
    gate.timeout.unref?.();
    if (gate.exitSeen) void this.verifyEditGate(entry, gate);
  }

  private handleProcessExit(entry: RunEntry): void {
    entry.processExitSeen = true;
    const sessionId = entry.sessionId;
    if (!sessionId) return;
    const gate = this.editGates.get(sessionId);
    if (!gate || gate.runId !== entry.runId) return;
    gate.exitSeen = true;
    gate.exitResolve?.();
    gate.exitResolve = undefined;
    if (gate.phase === 'awaiting-exit') void this.verifyEditGate(entry, gate);
  }

  /**
   * Whether the harness reports its branch cut as already applied. A runtime
   * whose revert method truncated the rollout before the new turn needs no
   * transcript checkpoint: the old rows cannot come back, and the next run
   * cannot resume them.
   */
  private editApplied(entry: RunEntry): boolean {
    try {
      return entry.handle.editApplied?.() === true;
    } catch {
      return false;
    }
  }

  /** Read back the transcript after the CLI exits; true means the branch is active. */
  private async verifyEditGate(entry: RunEntry, gate: EditGate): Promise<void> {
    const sessionId = entry.sessionId;
    if (!sessionId || gate.phase !== 'awaiting-exit') return;
    gate.phase = 'verifying';
    let ok = this.editApplied(entry);
    if (!ok) {
      try {
        ok = Boolean(await this.callbacks.verifyEditCheckpoint?.(sessionId, gate.turnUuid));
      } catch (error) {
        this.runLog(entry).warn('edit_gate_verify_failed', { error });
      }
    }
    const current: EditGate['phase'] = gate.phase;
    if (this.editGates.get(sessionId) !== gate || current !== 'verifying') return;
    if (ok) {
      this.finishEditGate(entry, gate, true);
      return;
    }
    const delay = EDIT_GATE_RETRY_MS[gate.attempts];
    if (delay === undefined) {
      await this.failEditGate(entry, gate, 'unconfirmed');
      return;
    }
    gate.attempts += 1;
    gate.phase = 'awaiting-exit';
    gate.retry = setTimeout(() => {
      if (this.editGates.get(sessionId) === gate && gate.phase === 'awaiting-exit') {
        void this.verifyEditGate(entry, gate);
      }
    }, delay);
    gate.retry.unref?.();
  }

  private finishEditGate(entry: RunEntry, gate: EditGate, markUnread: boolean): void {
    const sessionId = entry.sessionId;
    if (!sessionId) return;
    this.clearEditGate(sessionId, gate);
    this.retainTaskOwner(entry);
    this.forgetRunSessions(entry.runId);
    this.clearSessionRefresh(entry);
    this.callbacks.onSessionChanged([sessionId]);
    this.scheduleCleanup(entry);
    this.dispatchNext(sessionId, entry.runId);
    if (markUnread) {
      this.callbacks.onTurnEnd?.(sessionId, {
        aborted: gate.aborted,
        ...(entry.error ? { error: entry.error } : {}),
        turnId: entry.turnUuid,
        runId: entry.runId,
      });
    }
  }

  /**
   * Release a gate that cannot be confirmed. The process is reaped first:
   * leaving it alive would let it keep writing the same jsonl after a new run
   * resumed. When the branch did land, show it instead of claiming a rollback.
   */
  private async failEditGate(entry: RunEntry, gate: EditGate, reason: string): Promise<void> {
    const sessionId = entry.sessionId;
    if (!sessionId || gate.phase === 'done') return;
    gate.phase = 'aborted-wait';
    if (gate.timeout) clearTimeout(gate.timeout);
    if (gate.retry) clearTimeout(gate.retry);
    gate.timeout = undefined;
    gate.retry = undefined;
    if (!entry.processExitSeen) {
      // `abort` is a no-op once the turn ended, so the gate needs the handle's
      // force-close path to reap a process that outlived its turn.
      this.reapProcess(entry);
      await this.waitForProcessExit(gate, EDIT_GATE_EXIT_MS);
      if (!entry.processExitSeen) {
        this.reapProcess(entry);
        await this.waitForProcessExit(gate, EDIT_GATE_EXIT_MS);
      }
    }
    if (this.editGates.get(sessionId) !== gate) return;
    let ok = this.editApplied(entry);
    if (!ok) {
      try {
        ok = Boolean(await this.callbacks.verifyEditCheckpoint?.(sessionId, gate.turnUuid));
      } catch {
        ok = false;
      }
    }
    if (ok) {
      // The edit did land; an unread mark would describe a turn that failed.
      this.finishEditGate(entry, gate, false);
      return;
    }
    this.rollbackEditGate(entry, gate, reason);
  }

  private rollbackEditGate(entry: RunEntry, gate: EditGate, reason: string): void {
    const sessionId = entry.sessionId;
    if (!sessionId) return;
    this.bumpGoalGeneration(sessionId);
    this.clearEditGate(sessionId, gate);
    this.runLog(entry).warn('edit_gate_failed', { reason });
    this.callbacks.broadcast({
      type: 'error',
      message: '编辑未能确认新的会话分支，已恢复到编辑前',
      code: 'edit_confirm_failed',
      rejected: true,
      runId: entry.runId,
    });
    this.callbacks.broadcast({
      type: 'run_removed',
      runId: entry.runId,
      sessionId,
    });
    this.clearSessionRefresh(entry);
    this.forgetRunSessions(entry.runId);
    this.closeLiveRun(entry);
    entry.activityState?.itemTurns.clear();
    this.runs.delete(entry.runId);
    this.callbacks.onSessionChanged([sessionId]);
    this.dispatchNext(sessionId, entry.runId);
  }

  /** Close the backend after `turn_end`; `abort` has already gone no-op. */
  private reapProcess(entry: RunEntry): void {
    try {
      if (entry.handle.forceClose) entry.handle.forceClose();
      else entry.handle.abort();
    } catch {
      /* the handle may already be closing */
    }
  }

  private waitForProcessExit(gate: EditGate, ms: number): Promise<boolean> {
    if (gate.exitSeen) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done: () => void;
      const timer = setTimeout(() => {
        if (gate.exitResolve === done) gate.exitResolve = undefined;
        resolve(gate.exitSeen);
      }, ms);
      timer.unref?.();
      done = () => {
        clearTimeout(timer);
        if (gate.exitResolve === done) gate.exitResolve = undefined;
        resolve(true);
      };
      gate.exitResolve = done;
    });
  }

  private clearEditGate(sessionId: string, gate: EditGate): void {
    gate.phase = 'done';
    if (gate.timeout) clearTimeout(gate.timeout);
    if (gate.retry) clearTimeout(gate.retry);
    gate.timeout = undefined;
    gate.retry = undefined;
    if (this.editGates.get(sessionId) === gate) this.editGates.delete(sessionId);
  }

  private scheduleCleanup(entry: RunEntry): void {
    if (entry.sessionId) this.bumpGoalGeneration(entry.sessionId);
    if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = setTimeout(() => {
      if (this.runs.get(entry.runId) !== entry) return;
      // A resident harness can keep background work after the turn ended.
      // Its inventory stays reachable (and stoppable) through this handle
      // while anything is still running; the connection settles it when the
      // process ends. The deferral cap keeps a misbehaving handle from
      // retaining the snapshot forever.
      if (this.liveTaskCount(entry) > 0 && (entry.cleanupDeferrals ?? 0) < CLEANUP_DEFERRAL_LIMIT) {
        entry.cleanupDeferrals = (entry.cleanupDeferrals ?? 0) + 1;
        this.scheduleCleanup(entry);
        return;
      }
      if (entry.sessionId) this.bumpGoalGeneration(entry.sessionId);
      this.forgetRunSessions(entry.runId);
      if (entry.sessionId) this.finalizePendingGoal(entry.sessionId, entry.runId);
      this.forgetTaskOwner(entry.runId);
      this.clearSessionRefresh(entry);
      this.closeLiveRun(entry);
      entry.activityState?.itemTurns.clear();
      this.runs.delete(entry.runId);
      this.callbacks.broadcast({
        type: 'run_removed',
        runId: entry.runId,
        sessionId: entry.sessionId,
      });
    }, SNAPSHOT_TTL_MS);
    entry.cleanupTimer.unref?.();
  }

  answerPermission(
    requestId: string,
    allow: boolean,
    remember: boolean,
    message?: string,
    deviceId: string | null = null,
  ): boolean {
    for (const entry of this.runs.values()) {
      if (!entry.permissions.has(requestId)) continue;
      const ok = entry.handle.answerPermission(requestId, allow, remember, message);
      if (ok) {
        entry.permissions.delete(requestId);
        this.syncSessionActivity(entry);
      }
      this.runLog(entry).info('permission_answered', {
        requestId,
        allow,
        remember,
        result: ok ? 'ok' : 'expired',
        deviceId,
      });
      return ok;
    }
    return false;
  }

  answerQuestion(
    requestId: string,
    answers: Record<string, string> | null,
    annotations?: Record<string, { preview?: string; notes?: string }>,
    deviceId: string | null = null,
  ): boolean {
    for (const entry of this.runs.values()) {
      if (!entry.questions.has(requestId)) continue;
      const ok = entry.handle.answerQuestion(requestId, answers, annotations);
      if (ok) {
        entry.questions.delete(requestId);
        this.syncSessionActivity(entry);
      }
      this.runLog(entry).info('question_answered', {
        requestId,
        answered: answers ? Object.keys(answers).length : 0,
        result: ok ? 'ok' : 'expired',
        deviceId,
      });
      return ok;
    }
    return false;
  }

  rejectQuestion(
    requestId: string,
    kind?: 'chat',
    answers?: Record<string, string> | null,
    annotations?: Record<string, { preview?: string; notes?: string }>,
    deviceId: string | null = null,
  ): boolean {
    for (const entry of this.runs.values()) {
      if (!entry.questions.has(requestId)) continue;
      const ok = entry.handle.rejectQuestion(requestId, kind, answers, annotations);
      if (ok) {
        entry.questions.delete(requestId);
        this.syncSessionActivity(entry);
      }
      this.runLog(entry).info('question_rejected', {
        requestId,
        kind: kind ?? 'plain',
        result: ok ? 'ok' : 'expired',
        deviceId,
      });
      return ok;
    }
    return false;
  }

  async answerApproval(
    approvalId: string,
    approved: boolean,
    message?: string,
    optionId?: string,
    deviceId: string | null = null,
  ): Promise<{ ok: true } | { ok: false; error: string; code: ServerErrorCode }> {
    for (const entry of this.runs.values()) {
      const approval = entry.approvals.get(approvalId);
      if (!approval) continue;
      let targetMode: PermissionMode | undefined;
      if (approved && approval.kind === 'plan') {
        if (approval.options && approval.options.length > 0) {
          const option = optionId
            ? approval.options.find((item) => item.id === optionId)
            : approval.options.find((item) => item.id === 'primary');
          if (!option) {
            this.runLog(entry).warn('approval_answered', {
              approvalId,
              approved,
              optionId,
              result: 'option_invalid',
              deviceId,
            });
            return { ok: false, error: '这个计划选项已失效', code: 'approval_option_invalid' };
          }
          targetMode = option.targetMode;
        } else {
          // An older client sends no option; the CLI's primary target is the
          // closest match to the card it rendered.
          targetMode = this.approvalTarget(entry);
        }
      }
      const ok = entry.handle.answerApproval(approvalId, approved, message, targetMode);
      if (!ok) {
        this.runLog(entry).warn('approval_answered', {
          approvalId,
          approved,
          optionId,
          result: 'expired',
          deviceId,
        });
        return { ok: false, error: '这个确认请求已失效', code: 'approval_expired' };
      }
      entry.approvals.delete(approvalId);
      this.syncSessionActivity(entry);
      this.runLog(entry).info('approval_answered', {
        approvalId,
        approved,
        optionId,
        targetMode,
        result: 'ok',
        deviceId,
      });
      if (approved && targetMode) {
        entry.permissionMode = targetMode;
        entry.planBaseMode = null;
        if (targetMode === 'bypassPermissions') entry.bypassAvailable = true;
        if (entry.sessionId) {
          this.sessionModes.set(entry.sessionId, targetMode);
          try {
            await this.persistMode(entry.sessionId, targetMode, null, entry.bypassAvailable === true);
          } catch (error) {
            this.callbacks.broadcast({
              type: 'error',
              message: error instanceof Error ? error.message : '保存会话权限模式失败',
              code: 'permission_mode_persist_failed',
              sessionId: entry.sessionId,
              runId: entry.runId,
            });
          }
        }
        this.broadcastRunMode(entry);
      }
      return { ok: true };
    }
    return { ok: false, error: '这个确认请求已失效', code: 'approval_expired' };
  }

  /**
   * Stop a run the way the CLI's Stop does: the current turn is interrupted,
   * background tasks it started keep running (and can be stopped one by one).
   * `hard` closes the process instead, which also takes the tasks down; it is
   * what shutdown, session deletion and "stop then run a command" need.
   */
  abort(
    runId: string,
    options: { hard?: boolean; pauseQueue?: boolean; reason?: string; actor?: ConnectionOrigin } = {},
  ): boolean {
    const entry = this.runs.get(runId);
    if (!entry) return false;
    // Stop/cancel releases the live copy immediately; late events from the
    // winding-down turn must not recreate it.
    this.closeLiveRun(entry);
    // Diagnostics only: which path stopped a run, and whether it had already
    // settled. A silent turn end (no error, no answer) needs this line.
    const abortLog = options.actor ? this.runLog(entry).child({ ...options.actor }) : this.runLog(entry);
    abortLog.warn('run_abort', {
      hard: options.hard === true,
      reason: options.reason ?? 'unspecified',
      status: entry.status,
      ended: Boolean(entry.endedAt),
      ...(options.actor ? { actor: options.actor } : {}),
    });
    // Revocation passes `pauseQueue: false`: stopping one key's run must not
    // stall messages another device already queued for the same session.
    if (options.pauseQueue !== false) {
      const queue = this.queueOrExisting(entry.sessionId, entry.runId);
      if (queue) {
        queue.paused = true;
        this.broadcastQueue(queue);
      }
    }
    if (options.hard) entry.handle.abort();
    else entry.handle.interrupt();
    return true;
  }

  /**
   * Abort every run one key started, wherever it came from: a direct send, an
   * interject that opened a turn, or a queued message released later. The run
   * carries the key, not the socket — a queued run outlives its sender.
   */
  abortDevice(deviceId: string): number {
    let aborted = 0;
    for (const entry of [...this.runs.values()]) {
      if (entry.deviceId !== deviceId) continue;
      // A finished run stays in the map until the snapshot cleanup: aborting
      // it would report an interruption that never happened and call abort()
      // on a settled handle.
      if (entry.endedAt) continue;
      // One run failing to abort must not leave the device's other runs (or
      // its sockets) alive: keep going, the caller closes them all.
      try {
        if (this.abort(entry.runId, { hard: true, pauseQueue: false, reason: 'device-revoke' })) aborted += 1;
      } catch (error) {
        this.baseLog.child({ runId: entry.runId }).error('device_abort_failed', { error });
      }
    }
    return aborted;
  }

  /** Drop messages a revoked key queued but that have not started yet. */
  dropQueuedByDevice(deviceId: string): number {
    let dropped = 0;
    for (const entry of [...this.queues.values()]) {
      const before = entry.items.length;
      entry.items = entry.items.filter((item) => item.deviceId !== deviceId);
      if (entry.items.length === before) continue;
      dropped += before - entry.items.length;
      this.broadcastQueue(entry);
    }
    return dropped;
  }

  async stopTask(runId: string, taskId: string): Promise<TaskStopOutcome> {
    const entry = this.runs.get(runId);
    // An ended run may still own live background work (a resident connection
    // keeps its terminals); the handle is the only path that can stop them.
    if (!entry) return 'gone';
    if (!entry.handle.tasks) return 'unsupported';
    return entry.handle.tasks.stop(taskId);
  }

  /**
   * The live inventory this run already reported. Reading it does not touch
   * the runtime, so callers that only need the level state (a session detail
   * read) can use it on every request.
   */
  taskSnapshot(sessionId: string): BackgroundTaskInfo[] | null {
    const entry = this.taskEntry(sessionId);
    if (!entry || !entry.handle.tasks) return null;
    if (entry.endedAt && entry.handle.tasks.liveCount() === 0) return null;
    return entry.handle.tasks.snapshot();
  }

  /**
   * Task-inventory ownership entry for the API. The Runner domain owns the
   * directory; API reads/marks/clears go through here instead of touching it.
   */
  markStaleTasks(tasks: readonly BackgroundTaskInfo[]): BackgroundTaskInfo[] {
    return markStaleTaskList(tasks);
  }

  clearTaskInventory(sessionId: string): void {
    clearSessionInventory(sessionId);
  }

  /**
   * Ask the live run's runtime for its task list again. This is the reconnect
   * level read: a runtime that cannot answer returns null, and the caller
   * falls back to the persisted inventory.
   */
  async refreshTasks(sessionId: string): Promise<BackgroundTaskInfo[] | null> {
    const entry = this.taskEntry(sessionId);
    if (!entry || !entry.handle.tasks) return null;
    if (entry.endedAt && entry.handle.tasks.liveCount() === 0) return null;
    const tasks = await entry.handle.tasks.refresh();
    if (tasks) {
      const previousTasks = entry.tasks;
      entry.tasks = tasks;
      recordTaskInventory(sessionId, tasks);
      if (taskDisplayKey(previousTasks) !== taskDisplayKey(tasks)) {
        this.callbacks.onSessionStateChanged?.(sessionId);
      }
    }
    return tasks;
  }

  /**
   * Read a task's output for the session on screen. The active run is asked
   * first; a run that just ended is still retained for its settled tasks. Once
   * the run is cleaned up, the output file the CLI named is read directly, so
   * the workbench keeps the task's tail as history.
   */
  async taskOutput(sessionId: string, taskId: string): Promise<TaskOutput | null> {
    const runId = this.runBySession.get(sessionId);
    // Ended runs stay retained briefly. The map is in start order, so the
    // last match is the newest run and the one a resumed task belongs to.
    const entry =
      (runId ? this.runs.get(runId) : undefined) ??
      [...this.runs.values()].filter((candidate) => candidate.sessionId === sessionId).at(-1);
    const live = entry?.handle.tasks ? await entry.handle.tasks.output(taskId) : null;
    if (live) return live;
    // The registry covers this process's tasks; the transcript carries the
    // output file name across restarts, so history stays readable.
    const file = rememberedTaskOutputFile(sessionId, taskId) ?? (await findTaskOutputFile(sessionId, taskId));
    return file ? readTaskOutputFile(file) : null;
  }

  abortSession(sessionId: string): boolean {
    const runId = this.runBySession.get(sessionId);
    if (!runId) return false;
    return this.abort(runId, { hard: true, reason: 'session-delete' });
  }

  async setPermissionMode(
    runId: string,
    mode: PermissionMode,
  ): Promise<{ ok: true } | { ok: false; error: string; code: ServerErrorCode }> {
    const entry = this.runs.get(runId);
    if (!entry || entry.endedAt) {
      return { ok: false, error: '运行已结束，无法切换权限模式', code: 'run_not_active' };
    }
    if (!permissionModesFor(entry.backend).includes(mode)) {
      return { ok: false, error: '这个运行时不支持该权限模式', code: 'permission_mode_unknown' };
    }
    return (await this.applyEntryMode(entry, mode))
      ? { ok: true }
      : { ok: false, error: '权限模式没有生效', code: 'permission_mode_not_applied' };
  }

  /**
   * Change a session's mode. A live run applies it through the SDK and stores
   * the result; an idle session stores the choice directly so the next run
   * starts with it. Unlike the per-run message, this works before the run
   * exists, which is what the composer needs while a conversation is idle.
   */
  async setSessionMode(
    sessionId: string,
    mode: PermissionMode,
  ): Promise<{ ok: true } | { ok: false; error: string; code: ServerErrorCode }> {
    if (this.callbacks.refreshSessionMeta) await this.ensureSessionMeta(sessionId);
    if (!permissionModesFor(this.backendFor(sessionId)).includes(mode)) {
      return { ok: false, error: '这个运行时不支持该权限模式', code: 'permission_mode_unknown' };
    }
    const availability = this.availability(this.cwdFor(sessionId), this.backendFor(sessionId));
    if (mode === 'bypassPermissions' && availability.bypassDisabled) {
      return { ok: false, error: '这个项目的设置禁用了 bypass 权限模式', code: 'permission_mode_disabled' };
    }
    if (mode === 'auto' && availability.autoDisabled) {
      return { ok: false, error: '这个项目的设置禁用了 Auto 模式', code: 'permission_mode_disabled' };
    }
    const entry = this.activeEntry(sessionId);
    if (entry && !entry.endedAt) {
      return (await this.applyEntryMode(entry, mode))
        ? { ok: true }
        : { ok: false, error: '权限模式没有生效', code: 'permission_mode_not_applied' };
    }

    const stored = getSessionState(sessionId);
    const observed = this.observedMode(sessionId);
    const nextMode = normalizeStartMode(mode, availability);
    let base: PermissionMode | null = null;
    if (nextMode === 'plan') {
      const candidates = [
        this.sessionModes.get(sessionId),
        stored.permissionMode,
        observed?.mode,
        stored.planBaseMode,
        observed?.planBaseMode,
      ];
      const known = candidates.find((value): value is PermissionMode => isPermissionMode(value) && value !== 'plan');
      base = normalizeStartMode(known ?? 'default', availability);
    }
    const bypassAvailable =
      stored.bypassAvailable === true || observed?.bypassAvailable === true || startBypassAvailable(nextMode, base);
    // Publish the choice before awaiting the file: a send that arrives while
    // the write is in flight must launch under this mode, not the one still on
    // disk. A failed write leaves the in-process choice in place; the error
    // already tells the user it will not survive a restart.
    this.sessionModes.set(sessionId, nextMode);
    let written: boolean;
    try {
      written = await this.persistMode(sessionId, nextMode, base, bypassAvailable);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '保存会话权限模式失败',
        code: 'permission_mode_persist_failed',
      };
    }
    if (written) {
      this.callbacks.broadcast({
        type: 'session_mode',
        sessionId,
        permissionMode: nextMode,
        planBaseMode: base,
      });
    }
    return { ok: true };
  }

  /**
   * Leave plan the way the CLI does: bypass when this session has used it,
   * otherwise auto, otherwise acceptEdits. The target depends on the project's
   * settings, so the server computes it instead of the card.
   */
  async exitPlan(
    sessionId: string | null,
    runId?: string | null,
  ): Promise<{ ok: true } | { ok: false; error: string; code: ServerErrorCode }> {
    if (sessionId && this.callbacks.refreshSessionMeta) await this.ensureSessionMeta(sessionId);
    const entry = runId ? this.runs.get(runId) : sessionId ? this.activeEntry(sessionId) : null;
    if (entry && !entry.endedAt) {
      if (entry.permissionMode !== 'plan') {
        return { ok: false, error: '当前不在计划模式', code: 'exit_plan_not_in_plan' };
      }
      const target = this.supportedMode(
        entry.backend,
        planResumeMode(entry.bypassAvailable === true, this.availability(entry.cwd, entry.backend)),
      );
      return (await this.applyEntryMode(entry, target))
        ? { ok: true }
        : { ok: false, error: '权限模式没有生效', code: 'permission_mode_not_applied' };
    }
    if (!sessionId) return { ok: false, error: '会话不存在', code: 'session_missing' };
    const stored = getSessionState(sessionId);
    const observed = this.observedMode(sessionId);
    const current =
      this.sessionModes.get(sessionId) ??
      (isPermissionMode(stored.permissionMode) ? stored.permissionMode : observed?.mode);
    if (current !== 'plan') {
      return { ok: false, error: '当前不在计划模式', code: 'exit_plan_not_in_plan' };
    }
    const availability = this.availability(this.cwdFor(sessionId), this.backendFor(sessionId));
    const bypassAvailable = stored.bypassAvailable === true || observed?.bypassAvailable === true;
    const target = this.supportedMode(this.backendFor(sessionId), planResumeMode(bypassAvailable, availability));
    // Same ordering rule as setSessionMode: a send racing this write starts
    // under the target, and a failed write leaves the in-process choice.
    this.sessionModes.set(sessionId, target);
    let written: boolean;
    try {
      written = await this.persistMode(sessionId, target, null, bypassAvailable);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '保存会话权限模式失败',
        code: 'permission_mode_persist_failed',
      };
    }
    if (written)
      this.callbacks.broadcast({ type: 'session_mode', sessionId, permissionMode: target, planBaseMode: null });
    return { ok: true };
  }

  async setModel(runId: string, model: string): Promise<boolean> {
    const entry = this.runs.get(runId);
    if (!entry) return false;
    await entry.handle.setModel(model);
    entry.model = model;
    this.broadcastRunStatus(entry);
    return true;
  }

  async setEffort(runId: string, effort: string | null): Promise<boolean> {
    const entry = this.runs.get(runId);
    if (!entry || !entry.handle.setEffort) return false;
    const previousEffort = entry.effort;
    const previousPreferred = entry.preferredEffort;
    const applied = await entry.handle.setEffort(effort);
    entry.preferredEffort = effort;
    if (applied !== undefined) entry.effort = applied;
    if (entry.sessionId) {
      this.sessionEfforts.set(entry.sessionId, effort);
      this.callbacks.onEffortChanged?.(entry.sessionId, {
        preferredEffort: effort,
        ...(applied !== undefined ? { effort: applied } : {}),
      });
    }
    if (entry.effort !== previousEffort || entry.preferredEffort !== previousPreferred) {
      this.callbacks.broadcast({
        type: 'effort_update',
        runId,
        sessionId: entry.sessionId,
        ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
        preferredEffort: effort,
      });
    }
    return true;
  }

  async setFastMode(runId: string, fastMode: boolean | null): Promise<boolean> {
    const entry = this.runs.get(runId);
    if (!entry || !entry.handle.setFastMode) return false;
    const previousFastMode = entry.fastMode;
    const previousPreferred = entry.preferredFastMode;
    const applied = await entry.handle.setFastMode(fastMode);
    entry.preferredFastMode = fastMode;
    if (applied !== undefined) entry.fastMode = applied;
    if (entry.sessionId) {
      this.sessionFastModes.set(entry.sessionId, fastMode);
      this.callbacks.onOptionsChanged?.(entry.sessionId, {
        preferredFastMode: fastMode,
        ...(applied !== undefined ? { fastMode: applied } : {}),
      });
    }
    if (entry.fastMode !== previousFastMode || entry.preferredFastMode !== previousPreferred) {
      this.callbacks.broadcast({
        type: 'effort_update',
        runId,
        sessionId: entry.sessionId,
        ...(entry.fastMode !== undefined ? { fastMode: entry.fastMode } : {}),
        preferredFastMode: fastMode,
      });
    }
    return true;
  }

  async setUltracode(runId: string, ultracode: boolean | null): Promise<boolean> {
    const entry = this.runs.get(runId);
    if (!entry || !entry.handle.setUltracode) return false;
    const previousUltracode = entry.ultracode;
    const previousPreferred = entry.preferredUltracode;
    const applied = await entry.handle.setUltracode(ultracode);
    entry.preferredUltracode = ultracode;
    if (applied !== undefined) entry.ultracode = applied;
    if (entry.sessionId) {
      this.sessionUltracodes.set(entry.sessionId, ultracode);
      this.callbacks.onOptionsChanged?.(entry.sessionId, {
        preferredUltracode: ultracode,
        ...(applied !== undefined ? { ultracode: applied } : {}),
      });
    }
    if (entry.ultracode !== previousUltracode || entry.preferredUltracode !== previousPreferred) {
      this.callbacks.broadcast({
        type: 'effort_update',
        runId,
        sessionId: entry.sessionId,
        ...(entry.ultracode !== undefined ? { ultracode: entry.ultracode } : {}),
        preferredUltracode: ultracode,
      });
    }
    return true;
  }

  async getContextUsage(runId: string, detail: 'summary' | 'full' = 'summary'): Promise<ContextUsage | null> {
    return this.runs.get(runId)?.handle.getContextUsage(detail) ?? null;
  }

  /**
   * Re-run the harness's initialize handshake for an active run. Model/command
   * lists only exist while a query is alive; idle sessions fall back to the
   * persisted per-cwd cache.
   */
  async refreshCapabilities(cwd: string, runId?: string): Promise<CapabilitiesPayload | null> {
    let entry: RunEntry | undefined;
    if (runId) {
      entry = this.runs.get(runId);
    } else {
      for (const run of this.runs.values()) {
        if (run.cwd === cwd && run.status !== 'idle') {
          entry = run;
          break;
        }
      }
    }
    if (!entry) return null;
    const mapped = await entry.handle.reinitialize();
    if (!mapped) return null;
    // The list belongs to the run's own runtime; writing it to the default
    // backend's slot would hand a Codex session Claude Code's models.
    const models = mergeModelCapabilities(getCapabilities(entry.cwd, entry.backend).models, mapped.models);
    setCapabilities(entry.cwd, models, mapped.commands, mapped.agents, entry.backend);
    this.callbacks.broadcast({
      type: 'models_update',
      backend: entry.backend,
      cwd: entry.cwd,
      models,
    });
    this.callbacks.broadcast({
      type: 'commands_update',
      backend: entry.backend,
      cwd: entry.cwd,
      commands: mapped.commands,
    });
    return { ...mapped, models };
  }

  async waitForIdle(sessionId: string, timeoutMs = 30_000): Promise<boolean> {
    const started = Date.now();
    while (this.runBySession.has(sessionId)) {
      if (Date.now() - started > timeoutMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return true;
  }

  snapshots(options: { replayBudgetBytes?: number } = {}): RunSnapshot[] {
    return this.budgetedSnapshots([...this.runs.values()], options);
  }

  /** The live runs of one session, for a client that just started viewing it. */
  liveSnapshots(sessionId: string, options: { replayBudgetBytes?: number } = {}): RunSnapshot[] {
    return this.budgetedSnapshots(
      [...this.runs.values()].filter((entry) => !entry.endedAt && entry.sessionId === sessionId),
      options,
    );
  }

  /**
   * Wire snapshots share one replay byte budget across the frame, split
   * fairly across the remaining runs with unused shares carried forward. Only
   * the `hello` / `run_snapshot` paths use this; resync keeps `snapshotOf`.
   */
  private budgetedSnapshots(entries: RunEntry[], options: { replayBudgetBytes?: number }): RunSnapshot[] {
    let remaining = Math.max(0, Math.floor(options.replayBudgetBytes ?? WIRE_SNAPSHOT_BUDGET_BYTES));
    let runsLeft = entries.length;
    const snapshots: RunSnapshot[] = [];
    for (const entry of entries) {
      const share = runsLeft > 0 ? Math.floor(remaining / runsLeft) : 0;
      const { snapshot, usedBytes } = this.wireSnapshotOf(entry, share);
      remaining = Math.max(0, remaining - usedBytes);
      runsLeft -= 1;
      snapshots.push(snapshot);
    }
    return snapshots;
  }

  /**
   * A wire snapshot keeps complete metadata but only the newest replay suffix
   * that fits the run's share: `seedItems` first, then events from the tail.
   * Stops at the first event that does not fit so `events` stays a contiguous
   * suffix; an oversized newest event leaves `events` empty.
   */
  private wireSnapshotOf(entry: RunEntry, replayBudgetBytes: number): { snapshot: RunSnapshot; usedBytes: number } {
    const budget = Math.max(0, Math.floor(replayBudgetBytes));
    let usedBytes = 0;
    let truncated = false;
    let seedItems: RunSnapshot['seedItems'];
    if (entry.seedItem) {
      const seedBytes = Buffer.byteLength(JSON.stringify([entry.seedItem]));
      if (usedBytes + seedBytes <= budget) {
        seedItems = [entry.seedItem];
        usedBytes += seedBytes;
      } else {
        truncated = true;
      }
    }
    let start = entry.events.length;
    for (let index = entry.events.length - 1; index >= 0; index -= 1) {
      const eventBytes = Buffer.byteLength(JSON.stringify(entry.events[index]!)) + 1;
      if (usedBytes + eventBytes > budget) break;
      usedBytes += eventBytes;
      start = index;
    }
    if (start > 0) truncated = true;
    const snapshot: RunSnapshot = {
      ...this.snapshotBaseOf(entry),
      ...(seedItems ? { seedItems } : {}),
      events: start === entry.events.length ? [] : entry.events.slice(start),
      ...(truncated ? { truncated: true as const } : {}),
    };
    return { snapshot, usedBytes };
  }

  private snapshotOf(entry: RunEntry): RunSnapshot {
    return {
      ...this.snapshotBaseOf(entry),
      ...(entry.seedItem ? { seedItems: [entry.seedItem] } : {}),
      events: entry.events.slice(),
    };
  }

  private snapshotBaseOf(entry: RunEntry): Omit<RunSnapshot, 'events' | 'seedItems' | 'truncated'> {
    const rawTasks = entry.tasks ?? [];
    const endedAt = entry.endedAt;
    // A runtime may keep background work alive after the turn ends (the run
    // stays only as its inventory keeper). Those tasks are still live and
    // must reach a reconnecting window; settle only when the handle no longer
    // owns anything.
    const tasks =
      endedAt && this.liveTaskCount(entry) === 0 && rawTasks.some((task) => task.status === 'running')
        ? rawTasks.map((task) =>
            task.status === 'running'
              ? { ...task, status: 'stopped' as const, endedAt: task.endedAt ?? endedAt }
              : task,
          )
        : rawTasks;
    const pendingGoal =
      this.usesTranscriptGoal(entry.backend) &&
      (entry.sessionId ? this.goalPending.has(entry.sessionId) : Boolean(entry.pendingGoalDraft));
    return {
      runId: entry.runId,
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      startedAt: entry.startedAt,
      turnStartedAt: entry.clock.turnStartedAt,
      turnActiveMs: activeMsAt(entry.clock, Date.now()),
      currentTurnId: entry.turnUuid,
      ...(entry.stage ? { stage: entry.stage } : {}),
      status: entry.status,
      ...(entry.paused ? { paused: true } : {}),
      // Pending hides the old goal entirely; otherwise absent means unknown
      // and `null` is a known cleared goal.
      ...(pendingGoal
        ? { goalPending: true as const }
        : entry.sessionId && this.sessionGoals.has(entry.sessionId)
          ? { goal: this.sessionGoals.get(entry.sessionId) ?? null }
          : {}),
      ...(entry.permissionMode ? { permissionMode: entry.permissionMode } : {}),
      ...(entry.planBaseMode !== undefined ? { planBaseMode: entry.planBaseMode } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
      ...(entry.fastMode !== undefined ? { fastMode: entry.fastMode } : {}),
      ...(entry.ultracode !== undefined ? { ultracode: entry.ultracode } : {}),
      ...(entry.ultracodeAvailable !== undefined ? { ultracodeAvailable: entry.ultracodeAvailable } : {}),
      ...(entry.editFrom ? { editFrom: entry.editFrom } : {}),
      ...(entry.editFromAt ? { editFromAt: entry.editFromAt } : {}),
      tasks,
      permissions: [...entry.permissions.values()],
      questions: [...entry.questions.values()],
      approvals: [...entry.approvals.values()],
      ...(entry.costUsd !== undefined ? { costUsd: entry.costUsd } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      ...(entry.aborted !== undefined ? { aborted: entry.aborted } : {}),
      ...(entry.context ? { context: entry.context } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      seq: entry.seq,
    };
  }

  pendingApprovals(): ApprovalRequest[] {
    // A finished run may stay in `runs` for the snapshot cleanup window; its
    // cards are settled and must not be replayed to a reconnecting window.
    return [...this.runs.values()].flatMap((entry) => (entry.endedAt ? [] : [...entry.approvals.values()]));
  }

  pendingQuestions(): PendingQuestion[] {
    return [...this.runs.values()].flatMap((entry) => (entry.endedAt ? [] : [...entry.questions.values()]));
  }

  shutdown(): void {
    if (this.shutdownDone) return;
    this.shutdownDone = true;
    this.unsubscribeDispatchResumed?.();
    this.unsubscribeDispatchResumed = null;
    // Flush a pending debounced queue save before the process exits; otherwise
    // changes made in the last 150 ms would be lost on restart.
    if (this.queueSaveTimer) {
      clearTimeout(this.queueSaveTimer);
      this.queueSaveTimer = null;
      this.persistQueues();
    }
    const active = this.openRunCount();
    if (active > 0) this.baseLog.warn('abort_all', { reason: 'shutdown_sync', active });
    for (const entry of this.runs.values()) {
      if (entry.sessionId) this.bumpGoalGeneration(entry.sessionId);
      if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
      this.clearSessionRefresh(entry);
      this.closeLiveRun(entry);
      entry.activityState?.itemTurns.clear();
      try {
        entry.handle.abort();
      } catch {
        /* ignore */
      }
    }
    for (const accumulator of this.liveRuns.values()) accumulator.clear();
    this.liveRuns.clear();
    this.writeback.flush();
    this.spool.close();
    this.runs.clear();
    this.runBySession.clear();
    this.relocating.clear();
  }
}
