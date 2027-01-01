import { randomUUID } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type {
  ContextUsage,
  ImageRef,
  RunStage,
  ServerErrorCode,
  ServerMsg,
  SubagentStatus,
  UserQuestion,
} from '@hermit/protocol';
import { isKnownEffortLevel } from '@hermit/protocol';
import type { UserDialogResult } from '@anthropic-ai/claude-agent-sdk';
import type { CapabilitiesPayload, RunHandle, RunOptions } from './harness.js';
import { mapSdkCapabilities, mapSkillNames } from '../claude/capabilities.js';
import { exitPlanInput, resolvePlanPayload } from '../claude/plan-file.js';
import type { PlanPayload } from '../claude/plan-file.js';
import { parseForkedSkillLaunches, stripLaunchRecords } from '../claude/subagents.js';
import { normalizeQuestions } from '../claude/questions.js';
import { parseSkillInvocation, skillTitleSeed } from '../claude/title-seed.js';
import { createClaudeSpawner } from '../process/claude-spawn.js';
import { saveAttachmentBase64Async } from '../state/attachments.js';
import { BackgroundTaskTracker } from './background-tasks.js';
import type { BackgroundTaskSource } from './task-source.js';
import { readTaskOutputFile, rememberTaskOutputFile } from './task-outputs.js';
import { normalizeContextUsage, fallbackContextFromResult } from './context.js';
import { isSubagentFrame, parseActiveGoal, parseInformational, parseSessionInit } from './events.js';
import { isPersistentAllow, permissionAskMeta, persistedAllowUpdates } from './permission-ask.js';
import { WAKE_HARD_LIMIT_MS, WakeObligation } from './wake-obligation.js';
import { errorMessage } from '../coded-error.js';
import { createLogger } from '../logging/index.js';
import { notificationPreview } from './notification-preview.js';
import { toSdkSystemPrompt } from './prompt.js';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { InputQueue, buildUserMessage, buildUserMessageSync } from './user-messages.js';
import { needsReferenceContext, resolveReferenceContext, type ReferenceContextOutcome } from './reference-context.js';

// Kept on this module because callers and tests use it alongside the runner.
export { toSdkSystemPrompt };

interface PermissionResultLike {
  behavior: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
  updatedPermissions?: unknown[];
  message?: string;
  /** The CLI records this instead of inferring every host answer as temporary. */
  decisionClassification?: 'user_temporary' | 'user_permanent' | 'user_reject';
}

interface PendingPermission {
  resolve: (result: PermissionResultLike) => void;
  suggestions?: unknown[];
  /** Mirrors the card: only a rule the CLI would persist may be written. */
  canPersistAllow: boolean;
}

interface PendingQuestion {
  input: Record<string, unknown>;
  resolve: (result: PermissionResultLike) => void;
}

interface PendingApproval {
  id: string;
  key: string;
  request: Extract<ServerMsg, { type: 'approval_request' }>['approvals'][number];
  dialogResolvers: ((result: UserDialogResult) => void)[];
  permissionResolvers: ((result: PermissionResultLike) => void)[];
}

/** One model turn the CLI has not settled with a result yet. */
interface TurnSlot {
  /** UI turn id the frames of this model turn belong to. */
  turnId: string;
  /** Client prompt uuid that opened it; `null` for an implicit wake turn. */
  promptUuid: string | null;
  /** Client uuids disclosed by a result's `user_message_uuids`. */
  aliases: Set<string>;
  /** Monotonic registration order; the cursor only moves forward. */
  seq: number;
  /** Closed by a result; kept in `slotByUuid` for late first frames. */
  closed: boolean;
}

/**
 * `getSettings()` is a runtime control request the public SDK type does not
 * declare yet. Keep the shape narrow and tolerate a missing method.
 */
interface SettingsCapable {
  getSettings?: () => Promise<{
    applied?: {
      effort?: unknown;
      ultracode?: unknown;
      ultracodeRequested?: unknown;
      ultracodeAvailable?: unknown;
    } | null;
    effective?: {
      fastMode?: unknown;
    } | null;
  } | null>;
}

interface AppliedOptions {
  effort?: string | null;
  fastMode?: boolean;
  ultracode?: boolean;
  ultracodeRequested?: boolean;
  ultracodeAvailable?: boolean;
}

/** A turn-end option reconciliation must never hold the finished turn open. */
const OPTIONS_READ_TIMEOUT_MS = 500;

async function readOptionsState(
  stream: ReturnType<typeof query> | null,
  options?: { timeoutMs?: number; onTimeout?: () => void },
): Promise<AppliedOptions | null> {
  if (!stream) return null;
  const getSettings = (stream as unknown as SettingsCapable).getSettings;
  if (typeof getSettings !== 'function') return null;
  try {
    const pending = getSettings.call(stream);
    const result =
      options?.timeoutMs === undefined
        ? await pending
        : await withTimeout(pending, options.timeoutMs, 'options_read_timeout').catch((error: unknown) => {
            if (error instanceof Error && error.message === 'options_read_timeout') options.onTimeout?.();
            throw error;
          });
    const applied = result?.applied;
    if (!applied || typeof applied !== 'object') return null;
    // The CLI's own report is authoritative for what it applied; a gateway may
    // name a level Hermit has never heard of.
    const effort = applied.effort === null ? null : typeof applied.effort === 'string' ? applied.effort : undefined;
    // `fastMode` lives in effective settings; its absence means the runtime's
    // standard speed rather than an unread value.
    const effective = result?.effective;
    const fastMode = effective && typeof effective === 'object' ? effective.fastMode === true : undefined;
    return {
      ...(effort !== undefined ? { effort } : {}),
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(typeof applied.ultracode === 'boolean' ? { ultracode: applied.ultracode } : {}),
      ...(typeof applied.ultracodeRequested === 'boolean' ? { ultracodeRequested: applied.ultracodeRequested } : {}),
      ...(typeof applied.ultracodeAvailable === 'boolean' ? { ultracodeAvailable: applied.ultracodeAvailable } : {}),
    };
  } catch {
    return null;
  }
}

const MAX_RESULT_PREVIEW = 20000;

/**
 * The stop request failed because the task is no longer the CLI's: it settled
 * between the panel's last snapshot and this click, or the query is closing.
 * The reader wanted it stopped and it is; that is not an error. Anything else
 * (a broken control channel, an unsupported CLI) still fails visibly.
 */
function isTaskGoneError(error: unknown): boolean {
  const message = errorMessage(error ?? '').toLowerCase();
  return (
    /(task|agent)[^.]{0,40}(not found|unknown|already (stopped|completed|finished|ended)|no longer (running|exists|tracked|active))/.test(
      message,
    ) || /(query|process)[^.]{0,30}(closed|not active|has exited|exited)/.test(message)
  );
}

/** Task bookkeeping says nothing about whether the model was called. */
const TASK_BOOKKEEPING_SUBTYPES = new Set([
  'task_started',
  'task_updated',
  'task_progress',
  'task_notification',
  'background_tasks_changed',
]);

/**
 * A frame that proves the CLI is still working on an owed wake: model output,
 * a message row, or a status/compaction frame. It extends the guard but does
 * not answer the debt — only `beginTurn` does.
 */
function isWakeProgress(msg: Record<string, any>): boolean {
  if (msg.type === 'stream_event' || msg.type === 'assistant' || msg.type === 'user' || msg.type === 'result') {
    return true;
  }
  return msg.type === 'system' && !TASK_BOOKKEEPING_SUBTYPES.has(String(msg.subtype ?? ''));
}

/**
 * How long an interrupt may go unanswered before the run is closed for real.
 * The CLI answers with the cut turn's result almost immediately; this only
 * releases a run whose stop request was lost.
 */
const INTERRUPT_TIMEOUT_MS = 5_000;
/**
 * How long a paused run waits when nothing is owed: the user stopped its last
 * background task, or the CLI dropped the task without a notification. A
 * natural settlement owes a wake and gets the full guard instead.
 */
const STOP_SETTLE_MS = 3_000;
/** The CLI answers `get_task_output` immediately; a lost control request must not hang the panel. */
const TASK_OUTPUT_TIMEOUT_MS = 15_000;
/** One auxiliary model call; a stuck title request must not pin the run. */
const TITLE_TIMEOUT_MS = 15_000;
/**
 * How long Claude Code may take from spawn until the first prompt is handed
 * over. Covers the whole startup window (init + best-effort MCP wait) with
 * headroom; after release the deadline is cleared and model output is not
 * bounded by it.
 */
export const CLAUDE_STARTUP_TIMEOUT_MS = 30_000;
/** Total best-effort budget for waiting on the run's MCP servers at startup. */
export const CLAUDE_MCP_TOTAL_TIMEOUT_MS = 5_000;
/** One `mcpServerStatus()` request; capped by the remaining MCP budget. */
export const CLAUDE_MCP_STATUS_TIMEOUT_MS = 2_000;

/** The SDK method exists at runtime but is not in the public Query type yet. */
interface TaskOutputCapable {
  getTaskOutput?: (taskId: string) => Promise<{
    output: string;
    total_bytes: number;
    truncated: boolean;
  }>;
}

/** Runtime-only control request: ask the CLI for a session title and persist it. */
interface TitleCapable {
  generateSessionTitle?: (description: string, options?: { persist?: boolean }) => Promise<string | null>;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message = 'get_task_output timed out'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

type ProbeOutcome<T> =
  | { kind: 'value'; value: T }
  | { kind: 'error'; error: unknown }
  | { kind: 'timeout' }
  | { kind: 'stopped' };

/**
 * Await a startup probe with its own timeout and a stop signal. The probe's
 * handlers are always attached, so a result that arrives after the timeout is
 * ignored without becoming an unhandled rejection.
 */
function probeWithTimeout<T>(promise: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<ProbeOutcome<T>> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (outcome: ProbeOutcome<T>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };
    const onAbort = () => finish({ kind: 'stopped' });
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish({ kind: 'timeout' }), Math.max(0, timeoutMs));
    timer.unref?.();
    promise.then(
      (value) => finish({ kind: 'value', value }),
      (error: unknown) => finish({ kind: 'error', error }),
    );
    if (signal.aborted) finish({ kind: 'stopped' });
  });
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    function onAbort() {
      finish();
    }
    function finish() {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    timer = setTimeout(finish, Math.max(0, ms));
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function preview(value: string): string {
  return value.length > MAX_RESULT_PREVIEW ? value.slice(0, MAX_RESULT_PREVIEW) + '\n…' : value;
}

function uniqueValues<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function resultToText(content: unknown): string {
  if (typeof content === 'string') return preview(content);
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'image') parts.push('[image]');
  }
  return preview(parts.join('\n'));
}

async function imagesFromToolResult(content: unknown): Promise<ImageRef[]> {
  if (!Array.isArray(content)) return [];
  const images: ImageRef[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const value = block as Record<string, unknown>;
    if (value.type !== 'image') continue;
    const source = value.source as Record<string, unknown> | undefined;
    if (!source || source.type !== 'base64' || typeof source.data !== 'string') continue;
    const image = await saveAttachmentBase64Async(
      source.data,
      typeof source.media_type === 'string' ? source.media_type : undefined,
    );
    if (image) images.push(image);
  }
  return images;
}

/**
 * Claude Code's "Chat about this" deny message: the tool call is refused, but
 * whatever the user had picked and noted goes back so the model can pick the
 * topic up instead of re-asking blindly.
 */
function clarifyMessage(
  questions: UserQuestion[],
  answers?: Record<string, string> | null,
  annotations?: Record<string, { preview?: string; notes?: string }>,
): string {
  const lines = [
    'The user wants to clarify these questions.',
    'This means they may have additional information, context or questions for you.',
    'Take their response into account and then reformulate the questions if appropriate.',
    'Start by asking them what they would like to clarify.',
    '',
    'Questions asked:',
  ];
  for (const question of questions) {
    const answer = answers?.[question.question]?.trim();
    const notes = annotations?.[question.question]?.notes?.trim();
    lines.push(question.question);
    lines.push(`Answer: ${answer || '(No answer provided)'}`);
    if (notes) lines.push(`User notes: ${notes}`);
  }
  return lines.join('\n');
}

function hashText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function startClaudeRun(options: RunOptions): RunHandle {
  const { runId, emit } = options;
  const controller = new AbortController();
  let sessionId = options.sessionId;
  /** A fresh conversation under a stale origin record's id: adopt on first init. */
  let freshSessionPending = options.freshSession === true;
  let aborted = false;
  /**
   * An interrupt was issued and the cut turn's `result` has not been consumed.
   * Late model frames from that turn must not clear `aborted` before the
   * result settles the turn's attribution.
   */
  let interruptPending = false;
  let ended = false;
  /**
   * One-way terminal stop: once a run is aborted, closed or ends, pending
   * reference reads and message assembly must stop writing into the SDK queue.
   */
  const stop = new AbortController();
  const isStopped = (): boolean => stop.signal.aborted;
  /** Each stop cuts only the generation it interrupted; later steers get a new one. */
  let turnGeneration = 0;
  let generationController = new AbortController();
  const generationControllers = new Set<AbortController>([generationController]);
  const captureGeneration = (): { generation: number; controller: AbortController } => ({
    generation: turnGeneration,
    controller: generationController,
  });
  const advanceTurnGeneration = () => {
    const previous = generationController;
    turnGeneration += 1;
    generationController = new AbortController();
    generationControllers.delete(previous);
    generationControllers.add(generationController);
    previous.abort();
  };
  const markStopped = () => {
    if (!stop.signal.aborted) stop.abort();
    for (const controller of generationControllers) controller.abort();
    generationControllers.clear();
  };
  /** `turn_end` has been emitted; late background reads must not emit after it. */
  let turnClosed = false;
  let sawResult = false;
  /** The run was closed by force (stdin closed, process aborted), as opposed to
   * an interrupt that only ends the turn. */
  let hardAborted = false;
  /** False until `firstPrompt` is handed to the CLI; see `interrupt`. */
  let firstPromptDelivered = false;
  /** The CLI process exited; exit races stop waiting on readiness. */
  let clientExited = false;
  /** The SDK stream reader ended (normally or with an error). */
  let streamEnded = false;
  /** Whether the startup exit diagnostic was already written for this run. */
  let startupExitLogged = false;
  /**
   * Resolves once startup must stop waiting (process exit, stream end or
   * transport abort); readiness probes and sleeps race it so an exit does not
   * wait for a stuck probe.
   */
  const halt = new AbortController();
  let halted = false;
  const noteHalt = () => {
    if (halted) return;
    halted = true;
    halt.abort();
  };
  if (controller.signal.aborted) noteHalt();
  else controller.signal.addEventListener('abort', noteHalt, { once: true });
  /** Last successful reply in this run, carried to the closing turn_end. */
  let lastReplyPreview: string | undefined;
  /** A new session gets at most one native title request. */
  let titleRequested = false;
  let stream: ReturnType<typeof query> | null = null;
  const startupTimeoutMs = options.startupTimeoutMs ?? CLAUDE_STARTUP_TIMEOUT_MS;
  const mcpTotalTimeoutMs = options.mcpTotalTimeoutMs ?? CLAUDE_MCP_TOTAL_TIMEOUT_MS;
  const mcpStatusTimeoutMs = options.mcpStatusTimeoutMs ?? CLAUDE_MCP_STATUS_TIMEOUT_MS;
  /** Startup bootstrap running alongside the frame reader. */
  let bootstrap: Promise<void> = Promise.resolve();
  let permissionMode = options.permissionMode;
  /** Hermit's requested effort; undefined means the CLI should resolve it. */
  let preferredEffort = options.effort;
  /** Hermit's fast-mode and Ultracode choices; null/undefined means no override. */
  let preferredFastMode = options.fastMode;
  let preferredUltracode = options.ultracode;
  /** Last applied options already broadcast, for change detection. */
  let lastEffort: string | null | undefined;
  let lastFastMode: boolean | undefined;
  let lastUltracode: boolean | undefined;
  let lastUltracodeAvailable: boolean | undefined;
  /** Diagnostics: last CLI stderr bytes and how its process ended. */
  let readStderr: () => string = () => '';
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const clip = (text: string, limit = 2000): string => (text.length > limit ? `…${text.slice(-limit)}` : text);
  /** Keep tokens that a chatty CLI or MCP server may have echoed out of the log. */
  const redact = (text: string): string =>
    text
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[redacted]')
      .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, 'Bearer [redacted]')
      .replace(
        /\b([A-Z0-9_]*(?:API_?KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_?KEY|PASSWORD|PASSWD|SECRET)[A-Z0-9_]*=)\S+/gi,
        '$1[redacted]',
      );
  const tail = (): string => clip(redact(readStderr()));
  /**
   * The turn the SDK events belong to. A message sent with `now` cuts the
   * running request, so it opens a turn of its own — the same way a new prompt
   * does — and the handler moves this before the next assistant event.
   */
  let turnId = options.turnUuid;
  /**
   * Every line carries the run, the session it adopted and the turn it was on.
   * The session id arrives with `init` and a steer moves the turn, so the
   * child logger is rebuilt when either changes.
   */
  const logBase = createLogger({ runId, backend: 'claude-code' }, 'run');
  let boundKey = '';
  let boundLog = logBase;
  const log = (
    event: string,
    detail?: Record<string, unknown>,
    logOptions?: { turnId?: string; level?: 'info' | 'warn' },
  ) => {
    // Diagnostics must never change how a run behaves.
    try {
      const eventTurnId = logOptions?.turnId ?? turnId;
      const key = `${sessionId ?? ''}\u0000${eventTurnId}`;
      if (key !== boundKey) {
        boundKey = key;
        boundLog = logBase.child({ ...(sessionId ? { sessionId } : {}), turnId: eventTurnId });
      }
      if (logOptions?.level === 'warn') boundLog.warn(event, detail);
      else boundLog.info(event, detail);
    } catch {
      /* ignore */
    }
  };
  /** Observable startup progress; forward-only and logged once per transition. */
  const stageOrder: Record<RunStage, number> = { starting: 0, preparing: 1, running: 2 };
  let reportedStage: RunStage | null = null;
  const runStartedAt = Date.now();
  const reportStage = (stage: RunStage): void => {
    if (ended || hardAborted) return;
    if (reportedStage !== null && stageOrder[stage] <= stageOrder[reportedStage]) return;
    const from = reportedStage;
    reportedStage = stage;
    log('run_stage', { from, to: stage, elapsedMs: Date.now() - runStartedAt });
    options.onStage?.(stage);
  };
  /** One line per terminal turn, plus the CLI tail when something went wrong. */
  const logTurnEnd = (detail: { reason: string; aborted?: boolean; error?: string; errorCode?: ServerErrorCode }) => {
    const failed = typeof detail.error === 'string';
    log('turn_end', {
      reason: detail.reason,
      aborted: detail.aborted === true,
      error: detail.error,
      ...(detail.errorCode ? { errorCode: detail.errorCode } : {}),
      exit: exitInfo,
      ...(failed ? { stderr: tail() } : {}),
    });
  };
  /** Record a process exit or stream close before the prompt was handed over. */
  const logStartupExitBeforeReady = (reason: 'client_exit' | 'stream_closed' | 'stream_error') => {
    if (startupExitLogged || firstPromptDelivered || ended) return;
    startupExitLogged = true;
    log('startup_exit_before_ready', {
      stage: reportedStage ?? 'starting',
      reason,
      elapsedMs: Date.now() - runStartedAt,
      exit: exitInfo,
    });
  };
  const markStreamEnded = (reason: 'stream_closed' | 'stream_error') => {
    if (streamEnded) return;
    streamEnded = true;
    logStartupExitBeforeReady(reason);
    noteHalt();
  };

  /**
   * The failure a `result` reported, in the shape `turn_end` carries. The same
   * result can either end the run or pause it on background work; both must
   * read the failure the same way. `interrupted` says whether that result
   * belongs to the turn an interrupt cut; its non-success result is not a
   * failure. A later turn's result is not suppressed by that earlier stop.
   */
  const resultFailure = (
    msg: Record<string, any>,
    interrupted: boolean,
  ): { error: string; errorCode?: ServerErrorCode; detail?: string } | null => {
    if (interrupted || (msg.subtype === 'success' && msg.is_error !== true)) return null;
    const sdkError =
      msg.result !== undefined && msg.result !== null && String(msg.result).trim()
        ? String(msg.result)
        : Array.isArray(msg.errors) && msg.errors.filter(Boolean).length > 0
          ? msg.errors.filter(Boolean).join('; ')
          : undefined;
    const error = sdkError ?? `执行失败 (${msg.subtype})`;
    // Hermit words this failure itself, so it gets a code the UI can
    // translate. A message that came from the CLI stays raw.
    return sdkError ? { error } : { error, errorCode: 'execution_failed', detail: String(msg.subtype) };
  };

  /**
   * Report what the CLI will use next without treating a read failure as an
   * off state. Absent fields stay unknown and leave the last value alone.
   */
  const publishOptions = (state: AppliedOptions | null): void => {
    if (turnClosed || !state) return;
    const patch: {
      effort?: string | null;
      fastMode?: boolean;
      ultracode?: boolean;
      ultracodeAvailable?: boolean;
    } = {};
    if ('effort' in state && state.effort !== lastEffort) {
      lastEffort = state.effort;
      patch.effort = state.effort ?? null;
    }
    if (state.fastMode !== undefined && state.fastMode !== lastFastMode) {
      lastFastMode = state.fastMode;
      patch.fastMode = state.fastMode;
    }
    if (state.ultracode !== undefined && state.ultracode !== lastUltracode) {
      lastUltracode = state.ultracode;
      patch.ultracode = state.ultracode;
    }
    if (state.ultracodeAvailable !== undefined && state.ultracodeAvailable !== lastUltracodeAvailable) {
      lastUltracodeAvailable = state.ultracodeAvailable;
      patch.ultracodeAvailable = state.ultracodeAvailable;
    }
    if (Object.keys(patch).length === 0) return;
    emit({
      type: 'effort_update',
      runId,
      sessionId,
      ...patch,
    });
  };

  const requireStream = (): ReturnType<typeof query> => {
    if (!stream) throw new Error('运行尚未开始');
    return stream;
  };

  /**
   * Change effort while preserving Ultracode. Sending a different effortLevel
   * without the key would turn it off, and a getSettings failure must not be
   * mistaken for "off".
   */
  const applyEffort = async (effort: string | null): Promise<string | null | undefined> => {
    const active = requireStream();
    // The wire type is open (Codex has its own levels); the SDK's is not.
    if (effort !== null && !isKnownEffortLevel(effort)) throw new Error('未知的推理等级');
    const before = await readOptionsState(active);
    if (!before) throw new Error('无法读取当前推理等级');
    await active.applyFlagSettings({
      // Claude Code's SDK only knows its five levels; the guard above keeps a
      // Codex-only name from reaching it.
      effortLevel: effort,
      // Preserve a request that has not taken effect yet as well as one that
      // has: omitting the key would turn it off.
      ...(before.ultracode === true || before.ultracodeRequested === true ? { ultracode: true } : {}),
    });
    const after = await readOptionsState(active);
    publishOptions(after);
    return after && 'effort' in after ? after.effort : undefined;
  };

  const applyFastMode = async (fastMode: boolean | null): Promise<boolean | undefined> => {
    const active = requireStream();
    await active.applyFlagSettings({ fastMode });
    const after = await readOptionsState(active);
    publishOptions(after);
    return after?.fastMode;
  };

  const applyUltracode = async (ultracode: boolean | null): Promise<boolean | undefined> => {
    const active = requireStream();
    await active.applyFlagSettings({ ultracode });
    const after = await readOptionsState(active);
    publishOptions(after);
    return after?.ultracode;
  };

  const pendingPermissions = new Map<string, PendingPermission>();
  const pendingQuestions = new Map<string, PendingQuestion>();
  const approvals = new Map<string, PendingApproval>();
  const approvalByKey = new Map<string, PendingApproval>();

  interface CapturedGeneration {
    generation: number;
    controller: AbortController;
  }

  interface PreparedUserMessage {
    message: SDKUserMessage;
    outcome: ReferenceContextOutcome;
  }

  const logReferenceOutcome = (outcome: ReferenceContextOutcome, turnIdOverride?: string) => {
    if (outcome.kind === 'attached') {
      log(
        'reference_context_attached',
        {
          mentions: outcome.summary.mentions,
          bytes: outcome.summary.bytes,
          truncated: outcome.summary.truncated,
          unavailable: outcome.summary.unavailable,
          durationMs: outcome.durationMs,
        },
        turnIdOverride === undefined ? undefined : { turnId: turnIdOverride },
      );
    } else if (outcome.kind === 'failed') {
      log(
        'reference_context_failed',
        { reason: outcome.reason, durationMs: outcome.durationMs },
        turnIdOverride === undefined ? { level: 'warn' } : { level: 'warn', turnId: turnIdOverride },
      );
    }
  };

  const prepareUserMessage = async (
    text: string,
    images: ImageRef[],
    uuid: string,
    priority: 'now' | undefined,
    captured: CapturedGeneration,
    targetSessionId: string | null,
  ): Promise<PreparedUserMessage | null> => {
    const outcome = await resolveReferenceContext({
      text,
      sessionId: targetSessionId,
      prepare: options.referenceContext,
      stopSignal: captured.controller.signal,
      isStopped,
      timeoutMs: options.referenceContextTimeoutMs,
    });
    if (isStopped() || captured.controller.signal.aborted || outcome.kind === 'cancelled') return null;
    const referenceText = outcome.kind === 'attached' ? outcome.text : null;
    const message =
      images.length === 0
        ? buildUserMessageSync(text, images, targetSessionId, uuid, priority, referenceText)
        : await buildUserMessage(text, images, targetSessionId, uuid, priority, referenceText);
    if (!message || isStopped() || captured.controller.signal.aborted) return null;
    return { message, outcome };
  };

  const input = new InputQueue();
  /**
   * The first prompt owns the head of the queue from the start, so a steer or
   * queued message cannot jump ahead of it; `hold()` keeps the CLI from reading
   * it until the MCP servers have connected (see `waitForMcpReady`).
   */
  const firstGeneration = captureGeneration();
  const firstHasReferences = needsReferenceContext(options.text, options.referenceContext);
  const firstPrompt =
    !firstHasReferences && options.images.length === 0
      ? buildUserMessageSync(options.text, options.images, options.sessionId, options.turnUuid)
      : null;
  if (firstPrompt) input.push(firstPrompt);
  else {
    input.reserveHead(
      prepareUserMessage(
        options.text,
        options.images,
        options.turnUuid,
        undefined,
        firstGeneration,
        options.sessionId,
      ).then((prepared) => {
        if (!prepared || isStopped() || firstGeneration.controller.signal.aborted) return null;
        logReferenceOutcome(prepared.outcome);
        return prepared.message;
      }),
    );
  }
  input.hold();
  /** Serializes steered message assembly and landing in arrival order. */
  let steerChain: Promise<unknown> = Promise.resolve();
  let steerInFlight = 0;

  /**
   * Wait until every MCP server the CLI is connecting has left `pending`.
   *
   * The CLI starts MCP servers asynchronously and opens the first turn as soon
   * as stdin delivers a prompt. A prompt written right after spawn therefore
   * reaches it before those servers hand their tools over, and the whole turn's
   * tool set lacks them — the terminal waits for the servers before its first
   * request. `mcpServerStatus()` reads the CLI's own state; a CLI that predates
   * the control request, or a server that never settles, falls through to the
   * old behavior after a short ceiling instead of holding the turn. Each probe
   * is bounded by its own timeout (capped by the remaining budget), so one
   * stuck request falls back to releasing the prompt instead of pinning the
   * run in `preparing`.
   */
  const waitForMcpReady = async (client: ReturnType<typeof query>): Promise<void> => {
    const started = Date.now();
    const stopped = () => halt.signal.aborted || controller.signal.aborted || ended || clientExited || streamEnded;
    let timedOutAttempts = 0;
    let grantedTimeoutMs = 0;
    while (!stopped()) {
      // Charge each timed-out probe's granted timeout so timers that fire a
      // millisecond before Date.now() reaches the same instant cannot push
      // the total past the budget.
      const remaining = Math.min(mcpTotalTimeoutMs - (Date.now() - started), mcpTotalTimeoutMs - grantedTimeoutMs);
      if (remaining <= 0) break;
      const timeoutMs = Math.max(1, Math.min(mcpStatusTimeoutMs, remaining));
      let request: Promise<{ status?: string }[]>;
      try {
        request = Promise.resolve(client.mcpServerStatus());
      } catch {
        return;
      }
      const outcome = await probeWithTimeout(request, timeoutMs, halt.signal);
      if (stopped()) return;
      if (outcome.kind === 'stopped') return;
      if (outcome.kind === 'error') return;
      if (outcome.kind === 'timeout') {
        timedOutAttempts += 1;
        grantedTimeoutMs += timeoutMs;
        log('mcp_status_timeout', {
          stage: reportedStage ?? 'preparing',
          reason: 'status_timeout',
          timeoutMs,
          elapsedMs: Date.now() - runStartedAt,
          exit: exitInfo,
        });
        // A probe that was already clamped to the remaining total budget has
        // consumed it; timers can leave a stray millisecond, which must not
        // start another request.
        if (timeoutMs >= remaining) break;
        // A cold CLI control handshake can exceed one probe ceiling. Keep
        // retrying while the total budget lasts; each attempt is clamped to
        // the remaining budget, so startup never waits past it.
        continue;
      }
      const servers = outcome.value;
      if (!servers.some((server) => server.status === 'pending')) {
        const waitedMs = Date.now() - started;
        if (waitedMs >= 100 || timedOutAttempts > 0) log('mcp_ready', { waitedMs, servers: servers.length });
        return;
      }
      const wait = Math.min(50, mcpTotalTimeoutMs - (Date.now() - started));
      if (wait <= 0) break;
      await sleepAbortable(wait, halt.signal);
    }
    if (!stopped()) log('mcp_wait_timeout', { timeoutMs: mcpTotalTimeoutMs });
  };
  log('start', {
    cwd: options.cwd,
    model: options.model,
    permissionMode,
    resume: Boolean(options.sessionId) && !options.freshSession,
    turn: options.turnUuid,
  });
  reportStage('starting');
  /**
   * Model turns whose `result` has not settled yet. A `now` steer cuts the
   * running request into a turn of its own; the CLI reports the cut turn's
   * result first, so a result is only terminal once no unclosed slot remains.
   * A closed slot stays reachable through `slotByUuid` so a late first frame
   * or result still carries its old turn id.
   */
  let nextSlotSeq = 1;
  const initialSlot: TurnSlot = {
    turnId: options.turnUuid,
    promptUuid: options.turnUuid,
    aliases: new Set(),
    seq: 0,
    closed: false,
  };
  let openSlots: TurnSlot[] = [initialSlot];
  /** Every registered prompt/alias uuid -> slot, closed slots included. */
  const slotByUuid = new Map<string, TurnSlot>([[options.turnUuid, initialSlot]]);
  /** Current slot for frames without a uuid marker; forward-only. */
  let activeSlot: TurnSlot | null = initialSlot;

  const createWakeSlot = (): TurnSlot => {
    const wakeSlot: TurnSlot = {
      turnId,
      promptUuid: null,
      aliases: new Set(),
      seq: nextSlotSeq++,
      closed: false,
    };
    openSlots.push(wakeSlot);
    return wakeSlot;
  };

  const claimSlot = (slot: TurnSlot, frameType: string, uuid: string): string => {
    if (slot.closed) {
      // A closed slot whose UI turn id still equals the current one is the
      // wake-up turn that shares the paused UI turn: reuse or open an implicit
      // wake slot so its first frame (and the result that settles it) has a
      // slot again. A closed slot of an earlier UI turn is a late frame: only
      // report its old turn id and leave the cursor untouched.
      if (slot.turnId !== turnId) {
        log('turn_attribution', {
          kind: 'frame_stale_slot',
          frameType,
          turnId: slot.turnId,
          uuid,
          remaining: openSlots.length,
        });
        return slot.turnId;
      }
      const existing = openSlots.find(
        (candidate) => candidate.promptUuid === null && !candidate.closed && candidate.turnId === turnId,
      );
      const wakeSlot = existing ?? createWakeSlot();
      activeSlot = wakeSlot;
      log('turn_attribution', {
        kind: existing ? 'wake_slot_reused' : 'wake_slot_created',
        frameType,
        turnId: wakeSlot.turnId,
        uuid,
        remaining: openSlots.length,
      });
      return wakeSlot.turnId;
    }
    // The cursor only moves forward: an older still-open slot reports its own
    // turn id but never pulls the cursor back from a newer slot.
    if (!activeSlot || slot.seq >= activeSlot.seq) activeSlot = slot;
    if (openSlots[0] !== slot) {
      log('turn_attribution', {
        kind: 'frame_later_slot',
        frameType,
        turnId: slot.turnId,
        uuid,
        remaining: openSlots.length,
      });
    }
    return slot.turnId;
  };

  /**
   * Attribute a frame with the SDK's turn markers: the top-level single
   * `user_message_uuid` names the message being answered (the last member of a
   * batched turn); only when it is absent or unknown fall back to
   * `user_message_uuids`, scanning from the end. Unmarked frames follow the
   * active cursor, then the oldest open slot, then an implicit wake slot for
   * the current UI turn. Called only for `message_start`, a deduplicated
   * fallback `assistant`, and a synthetic `assistant`.
   */
  const frameTurnId = (msg: Record<string, any>, frameType: string): string => {
    const single =
      typeof msg.user_message_uuid === 'string' && msg.user_message_uuid.length > 0 ? msg.user_message_uuid : null;
    if (single) {
      const slot = slotByUuid.get(single);
      if (slot) return claimSlot(slot, frameType, single);
    }
    const list = Array.isArray(msg.user_message_uuids)
      ? msg.user_message_uuids.filter(
          (value: unknown): value is string => typeof value === 'string' && value.length > 0,
        )
      : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const uuid = list[index]!;
      const slot = slotByUuid.get(uuid);
      if (slot) return claimSlot(slot, frameType, uuid);
    }
    if (activeSlot && !activeSlot.closed) return activeSlot.turnId;
    if (openSlots.length > 0) {
      activeSlot = openSlots[0]!;
      return activeSlot.turnId;
    }
    const wakeSlot = createWakeSlot();
    activeSlot = wakeSlot;
    return wakeSlot.turnId;
  };
  /**
   * Background work this CLI process still owns. Claude Code runs agents in the
   * background by default, so a turn's `result` no longer means the work is
   * over — closing the process here would kill them mid-task. The run stays
   * open while this set is non-empty and lets the CLI deliver their wake-up
   * turns in-process, exactly as the terminal does.
   *
   * `background_tasks_changed` is the CLI's level signal (replace semantics);
   * the task edges are the fallback for CLIs that predate it.
   */
  const tasks = new BackgroundTaskTracker();
  /**
   * The wake a settled task still owes this run. The notification is queued in
   * the CLI, so the run must not close before the wake-up turn is answered —
   * and the CLI can spend minutes preparing that turn (auto-compaction) before
   * it emits anything. A clock only guards against a stuck process.
   */
  const wake = new WakeObligation();
  /** A turn waited on background work, so its span, not one segment, is the duration. */
  let turnPaused = false;
  /**
   * Whether the paused stretch was entered by an interrupted turn. The cut
   * result's stop state is consumed with that result so a later wake-up turn
   * owns its own outcome; the pause keeps the attribution so a run that ends
   * while still paused (settle timer, stream close) keeps reporting the stop.
   */
  let pausedAborted = false;
  /**
   * The failure the paused turn reported. Background tasks keep the run open
   * past the turn that failed, and the CLI may never send the wake-up turn
   * that would answer the error. Hold it here so a run that closes without
   * one reports the failure instead of ending silently.
   */
  let pausedFailure: { error: string; errorCode?: ServerErrorCode; detail?: string } | null = null;
  /**
   * The compact outcome the CLI last reported for this process. The status
   * frame can arrive before `init` and before the turn's result, so it is held
   * until the result decides the turn. A local command has no model round-trip
   * by design; this outcome, not that absence, says whether it worked.
   */
  let compactOutcome: { result: 'success' | 'failed'; error?: string } | null = null;
  /**
   * A failed compact is the user's own command, so a wake-up turn must not
   * erase it the way it supersedes a paused model turn's failure. Keep it in
   * its own slot until the run's terminal `turn_end` reports it.
   */
  let pendingCompactFailure: { error: string; errorCode: ServerErrorCode; detail?: string } | null = null;
  /** The run paused on background work at some point; the last segment's duration is a fraction. */
  let waitedOnBackground = false;
  /**
   * Whether an interrupt has something to cut. `turnPaused` and `wake.pending()`
   * cannot answer this: a wake-up turn does not clear the pause flag, and a
   * notification can arrive while the ongoing turn is busy in a long tool
   * call. Treating those as "idle" makes Stop close the process and take every
   * background task with it, which is exactly what the per-task stop control
   * promises it will not do.
   */
  let turnActive = true;
  let wakeTimer: NodeJS.Timeout | null = null;
  /** Task ids this session asked the CLI to stop; their notification wakes nothing. */
  const stoppedTasks = new Set<string>();
  /**
   * Task ids the model asked the CLI to stop with its own `TaskStop` tool. The
   * settlement frame can arrive before that call's receipt, so the request is
   * read from the call itself; a settlement for one of these is a requested
   * stop, not the CLI settling a task it terminated on its own.
   */
  const modelStopRequests = new Set<string>();
  /**
   * Task ids the CLI marked `killed` in a `task_updated` patch, scoped to the
   * run that settled them. The settlement notification that follows reports
   * `stopped` (the SDK has no `killed` status there), so the patch is the only
   * frame that says the CLI ended the task itself rather than the reader or
   * the model asking for it. A resumed task keeps its id but gets a new run,
   * so a mark only counts when its run matches the notification's.
   */
  const cliKilledTasks = new Map<string, string>();
  /** Hard-abort watchdog for an interrupt the CLI never answered. */
  let stopTimer: NodeJS.Timeout | null = null;
  /** Startup deadline from launch until the first prompt is released. */
  let startupTimer: NodeJS.Timeout | null = null;

  const clearStartupTimer = () => {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
  };

  const clearStopTimer = () => {
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  const clearWakeTimer = () => {
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
  };

  /**
   * A new turn is starting. A pause or a stop belongs to the stretch that just
   * ended: the wake-up turn is a turn of its own, so its failure must still be
   * reported as a failure and its duration measured for real.
   */
  const beginTurn = () => {
    if (ended) return;
    clearWakeTimer();
    wake.clear();
    turnActive = true;
    turnPaused = false;
    pausedAborted = false;
    // A real turn is running again; a failure held from the paused segment has
    // been superseded, whether this turn answers it or fails on its own.
    pausedFailure = null;
    // Any model output starts a new turn. A stop belongs to the stretch it
    // cut, so it must not leak into a steered or wake-up turn that follows —
    // but a late model frame from the interrupted turn itself must not clear
    // the stop before that turn's result settles its attribution.
    if (!interruptPending) aborted = false;
    // A TaskStop recorded in the previous turn never ran if its call was cut
    // with that turn; keeping it would suppress that task's later expiry. A
    // late successful receipt still lands in `stoppedTasks`.
    modelStopRequests.clear();
  };

  /**
   * Close a paused run whose work is over. Follow the same terminal path as a
   * normal release — mark ended first, then settle tasks and report — so a
   * buffered frame or the stream's own close cannot produce a second
   * `turn_end`.
   */
  const releasePausedRun = (reason: 'wake_released' | 'wake_settled') => {
    if (ended || tasks.size > 0) return;
    if (reason === 'wake_released' && !wake.expired(Date.now())) return;
    if (reason === 'wake_settled' && wake.pending()) return;
    ended = true;
    markStopped();
    wake.clear();
    clearWakeTimer();
    finishTasks();
    // The guard expiring is itself the failure: the CLI was owed a wake-up
    // turn and never produced one. Say so instead of ending the run as if the
    // work had finished. A held failure still wins — it names the real cause.
    // A prior interrupt does not suppress it: the stop only owns the stretch
    // it cut, while the expiry is a separate turn the CLI failed to start.
    const interrupted = pausedAborted;
    const timedOut = reason === 'wake_released';
    const reported =
      (interrupted ? null : (pausedFailure ?? pendingCompactFailure)) ??
      (timedOut ? { error: '后台任务已结束，Claude Code 没有继续响应', errorCode: 'wake_timeout' as const } : null);
    pendingCompactFailure = null;
    // An interrupted run keeps its stop marker unless the guard timed out:
    // the UI hides errors on aborted turns, which would swallow the timeout.
    const stopped = interrupted && !timedOut;
    logTurnEnd({ reason, aborted: interrupted, error: reported?.error, errorCode: reported?.errorCode });
    emit({
      type: 'turn_end',
      runId,
      sessionId,
      ...(reported
        ? {
            error: reported.error,
            ...(reported.errorCode ? { errorCode: reported.errorCode } : {}),
            ...('detail' in reported && reported.detail ? { detail: reported.detail } : {}),
          }
        : {}),
      ...(!reported && !stopped && lastReplyPreview ? { preview: lastReplyPreview } : {}),
      ...(stopped ? { aborted: true } : {}),
    });
    turnClosed = true;
    input.close();
    try {
      stream?.close();
    } catch {
      /* ignore */
    }
  };

  /**
   * Arm the leak guard for an owed wake. Expiry is rechecked against progress
   * that landed while the timer was pending: a CLI that is still working gets
   * the remaining window instead of being closed mid-compaction.
   */
  const scheduleWakeGuard = () => {
    if (wakeTimer || ended || !wake.pending()) return;
    const remaining = wake.remainingMs(Date.now());
    wakeTimer = setTimeout(
      () => {
        wakeTimer = null;
        if (ended || !turnPaused || tasks.size > 0 || !wake.pending()) return;
        if (!wake.expired(Date.now())) {
          scheduleWakeGuard();
          return;
        }
        releasePausedRun('wake_released');
      },
      remaining > 0 ? remaining : WAKE_HARD_LIMIT_MS,
    );
    wakeTimer.unref?.();
  };

  /**
   * The run is paused with no background work left. A settled task owes a
   * wake-up turn and gets the full guard; anything else (the user stopped the
   * last task, or the CLI dropped it without a notification) owes nothing and
   * settles here.
   */
  const armWakeTimer = () => {
    if (wakeTimer || ended || !turnPaused || tasks.size > 0) return;
    if (wake.pending()) {
      wake.beginWaiting(Date.now());
      scheduleWakeGuard();
      return;
    }
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      if (ended || !turnPaused || tasks.size > 0) return;
      if (wake.pending()) {
        // A notification landed while this short timer was armed, and the
        // tracker rebuilt the task from it. The settle no longer applies:
        // upgrade to the leak guard, or a frame-less CLI would never close.
        wake.beginWaiting(Date.now());
        scheduleWakeGuard();
        return;
      }
      releasePausedRun('wake_settled');
    }, STOP_SETTLE_MS);
    wakeTimer.unref?.();
  };

  /**
   * The tasks this run has seen, settled history included. Every message
   * replaces the client's list, so a settled row cannot linger as running.
   * Ambient tasks ride along flagged, because they keep the run open even
   * though the CLI asks hosts to leave them out of activity counts.
   *
   * `task_progress` can arrive rapidly; a non-forced emit is coalesced so the
   * snapshot (which may hold 100 settled records) is not broadcast per frame.
   */
  let lastTaskEmit = 0;
  const emitTasks = (force = true) => {
    const now = Date.now();
    if (!force && now - lastTaskEmit < 300) return;
    lastTaskEmit = now;
    emit({
      type: 'background_tasks',
      runId,
      sessionId,
      tasks: tasks.snapshot(),
    });
  };

  /** Close the task history before the run reports its end. */
  const finishTasks = () => {
    if (tasks.finalizeAll('stopped')) emitTasks();
  };

  const closeTransport = () => {
    clearStartupTimer();
    wake.clear();
    clearWakeTimer();
    finishTasks();
    input.close();
    try {
      stream?.close();
    } catch {
      /* ignore */
    }
    controller.abort();
    markStopped();
    noteHalt();
  };

  const startupAlive = (): boolean =>
    !hardAborted && !controller.signal.aborted && !ended && !clientExited && !streamEnded && !halted;

  /**
   * The startup deadline expired before the prompt was handed over. Close the
   * transport (aborting the process group) and emit the single terminal
   * `turn_end` directly: the deadline must not depend on the SDK stream ending.
   */
  const failStartupTimeout = () => {
    if (ended || firstPromptDelivered) return;
    if (clientExited || streamEnded) {
      clearStartupTimer();
      return;
    }
    // `starting` covers process launch before preparation begins; `preparing`
    // covers the control handshake/MCP wait up to prompt delivery (no init wait).
    const detail: 'init_timeout' | 'prepare_timeout' =
      reportedStage === 'preparing' ? 'prepare_timeout' : 'init_timeout';
    log('startup_timeout', {
      stage: reportedStage ?? 'starting',
      reason: detail,
      elapsedMs: Date.now() - runStartedAt,
      exit: exitInfo,
    });
    ended = true;
    hardAborted = true;
    markStopped();
    aborted = true;
    clearStopTimer();
    clearWakeTimer();
    clearStartupTimer();
    closeTransport();
    const error = '等待 Claude Code 启动超时，请稍后重试';
    logTurnEnd({ reason: 'startup_timeout', error, errorCode: 'runtime_start_timeout' });
    emit({
      type: 'turn_end',
      runId,
      sessionId,
      error,
      errorCode: 'runtime_start_timeout',
      detail,
    });
    turnClosed = true;
  };

  const hardAbort = (source = 'handle') => {
    if (hardAborted || ended) return;
    log('hard_abort', {
      source,
      turnActive,
      sawResult,
      exit: exitInfo,
      stderr: tail(),
    });
    hardAborted = true;
    aborted = true;
    clearStopTimer();
    clearWakeTimer();
    closeTransport();
    // Before the prompt is handed over there is no turn to cut; close the run
    // here so a stop does not wait for an SDK stream that may never settle.
    if (!firstPromptDelivered && !ended) {
      ended = true;
      markStopped();
      finishTasks();
      logTurnEnd({ reason: source, aborted: true });
      emit({ type: 'turn_end', runId, sessionId, aborted: true });
      turnClosed = true;
    }
  };

  /**
   * `turn_end` clears the run's active state but not the process: an edit gate
   * that cannot confirm the new branch must still reap it before another run
   * resumes the same jsonl. Unlike `abort`, this works after the turn ended.
   */
  const forceClose = () => {
    if (hardAborted) return;
    log('force_close', { turnActive, sawResult, exit: exitInfo });
    hardAborted = true;
    aborted = true;
    clearStopTimer();
    clearWakeTimer();
    closeTransport();
  };

  const interrupt = () => {
    if (hardAborted || ended || stopTimer) return;
    // The CLI has not received the first prompt yet, so there is no turn to
    // cut — and handing it over now would open one after the user stopped.
    if (!firstPromptDelivered) {
      hardAbort('interrupt:before-first-turn');
      return;
    }
    // Nothing in flight can be cut: the CLI is not up yet, or the run is
    // paused on background work, whose turn is already over. Closing the run
    // is then the only thing left to do. A live turn goes through the control
    // request even when a notification is queued — the tasks it owns survive.
    if (!stream || !turnActive) {
      hardAbort('interrupt:no-active-turn');
      return;
    }
    aborted = true;
    interruptPending = true;
    // Only the cut turn's pending assembly is cancelled; the run stays usable
    // and a later steer starts in a fresh generation.
    advanceTurnGeneration();
    // The cut turn takes any TaskStop call it had not answered with it; the
    // call frame alone must not keep suppressing that task's later expiry.
    modelStopRequests.clear();
    log('interrupt', { turnActive, sawResult });
    // The CLI reports the cut turn with a result right away; the watchdog only
    // covers a control request that never lands (or an older CLI ignoring it).
    void stream.interrupt().catch(() => hardAbort('interrupt:control-failed'));
    stopTimer = setTimeout(() => hardAbort('interrupt:watchdog'), INTERRUPT_TIMEOUT_MS);
    stopTimer.unref?.();
  };

  const taskSource: BackgroundTaskSource = {
    snapshot: () => tasks.snapshot(),
    // The SDK pushes `background_tasks_changed`; the tracker's own level state
    // is already the freshest read there is, so no control request is needed.
    refresh: async () => tasks.snapshot(),
    stop: async (taskId) => {
      if (hardAborted || ended || !stream) return 'gone';
      // The panel can still list a task the live set already dropped: the CLI
      // settled it without a frame, or the level signal replaced the set. The
      // reader's intent is already true, so settle the row instead of
      // answering "这个任务已经结束" for work that is gone.
      if (!tasks.has(taskId)) {
        if (tasks.markStopped(taskId)) emitTasks();
        return 'stopped';
      }
      // Record the stop before the request goes out: the CLI's notification
      // for this task can race the reply, and it must not be mistaken for a
      // completion that wakes the session. A stopped last task therefore owes
      // no wake and settles on the short timer instead of the guard.
      stoppedTasks.add(taskId);
      try {
        await stream.stopTask(taskId);
      } catch (error) {
        if (isTaskGoneError(error)) {
          // The CLI answered that the task is no longer tracked. Keep the
          // bookkeeping (`stoppedTasks`) so a late notification cannot wake
          // the session, and leave the run live for the settlement it is
          // still owed.
          if (tasks.markStopped(taskId)) emitTasks();
          return 'stopped';
        }
        // The task was not stopped; leave the wake bookkeeping as it was.
        stoppedTasks.delete(taskId);
        return 'gone';
      }
      // The CLI will confirm with a `stopped` notification, but the row should
      // not keep saying "running" in the meantime. The task stays live until
      // the CLI removes it, so the run still waits for the settlement.
      if (tasks.markStopped(taskId)) emitTasks();
      return 'stopped';
    },
    output: async (taskId) => {
      // Agents have a transcript, not a command stream; the CLI refuses them
      // too, so do not probe the control channel for a known non-shell task.
      if (!tasks.supportsOutput(taskId)) return null;
      // A settled task keeps its output file even after the CLI drops it from
      // the live set. Prefer the file: it survives the run and needs no RPC.
      const file = tasks.outputFileOf(taskId);
      if (file) {
        const tail = readTaskOutputFile(file);
        if (tail) return tail;
      }
      if (!stream) return null;
      const reader = (stream as unknown as TaskOutputCapable).getTaskOutput;
      if (typeof reader !== 'function') return null;
      try {
        const result = await withTimeout(reader.call(stream, taskId), TASK_OUTPUT_TIMEOUT_MS);
        return {
          output: result.output,
          totalBytes: result.total_bytes,
          truncated: result.truncated,
          source: 'live',
        };
      } catch {
        return null;
      }
    },
    runningCount: () => tasks.runningCount(),
    liveCount: () => tasks.liveCount(),
  };

  const handle: RunHandle = {
    runId,
    sessionId,
    abort: hardAbort,
    forceClose,
    interrupt,
    tasks: taskSource,
    // A `now` prompt cuts the running request and the CLI records it as a new
    // prompt turn (`promptId` changes, the old turn gets no duration), so the
    // live turn must move with it.
    steerOpensTurn: true,
    // The activity clock is the one the live turn shows: paused on background
    // work and resumed on the first model frame after a wake-up.
    workedTime: 'hermit',
    steer: ({ text, images, uuid }) => {
      if (isStopped()) return null;
      const captured = captureGeneration();
      const targetSessionId = sessionId;
      const land = (prepared: PreparedUserMessage): string | null => {
        if (isStopped() || captured.controller.signal.aborted) return null;
        if (!input.push(prepared.message)) {
          return null;
        }
        // The attached/failed log belongs to the new turn, but must land before
        // the bound turn id moves; explicit override keeps that ordering clear.
        logReferenceOutcome(prepared.outcome, uuid);
        turnId = uuid;
        // A `now` message opens a turn of its own even when the run was paused on
        // background work, so the pause, its settle timer and any earlier stop
        // no longer describe this run.
        interruptPending = false;
        beginTurn();
        aborted = false;
        const slot: TurnSlot = {
          turnId: uuid,
          promptUuid: uuid,
          aliases: new Set(),
          seq: nextSlotSeq++,
          closed: false,
        };
        openSlots.push(slot);
        slotByUuid.set(uuid, slot);
        // Registering a steered slot does not move an open cursor or close the
        // cut turn's slot: that slot's result has not arrived yet. When the
        // cursor is empty (a paused run cleared its slots) this slot becomes it.
        if (!activeSlot || activeSlot.closed) activeSlot = slot;
        return turnId;
      };
      const syncEligible = images.length === 0 && !needsReferenceContext(text, options.referenceContext);
      if (syncEligible && steerInFlight === 0) {
        const message = buildUserMessageSync(text, images, targetSessionId, uuid, 'now');
        if (!message) return null;
        return land({ message, outcome: { kind: 'none' } });
      }
      steerInFlight += 1;
      const task = steerChain.then(async (): Promise<string | null> => {
        if (isStopped() || captured.controller.signal.aborted) return null;
        const prepared: PreparedUserMessage | null = syncEligible
          ? (() => {
              const message = buildUserMessageSync(text, images, targetSessionId, uuid, 'now');
              return message ? { message, outcome: { kind: 'none' as const } } : null;
            })()
          : await prepareUserMessage(text, images, uuid, 'now', captured, targetSessionId);
        if (!prepared) return null;
        return land(prepared);
      });
      steerChain = task.then(
        () => undefined,
        () => undefined,
      );
      return task.finally(() => {
        steerInFlight -= 1;
      });
    },
    setPermissionMode: async (mode) => {
      if (!stream) throw new Error('运行尚未开始');
      await stream.setPermissionMode(mode);
      permissionMode = mode;
    },
    setModel: async (model) => {
      if (!stream) throw new Error('运行尚未开始');
      await stream.setModel(model);
      // The CLI may reset effort when the model changes, and a saved per-model
      // setting can differ. Re-apply a concrete Hermit choice, then report the
      // truth. `null` means "Hermit does not override": actively resetting it
      // here would change the CLI's settings-derived level on a model switch
      // the user never asked to reset.
      if (preferredEffort != null) {
        await applyEffort(preferredEffort);
      }
      if (preferredFastMode != null) {
        await applyFastMode(preferredFastMode);
      }
      if (preferredUltracode != null) {
        await applyUltracode(preferredUltracode);
      }
      if (preferredEffort == null && preferredFastMode == null && preferredUltracode == null) {
        publishOptions(await readOptionsState(stream));
      }
    },
    setEffort: async (effort) => {
      const applied = await applyEffort(effort);
      // Only remember a choice that actually reached the CLI; a failed read or
      // apply must not leak into the next setModel call.
      preferredEffort = effort;
      return applied;
    },
    getEffort: async () => {
      const state = await readOptionsState(stream);
      return state && 'effort' in state ? state.effort : undefined;
    },
    setFastMode: async (fastMode) => {
      const applied = await applyFastMode(fastMode);
      preferredFastMode = fastMode;
      return applied;
    },
    setUltracode: async (ultracode) => {
      const applied = await applyUltracode(ultracode);
      preferredUltracode = ultracode;
      return applied;
    },
    getContextUsage: async (detail = 'summary') => {
      if (!stream) return null;
      const raw = (await stream.getContextUsage({ detail })) as unknown as Record<string, unknown>;
      return normalizeContextUsage(raw);
    },
    reinitialize: async (): Promise<CapabilitiesPayload | null> => {
      if (!stream) return null;
      const raw = (await stream.reinitialize()) as {
        models?: unknown[];
        commands?: unknown[];
        agents?: unknown[];
      } | null;
      return raw ? mapSdkCapabilities(raw) : null;
    },
    answerPermission: (requestId, allow, remember, message) => {
      const pending = pendingPermissions.get(requestId);
      if (!pending) return false;
      pendingPermissions.delete(requestId);
      if (allow) {
        const updatedPermissions = persistedAllowUpdates(remember, pending.canPersistAllow, pending.suggestions);
        pending.resolve({
          behavior: 'allow',
          // A session- or CLI-scoped suggestion is not written to disk, so the
          // CLI records it as temporary; only a persisted rule is permanent.
          decisionClassification: isPersistentAllow(updatedPermissions) ? 'user_permanent' : 'user_temporary',
          ...(updatedPermissions ? { updatedPermissions } : {}),
        });
      } else {
        pending.resolve({
          behavior: 'deny',
          message: message || '用户拒绝了这次操作',
          decisionClassification: 'user_reject',
        });
      }
      emit({
        type: 'permission_resolved',
        requestId,
        allow,
        runId,
      });
      return true;
    },
    answerQuestion: (requestId, answers, annotations) => {
      const pending = pendingQuestions.get(requestId);
      if (!pending) return false;
      pendingQuestions.delete(requestId);
      const hasAnnotations = Boolean(annotations && Object.keys(annotations).length > 0);
      pending.resolve({
        behavior: 'allow',
        updatedInput: {
          ...pending.input,
          ...(answers ? { answers } : {}),
          ...(hasAnnotations ? { annotations } : {}),
        },
      });
      emit({
        type: 'question_resolved',
        requestId,
        runId,
        answers: answers ?? null,
        ...(hasAnnotations ? { annotations } : {}),
      });
      return true;
    },
    rejectQuestion: (requestId, kind, answers, annotations) => {
      const pending = pendingQuestions.get(requestId);
      if (!pending) return false;
      pendingQuestions.delete(requestId);
      const hasAnnotations = Boolean(annotations && Object.keys(annotations).length > 0);
      pending.resolve(
        kind === 'chat'
          ? {
              behavior: 'deny',
              message: clarifyMessage(normalizeQuestions(pending.input), answers, annotations),
            }
          : {
              behavior: 'deny',
              message: 'User declined to answer the questions.',
            },
      );
      emit({
        type: 'question_resolved',
        requestId,
        runId,
        rejected: true,
        ...(answers ? { answers } : {}),
        ...(hasAnnotations ? { annotations } : {}),
      });
      return true;
    },
    answerApproval: (approvalId, approved, message, targetMode) => {
      const pending = approvals.get(approvalId);
      if (!pending) return false;
      approvals.delete(approvalId);
      approvalByKey.delete(pending.key);
      const denyMessage = message || '用户拒绝了这次操作';
      // The CLI applies `permissionUpdates` on the dialog path and
      // `updatedPermissions` on the canUseTool path. Both are session-scoped:
      // a plan approval is a choice for this conversation, not a new default
      // written to settings.
      const modeUpdate =
        approved && targetMode
          ? [{ type: 'setMode' as const, destination: 'session' as const, mode: targetMode }]
          : undefined;
      for (const resolve of pending.dialogResolvers.splice(0)) {
        if (pending.request.kind === 'goal') {
          resolve({ behavior: 'completed', result: { approved, explicit: true } });
        } else {
          resolve({
            behavior: 'completed',
            result: {
              behavior: approved ? 'allow' : 'deny',
              ...(modeUpdate ? { permissionUpdates: modeUpdate } : {}),
            },
          });
        }
      }
      for (const resolve of pending.permissionResolvers.splice(0)) {
        resolve(
          approved
            ? { behavior: 'allow', ...(modeUpdate ? { updatedPermissions: modeUpdate } : {}) }
            : { behavior: 'deny', message: denyMessage },
        );
      }
      emit({ type: 'approval_resolved', approvalId, runId, approved });
      return true;
    },
  };

  const upsertApproval = (
    kind: 'plan' | 'goal',
    payload: PendingApproval['request']['payload'],
    toolUseId: string | undefined,
    dialogKind: string | undefined,
    keySeed: string,
    planEmpty = false,
  ): PendingApproval => {
    const key = `${kind}:${toolUseId || hashText(keySeed)}`;
    const existing = approvalByKey.get(key);
    if (existing) return existing;
    const planOptions = kind === 'plan' ? options.planApprovalOptions?.(planEmpty) : undefined;
    const request: PendingApproval['request'] = {
      id: randomUUID(),
      runId,
      sessionId,
      kind,
      payload,
      ...(toolUseId ? { toolUseId } : {}),
      ...(dialogKind ? { dialogKind } : {}),
      ...(planOptions && planOptions.length > 0 ? { options: planOptions } : {}),
      ...(kind === 'plan' ? { planEmpty } : {}),
      createdAt: new Date().toISOString(),
    };
    const pending: PendingApproval = {
      id: request.id,
      key,
      request,
      dialogResolvers: [],
      permissionResolvers: [],
    };
    approvals.set(request.id, pending);
    approvalByKey.set(key, pending);
    emit({ type: 'approval_request', runId, approvals: [request] });
    return pending;
  };

  /**
   * The CLI inlines the plan from `plans/<transcript slug>.md`; a fork keeps the
   * parent's plan file under another slug, so the dialog can arrive with an
   * empty `plan`. Recover it read-only from the transcript in that case.
   */
  const planPayload = (plan: string, planFilePath: string | undefined): PlanPayload =>
    resolvePlanPayload(sessionId, plan, planFilePath);

  const registerDialogResolver = (
    keySeed: string,
    kind: 'plan' | 'goal',
    payload: PendingApproval['request']['payload'],
    toolUseId: string | undefined,
    dialogKind: string,
    signal: AbortSignal,
    planEmpty = false,
  ): Promise<UserDialogResult> => {
    return new Promise<UserDialogResult>((resolve) => {
      const pending = upsertApproval(kind, payload, toolUseId, dialogKind, keySeed, planEmpty);
      const resolver = (result: UserDialogResult) => {
        pending.dialogResolvers = pending.dialogResolvers.filter((fn) => fn !== resolver);
        resolve(result);
      };
      pending.dialogResolvers.push(resolver);
      const onAbort = () => {
        pending.dialogResolvers = pending.dialogResolvers.filter((fn) => fn !== resolver);
        if (approvals.get(pending.id) === pending) {
          approvals.delete(pending.id);
          approvalByKey.delete(pending.key);
        }
        resolve({ behavior: 'cancelled' });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  const registerPermissionResolver = (
    keySeed: string,
    kind: 'plan' | 'goal',
    payload: PendingApproval['request']['payload'],
    toolUseId: string | undefined,
    signal: AbortSignal,
    planEmpty = false,
  ): Promise<PermissionResultLike> => {
    return new Promise<PermissionResultLike>((resolve) => {
      const pending = upsertApproval(kind, payload, toolUseId, undefined, keySeed, planEmpty);
      const resolver = (result: PermissionResultLike) => {
        pending.permissionResolvers = pending.permissionResolvers.filter((fn) => fn !== resolver);
        resolve(result);
      };
      pending.permissionResolvers.push(resolver);
      const onAbort = () => {
        pending.permissionResolvers = pending.permissionResolvers.filter((fn) => fn !== resolver);
        if (approvals.get(pending.id) === pending) {
          approvals.delete(pending.id);
          approvalByKey.delete(pending.key);
        }
        resolve({ behavior: 'deny', message: '已停止' });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  /**
   * A message-first skill row is not a seed the CLI's own first-turn title
   * parser accepts, so a skill-first turn would get no `ai-title`. Ask once
   * per new session; the CLI writes the row itself. Fire-and-forget: this
   * must not delay capabilities or effort reporting.
   */
  const requestSkillTitle = async (
    info: { skills: string[] },
    commands: { name: string; description?: string }[],
  ): Promise<void> => {
    if ((options.sessionId !== null && !options.freshSession) || titleRequested) return;
    const invocation = parseSkillInvocation(options.text);
    if (!invocation || !info.skills.includes(invocation.name)) return;
    titleRequested = true;
    const requestedSessionId = sessionId;
    const seed = skillTitleSeed({
      text: options.text,
      skills: new Set(info.skills),
      description: commands.find((command) => command.name.replace(/^\/+/, '') === invocation.name)?.description,
    });
    const titleStream = stream as (ReturnType<typeof query> & TitleCapable) | null;
    if (!seed || !titleStream?.generateSessionTitle) return;
    try {
      const title = await withTimeout(
        titleStream.generateSessionTitle(seed, { persist: true }),
        TITLE_TIMEOUT_MS,
        'title request timed out',
      );
      // A `/clear` mid-flight moves the run to another session; the row this
      // request wrote belongs to the old one.
      if (title && sessionId && sessionId === requestedSessionId) {
        options.onSessionTitle?.(sessionId);
      }
      log('title_requested', {
        skill: invocation.name,
        seedLength: [...seed].length,
        written: Boolean(title),
      });
    } catch (error) {
      log('title_failed', {
        skill: invocation.name,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };

  clearStartupTimer();
  startupTimer = setTimeout(
    () => {
      startupTimer = null;
      failStartupTimeout();
    },
    Math.max(0, startupTimeoutMs),
  );
  startupTimer.unref?.();

  void (async () => {
    if (ended || hardAborted) return;
    try {
      const initialSettings: { fastMode?: boolean; ultracode?: boolean } = {};
      if (typeof options.fastMode === 'boolean') initialSettings.fastMode = options.fastMode;
      if (typeof options.ultracode === 'boolean') initialSettings.ultracode = options.ultracode;
      const client = query({
        prompt: input,
        options: {
          cwd: options.cwd,
          ...(options.sessionId
            ? options.freshSession
              ? // A stale Hermit record with no transcript: start a new
                // conversation under the same id instead of resuming nothing.
                { sessionId: options.sessionId }
              : { resume: options.sessionId }
            : {}),
          ...(options.resumeSessionAt ? { resumeSessionAt: options.resumeSessionAt } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort && isKnownEffortLevel(options.effort) ? { effort: options.effort } : {}),
          ...(Object.keys(initialSettings).length > 0 ? { settings: initialSettings } : {}),
          permissionMode,
          // `none` omits the field entirely, exactly like the CLI default.
          ...(options.prompt.kind === 'none' ? {} : { systemPrompt: toSdkSystemPrompt(options.prompt) }),
          // Each run gets its own process group so stopping the turn can reap
          // the MCP servers and tool children it started.
          spawnClaudeCodeProcess: createClaudeSpawner(
            { runId, sessionId: options.sessionId ?? '' },
            {
              onSpawn: ({ stderrTail }) => {
                readStderr = stderrTail;
              },
              onExit: (info) => {
                exitInfo = { code: info.code, signal: info.signal };
                clientExited = true;
                log('cli_exit', {
                  pid: info.pid,
                  code: info.code,
                  signal: info.signal,
                  ...(info.signal || info.code !== 0 ? { stderr: clip(redact(info.stderrTail)) } : {}),
                });
                logStartupExitBeforeReady('client_exit');
                noteHalt();
                // The CLI's exit stamp (`last-prompt`) is written before the
                // process goes away. Edit runs re-read the branch here.
                options.onProcessExit?.();
              },
            },
          ),
          // The CLI requires --allow-dangerously-skip-permissions to be present
          // at launch for `setPermissionMode('bypassPermissions')` to work later.
          // It only permits switching at runtime; the starting mode above still
          // governs permissions until the user changes it in the UI.
          allowDangerouslySkipPermissions: true,
          includePartialMessages: true,
          // The CLI routes a background task's wake-up turn (the model's
          // answer to a task_notification) through the subagent text channel.
          // Without this, that turn is written to the transcript but never
          // reaches the stream, so a paused run could never resume on its own.
          // Genuine subagent traffic stays parent-tagged and is skipped below.
          forwardSubagentText: true,
          abortController: controller,
          tools: { type: 'preset', preset: 'claude_code' },
          ...(process.env.CLAUDE_BIN ? { pathToClaudeCodeExecutable: process.env.CLAUDE_BIN } : {}),
          supportedDialogKinds: ['permission_exit_plan_mode_v2', 'goal_proposal'],
          // Opt-in: write the CLI's own debug log per run. Kept behind an env
          // switch because the file is verbose and lands in /tmp.
          ...(process.env.HERMIT_RUN_DEBUG === '1' ? { debug: true, debugFile: `/tmp/hermit-run-${runId}.log` } : {}),
          // The UI renders a stop control for each background task, so an
          // interrupt only cuts the turn instead of killing them. Without this
          // declaration the CLI fails closed and an interrupt would take the
          // tasks down with the turn.
          perTaskStopAffordance: true,
          onUserDialog: async (request, dialogOptions) => {
            if (request.dialogKind === 'permission_exit_plan_mode_v2') {
              const payload = request.payload;
              const plan = typeof payload.plan === 'string' ? payload.plan : '';
              const planFilePath = typeof payload.planFilePath === 'string' ? payload.planFilePath : undefined;
              const approval = planPayload(plan, planFilePath);
              return registerDialogResolver(
                approval.plan || `plan:${request.toolUseID ?? ''}`,
                'plan',
                approval,
                request.toolUseID,
                request.dialogKind,
                dialogOptions.signal,
                plan.trim().length === 0,
              );
            }
            if (request.dialogKind === 'goal_proposal') {
              const condition = typeof request.payload.condition === 'string' ? request.payload.condition : '';
              return registerDialogResolver(
                condition,
                'goal',
                { condition },
                request.toolUseID,
                request.dialogKind,
                dialogOptions.signal,
              );
            }
            // Unknown dialog kinds are not declared in supportedDialogKinds,
            // so this should not happen; cancel rather than hang.
            return { behavior: 'cancelled' };
          },
          canUseTool: async (toolName, toolInput, ctx) => {
            const input = toolInput as Record<string, unknown>;
            // AskUserQuestion is an interactive tool, not a permission gate.
            if (toolName === 'AskUserQuestion') {
              const requestId = randomUUID();
              const questions = normalizeQuestions(input);
              if (questions.length > 0) {
                const result = await new Promise<PermissionResultLike>((resolve) => {
                  pendingQuestions.set(requestId, { input, resolve });
                  emit({
                    type: 'question_request',
                    runId,
                    requestId,
                    toolUseId: ctx.toolUseID ?? null,
                    questions,
                  });
                  const onAbort = () => {
                    pendingQuestions.delete(requestId);
                    resolve({ behavior: 'deny', message: '已停止' });
                  };
                  if (ctx.signal.aborted) onAbort();
                  else ctx.signal.addEventListener('abort', onAbort, { once: true });
                });
                return result as never;
              }
            }

            // Older CLIs route ExitPlanMode through canUseTool instead of the
            // v2 dialog. Upsert into the same Approval so only one card shows.
            if (toolName === 'ExitPlanMode') {
              const plan = typeof input.plan === 'string' ? input.plan : '';
              const planFilePath = typeof input.planFilePath === 'string' ? input.planFilePath : undefined;
              const payload = planPayload(plan, planFilePath);
              const result = await registerPermissionResolver(
                payload.plan || `plan:${ctx.toolUseID ?? ''}`,
                'plan',
                payload,
                ctx.toolUseID,
                ctx.signal,
                plan.trim().length === 0,
              );
              // When the CLI injected no plan (fork slug drift), hand the
              // recovered text back with the approval so `ExitPlanMode` can
              // write it to its own plan path and actually leave plan mode.
              if (result.behavior === 'allow' && !plan && payload.plan) {
                return {
                  ...result,
                  updatedInput: exitPlanInput(input, payload),
                } as never;
              }
              return result as never;
            }

            const requestId = randomUUID();
            // The SDK forwards these two fields at runtime but does not
            // declare them in the published CanUseTool options yet.
            const extras = ctx as { decisionReasonType?: unknown; decisionReasonCode?: unknown };
            const suggestions = Array.isArray(ctx.suggestions) ? ctx.suggestions : undefined;
            const ask = permissionAskMeta({
              suggestions,
              suppressAlwaysAllowRule: ctx.suppressAlwaysAllowRule,
              decisionReason: ctx.decisionReason,
              decisionReasonType: typeof extras.decisionReasonType === 'string' ? extras.decisionReasonType : undefined,
              decisionReasonCode: typeof extras.decisionReasonCode === 'string' ? extras.decisionReasonCode : undefined,
            });
            const result = await new Promise<PermissionResultLike>((resolve) => {
              pendingPermissions.set(requestId, {
                resolve,
                suggestions,
                canPersistAllow: ask.canPersistAllow,
              });
              emit({
                type: 'permission_request',
                runId,
                requestId,
                toolName,
                toolUseId: ctx.toolUseID ?? null,
                input,
                ...(ctx.title ? { title: ctx.title } : {}),
                ...(ctx.description ? { description: ctx.description } : {}),
                canPersistAllow: ask.canPersistAllow,
                ...(ask.decisionReason ? { decisionReason: ask.decisionReason } : {}),
                ...(ask.persistScope ? { persistScope: ask.persistScope } : {}),
              });
              const onAbort = () => {
                pendingPermissions.delete(requestId);
                resolve({ behavior: 'deny', message: '已停止' });
              };
              if (ctx.signal.aborted) onAbort();
              else ctx.signal.addEventListener('abort', onAbort, { once: true });
            });
            emit({
              type: 'permission_resolved',
              requestId,
              allow: result.behavior === 'allow',
              runId,
            });
            return result as never;
          },
        },
      });
      stream = client;

      // tool_use id -> rendered block id, so permission cards and tool results
      // update the block that streaming already created.
      const toolBlockIds = new Map<string, string>();
      const blockItemIds = new Map<string, string>();
      const streamedMessageIds = new Set<string>();
      const blockIdsByIndex = new Map<number, string>();
      const toolJsonByBlock = new Map<string, string>();
      /** Streamed tool calls, so a parsed input can be tied back to its task. */
      const toolMetaByBlock = new Map<string, { id: string; name: string }>();
      /** Tool names by call id, for receipts that only carry the result. */
      const toolNames = new Map<string, string>();
      /**
       * Record what a `TaskStop` call is about to stop. The call's own
       * settlement notification can arrive before its receipt, so this must
       * run when the call is emitted, not when it is answered. Streaming mode
       * skips the consolidated assistant frame that carries the parsed input,
       * so both paths feed the same set.
       */
      const stopTargetsByCall = new Map<string, string>();
      const rememberStopTarget = (callId: string, name: unknown, input: unknown) => {
        if (name !== 'TaskStop' || !input || typeof input !== 'object') return;
        const target = (input as Record<string, unknown>).task_id;
        if (typeof target === 'string' && target) {
          stopTargetsByCall.set(callId, target);
          modelStopRequests.add(target);
        }
      };
      /** A Bash/Monitor call's command, joined to its task by launch result. */
      const toolCommands = new Map<string, string>();
      const subagentTaskIds = new Set<string>();
      let currentItemId: string | null = null;

      // The CLI emits `system init` only after it receives the first prompt,
      // so startup must not wait for init before releasing the input gate:
      // preparing covers the pre-prompt handshake/MCP wait instead. The tick
      // lets startRun return and publish `starting` before preparing replaces
      // it. A stop, exit or stream end while preparing closes the input
      // without ever delivering the prompt.
      bootstrap = (async () => {
        await Promise.resolve();
        if (!startupAlive()) {
          input.close();
          return;
        }
        reportStage('preparing');
        // Hand the prompt over only after the MCP servers have settled, so
        // this turn's tool set matches what the terminal would send.
        await waitForMcpReady(client);
        if (startupAlive()) {
          firstPromptDelivered = true;
          clearStartupTimer();
          input.release();
          reportStage('running');
        } else {
          input.close();
        }
      })();

      for await (const raw of stream) {
        const msg = raw as Record<string, any>;

        // A released run must not process a frame that was already buffered:
        // `turn_end` is out, and a late assistant frame would broadcast into
        // it or re-enter a run that no longer has a guard.
        if (ended) break;

        // Subagent traffic: the SDK forwards a subagent's tool calls (and, with
        // `forwardSubagentText`, its whole conversation) with the parent tool
        // call id set. Those rows belong to the agent's own transcript, which
        // the subagents panel reads from disk — rendering them here would mix
        // the agent's work into this turn. The `system` events that describe
        // the task itself are handled below.
        if (isSubagentFrame(msg)) continue;

        // Any frame from a working CLI extends the wake guard. Answering the
        // debt is reserved for a real turn start (see `beginTurn`), so a
        // compaction status frame cannot leave a RUNNING run with no guard.
        if (wake.pending() && isWakeProgress(msg)) wake.progress(Date.now());

        if (msg.type === 'system' && msg.subtype === 'init') {
          const parsed = parseSessionInit(msg, runId);
          if (parsed) {
            const nextSessionId = parsed.info.sessionId;
            if (nextSessionId !== sessionId) {
              sessionId = nextSessionId;
              handle.sessionId = sessionId;
              freshSessionPending = false;
              options.onSession(sessionId);
              emit({ type: 'session_started', runId, sessionId });
            } else if (freshSessionPending) {
              freshSessionPending = false;
              // A fresh conversation accepted the caller's id: the id did not
              // change, but the origin record still needs the new title/start.
              options.onSession(sessionId);
            }
            emit(parsed.event);
            void (async () => {
              try {
                const init = (await stream!.initializationResult()) as {
                  models?: unknown[];
                  commands?: unknown[];
                  agents?: unknown[];
                };
                const mapped = mapSdkCapabilities(init);
                const models =
                  options.onCapabilities(options.cwd, {
                    models: mapped.models,
                    commands: mapped.commands,
                    agents: mapped.agents,
                    // The init message is the only report of the names this
                    // runtime actually loaded; the file view stays in the
                    // extension scan, and both share `SkillRef`.
                    skills: mapSkillNames(parsed.info.skills),
                  }) ?? mapped.models;
                emit({ type: 'models_update', backend: options.backend, cwd: options.cwd, models });
                emit({
                  type: 'commands_update',
                  backend: options.backend,
                  cwd: options.cwd,
                  commands: mapped.commands,
                });
                void requestSkillTitle(parsed.info, mapped.commands);
                publishOptions(await readOptionsState(stream));
              } catch {
                /* capabilities are best effort */
              }
            })();
          }
          continue;
        }

        if (msg.type === 'system' && msg.subtype === 'commands_changed') {
          const mapped = mapSdkCapabilities({ commands: msg.commands });
          options.onCapabilities(options.cwd, { commands: mapped.commands });
          emit({ type: 'commands_update', backend: options.backend, cwd: options.cwd, commands: mapped.commands });
          continue;
        }

        if (msg.type === 'system' && msg.subtype === 'local_command_output') {
          const output = typeof msg.content === 'string' ? msg.content : '';
          if (output) {
            // A skill sent to the background announces itself in this output,
            // not through a tool call; the tag is machine data, the sentence
            // around it is what the CLI shows.
            for (const launch of parseForkedSkillLaunches(output)) {
              emit({
                type: 'subagent_event',
                sessionId: String(msg.session_id ?? sessionId ?? ''),
                event: {
                  agentId: launch.agentId,
                  description: launch.description,
                  skillName: launch.skillName,
                  status: 'running',
                  timestamp: new Date().toISOString(),
                },
              });
            }
            const shown = stripLaunchRecords(output);
            if (shown) {
              emit({
                type: 'local_output',
                runId,
                sessionId,
                ...(typeof msg.local_command === 'string' ? { command: msg.local_command } : {}),
                output: shown,
              });
            }
          }
          continue;
        }

        // The CLI's status channel. A compact reports its own outcome here;
        // `compacting`/`requesting` carry no state Hermit needs.
        if (msg.type === 'system' && msg.subtype === 'status') {
          if (msg.compact_result === 'success' || msg.compact_result === 'failed') {
            compactOutcome = {
              result: msg.compact_result,
              ...(typeof msg.compact_error === 'string' && msg.compact_error ? { error: msg.compact_error } : {}),
            };
          }
          continue;
        }

        // CLI status lines and hook feedback. The CLI renders these in the
        // conversation; `info` is transcript-only there and stays out here too.
        if (msg.type === 'system' && msg.subtype === 'informational') {
          const parsed = parseInformational(msg, runId);
          if (parsed) emit(parsed.event);
          continue;
        }

        // The level snapshot of everything still running in this process.
        if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
          tasks.replace(msg.tasks);
          emitTasks();
          // Work is still alive: the run is not waiting to be released, it is
          // waiting to be woken. A new task also means a timer armed for the
          // previous pause must not close this turn.
          if (tasks.size > 0) clearWakeTimer();
          else if (turnPaused) armWakeTimer();
          continue;
        }

        if (
          msg.type === 'system' &&
          (msg.subtype === 'task_started' ||
            msg.subtype === 'task_updated' ||
            msg.subtype === 'task_progress' ||
            msg.subtype === 'task_notification')
        ) {
          const taskId = String(msg.task_id ?? '');
          // Edges always update the tracker's metadata and history, even after
          // the level signal made the live set authoritative. The level frame
          // does not carry tool_use_id or settlement status.
          if (msg.subtype === 'task_started') {
            // A resumed task starts a new run with the same id; a kill mark
            // from the run it replaced must not leak into the new run's
            // settlements.
            const startedRun = typeof msg.run_id === 'string' ? msg.run_id : '';
            const markedRun = taskId ? cliKilledTasks.get(taskId) : undefined;
            if (taskId && markedRun !== undefined && startedRun && markedRun !== startedRun) {
              cliKilledTasks.delete(taskId);
            }
            if (tasks.observeStart(msg)) emitTasks();
          } else if (msg.subtype === 'task_updated') {
            // Scoped by run, so a CLI that predates `run_id` keeps the old
            // behaviour: no mark, no killed wake.
            if (
              taskId &&
              (msg.patch as Record<string, unknown> | undefined)?.status === 'killed' &&
              typeof msg.run_id === 'string' &&
              msg.run_id
            ) {
              cliKilledTasks.set(taskId, msg.run_id);
            }
            if (tasks.observeUpdate(msg)) emitTasks();
          } else if (msg.subtype === 'task_progress') {
            if (tasks.observeProgress(msg)) emitTasks(false);
          } else if (msg.subtype === 'task_notification') {
            // Settle first: a background shell or monitor whose start was not
            // seen is rebuilt by this notification, and it must still count as
            // background work that will wake the session. A notification for a
            // foreground subagent never becomes a record, so it cannot.
            // An ambient watcher is not activity, but its notification still
            // queues a wake-up turn; settling it must not end the run early.
            const settled = tasks.observeSettle(msg);
            // The output file outlives the run; remember it so the workbench
            // can still read the task's tail after this run is cleaned up.
            if (tasks.supportsOutput(taskId)) {
              const outputFile = typeof msg.output_file === 'string' ? msg.output_file.trim() : '';
              const outputSession = String(msg.session_id ?? sessionId ?? '');
              if (outputFile && outputSession) {
                rememberTaskOutputFile(outputSession, taskId, outputFile);
              }
            }
            const background = tasks.isBackground(taskId) || msg.ambient === true;
            if (settled) emitTasks();
            // A natural finish owes a wake-up turn. Most stops are settled by
            // the CLI itself and produce no turn, so waiting for one strands
            // the run until the leak guard fires. This is also the path an
            // interrupt takes when it cuts a foreground agent the CLI had
            // registered as background work.
            //
            // A monitor that expires is the exception: the CLI settles it as
            // `stopped`, yet it still opens the wake-up turn that tells the
            // model the watch ended (and may spend tens of seconds compacting
            // first). The turn names its call id, so the tool that was settled
            // says whether this stop was the expiry. A stop the panel asked
            // for is in `stoppedTasks`; one the model asked for names its
            // target in the `TaskStop` call, whose receipt can come after the
            // settlement. Neither is the CLI's own doing, so neither wakes.
            // An earlier interrupt does not exclude the expiry either: it cuts
            // a turn, not the monitor the CLI still owns and later settles.
            //
            // A background command past its time limit is killed by the CLI
            // itself, and its settlement notification still says `stopped`.
            // The `task_updated` patch before it is what says `killed`, so
            // only that mark makes this settlement owe the wake-up turn. The
            // stops above stay excluded, and a plain `stopped` (the reader or
            // an interrupt settling the task) still wakes nothing.
            const requestedStop = taskId ? stoppedTasks.delete(taskId) : false;
            // Only a mark from the same run counts: a resumed task keeps its
            // id but the previous run's kill must not wake this one. Without a
            // run id on the notification there is no safe match, so it owes
            // nothing.
            const settledRun = typeof msg.run_id === 'string' ? msg.run_id : '';
            const markedRun = taskId ? cliKilledTasks.get(taskId) : undefined;
            if (taskId) cliKilledTasks.delete(taskId);
            const cliKilled = Boolean(settledRun) && markedRun === settledRun;
            const settledTool = toolNames.get(String(msg.tool_use_id ?? ''));
            // A settlement can lack `tool_use_id` when the task was rebuilt
            // from its notification or resumed by a new process; the tracker
            // kept the type from the start or the summary.
            const settledType = settledTool ? undefined : tasks.taskTypeOf(taskId);
            const expiredMonitor =
              msg.status === 'stopped' &&
              msg.reason !== 'worker_restart' &&
              !requestedStop &&
              !modelStopRequests.has(taskId) &&
              (settledTool === 'Monitor' || settledType === 'monitor');
            const killedByCli =
              msg.status === 'stopped' &&
              cliKilled &&
              msg.reason !== 'worker_restart' &&
              !requestedStop &&
              !modelStopRequests.has(taskId);
            const wakesModel =
              msg.status === 'completed' ||
              msg.status === 'failed' ||
              msg.status === 'error' ||
              expiredMonitor ||
              killedByCli;
            if (background && taskId && wakesModel) {
              wake.enter(Date.now());
            }
          }
          if (tasks.size > 0) clearWakeTimer();
          else if (turnPaused) armWakeTimer();
          const isAgent =
            msg.subtype === 'task_started'
              ? Boolean(msg.subagent_type) || msg.task_type === 'local_agent'
              : subagentTaskIds.has(taskId);
          if (!isAgent || msg.ambient === true) continue;
          if (msg.subtype === 'task_started') {
            subagentTaskIds.add(taskId);
            emit({
              type: 'subagent_event',
              sessionId: String(msg.session_id ?? sessionId ?? ''),
              event: {
                agentId: taskId || undefined,
                toolUseId: msg.tool_use_id ? String(msg.tool_use_id) : undefined,
                description: msg.description ? String(msg.description) : undefined,
                agentType: msg.subagent_type ? String(msg.subagent_type) : undefined,
                status: 'running',
                timestamp: msg.timestamp ?? new Date().toISOString(),
              },
            });
            continue;
          }
          const rawStatus = msg.subtype === 'task_notification' ? msg.status : msg.patch?.status;
          // The CLI's own words, mapped one to one. An update without a status
          // says nothing about how the agent ended, so it emits nothing: a made
          // up status would replace a known one with "unknown".
          const status: SubagentStatus | null =
            rawStatus === 'completed'
              ? 'completed'
              : rawStatus === 'failed' || rawStatus === 'error'
                ? 'failed'
                : rawStatus === 'stopped' || rawStatus === 'killed'
                  ? 'stopped'
                  : rawStatus === 'running' || rawStatus === 'pending' || rawStatus === 'paused'
                    ? 'running'
                    : null;
          if (!status) continue;
          emit({
            type: 'subagent_event',
            sessionId: String(msg.session_id ?? sessionId ?? ''),
            event: {
              agentId: taskId || undefined,
              toolUseId: msg.tool_use_id ? String(msg.tool_use_id) : undefined,
              description: msg.description ? String(msg.description) : undefined,
              status,
              timestamp: new Date().toISOString(),
            },
          });
          if (status !== 'running') subagentTaskIds.delete(taskId);
          continue;
        }

        if (msg.type === 'active_goal') {
          const goal = parseActiveGoal(msg);
          if (sessionId) options.onGoal(sessionId, goal);
          continue;
        }

        if (msg.type === 'stream_event') {
          const event = msg.event as Record<string, any>;
          if (!event) continue;

          if (event.type === 'message_start') {
            const itemId = String(event.message?.id ?? randomUUID());
            const attributed = frameTurnId(msg, 'message_start');
            // A new model turn is answering whatever notification was queued,
            // and it also ends any pause the previous turn left behind. Only
            // the current UI turn's first frame may clear that state; a late
            // frame of an older turn keeps its own attribution and touches
            // nothing.
            if (attributed === turnId) beginTurn();
            streamedMessageIds.add(itemId);
            currentItemId = itemId;
            blockIdsByIndex.clear();
            emit({
              type: 'assistant_started',
              runId,
              itemId,
              timestamp: new Date().toISOString(),
              turnId: attributed,
            });
            continue;
          }

          if (event.type === 'content_block_start') {
            if (!currentItemId) continue;
            const index = Number(event.index ?? 0);
            const cb = event.content_block as Record<string, any>;
            const blockId = `${currentItemId}:${index}`;
            blockIdsByIndex.set(index, blockId);
            blockItemIds.set(blockId, currentItemId);
            if (cb?.type === 'text') {
              emit({
                type: 'block_started',
                runId,
                itemId: currentItemId,
                blockId,
                block: { kind: 'text', text: '' },
              });
            } else if (cb?.type === 'thinking') {
              emit({
                type: 'block_started',
                runId,
                itemId: currentItemId,
                blockId,
                block: {
                  kind: 'thinking',
                  text: '',
                  done: false,
                  startedAt: new Date().toISOString(),
                },
              });
            } else if (cb?.type === 'tool_use') {
              const toolUseId = String(cb.id ?? '');
              toolBlockIds.set(toolUseId, blockId);
              toolNames.set(toolUseId, String(cb.name ?? 'tool'));
              toolJsonByBlock.set(blockId, '');
              toolMetaByBlock.set(blockId, {
                id: toolUseId,
                name: String(cb.name ?? 'tool'),
              });
              emit({
                type: 'block_started',
                runId,
                itemId: currentItemId,
                blockId,
                block: {
                  kind: 'tool',
                  id: toolUseId,
                  name: String(cb.name ?? 'tool'),
                  input: {},
                  running: true,
                },
              });
            }
            continue;
          }

          if (event.type === 'content_block_delta') {
            const index = Number(event.index ?? 0);
            const blockId = blockIdsByIndex.get(index);
            const itemId = blockId ? blockItemIds.get(blockId) : null;
            if (!blockId || !itemId) continue;
            const delta = event.delta as Record<string, any>;
            if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
              emit({
                type: 'block_delta',
                runId,
                itemId,
                blockId,
                channel: 'text',
                text: delta.text,
              });
            } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
              emit({
                type: 'block_delta',
                runId,
                itemId,
                blockId,
                channel: 'thinking',
                text: delta.thinking,
              });
            } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
              toolJsonByBlock.set(blockId, (toolJsonByBlock.get(blockId) ?? '') + delta.partial_json);
            }
            continue;
          }

          if (event.type === 'content_block_stop') {
            const index = Number(event.index ?? 0);
            const blockId = blockIdsByIndex.get(index);
            const itemId = blockId ? blockItemIds.get(blockId) : null;
            if (!blockId || !itemId) continue;
            const json = toolJsonByBlock.get(blockId);
            if (json !== undefined) {
              let toolInput: unknown = {};
              try {
                toolInput = json ? JSON.parse(json) : {};
              } catch {
                toolInput = { _raw: json };
              }
              emit({ type: 'tool_input', runId, itemId, blockId, input: toolInput });
              // A Bash/Monitor call may become a task before or after this
              // input arrives; the tracker joins them by tool_use id.
              const meta = toolMetaByBlock.get(blockId);
              if (meta) rememberStopTarget(meta.id, meta.name, toolInput);
              const command =
                meta && typeof toolInput === 'object' && toolInput !== null
                  ? (toolInput as Record<string, unknown>).command
                  : undefined;
              if (
                meta &&
                (meta.name === 'Bash' || meta.name === 'Monitor') &&
                typeof command === 'string' &&
                command.trim()
              ) {
                toolCommands.set(meta.id, command);
                if (tasks.observeCommand(meta.id, command)) emitTasks(false);
              }
            }
            continue;
          }
          continue;
        }

        if (msg.type === 'assistant') {
          const message = msg.message as Record<string, any>;
          // The CLI's repair row for a turn with nothing to answer; there is no
          // model output to render (the transcript parser skips it too).
          if (message?.model === '<synthetic>') {
            // It still answers the queued notification, so the wake timer is
            // moot and the pause it belonged to is over — provided the frame
            // is attributed to the current UI turn.
            const attributed = frameTurnId(msg, 'synthetic');
            if (attributed === turnId) beginTurn();
            continue;
          }
          const itemId = String(message?.id ?? '');
          if (itemId && streamedMessageIds.has(itemId)) continue;
          const attributed = frameTurnId(msg, 'assistant');
          if (attributed === turnId) beginTurn();
          const fallbackId = itemId || randomUUID();
          currentItemId = fallbackId;
          emit({
            type: 'assistant_started',
            runId,
            itemId: fallbackId,
            timestamp: msg.timestamp ?? null,
            turnId: attributed,
          });
          const content = message?.content;
          if (Array.isArray(content)) {
            content.forEach((block: Record<string, any>, i: number) => {
              const blockId = `${fallbackId}:${i}`;
              blockItemIds.set(blockId, fallbackId);
              if (block.type === 'text' && typeof block.text === 'string') {
                emit({
                  type: 'block_started',
                  runId,
                  itemId: fallbackId,
                  blockId,
                  block: { kind: 'text', text: block.text },
                });
              } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
                emit({
                  type: 'block_started',
                  runId,
                  itemId: fallbackId,
                  blockId,
                  block: { kind: 'thinking', text: block.thinking, done: true },
                });
              } else if (block.type === 'tool_use') {
                const toolUseId = String(block.id ?? '');
                toolBlockIds.set(toolUseId, blockId);
                toolNames.set(toolUseId, String(block.name ?? 'tool'));
                rememberStopTarget(toolUseId, block.name, block.input);
                emit({
                  type: 'block_started',
                  runId,
                  itemId: fallbackId,
                  blockId,
                  block: {
                    kind: 'tool',
                    id: toolUseId,
                    name: String(block.name ?? 'tool'),
                    input: block.input ?? {},
                    running: true,
                  },
                });
                const command =
                  typeof block.input === 'object' && block.input !== null
                    ? (block.input as Record<string, unknown>).command
                    : undefined;
                if (
                  (block.name === 'Bash' || block.name === 'Monitor') &&
                  typeof command === 'string' &&
                  command.trim()
                ) {
                  toolCommands.set(toolUseId, command);
                  if (tasks.observeCommand(toolUseId, command)) emitTasks(false);
                }
              }
            });
          }
          continue;
        }

        if (msg.type === 'user') {
          const content = (msg.message as Record<string, any>)?.content;
          if (!Array.isArray(content)) continue;
          for (const block of content) {
            if (block?.type !== 'tool_result') continue;
            const toolUseId = String(block.tool_use_id ?? '');
            const blockId = toolBlockIds.get(toolUseId);
            if (!blockId) continue;
            const itemId = blockItemIds.get(blockId);
            if (!itemId) continue;
            const resultText = resultToText(block.content);
            const launchedId =
              /^Command running in background with ID:\s*([A-Za-z0-9_-]+)/.exec(resultText.trimStart())?.[1] ??
              /^Monitor started \(task\s+([A-Za-z0-9_-]+)/.exec(resultText.trimStart())?.[1];
            const launchedCommand = toolCommands.get(toolUseId);
            if (launchedId && launchedCommand && tasks.observeTaskCommand(launchedId, launchedCommand)) {
              emitTasks(false);
            }
            const images = await imagesFromToolResult(block.content);
            emit({
              type: 'tool_result',
              runId,
              itemId,
              blockId,
              result: resultText,
              isError: block.is_error === true,
              ...(images.length > 0 ? { images } : {}),
            });
            // The level inventory does not always follow a `TaskStop`, so
            // settle it here from the receipt; otherwise the panel keeps the
            // row running for the rest of the turn.
            const stopTarget = stopTargetsByCall.get(toolUseId);
            if (stopTarget) {
              stopTargetsByCall.delete(toolUseId);
              if (block.is_error === true) {
                // The stop did not take. The task is still the CLI's to
                // settle, so a later expiry or kill must be able to wake the
                // run.
                modelStopRequests.delete(stopTarget);
              } else {
                stoppedTasks.add(stopTarget);
                modelStopRequests.delete(stopTarget);
                if (tasks.markStopped(stopTarget)) emitTasks();
              }
            }
          }
          continue;
        }

        if (msg.type === 'result') {
          // Read everything first; no state changes yet. A result from an older
          // turn (cut by a `now` steer, or a late wake-up result whose closed
          // prompt slot belongs to an earlier UI turn) must not clear the stop
          // watchdog, consume a compact outcome, close a slot or touch the
          // pause/wake debt of the current turn.
          const localCommand =
            typeof msg.local_command === 'string' && msg.local_command.length > 0 ? msg.local_command : null;
          const compactForTurn = localCommand === 'compact' ? compactOutcome : null;
          // A `now` message cut the running request, so this result belongs to
          // the turn that was cut and the message that cut it still has to run.
          // Ending the run here would strand that turn in a finished run.
          const finished =
            typeof msg.user_message_uuid === 'string' && msg.user_message_uuid.length > 0
              ? msg.user_message_uuid
              : null;
          const consumed = uniqueValues([
            ...(Array.isArray(msg.user_message_uuids)
              ? msg.user_message_uuids.filter(
                  (value: unknown): value is string => typeof value === 'string' && value.length > 0,
                )
              : []),
            ...(finished ? [finished] : []),
          ]);
          // A resumed CLI answers the notifications the previous process saved
          // (a background task that outlived it) with a result of their own:
          // no model round-trip, no API time and no user message behind it.
          // The turn the reader sent is still in flight — ending the run here
          // closes the process and leaves that message with no answer.
          // `origin` names the notification; its absence keeps older CLIs on
          // the shape-only check.
          const origin = (msg as { origin?: { kind?: string } | null }).origin;
          const notification = origin === undefined || (origin !== null && origin.kind === 'task-notification');
          const isZeroTurnNotification =
            !localCommand &&
            !finished &&
            msg.subtype === 'success' &&
            msg.is_error !== true &&
            Number(msg.num_turns ?? 0) === 0 &&
            Number(msg.duration_api_ms ?? 0) === 0 &&
            notification;
          const localCommandResult = localCommand !== null;
          const finishedSlot = finished ? slotByUuid.get(finished) : undefined;
          const consumedSlots = uniqueValues(
            consumed.map((uuid) => slotByUuid.get(uuid)).filter((slot): slot is TurnSlot => slot !== undefined),
          );
          const openConsumed = consumedSlots.filter((slot) => !slot.closed);
          const closedConsumed = consumedSlots.filter((slot) => slot.closed);
          // Closed slots hit by this result (a wake-up result may echo the
          // already-closed prompt uuid of the UI turn it shares).
          const hitClosedSlots = uniqueValues([...(finishedSlot?.closed ? [finishedSlot] : []), ...closedConsumed]);
          const oldestOpenWake = openSlots.find((slot) => slot.promptUuid === null);
          const hasOpenWakeSlot = oldestOpenWake !== undefined;
          const closedCurrentHit = hitClosedSlots.some((slot) => slot.turnId === turnId);
          // A frame-less wake result (success or failure) echoes the closed
          // prompt uuid of the current UI turn while no wake slot exists.
          const frameLessWakeReady = turnPaused && wake.pending() && openSlots.length === 0;
          let staleResult = false;
          if (isZeroTurnNotification) {
            // No model turn behind this result: with an open slot it answers
            // the queued wake; with all slots cleared it is a late saved
            // notification that must not clear the current wake debt.
            staleResult = openSlots.length === 0;
          } else if (!localCommandResult) {
            if (openConsumed.length > 0) {
              staleResult = false;
            } else if (closedCurrentHit && (hasOpenWakeSlot || frameLessWakeReady)) {
              staleResult = false;
            } else if (finishedSlot?.closed === true) {
              staleResult = true;
            } else if (closedConsumed.length > 0) {
              staleResult = true;
            } else if (consumedSlots.length === 0) {
              if (hasOpenWakeSlot) {
                staleResult = false;
              } else if (origin?.kind === 'task-notification') {
                staleResult = !(turnPaused && wake.pending());
              } else if (
                finished !== null &&
                finishedSlot === undefined &&
                openSlots.length === 0 &&
                turnPaused &&
                !wake.pending() &&
                tasks.size === 0
              ) {
                // An unregistered uuid result while paused with no slot, no
                // queued wake and no live task settles the pause as its own
                // outcome instead of waiting for the 3s settle.
                staleResult = false;
              } else {
                staleResult = openSlots.length === 0 && !(turnPaused && wake.pending());
              }
            } else {
              staleResult = !(turnPaused && wake.pending());
            }
          }
          // local_command results never go stale: a repeated compact result
          // still has to update pendingCompactFailure.
          if (staleResult) {
            log('sdk_result', {
              subtype: msg.subtype,
              isError: msg.is_error === true,
              turns: msg.num_turns,
              localCommand: localCommand ?? undefined,
              duration: msg.duration_ms,
              apiDuration: msg.duration_api_ms,
              originKind: origin?.kind ?? null,
              staleResult: true,
              finishedPresent: finished !== null,
              consumedCount: consumed.length,
              openSlots: openSlots.length,
            });
            log('turn_attribution', {
              kind: 'stale_result',
              finishedPresent: finished !== null,
              consumedCount: consumed.length,
              originKind: origin?.kind ?? null,
              openSlots: openSlots.length,
            });
            continue;
          }
          // From here on the result belongs to this run's outcome path.
          clearStopTimer();
          // The CLI reports a compact's outcome on the status channel and
          // names the command in its result. A paused run can receive that
          // result while background tasks keep it open, so read it before the
          // branches that hold or swallow the result; otherwise a failed
          // compact disappears with the pause.
          if (localCommand === 'compact') compactOutcome = null;
          if (isZeroTurnNotification && !aborted) {
            // The CLI settled the notification without a model turn, so the
            // wake it queued is already answered; holding the guard would keep
            // a process waiting for a turn that will never come.
            wake.clear();
            continue;
          }
          // Close the slots this result settles (batch turns close every
          // member), falling back to the oldest open wake slot, no slot for a
          // notification, or the oldest open slot for old producers. A closed
          // current-turn slot is never closed twice.
          let closed: TurnSlot[];
          if (openConsumed.length > 0) closed = uniqueValues(openConsumed);
          else if (localCommandResult && finishedSlot?.closed === true) closed = [];
          else if (hasOpenWakeSlot) closed = [oldestOpenWake!];
          else if (origin?.kind === 'task-notification') closed = [];
          else if (openSlots.length > 0) closed = [openSlots[0]!];
          else closed = [];
          // Register only previously unknown uuids as aliases of the settled
          // slot; existing mappings (including a closed prompt slot) stay.
          let aliasTarget: TurnSlot | undefined;
          if (closed.length > 0) {
            aliasTarget = finishedSlot && closed.includes(finishedSlot) ? finishedSlot : closed[closed.length - 1]!;
          } else if (finishedSlot) {
            aliasTarget = finishedSlot;
          }
          if (aliasTarget) {
            for (const uuid of consumed) {
              if (slotByUuid.has(uuid)) continue;
              slotByUuid.set(uuid, aliasTarget);
              aliasTarget.aliases.add(uuid);
            }
          }
          const closedWakeSlot = closed.some((slot) => slot.promptUuid === null);
          const closedFifoFallback = !localCommandResult && consumedSlots.length === 0 && closed.length > 0;
          for (const slot of closed) slot.closed = true;
          openSlots = openSlots.filter((slot) => !closed.includes(slot));
          const closedActive: TurnSlot | null = activeSlot && closed.includes(activeSlot) ? activeSlot : null;
          if (closedActive) {
            const nextActive: TurnSlot | null = openSlots.find((slot) => slot.seq > closedActive.seq) ?? null;
            activeSlot = nextActive;
            log('turn_attribution', {
              kind: 'active_slot_shift',
              turnId: nextActive?.turnId ?? null,
              remaining: openSlots.length,
            });
          }
          if (closed.some((slot) => slot.turnId === turnId)) {
            // The current UI turn settled: no older cut turn still waiting for
            // a result may decide this run's outcome later.
            for (const slot of openSlots) slot.closed = true;
            openSlots = [];
            activeSlot = null;
          }
          if (closedWakeSlot) {
            log('turn_attribution', {
              kind: closedFifoFallback && closed.length === 1 ? 'result_fallback_wake' : 'result_closed_wake_slot',
              turnId,
              originKind: origin?.kind ?? null,
              remaining: openSlots.length,
            });
          } else if (closedFifoFallback) {
            log('turn_attribution', {
              kind: 'result_fallback_fifo',
              turnId,
              originKind: origin?.kind ?? null,
              remaining: openSlots.length,
            });
          }
          if (closed.length > 1) {
            log('turn_attribution', {
              kind: 'result_multi_close',
              count: closed.length,
              turnId,
              originKind: origin?.kind ?? null,
              remaining: openSlots.length,
            });
          }
          const closedCurrent = closed.some((slot) => slot.turnId === turnId);
          const localCommandOwnsCurrent =
            localCommandResult &&
            (closedCurrent || finished === null || finished === turnId || finishedSlot?.turnId === turnId);
          const frameLessWakeOutcome =
            !localCommandResult && closed.length === 0 && openSlots.length === 0 && turnPaused && wake.pending();
          const pausedNoDebtOutcome =
            !localCommandResult &&
            closed.length === 0 &&
            openSlots.length === 0 &&
            turnPaused &&
            !wake.pending() &&
            tasks.size === 0 &&
            finished !== null &&
            finishedSlot === undefined;
          const ownsCurrentTurn =
            closedCurrent || localCommandOwnsCurrent || frameLessWakeOutcome || pausedNoDebtOutcome;
          const turnAborted = ownsCurrentTurn && aborted;
          if (ownsCurrentTurn) interruptPending = false;
          const compactFailure =
            !turnAborted && compactForTurn?.result === 'failed'
              ? { error: '压缩上下文失败', errorCode: 'compact_failed' as const, detail: compactForTurn.error }
              : null;
          // The latest compact decides: a later success clears an earlier
          // failure, so the run does not report a stale error.
          if (localCommand === 'compact') pendingCompactFailure = compactFailure;
          if (openSlots.length > 0) {
            if (compactFailure) pausedFailure = compactFailure;
            if (ownsCurrentTurn) aborted = false;
            continue;
          }
          let usage: ContextUsage | null = null;
          try {
            usage = await handle.getContextUsage('summary');
          } catch {
            usage = fallbackContextFromResult(msg.usage, msg.modelUsage);
          }
          if (!usage) usage = fallbackContextFromResult(msg.usage, msg.modelUsage);
          if (usage && sessionId) options.onContext(sessionId, usage);

          // Read the outcome once: the pause branch below needs it too, or a
          // failed turn would be forgotten while its tasks keep the run open.
          const failure = resultFailure(msg, turnAborted);
          const replyPreview = failure || turnAborted || localCommand ? undefined : notificationPreview(msg.result);
          if (replyPreview) lastReplyPreview = replyPreview;

          // Background work outlives the turn that started it. Keep the
          // process — and the agents, shells and monitors it owns — alive, and
          // let the CLI wake this run when they settle.
          if (tasks.size > 0) {
            pausedFailure = failure ?? compactFailure;
            pausedAborted = turnAborted;
            aborted = false;
            turnPaused = true;
            turnActive = false;
            waitedOnBackground = true;
            emit({
              type: 'turn_pause',
              runId,
              sessionId,
              backgroundTasks: tasks.runningCount(),
              ...(typeof msg.total_cost_usd === 'number' ? { costUsd: msg.total_cost_usd } : {}),
              ...(turnAborted ? { aborted: true } : {}),
            });
            continue;
          }
          // A wake-up turn that failed before producing a frame has answered
          // the queued notification with an error, not with work still to
          // come. Report it now; otherwise the run would sit in「继续处理中」
          // for the whole guard and end without the error ever surfacing.
          // Only a run that was already paused can be running that turn: a
          // failure mid-turn must keep the debt, because the CLI still owes
          // the wake-up turn the settled notification queued.
          const wakeFailed = turnPaused && failure !== null;
          if (wake.pending() && (wakeFailed || frameLessWakeOutcome)) {
            wake.clear();
            clearWakeTimer();
          }
          // The last task settled as this turn ran out: its notification is
          // queued and the wake-up turn is still to come. Stay open for it;
          // the guard only releases a CLI that never produces a frame.
          if (wake.pending()) {
            // The turn just ended while the last task's notification was
            // already queued, so it never took a pause of its own: hold its
            // failure the same way the running-task branch does. A compact
            // that failed is the user's most recent action, so it wins over
            // a failure held from an earlier pause.
            if (compactFailure) pausedFailure = compactFailure;
            else if (!turnPaused) pausedFailure = failure;
            pausedAborted = turnAborted;
            aborted = false;
            turnPaused = true;
            turnActive = false;
            waitedOnBackground = true;
            emit({
              type: 'turn_pause',
              runId,
              sessionId,
              backgroundTasks: 0,
              ...(turnAborted ? { aborted: true } : {}),
            });
            armWakeTimer();
            continue;
          }

          // This result decides the run's outcome; a failure held from an
          // earlier pause has no later turn_end to wait for.
          pausedFailure = null;
          pausedAborted = false;
          // A local command (`/compact`, `/cost`, `/goal clear`, ...) is
          // executed by the CLI without a model round-trip; that is how it
          // succeeds, not a sign the request was cut. The result names the
          // command, so use that fact instead of parsing the prompt text
          // (`/goal <condition>` looks like a command but is a model turn).
          // A failed compact outlives the pause that held it, but an interrupt
          // still suppresses it like any other error.
          const errorSource = failure ?? (turnAborted ? null : pendingCompactFailure);
          pendingCompactFailure = null;
          const error = errorSource?.error;
          let errorCode: ServerErrorCode | undefined = errorSource?.errorCode;
          let errorDetail: string | undefined = errorSource?.detail;
          // A prompt turn that produced no model round-trip was cut. A local
          // command turn is complete as soon as the CLI executed it.
          const cut =
            !turnAborted &&
            !error &&
            !localCommand &&
            msg.subtype === 'success' &&
            finished === turnId &&
            Number(msg.num_turns ?? 0) === 0;
          if (cut) {
            errorCode = 'turn_no_reply';
            errorDetail = undefined;
          }
          const reported =
            error ?? (cut ? '本轮没有产生回复：Claude Code 提前结束了请求。重新发送即可继续' : undefined);
          const durationMs = typeof msg.duration_ms === 'number' ? msg.duration_ms : undefined;
          // A referenced steer still reading when the cut turn's result arrives
          // has not registered a slot yet, so no open slot remains and the run
          // ends here: markStopped cancels the read, the steer returns null and
          // RunManager keeps the message in the session queue for a new run.
          // Mark the run finished before leaving the loop: `break` closes the
          // iterator, and a close that throws must not emit a second turn_end.
          ended = true;
          markStopped();
          sawResult = true;
          finishTasks();
          // A turn can come back "successful" with no assistant row when the
          // CLI cut the request. Record what the result actually claimed.
          log('sdk_result', {
            subtype: msg.subtype,
            isError: msg.is_error === true,
            turns: msg.num_turns,
            localCommand: localCommand ?? undefined,
            duration: msg.duration_ms,
            apiDuration: msg.duration_api_ms,
            originKind: origin?.kind ?? null,
            finished: finished ?? undefined,
            consumed,
            openSlots: openSlots.length,
            closedSlots: closed.length,
            usage: msg.usage,
            result: typeof msg.result === 'string' ? clip(msg.result, 500) : undefined,
            errors: Array.isArray(msg.errors) ? msg.errors : undefined,
          });
          logTurnEnd({ reason: 'result', aborted: turnAborted, error: reported, errorCode });
          // A user-typed `/effort` changes the CLI state without a control
          // response; reconcile it before the turn closes. A slow control
          // channel gets a short budget so the result still closes promptly;
          // a late answer is ignored once the turn has ended.
          publishOptions(
            await readOptionsState(stream, {
              timeoutMs: OPTIONS_READ_TIMEOUT_MS,
              onTimeout: () => log('effort_read_timeout', { timeoutMs: OPTIONS_READ_TIMEOUT_MS }),
            }),
          );
          emit({
            type: 'turn_end',
            runId,
            sessionId,
            costUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : undefined,
            // A turn that waited on background work spans its pauses; the last
            // segment's native duration would report only a fraction of it.
            ...(!waitedOnBackground && durationMs !== undefined ? { durationMs } : {}),
            ...(msg.usage ? { usage: msg.usage } : {}),
            ...(reported ? { error: reported } : {}),
            ...(errorCode ? { errorCode } : {}),
            ...(errorDetail ? { detail: errorDetail } : {}),
            ...(!reported && !turnAborted && lastReplyPreview ? { preview: lastReplyPreview } : {}),
            ...(turnAborted ? { aborted: true } : {}),
          });
          turnClosed = true;
          break;
        }
      }
      markStreamEnded('stream_closed');
      await bootstrap;

      // The normal case is already in `turn_end`; this line adds the exit and
      // stderr context only when the stream closed without a result or a stop
      // ended it.
      const stopped = aborted || pausedAborted || hardAborted;
      if (!sawResult || stopped) {
        log('stream_end', {
          sawResult,
          aborted: stopped,
          exit: exitInfo,
          // A plain stop is routine; keep its stderr out of the log.
          ...(!sawResult ? { stderr: tail() } : {}),
        });
      }
      // The stream ended without a result. Exit 0 with no result is a silent
      // EOF, not a finished turn — say so instead of leaving the run "busy".
      if (!ended) {
        ended = true;
        markStopped();
        finishTasks();
        // A paused run closes here when the CLI goes away instead of sending
        // the wake-up turn it owed. The failure that paused the run is then
        // the only error left to report; a failed compact outlives that
        // wake-up turn, and an interrupt still reports nothing.
        const lost = stopped ? null : (pausedFailure ?? pendingCompactFailure);
        pendingCompactFailure = null;
        const closedError =
          lost?.error ??
          (stopped || sawResult
            ? undefined
            : 'Claude Code 进程意外结束（未返回结果），本轮可能被中断。重新发送即可继续');
        logTurnEnd({
          reason: 'stream_closed',
          aborted: stopped,
          ...(closedError ? { error: closedError } : {}),
          ...(lost?.errorCode
            ? { errorCode: lost.errorCode }
            : !stopped && !sawResult
              ? { errorCode: 'process_ended' as const }
              : {}),
        });
        emit({
          type: 'turn_end',
          runId,
          sessionId,
          ...(stopped
            ? { aborted: true }
            : lost
              ? {
                  error: lost.error,
                  ...(lost.errorCode ? { errorCode: lost.errorCode } : {}),
                  ...(lost.detail ? { detail: lost.detail } : {}),
                }
              : sawResult
                ? {}
                : { error: closedError, errorCode: 'process_ended' }),
        });
        turnClosed = true;
      }
    } catch (error) {
      markStreamEnded('stream_error');
      if (!ended) {
        const message = errorMessage(error);
        ended = true;
        markStopped();
        finishTasks();
        const stopped = aborted || pausedAborted || hardAborted;
        logTurnEnd({
          reason: 'stream_error',
          aborted: stopped,
          error: stopped ? undefined : message,
          ...(!stopped ? { errorCode: 'run_crashed' as const } : {}),
        });
        emit({
          type: 'turn_end',
          runId,
          sessionId,
          error: stopped ? undefined : message,
          ...(stopped ? {} : { errorCode: 'run_crashed' as const, detail: message }),
          ...(stopped ? { aborted: true } : {}),
        });
        turnClosed = true;
      }
    } finally {
      clearStartupTimer();
      clearStopTimer();
      clearWakeTimer();
      wake.clear();
      input.close();
      try {
        await stream?.return(undefined);
      } catch {
        /* ignore */
      }
      for (const pending of pendingPermissions.values()) {
        pending.resolve({ behavior: 'deny', message: '已停止' });
      }
      pendingPermissions.clear();
      for (const pending of pendingQuestions.values()) {
        pending.resolve({ behavior: 'deny', message: '已停止' });
      }
      pendingQuestions.clear();
      for (const pending of approvals.values()) {
        for (const resolve of pending.dialogResolvers.splice(0)) {
          resolve({ behavior: 'cancelled' });
        }
        for (const resolve of pending.permissionResolvers.splice(0)) {
          resolve({ behavior: 'deny', message: '已停止' });
        }
      }
      approvals.clear();
    }
  })();

  return handle;
}
