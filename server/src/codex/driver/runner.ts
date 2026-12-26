import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  AssistantPhase,
  BackgroundTaskInfo,
  ContextUsage,
  GoalState,
  ImageRef,
  InputPart,
  NoticeLevel,
  RunStage,
  ServerErrorCode,
  UserQuestion,
} from '@hermit/protocol';
import { CodedError, errorMessage } from '../../coded-error.js';
import { codexControlErrorCode } from '../control.js';
import { asArray, asObject, asString } from '../../json-guards.js';
import { createLogger } from '../../logging/index.js';
import { readAttachmentAsync } from '../../state/attachments.js';
import { isCompactCommand } from '../../agent/input.js';
import { notificationPreview } from '../../agent/notification-preview.js';
import type { CapabilitiesPayload, RunHandle, RunOptions } from '../../agent/harness.js';
import { resolveReferenceContext, type ReferenceContextOutcome } from '../../agent/reference-context.js';
import type { BackgroundTaskSource } from '../../agent/task-source.js';
import {
  acquireExecutionConnection,
  adoptExecutionConnection,
  dropExecutionConnection,
  type CodexConnection,
  type CodexConnectionClosedEvent,
  type CodexThreadSink,
} from '../connection.js';
import { codexGoalState } from '../goal-state.js';
import { CodexRpcError, CodexRequestTimeoutError, METHOD_NOT_FOUND } from './client.js';
import { loadCodexCapabilities } from './capabilities.js';
import { policyForMode } from './policy.js';
import {
  blockFor,
  commandTextOf,
  completedTextOf,
  contextUsageOf,
  deltaOf,
  effortForRuntime,
  outputDeltaOf,
  planItem,
  toolResultOf,
  turnIdOf,
  usageOfTurn,
} from './map.js';

/**
 * One turn on the Codex runtime, riding a resident per-session connection.
 *
 * The connection owns the `codex app-server` process; a turn owns a thread
 * subscription and one turn slot on it. `turn/completed` ends the run while the
 * connection stays warm for the session's next turn and for its background
 * terminals. Closing the process is the connection owner's job (idle, shutdown
 * or a crash), never a turn's.
 */

const THREAD_TIMEOUT_MS = 30_000;
const TURN_TIMEOUT_MS = 30_000;
const INTERRUPT_TIMEOUT_MS = 2_000;
/** A goal teardown asks the runtime for its thread status before releasing the slot. */
const GOAL_STATUS_TIMEOUT_MS = 5_000;

/**
 * `/compact` is the runtime's compaction command, but app-server has a method
 * for it (`thread/compact/start`), not a slash command the model reads. The
 * extra words Claude accepts after the command have no parameter here and are
 * dropped. The boundary is shared with the run manager so the live-only echo
 * matches what the driver actually sends.
 */
export { isCompactCommand };

/**
 * `/goal` is Hermit's command for the runtime's native goal. app-server has
 * `thread/goal/set` / `thread/goal/clear` instead of a slash command the model
 * reads, so the driver intercepts the text and never sends it as a prompt.
 */
const GOAL_COMMAND = /^\/goal(?:\s+([\s\S]*))?$/;

export type CodexGoalCommand = { kind: 'set'; objective: string } | { kind: 'resume' } | { kind: 'clear' };

export function parseCodexGoalCommand(text: string): CodexGoalCommand | null {
  const match = GOAL_COMMAND.exec(text.trim());
  if (!match) return null;
  const body = (match[1] ?? '').trim();
  if (!body) return null;
  if (/^clear$/i.test(body)) return { kind: 'clear' };
  // The client's "continue goal" action asks the runtime to resume the goal
  // it already has; `set` without an objective only updates that goal.
  if (/^(?:resume|continue)$/i.test(body)) return { kind: 'resume' };
  return { kind: 'set', objective: body };
}

interface AppliedGoalCommand {
  /** The goal loop should stay alive for this run. */
  active: boolean;
  /** The status the runtime answered with (null after clearing). */
  status: string | null;
  goal: GoalState | null;
}

/** Why a resume request left the goal non-active; wording matches the client catalog. */
function resumeRefusal(status: string | null): { code: ServerErrorCode; message: string } {
  switch (status) {
    case 'budgetLimited':
      return {
        code: 'goal_budget_limited',
        message: '目标已达到 token 预算上限，无法继续；请清除目标后重新创建',
      };
    case 'usageLimited':
      return { code: 'goal_usage_limited', message: '目标受使用额度限制，暂时无法继续' };
    case 'blocked':
      return { code: 'goal_blocked', message: '目标处于受阻状态，运行时没有恢复它' };
    default:
      return { code: 'goal_resume_refused', message: '目标未能恢复为进行中状态' };
  }
}

type Dict = Record<string, unknown>;

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The fields one Codex approval turns into. The run manager adds `backend`. */
interface CodexApprovalCard {
  requestId: string;
  toolName: string;
  toolUseId: string | null;
  input: unknown;
  description?: string;
  /**
   * Always false. The connection now outlives the turn, but Hermit still keeps
   * no allow rules for this runtime: a "remember" choice would have to be
   * replayed for every later turn, and nothing here persists it.
   */
  canPersistAllow: false;
}

export function codexApprovalCard(kind: 'command' | 'file', frame: Dict, item?: Dict): CodexApprovalCard {
  const itemId = asString(frame.itemId) ?? '';
  const requestId = asString(frame.approvalId) ?? (itemId || randomUUID());
  const command = commandTextOf(frame.command) ?? commandTextOf(item?.command);
  const cwd = asString(frame.cwd) ?? asString(item?.cwd);
  const reason = asString(frame.reason);
  const grantRoot = asString(frame.grantRoot);
  const input =
    kind === 'command'
      ? { ...(command ? { command } : {}), ...(cwd ? { cwd } : {}) }
      : { changes: asArray(item?.changes), ...(grantRoot ? { grantRoot } : {}) };
  return {
    requestId,
    toolName: kind === 'command' ? 'Bash' : 'Edit',
    toolUseId: itemId || null,
    input,
    ...(reason ? { description: reason } : {}),
    canPersistAllow: false,
  };
}

/**
 * One `item/tool/requestUserInput` question, with the runtime's question id.
 * Hermit's card keys answers by question text, so the id has to ride alongside
 * it; the response the runtime expects is keyed by the id instead.
 */
interface CodexQuestionEntry {
  id: string;
  question: UserQuestion;
}

/**
 * Translate the runtime's questions into the card the UI already renders.
 * Questions with no options cannot be answered on that card, so they are
 * dropped the same way the Claude path drops them.
 */
export function codexQuestions(frame: Dict): CodexQuestionEntry[] {
  const entries: CodexQuestionEntry[] = [];
  asArray(frame.questions).forEach((raw, index) => {
    const question = asObject(raw);
    const text = asString(question?.question);
    if (!question || !text) return;
    const options: UserQuestion['options'] = [];
    for (const rawOption of asArray(question.options)) {
      const option = asObject(rawOption);
      const label = asString(option?.label);
      if (!option || !label) continue;
      options.push({ label, description: asString(option.description) ?? '' });
    }
    if (options.length === 0) return;
    entries.push({
      id: asString(question.id) ?? `question-${index}`,
      question: {
        question: text,
        header: asString(question.header) ?? '',
        multiSelect: question.multiSelect === true,
        options,
      },
    });
  });
  return entries;
}

/**
 * The runtime answers with `{ answers: { [questionId]: { answers: labels } } }`.
 * The card sends `{ [questionText]: value }`, so the text keys are mapped back;
 * an unanswered, declined or timed-out request sends an empty object, which the
 * runtime reads as "no answers".
 */
export function codexAnswers(
  entries: CodexQuestionEntry[],
  answers: Record<string, string> | null | undefined,
): { answers: Record<string, { answers: string[] }> } {
  const result: Record<string, { answers: string[] }> = {};
  for (const entry of entries) {
    const raw = answers?.[entry.question.question];
    if (raw === undefined) continue;
    const values = entry.question.multiSelect
      ? raw
          .split(/,\s*/)
          .map((value) => value.trim())
          .filter(Boolean)
      : [raw];
    if (values.length === 0) continue;
    result[entry.id] = { answers: values };
  }
  return { answers: result };
}

/**
 * The deadline the runtime gives the whole request. `autoResolutionMs` is a
 * top-level field of `ToolRequestUserInputParams` (the runtime deprecates it in
 * favour of `isBlocking`), never a per-question one — reading it from the
 * questions would leave the timer unarmed.
 */
export function questionAutoResolutionMs(frame: Dict): number | undefined {
  const value = asNumber(frame.autoResolutionMs) ?? asNumber(frame.auto_resolution_ms);
  return value !== undefined && value > 0 ? value : undefined;
}

interface LiveAssistant {
  itemId: string;
  blockId: string;
  kind: 'text' | 'thinking' | 'tool';
  /** Text already emitted, so a completed item never repeats it. */
  text: string;
  /** Progress or closing reply, from the item frame that named it. */
  phase?: AssistantPhase;
  /** Tool output collected from deltas. */
  output: string;
  input: unknown;
  sawDelta: boolean;
}

interface PendingApproval {
  requestId: string;
  resolve: (result: unknown) => void;
}

interface PendingQuestion {
  requestId: string;
  entries: CodexQuestionEntry[];
  resolve: (result: unknown) => void;
  timer: NodeJS.Timeout | null;
}

/** A second turn on the same thread before the first settled. */
class ThreadBusyError extends Error {
  constructor() {
    super('这个会话已有一个进行中的回合');
    this.name = 'ThreadBusyError';
  }
}

/**
 * The runtime refused to cut the branch. Its rejection messages are English
 * and version-sensitive, so they are mapped once here to a stable code the
 * client words; the message stays as the fallback.
 */
class EditResendError extends Error {
  constructor(
    readonly code: ServerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EditResendError';
  }
}

/**
 * Translate a `thread/revert` refusal. A legacy or ephemeral thread is not a
 * transient failure: this runtime cannot edit that conversation at all.
 */
function editResendError(error: unknown): EditResendError {
  const message = errorMessage(error);
  const lower = message.toLowerCase();
  if (lower.includes('ephemeral') || lower.includes('only supports paginated')) {
    return new EditResendError('edit_resend_unsupported', '这个会话的历史格式不支持编辑重发');
  }
  if (lower.includes('turn not found')) {
    return new EditResendError('edit_resend_failed', '这条消息已经不在会话历史里');
  }
  if (lower.includes('thread not found')) {
    return new EditResendError('edit_resend_failed', '没有找到这个会话');
  }
  return new EditResendError('edit_resend_failed', '编辑重发失败');
}

export function startCodexRun(options: RunOptions): RunHandle {
  const { runId, emit } = options;

  let sessionId = options.sessionId;
  let threadId = options.sessionId;
  let permissionMode = options.permissionMode;
  let policy = policyForMode(permissionMode);
  let model = options.model;
  let effort: string | null | undefined = options.effort ?? null;

  const temporaryKey = options.sessionId ? null : `run:${runId}`;
  const connection: CodexConnection = acquireExecutionConnection(
    temporaryKey ?? options.sessionId ?? runId,
    options.cwd,
  );
  let connectionKey = temporaryKey;

  let ended = false;
  let aborted = false;
  /** One-way terminal stop: pending reference reads cancel as soon as the run ends. */
  const stop = new AbortController();
  const isStopped = (): boolean => stop.signal.aborted;
  const markStopped = () => {
    if (!stop.signal.aborted) stop.abort();
  };
  let processExitNotified = false;
  let currentTurnId: string | null = null;
  let turnStarted = false;
  /**
   * The start sequence has not yet issued or declined its own first turn. A
   * steer that opened a turn before that would race the prompt this run is
   * about to send, and two `turn/start`s on one thread merge or are refused.
   */
  let startupPending = true;
  /** Turns an edit removed; their late completion frames are not this run's. */
  const staleTurnIds = new Set<string>();
  /** Turns already settled; a goal loop sees many, so completion must dedupe. */
  const settledTurnIds = new Set<string>();
  /** The branch cut for an edit run has already happened in the runtime. */
  let editApplied = false;
  /** This run claimed the thread's turn slot; only then may it release it. */
  let turnClaimed = false;
  let lastContext: ContextUsage | null = null;
  let contextWindow: number | null = null;
  let lastUsageRaw: unknown = null;
  /** Last completed reply text, carried to the closing turn_end. */
  let lastReplyPreview: string | undefined;
  /** A closing reply seen in the current turn; later commentary must not replace it. */
  let turnFinalPreview: string | undefined;
  let tempDir: string | null = null;
  let stopTimer: NodeJS.Timeout | null = null;
  /** The runtime goal this run is following, once one is set or read back. */
  let activeGoal: GoalState | null = null;
  /** The runtime's own last reported goal status, tracked for state-change logs. */
  let goalStatus: string | null = null;
  /**
   * This run is the goal's loop: the runtime starts the next turn itself, so
   * the run stays alive and keeps the thread slot until the goal stops being
   * active. Without the slot and the sink, automatic turns would run unseen.
   */
  let goalLoop = false;
  /** A goal-loop teardown is asking the runtime whether a turn is still live. */
  let goalEnding = false;
  /**
   * A gap stop is waiting on the runtime's own answer. A second stop must not
   * release the slot locally while that read is still on the wire.
   */
  let gapAbortPending = false;
  /**
   * A goal read or command is on the wire. A stop must keep the thread slot
   * until it answers: only then can this run know whether the runtime started
   * a turn from that goal, and releasing early would let the next run take the
   * slot and have its input merged into that unseen turn.
   */
  let goalAwaitPending = 0;
  /** A stop landed while a goal await was on the wire; that caller settles. */
  let abortAfterGoalAwait = false;
  /** That settlement is in progress; the slot is still this run's. */
  let goalAwaitSettling = false;

  const assistants = new Map<string, LiveAssistant>();
  const rawItems = new Map<string, Dict>();
  const notices = new Set<string>();
  const pendingApprovals = new Map<string, PendingApproval>();
  const pendingQuestions = new Map<string, PendingQuestion>();
  /** A turn's completion waits once for the last list; later frames ignore. */
  let finishingTurn = false;

  /**
   * One line per step, with the same identity fields on every line. A run's
   * story is readable by grepping its `run=`: which phase it reached, how long
   * each phase and the whole run took, and how it ended.
   */
  type RunPhase = 'spawn' | 'initialize' | 'thread' | 'edit' | 'turn' | 'close';
  const runStartedAt = Date.now();
  let phase: RunPhase = 'spawn';
  let phaseStartedAt = runStartedAt;
  let finalStatus: 'completed' | 'interrupted' | 'failed' | 'crashed' | null = null;
  let finalErrorCode: string | null = null;

  const enterPhase = (next: RunPhase): void => {
    phase = next;
    phaseStartedAt = Date.now();
  };

  const logBase = createLogger({ runId, backend: options.backend }, 'run');
  let boundKey = '';
  let boundLog = logBase;
  const log = (
    event: string,
    detail?: Record<string, unknown>,
    logOptions?: { turnId?: string; level?: 'info' | 'warn' },
  ) => {
    try {
      const now = Date.now();
      const eventTurnId = logOptions?.turnId ?? currentTurnId ?? '';
      const key = `${sessionId ?? ''}\u0000${eventTurnId}`;
      if (key !== boundKey) {
        boundKey = key;
        boundLog = logBase.child({
          ...(sessionId ? { sessionId } : {}),
          ...(eventTurnId ? { turnId: eventTurnId } : {}),
        });
      }
      // Standard fields win over a detail of the same name, so a caller cannot
      // accidentally overwrite the run's identity or phase.
      const data = {
        ...detail,
        phase,
        elapsedMs: now - runStartedAt,
        phaseMs: now - phaseStartedAt,
        ...(finalStatus ? { status: finalStatus } : {}),
        ...(finalErrorCode ? { errorCode: finalErrorCode } : {}),
      };
      if (logOptions?.level === 'warn') boundLog.warn(event, data);
      else boundLog.info(event, data);
    } catch {
      /* diagnostics must never change how a run behaves */
    }
  };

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
      log('reference_context_failed', { reason: outcome.reason, durationMs: outcome.durationMs }, { level: 'warn' });
    }
  };

  const clearTimers = () => {
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  /** Observable startup progress; forward-only and logged once per transition. */
  const stageOrder: Record<RunStage, number> = { starting: 0, preparing: 1, running: 2 };
  let reportedStage: RunStage | null = null;
  const reportStage = (stage: RunStage): void => {
    if (ended || aborted) return;
    if (reportedStage !== null && stageOrder[stage] <= stageOrder[reportedStage]) return;
    const from = reportedStage;
    reportedStage = stage;
    log('run_stage', { from, to: stage });
    options.onStage?.(stage);
  };
  reportStage('starting');

  /**
   * Startup RPCs (`ensure`, `thread/start|resume`) map their failure to a
   * stable code only at these awaits: a timeout means the runtime did not
   * start in time, any other non-RPC failure means it could not be started.
   * Ordinary turn requests keep their existing timeout classification.
   */
  const startupRpc = async <T>(method: string, call: () => Promise<T>): Promise<T> => {
    const startedAt = Date.now();
    try {
      return await call();
    } catch (error) {
      if (error instanceof CodedError) {
        if (error.code === 'runtime_start_timeout') {
          log('startup_rpc_timeout', { method, waitedMs: Date.now() - startedAt });
        }
        throw error;
      }
      if (error instanceof CodexRpcError) throw error;
      if (error instanceof CodexRequestTimeoutError) {
        log('startup_rpc_timeout', { method, waitedMs: Date.now() - startedAt });
        throw new CodedError('runtime_start_timeout', error.message);
      }
      throw new CodedError('runtime_start_failed', errorMessage(error));
    }
  };

  const cleanupTemp = () => {
    if (!tempDir) return;
    const dir = tempDir;
    tempDir = null;
    void rm(dir, { recursive: true, force: true }).catch(() => {
      /* the temp directory is best effort */
    });
  };

  /**
   * This turn's transcript writes are on disk. With a resident connection the
   * barrier is the turn's own completion, not a process exit.
   */
  const notifyProcessExit = () => {
    if (processExitNotified) return;
    processExitNotified = true;
    try {
      options.onProcessExit?.();
    } catch {
      /* the manager's bookkeeping must not break teardown */
    }
  };

  const resolveApprovals = (allow: boolean) => {
    for (const [requestId, pending] of pendingApprovals) {
      pendingApprovals.delete(requestId);
      pending.resolve({ decision: allow ? 'accept' : 'decline' });
      emit({ type: 'permission_resolved', requestId, allow, runId });
    }
  };

  /**
   * Answer every open question with "no answers". The runtime holds the turn
   * on this request, so an interrupt, a closed connection or a declined run
   * must settle it rather than leave the request hanging.
   */
  const settleQuestions = () => {
    for (const [requestId, pending] of pendingQuestions) {
      pendingQuestions.delete(requestId);
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve({ answers: {} });
      emit({ type: 'question_resolved', requestId, runId, rejected: true });
    }
  };

  const emitTasks = () => {
    if (!threadId) return;
    emit({ type: 'background_tasks', runId, sessionId, tasks: connection.tasks(threadId) });
  };

  /**
   * Hand live terminals to the ended run's inventory keeper. `turn_end`
   * clears the client's live count, so the list is re-published after it;
   * without this a turn that ended with running terminals would read idle
   * until one of them changed state.
   */
  const retainEndedTasks = (id: string | null): boolean => {
    if (!id || connection.runningTaskCount(id) === 0) return false;
    connection.startTaskPolling(id);
    emitTasks();
    return true;
  };

  /**
   * Background terminals change while no turn is running. They keep this run
   * alive as an inventory keeper: the connection must not idle-close while a
   * terminal is live, so the subscription stays until the last one settles.
   */
  const onTasks = (tasks: BackgroundTaskInfo[]) => {
    emit({ type: 'background_tasks', runId, sessionId, tasks });
    if (ended && threadId && connection.runningTaskCount(threadId) === 0) {
      connection.unsubscribe(threadId);
    }
  };

  const onConnectionClosed = (event: CodexConnectionClosedEvent) => {
    if (ended) return;
    ended = true;
    markStopped();
    finishingTurn = true;
    clearTimers();
    resolveApprovals(false);
    settleQuestions();
    cleanupTemp();
    notifyProcessExit();
    const interrupted = aborted || event.intentional;
    if (interrupted) {
      finalStatus = 'interrupted';
      emit({ type: 'turn_end', runId, sessionId, aborted: true });
    } else {
      finalStatus = 'crashed';
      finalErrorCode = 'run_crashed';
      emit({
        type: 'turn_end',
        runId,
        sessionId,
        error: event.detail,
        errorCode: 'run_crashed',
        detail: event.detail,
      });
    }
    log('turn_end', {
      turnStatus: finalStatus,
      aborted: interrupted,
      ...(interrupted ? {} : { error: event.detail }),
    });
    log('connection_closed', {
      reason: event.reason,
      intentional: event.intentional,
      generation: event.generation,
      stderr: event.stderrTail || undefined,
    });
  };

  const adoptThread = (id: string) => {
    if (threadId !== id) {
      threadId = id;
    }
    if (id !== sessionId) {
      sessionId = id;
      handle.sessionId = id;
      options.onSession(id);
    }
    if (connectionKey) {
      adoptExecutionConnection(connectionKey, id, connection);
      connectionKey = null;
    }
    rawItems.clear();
    assistants.clear();
    lastReplyPreview = undefined;
    turnFinalPreview = undefined;
    currentTurnId = null;
    turnStarted = false;
  };

  /**
   * Cut the thread before the edited turn, on the connection that just loaded
   * it. The runtime only accepts `thread/revert` for a thread loaded in the
   * calling process, and it rewrites the branch synchronously: once this
   * answers, the old turns are gone from the model's context and the rollout
   * the reader will see. The runtime offers no message-level cut; the edited
   * prompt's turn id is the finest cut point.
   */
  const revertForEdit = async (id: string, beforeTurnId: string): Promise<void> => {
    if (aborted || ended) return;
    // The cut turn can still be settling in the runtime; its completion may
    // arrive before or after the revert answer. It must never end this run.
    staleTurnIds.add(beforeTurnId);
    try {
      await connection.request('thread/revert', { threadId: id, beforeTurnId }, THREAD_TIMEOUT_MS);
      editApplied = true;
      log('thread_reverted', { beforeTurnId });
    } catch (error) {
      log('thread_revert_failed', { beforeTurnId, error: errorMessage(error) });
      throw editResendError(error);
    }
  };

  const announceSession = (reportedModel: string | undefined) => {
    if (!sessionId) return;
    const announced = reportedModel ?? model;
    emit({ type: 'session_started', runId, sessionId });
    emit({
      type: 'session_init',
      runId,
      sessionId,
      cwd: options.cwd,
      permissionMode,
      ...(announced ? { model: announced } : {}),
      commands: [],
    });
  };

  const imageInputs = async (images: ImageRef[]): Promise<unknown[]> => {
    const inputs: unknown[] = [];
    for (const image of images) {
      const read = await readAttachmentAsync(image.id);
      if (!read) continue;
      if (!tempDir) tempDir = await mkdtemp(path.join(tmpdir(), 'hermit-codex-'));
      const extension =
        read.mediaType === 'image/jpeg'
          ? '.jpg'
          : read.mediaType === 'image/png'
            ? '.png'
            : read.mediaType === 'image/gif'
              ? '.gif'
              : '.webp';
      const file = path.join(tempDir, `${image.id}${extension}`);
      try {
        await writeFile(file, read.buffer, { mode: 0o600 });
        inputs.push({ type: 'localImage', path: file });
      } catch {
        /* an unreadable attachment is left out rather than failing the turn */
      }
    }
    return inputs;
  };

  const buildInput = async (
    text: string,
    images: ImageRef[],
    parts?: InputPart[],
    context?: string | null,
  ): Promise<unknown[]> => {
    const input: unknown[] = [];
    // Native skill items go first, the way the runtime's own composer orders
    // them; several ride one turn, so a message can invoke more than one.
    for (const part of parts ?? []) {
      if (part.kind !== 'skill') continue;
      input.push({ type: 'skill', name: part.name, ...(part.path ? { path: part.path } : {}) });
    }
    if (text) input.push({ type: 'text', text });
    // A session snapshot rides as its own user text item beside the user's
    // message; the read side recognizes the envelope and keeps it out of bubbles.
    if (context) input.push({ type: 'text', text: context });
    input.push(...(await imageInputs(images)));
    if (input.length === 0) input.push({ type: 'text', text: '' });
    return input;
  };

  const timestampOf = (params: Dict): string | null => {
    const started = asNumber(params.startedAtMs);
    return started === undefined ? null : new Date(started).toISOString();
  };

  /** Codex labels progress messages `commentary`, the closing reply `final_answer`. */
  const assistantPhaseOf = (item: Dict): AssistantPhase | undefined => {
    const phase = asString(item.phase);
    return phase === 'commentary' || phase === 'final_answer' ? phase : undefined;
  };

  const ensureAssistant = (itemId: string, timestamp: string | null): LiveAssistant | null => {
    const existing = assistants.get(itemId);
    if (existing) return existing;
    const raw = rawItems.get(itemId);
    if (!raw) return null;
    const phase = assistantPhaseOf(raw);
    const plan = planItem(raw);
    if (plan.kind === 'ignore' || plan.kind === 'notice') return null;
    const blockId = `${itemId}:0`;
    const block = blockFor(plan, itemId);
    const live: LiveAssistant = {
      itemId,
      blockId,
      kind: plan.kind,
      text: plan.kind === 'tool' ? '' : plan.text,
      ...(phase ? { phase } : {}),
      output: '',
      input: plan.kind === 'tool' ? plan.input : undefined,
      sawDelta: false,
    };
    assistants.set(itemId, live);
    emit({
      type: 'assistant_started',
      runId,
      itemId,
      timestamp,
      ...(phase ? { phase } : {}),
      ...(currentTurnId ? { turnId: currentTurnId } : {}),
    });
    emit({ type: 'block_started', runId, itemId, blockId, block });
    return live;
  };

  const emitNotice = (params: Dict, itemId: string, text: string, level: NoticeLevel) => {
    if (!text || notices.has(itemId)) return;
    notices.add(itemId);
    emit({
      type: 'notice',
      runId,
      item: {
        kind: 'notice',
        id: itemId,
        timestamp: timestampOf(params) ?? new Date().toISOString(),
        text,
        level,
        // The rollout reader has no surface for these rows, so this id never
        // reaches the transcript; the client must keep it when the run ends.
        local: true,
      },
    });
  };

  const emitMissingText = (live: LiveAssistant, full: string) => {
    if (!full) return;
    let missing = full;
    if (live.text && full.startsWith(live.text)) missing = full.slice(live.text.length);
    else if (live.sawDelta) missing = '';
    if (!missing) return;
    live.text += missing;
    emit({
      type: 'block_delta',
      runId,
      itemId: live.itemId,
      blockId: live.blockId,
      channel: live.kind === 'thinking' ? 'thinking' : 'text',
      text: missing,
    });
  };

  const startItem = (params: Dict) => {
    const item = asObject(params.item);
    const itemId = asString(item?.id);
    if (!item || !itemId) return;
    rawItems.set(itemId, item);
    const plan = planItem(item);
    if (plan.kind === 'ignore') return;
    if (plan.kind === 'notice') {
      emitNotice(params, itemId, plan.text, plan.level);
      return;
    }
    ensureAssistant(itemId, timestampOf(params));
  };

  const completeItem = (params: Dict) => {
    const item = asObject(params.item);
    const itemId = asString(item?.id);
    if (!item || !itemId) return;
    rawItems.set(itemId, item);
    const plan = planItem(item);
    if (plan.kind === 'ignore') return;
    if (plan.kind === 'notice') {
      emitNotice(params, itemId, plan.text, plan.level);
      return;
    }
    let live = assistants.get(itemId);
    if (!live) {
      live = ensureAssistant(itemId, timestampOf(params)) ?? undefined;
      if (!live) return;
    }
    if (live.kind !== 'tool') {
      const full = completedTextOf(item);
      if (full) emitMissingText(live, full);
      if (live.kind === 'text') {
        const phase = assistantPhaseOf(item) ?? live.phase;
        if (phase) live.phase = phase;
        const preview = notificationPreview(full || live.text);
        if (preview && !(phase === 'commentary' && turnFinalPreview)) {
          lastReplyPreview = preview;
          if (phase === 'final_answer') turnFinalPreview = preview;
        }
      }
      return;
    }
    if (plan.kind === 'tool' && JSON.stringify(plan.input) !== JSON.stringify(live.input)) {
      live.input = plan.input;
      emit({ type: 'tool_input', runId, itemId, blockId: live.blockId, input: plan.input });
    }
    const result = toolResultOf(item, live.output);
    if (!result) return;
    emit({
      type: 'tool_result',
      runId,
      itemId,
      blockId: live.blockId,
      result: result.result,
      isError: result.isError,
    });
  };

  const handleDelta = (method: string, params: Dict) => {
    const delta = deltaOf(method, params);
    if (!delta) return;
    let live = assistants.get(delta.itemId);
    if (!live) {
      rawItems.set(delta.itemId, {
        type: delta.channel === 'thinking' ? 'reasoning' : 'agentMessage',
        id: delta.itemId,
        text: '',
      });
      live = ensureAssistant(delta.itemId, null) ?? undefined;
    }
    if (!live) return;
    live.sawDelta = true;
    live.text += delta.text;
    emit({
      type: 'block_delta',
      runId,
      itemId: live.itemId,
      blockId: live.blockId,
      channel: delta.channel,
      text: delta.text,
    });
  };

  const handleOutputDelta = (method: string, params: Dict) => {
    const output = outputDeltaOf(method, params);
    if (!output) return;
    const live = assistants.get(output.itemId);
    if (live) live.output += output.text;
  };

  const handleUsage = (params: Dict) => {
    const tokenUsage = asObject(params.tokenUsage) ?? asObject(params.usage);
    const window =
      asNumber(tokenUsage?.modelContextWindow) ??
      asNumber(params.modelContextWindow) ??
      asNumber(params.model_context_window);
    if (window) contextWindow = window;
    const usage = contextUsageOf(params, contextWindow);
    if (usage) {
      lastContext = usage;
      if (sessionId) options.onContext(sessionId, usage);
    }
    lastUsageRaw = tokenUsage ?? params;
  };

  /**
   * Stop the runtime's automatic continuation. The run is ending, so the goal
   * must not keep starting turns in a thread whose sink is gone.
   */
  const pauseGoal = (): Promise<void> => {
    if (!goalLoop || !activeGoal?.active || !threadId) return Promise.resolve();
    goalLoop = false;
    // Record the pause locally first: the request is fire-and-forget and the
    // run may end before its answer arrives. A stale `active` here would keep
    // the manager's queue bypass on and let the runtime's next automatic turn
    // start with nobody watching. A later `thread/goal/get` corrects it.
    const paused: GoalState = { ...activeGoal, paused: true };
    activeGoal = paused;
    if (sessionId) options.onGoal(sessionId, paused);
    // Callers that are about to release the connection can await this so the
    // pause is on disk before the process may be torn down; the others keep
    // firing it and settle the run without waiting.
    return connection
      .request('thread/goal/set', { threadId, origin: 'user', status: 'paused' }, INTERRUPT_TIMEOUT_MS)
      .then(
        () => undefined,
        () => undefined,
      );
  };

  /**
   * Ask the runtime whether a turn is still live. Local flags are only the
   * events this process happened to observe; `thread/read` is the runtime's
   * own answer, which closes the window between a goal command's response and
   * a delayed `turn/started`.
   */
  const runtimeTurnLive = async (): Promise<'live' | 'idle' | 'unknown'> => {
    if (turnStarted || currentTurnId !== null) return 'live';
    if (!threadId) return 'idle';
    try {
      const response = await connection.request<Dict>('thread/read', { threadId }, GOAL_STATUS_TIMEOUT_MS);
      const status = asString(asObject(asObject(response?.thread)?.status)?.type);
      // Waiting on approval or input is `active` plus an `activeFlags` entry,
      // so the status alone says a turn is live.
      const live = status === 'active';
      // Record the runtime's answer: abort and the interrupted-completion
      // filter read the local flag, and a stop taken before `turn/started`
      // arrives must not release a slot whose turn the runtime just confirmed.
      if (live) turnStarted = true;
      return live ? 'live' : 'idle';
    } catch (error) {
      if (error instanceof CodexRpcError) {
        // A runtime that cannot answer predates native goals; keep the local
        // observation rather than inventing a wait that may never end.
        log('goal_status_read_unsupported', { error: errorMessage(error) });
        return 'idle';
      }
      // The connection itself failed or the read timed out. Do not stamp the
      // local flag with an answer we do not have: callers close the connection
      // on `unknown`, which is the only way to be sure no turn outlives it.
      log('goal_status_read_failed', { error: errorMessage(error) });
      return 'unknown';
    }
  };

  /**
   * Settle a run that was stopped while a goal read or command was on the
   * wire. `hardAbort` kept the thread slot on purpose: the answer may have
   * left an active goal, and the runtime may have started a turn from it that
   * this run never observed. Pause the goal, ask the runtime, then settle.
   * Closing the connection is safe here because the slot is still ours; by the
   * time it is released, no later run can be using the connection.
   */
  const settleGoalAwaitAbort = async (): Promise<void> => {
    abortAfterGoalAwait = false;
    goalAwaitSettling = true;
    try {
      if (goalLoop) await pauseGoal();
      if (ended) return;
      const state = threadId && turnClaimed ? await runtimeTurnLive() : 'idle';
      if (state !== 'idle') log('run_abort_unconfirmed', { reason: `goal-await-${state}-turn` });
      finishAbortLocally(state !== 'idle');
    } finally {
      goalAwaitSettling = false;
      // A second stop during the settle may have re-armed the deferral; the
      // settle just finished it, so nothing is left to call again.
      abortAfterGoalAwait = false;
    }
  };

  /**
   * End the goal loop only after the runtime confirms no turn is live. If a
   * turn is still running, drop the loop flag and let its completion settle
   * the run; releasing the slot now would let the next prompt merge into it.
   */
  const endGoalLoop = async (status: 'completed' | 'interrupted'): Promise<void> => {
    if (ended || goalEnding) return;
    goalEnding = true;
    goalLoop = false;
    try {
      const state = await runtimeTurnLive();
      if (ended) return;
      // A stop landed while the probe was on the wire. `hardAbort` kept the
      // slot for this answer, so settle it here instead of leaving a live turn
      // with no sink (the probe may have just confirmed one).
      if (aborted) {
        await settleGoalAwaitAbort();
        return;
      }
      if (state === 'live') return;
      if (state === 'unknown') {
        // No turn_end will arrive for a goal loop once the last turn settled.
        // The answer is unknowable, so destroy the connection and settle;
        // closing is the only way to be sure an unobserved turn cannot outlive
        // this run.
        log('goal_end_unconfirmed');
        finishGoalLoop(status, true);
        return;
      }
      finishGoalLoop(status);
    } finally {
      goalEnding = false;
    }
  };

  /**
   * End the run that owns the goal loop. Everything a normal turn end does,
   * plus dropping the loop flag so no later frame restarts anything.
   */
  const finishGoalLoop = (status: 'completed' | 'interrupted', closeConnection = false): void => {
    if (ended) return;
    ended = true;
    markStopped();
    finishingTurn = true;
    goalLoop = false;
    clearTimers();
    resolveApprovals(false);
    settleQuestions();
    if (threadId && turnClaimed) connection.endTurn(threadId);
    notifyProcessExit();
    finalStatus = status;
    emit({
      type: 'turn_end',
      runId,
      sessionId,
      durationMs: Date.now() - runStartedAt,
      ...(lastUsageRaw === null || lastUsageRaw === undefined ? {} : { usage: lastUsageRaw }),
      ...(status === 'completed' && lastReplyPreview ? { preview: lastReplyPreview } : {}),
      ...(status === 'interrupted' ? { aborted: true } : {}),
    });
    log('goal_loop_end', { status, connectionClosed: closeConnection });
    cleanupTemp();
    if (threadId) {
      if (closeConnection) {
        connection.unsubscribe(threadId, sink);
        void connection.close(status === 'interrupted' ? 'interrupted' : 'closed');
      } else if (!retainEndedTasks(threadId)) {
        connection.unsubscribe(threadId, sink);
      }
    }
  };

  /**
   * Apply a `/goal` command to the runtime. The answer says whether the goal
   * is now active, i.e. whether this run must stay alive to own its automatic
   * turns. Errors propagate: a failed command is a failed run at the start
   * boundary, and a refused steer for a message sent into a live loop.
   */
  const applyGoalCommand = async (command: CodexGoalCommand): Promise<AppliedGoalCommand> => {
    if (!threadId) throw new Error('goal command without a thread');
    if (command.kind === 'clear') {
      await connection.request('thread/goal/clear', { threadId, origin: 'user' }, TURN_TIMEOUT_MS);
      activeGoal = null;
      goalStatus = null;
      goalLoop = false;
      if (sessionId) options.onGoal(sessionId, null);
      return { active: false, status: null, goal: null };
    }
    const response = await connection.request<Dict>(
      'thread/goal/set',
      {
        threadId,
        origin: 'user',
        ...(command.kind === 'set' ? { objective: command.objective } : {}),
        status: 'active',
      },
      TURN_TIMEOUT_MS,
    );
    const rawGoal = asObject(response?.goal);
    const goal = codexGoalState(rawGoal);
    const status = asString(rawGoal?.status) ?? null;
    activeGoal = goal;
    goalStatus = status;
    // Set the loop before notifying: a listener that delivers queued messages
    // asks the driver to steer them, and that path depends on the loop flag.
    const active = status === 'active';
    goalLoop = active;
    if (sessionId && goal) options.onGoal(sessionId, goal);
    // A set (edit) that lands on a limited or blocked goal still updated the
    // objective; only resume promises the runtime will start turns again.
    if (command.kind === 'resume' && status !== 'active') {
      const refusal = resumeRefusal(status);
      log('goal_resume_refused', {
        status,
        code: refusal.code,
        tokenBudget: asNumber(rawGoal?.tokenBudget) ?? null,
        tokensUsed: asNumber(rawGoal?.tokensUsed) ?? null,
      });
      throw new CodedError(refusal.code, refusal.message);
    }
    return { active, status, goal };
  };

  const completeTurn = (params: Dict) => {
    if (ended || finishingTurn) return;
    finishingTurn = true;
    clearTimers();
    resolveApprovals(false);
    settleQuestions();
    const turn = asObject(params.turn) ?? params;
    const status = asString(turn.status) ?? 'completed';
    const errorRecord = asObject(turn.error);
    const rawError = typeof turn.error === 'string' ? turn.error : asString(errorRecord?.message);
    const interrupted = aborted || status === 'interrupted' || status === 'cancelled' || status === 'canceled';
    const failed = !interrupted && (Boolean(rawError) || status === 'failed');
    const durationMs = asNumber(turn.durationMs) ?? asNumber(turn.duration_ms) ?? asNumber(params.durationMs);
    const usage = usageOfTurn(turn, contextWindow);
    if (usage) {
      lastContext = usage;
      if (sessionId) options.onContext(sessionId, usage);
    }
    const usageRaw = turn.usage ?? lastUsageRaw;
    // A goal loop outlives one automatic turn. The runtime starts the next
    // turn itself, so settle this turn without ending the run or releasing
    // the thread: the sink must stay to answer its approvals and questions.
    // A failed turn stops the loop instead; leaving the goal active would let
    // the runtime keep working with nobody watching.
    if (goalLoop && !interrupted && !failed) {
      finishingTurn = false;
      currentTurnId = null;
      // No turn is in flight in a gap, even though the thread's slot stays
      // claimed for the loop. A stop here must end the run locally instead of
      // waiting for an interrupt the runtime has nothing to interrupt.
      turnStarted = false;
      turnFinalPreview = undefined;
      if (threadId) void connection.refreshTasks(threadId).catch(() => {});
      log('goal_turn_complete', { turnStatus: status, durationMs });
      return;
    }
    markStopped();
    // The runtime can end a goal turn by itself (interrupted/cancelled). Pause
    // the goal before settling, or it would keep starting turns after this
    // run's sink is gone. A user stop has already paused it; this is a no-op.
    if (goalLoop && (failed || interrupted)) void pauseGoal();
    if (interrupted) finalStatus = 'interrupted';
    else if (failed) {
      finalStatus = 'failed';
      if (!rawError) finalErrorCode = 'execution_failed';
    } else finalStatus = 'completed';
    void (async () => {
      // One last level read so the panel's final snapshot is current; the
      // terminals themselves keep running (the connection owns them now).
      if (threadId) await connection.refreshTasks(threadId).catch(() => {});
      // The connection can die during that read. `onConnectionClosed` already
      // settled the run; a completion frame now would be a second `turn_end`.
      if (ended) return;
      ended = true;
      markStopped();
      notifyProcessExit();
      // Release the turn slot before `turn_end` wakes the queue, so the next
      // run on this session can claim it immediately.
      if (threadId) connection.endTurn(threadId);
      emit({
        type: 'turn_end',
        runId,
        sessionId,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(usageRaw === null || usageRaw === undefined ? {} : { usage: usageRaw }),
        ...(failed && rawError ? { error: rawError } : {}),
        ...(failed && !rawError ? { error: status, errorCode: 'execution_failed' as const, detail: status } : {}),
        ...(!failed && !interrupted && lastReplyPreview ? { preview: lastReplyPreview } : {}),
        ...(interrupted ? { aborted: true } : {}),
      });
      log('turn_end', {
        turnStatus: status,
        durationMs,
        aborted: interrupted,
        error: failed ? (rawError ?? status) : undefined,
      });
      cleanupTemp();
      if (!threadId) return;
      if (!retainEndedTasks(threadId)) {
        connection.unsubscribe(threadId, sink);
      }
    })();
  };

  const handleNotification = (method: string, params: unknown) => {
    const frame = asObject(params) ?? {};
    switch (method) {
      case 'thread/started': {
        // The response names the thread; this only covers a frame that races
        // ahead of it for the thread this run already owns.
        const id = asString(asObject(frame.thread)?.id);
        if (id && threadId && id === threadId) adoptThread(id);
        return;
      }
      case 'thread/name/updated':
        if (sessionId) options.onSessionTitle?.(sessionId);
        return;
      case 'thread/goal/updated': {
        const rawGoal = asObject(frame.goal);
        const status = asString(rawGoal?.status);
        if (status !== undefined && status !== goalStatus) {
          log('goal_status_updated', {
            from: goalStatus,
            to: status,
            tokenBudget: asNumber(rawGoal?.tokenBudget) ?? null,
            tokensUsed: asNumber(rawGoal?.tokensUsed) ?? null,
          });
        }
        if (status !== undefined) goalStatus = status;
        const goal = codexGoalState(rawGoal);
        activeGoal = goal;
        if (sessionId) options.onGoal(sessionId, goal);
        // The runtime's own lifecycle ends the loop: only `active` keeps
        // starting automatic turns; `complete`, `paused` and the limited
        // states do not. With a turn in flight, let its completion settle the
        // run so the final answer still reaches the transcript.
        if (goalLoop && status !== 'active') void endGoalLoop('completed');
        return;
      }
      case 'thread/goal/cleared':
        activeGoal = null;
        goalStatus = null;
        if (sessionId) options.onGoal(sessionId, null);
        if (goalLoop) void endGoalLoop('completed');
        return;
      case 'turn/started':
        currentTurnId = turnIdOf(frame) ?? asString(asObject(frame.turn)?.id) ?? currentTurnId;
        // A goal's automatic turns never pass through this run's `turn/start`,
        // so the notice is the only proof a turn is live. Abort and the
        // interrupted-completion filter both read this flag.
        turnStarted = true;
        // The runtime starts the next goal turn itself after the previous one
        // settled; the run is live again without a new `turn_end`.
        if (goalLoop) finishingTurn = false;
        return;
      case 'thread/reverted': {
        // The response already confirmed the cut for the editing run; the
        // notice adds nothing the run does not know, but it marks the rewrite
        // in the log so a stale rollout is explainable.
        const id = asString(frame.threadId);
        if (id && threadId && id === threadId) log('thread_reverted_notice');
        return;
      }
      case 'turn/completed': {
        // Only this run's own turn may end it: a cut turn can leave its
        // completion in flight, and a later frame belongs to the branch the
        // edit removed. `currentTurnId` is set from `turn/started` or the
        // `turn/start` response; the removed turn id is recorded up front.
        const frameTurnId = turnIdOf(frame) ?? asString(asObject(frame.turn)?.id);
        if (
          frameTurnId &&
          (staleTurnIds.has(frameTurnId) || (currentTurnId !== null && frameTurnId !== currentTurnId))
        ) {
          log('turn_completed_stale', { turnId: frameTurnId, currentTurnId: currentTurnId ?? undefined });
          return;
        }
        const status = asString(asObject(frame.turn)?.status);
        if (!turnStarted && status === 'interrupted') {
          log('turn_completed_stale', { turnId: frameTurnId ?? undefined });
          return;
        }
        // A goal loop settles several turns in one run; a repeated completion
        // frame must not settle the same turn twice.
        if (frameTurnId && settledTurnIds.has(frameTurnId)) {
          log('turn_completed_repeated', { turnId: frameTurnId });
          return;
        }
        if (frameTurnId) settledTurnIds.add(frameTurnId);
        completeTurn(frame);
        return;
      }
      case 'item/started':
        startItem(frame);
        return;
      case 'item/completed':
        completeItem(frame);
        return;
      case 'thread/tokenUsage/updated':
        handleUsage(frame);
        return;
      default:
        // Delta method names are mixed camelCase (`…TextDelta`) and
        // `…/delta`, so both handlers are asked about every other
        // notification; each returns null for a method it does not know.
        handleOutputDelta(method, frame);
        handleDelta(method, frame);
    }
  };

  const approvalRequest = (frame: Dict, kind: 'command' | 'file'): Promise<unknown> => {
    const card = codexApprovalCard(kind, frame, rawItems.get(asString(frame.itemId) ?? ''));
    if (policy.autoDecline) return Promise.resolve({ decision: 'decline' });
    emit({ type: 'permission_request', runId, ...card });
    return new Promise<unknown>((resolve) =>
      pendingApprovals.set(card.requestId, { requestId: card.requestId, resolve }),
    );
  };

  /**
   * One `item/tool/requestUserInput` request held open on the question card.
   * An empty answer object is what the runtime sees for a decline, a cancel or
   * an expired question.
   */
  const questionRequest = (frame: Dict): Promise<unknown> => {
    const entries = codexQuestions(frame);
    if (entries.length === 0 || policy.autoDecline) return Promise.resolve({ answers: {} });
    // `isBlocking: false` means the runtime does not hold the turn for this
    // request. Showing a card would promise an answer the runtime never reads,
    // so the request is answered with nothing and logged instead.
    if (frame.isBlocking === false) {
      log('question_nonblocking', { itemId: asString(frame.itemId) ?? undefined });
      return Promise.resolve({ answers: {} });
    }
    const requestId = randomUUID();
    const toolUseId = asString(frame.itemId) ?? null;
    return new Promise<unknown>((resolve) => {
      const pending: PendingQuestion = { requestId, entries, resolve, timer: null };
      pendingQuestions.set(requestId, pending);
      emit({
        type: 'question_request',
        runId,
        requestId,
        toolUseId,
        questions: entries.map((entry) => entry.question),
      });
      // The runtime's own deadline for the whole request; when it passes,
      // answer with nothing so the turn can continue instead of hanging.
      const autoResolutionMs = questionAutoResolutionMs(frame);
      if (autoResolutionMs !== undefined) {
        pending.timer = setTimeout(() => {
          const current = pendingQuestions.get(requestId);
          if (!current) return;
          pendingQuestions.delete(requestId);
          current.resolve({ answers: {} });
          emit({ type: 'question_resolved', requestId, runId, rejected: true });
          log('question_timeout', { requestId, autoResolutionMs });
        }, autoResolutionMs);
        pending.timer.unref?.();
      }
    });
  };

  const handleServerRequest = (method: string, params: unknown): Promise<unknown> | unknown => {
    const frame = asObject(params) ?? {};
    if (method === 'item/commandExecution/requestApproval') return approvalRequest(frame, 'command');
    if (method === 'item/fileChange/requestApproval') return approvalRequest(frame, 'file');
    if (method === 'item/tool/requestUserInput') return questionRequest(frame);
    throw new CodexRpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
  };

  const sink: CodexThreadSink = {
    onNotification: handleNotification,
    onRequest: handleServerRequest,
    onTasks,
    onClosed: onConnectionClosed,
  };

  const threadParams = (): Dict => ({
    cwd: options.cwd,
    ...(model ? { model } : {}),
    approvalPolicy: policy.approvalPolicy,
    sandbox: policy.sandbox,
    ...promptParams(),
  });

  function promptParams(): Dict {
    // The runtime always carries its own base instructions. A preset keeps
    // them, a custom prompt replaces them, and an append rides on top.
    switch (options.prompt.kind) {
      case 'custom':
        return { baseInstructions: options.prompt.text };
      case 'append':
        return { developerInstructions: options.prompt.text };
      default:
        return {};
    }
  }

  const collaborationModeParams = (
    modePolicy: typeof policy = policy,
    nextModel: string | undefined = model,
    nextEffort: string | null | undefined = effort,
  ): Dict | undefined => {
    if (nextModel === undefined) return undefined;
    // The runtime's plan mode is sticky for the thread, so every turn states
    // the mode it wants instead of only the plan turns. The settings carry the
    // current model and effort because the mode takes precedence over both.
    return {
      mode: modePolicy.plan ? 'plan' : 'default',
      settings: {
        model: nextModel,
        // A null here is the only way to clear a thread-level effort: the
        // top-level `effort: null` on settings/update preserves the old one.
        reasoning_effort: effortForRuntime(nextEffort) ?? null,
        // `null` would inject the built-in marker on every turn; an empty
        // string keeps the thread's own prompt history untouched.
        developer_instructions: modePolicy.plan ? null : '',
      },
    };
  };

  /**
   * Make the thread's sticky settings match this run before the runtime starts
   * the goal's own turns. Those turns are not built by `turnParams`, so the
   * collaboration mode (plan/default) has to live on the thread; otherwise a
   * goal set while the UI shows plan runs with the thread's default mode.
   */
  const syncGoalThreadSettings = async (): Promise<void> => {
    try {
      await connection.request('thread/settings/update', threadSettingsParams(policy), TURN_TIMEOUT_MS);
      log('goal_settings_synced');
    } catch (error) {
      // An older runtime without the method still runs the goal; the mode is
      // then whatever the thread already had. The run itself is not refused.
      log('goal_settings_sync_failed', { error: errorMessage(error) });
    }
  };

  const turnParams = (input: unknown[]): Dict => {
    const runtimeEffort = effortForRuntime(effort);
    const collaborationMode = collaborationModeParams();
    return {
      threadId,
      input,
      cwd: options.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandboxPolicy: policy.sandboxPolicy,
      ...(model ? { model } : {}),
      ...(runtimeEffort ? { effort: runtimeEffort } : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
      clientUserMessageId: options.turnUuid,
    };
  };

  /**
   * The same policy a `turn/start` would carry, for
   * `thread/settings/update`. The goal loop's later turns are started by the
   * runtime, so a live change has to reach the thread itself. `overrides`
   * lets a caller describe the value it is about to apply; an explicit
   * `effort: null` still travels through the collaboration mode, which is
   * what clears a thread-level effort.
   */
  const threadSettingsParams = (
    modePolicy: typeof policy,
    overrides: { model?: string; effort?: string | null } = {},
  ): Dict => {
    const nextModel = overrides.model ?? model;
    const nextEffort = overrides.effort === undefined ? effort : overrides.effort;
    const runtimeEffort = effortForRuntime(nextEffort);
    const collaborationMode = collaborationModeParams(modePolicy, nextModel, nextEffort);
    return {
      threadId,
      approvalPolicy: modePolicy.approvalPolicy,
      sandboxPolicy: modePolicy.sandboxPolicy,
      ...(nextModel ? { model: nextModel } : {}),
      ...(runtimeEffort ? { effort: runtimeEffort } : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
    };
  };

  const refreshModels = async () => {
    if (ended) return;
    try {
      const payload = await loadCodexCapabilities(connection);
      if (payload.models.length === 0) return;
      options.onCapabilities(options.cwd, payload);
      emit({ type: 'models_update', backend: options.backend, cwd: options.cwd, models: payload.models });
    } catch (error) {
      log('capabilities_failed', { error: errorMessage(error) });
    }
  };

  const taskSource: BackgroundTaskSource = {
    snapshot: () => (threadId ? connection.tasks(threadId) : []),
    refresh: async () => (threadId ? connection.refreshTasks(threadId) : null),
    stop: async (taskId) => (threadId ? connection.terminateTask(threadId, taskId) : 'gone'),
    // The runtime exposes no readable tail for a thread terminal; saying so is
    // better than inventing a stream it does not have.
    output: async () => null,
    runningCount: () => (threadId ? connection.runningTaskCount(threadId) : 0),
    liveCount: () => (threadId ? connection.runningTaskCount(threadId) : 0),
  };

  const steer = async (input: {
    text: string;
    images: ImageRef[];
    uuid: string;
    parts?: InputPart[];
  }): Promise<string | null> => {
    if (ended || aborted || isStopped()) return null;
    // Compaction is its own RPC and cuts whatever turn is open, so it cannot
    // ride `turn/steer`. Without a goal loop, null tells the manager to queue
    // it; the next run compacts once this turn has ended. A goal loop never
    // ends on its own, so the queue would never run there: compact in the gap,
    // and refuse while a turn is in flight so the message cannot be stranded.
    if (isCompactCommand(input.text)) {
      if (!goalLoop) return null;
      if (startupPending) return null;
      if (turnStarted || currentTurnId !== null) {
        throw new CodedError('goal_compact_busy', '目标运行中，请等当前回合结束后再压缩');
      }
      try {
        turnStarted = true;
        await connection.request('thread/compact/start', { threadId }, TURN_TIMEOUT_MS);
        return input.uuid;
      } catch (error) {
        log('goal_compact_failed', { error: errorMessage(error) });
        if (!(error instanceof CodexRpcError)) {
          turnStarted = false;
          await pauseGoal();
          finishGoalLoop('interrupted', true);
        } else {
          turnStarted = false;
          await pauseGoal();
          await endGoalLoop('interrupted');
        }
        return null;
      }
    }
    if (ended || !threadId) return null;
    if (startupPending) return null;
    // `/goal` is a runtime mutation, not prompt text. While the goal loop owns
    // the run there is no new run to apply it, so it is translated here; the
    // manager would otherwise deliver it to the model as ordinary words.
    const goalCommand = parseCodexGoalCommand(input.text);
    if (goalCommand) {
      let applied = true;
      let goalError: unknown;
      let resultingStatus: string | null = null;
      goalAwaitPending += 1;
      try {
        // The runtime starts the loop's turns itself, so the mode and policy
        // have to be on the thread before a resumed or replaced goal runs.
        if (goalCommand.kind !== 'clear') await syncGoalThreadSettings();
        const result = await applyGoalCommand(goalCommand);
        resultingStatus = result.status;
      } catch (error) {
        applied = false;
        goalError = error;
        log('goal_command_failed', { action: goalCommand.kind, error: errorMessage(error) });
      } finally {
        goalAwaitPending -= 1;
      }
      // The command's await is another stop window. If the stop landed in a
      // goal gap, the abort kept the slot for this answer: pause the goal the
      // command set and settle with the runtime's own state. With a known
      // turn, interrupt owns the completion and only the pause is due here.
      if (aborted || ended) {
        if (abortAfterGoalAwait) await settleGoalAwaitAbort();
        else if (goalLoop) await pauseGoal();
        return null;
      }
      if (!applied) {
        // A refusal the runtime answered with a stable reason (for example a
        // resume of a budget-limited goal) is the client's to see: keep the
        // current turn and let the manager answer the message with the code.
        if (goalError instanceof CodedError) {
          // Between automatic turns there is no turn whose completion can
          // settle the run after the loop flag dropped, so end it here. A
          // live turn keeps running and settles on its own completion.
          if (!currentTurnId) await endGoalLoop('completed');
          throw goalError;
        }
        // The message is a runtime mutation and it did not land. Leaving the
        // loop running would queue it behind a `turn_end` that never comes, so
        // pause the goal and end this run; the manager's queue then starts a
        // fresh run that retries the command and can surface its failure.
        await pauseGoal();
        await endGoalLoop('interrupted');
        return null;
      }
      log('goal_applied', {
        action: goalCommand.kind,
        resultingStatus,
        source: 'steer',
      });
      // Between automatic turns nothing else settles the run; a cleared or
      // paused goal ends it here. With a turn in flight, its completion ends
      // the run because the loop flag is already off.
      if (!goalLoop) await endGoalLoop('completed');
      // Tell the manager the command landed so it is not queued behind a
      // `turn_end` that only comes when the goal stops. With no turn in
      // flight the run may already be settled; the returned id is then only
      // the client's own message id.
      return currentTurnId ?? input.uuid;
    }
    // Between a goal's automatic turns there is no turn to steer into. The
    // reader's message opens one; the goal keeps running after it. A turn
    // already starting (or a compact or goal command on the wire) holds the
    // gap: a second follow-up must queue instead of sending another
    // `turn/start`. Claim `turnStarted` synchronously before any await so two
    // interjections arriving in the same tick cannot both open a turn.
    if (goalLoop && !currentTurnId && !turnStarted && goalAwaitPending === 0 && !goalEnding) {
      turnStarted = true;
      try {
        const outcome = await resolveReferenceContext({
          text: input.text,
          sessionId: options.sessionId ?? null,
          prepare: options.referenceContext,
          stopSignal: stop.signal,
          isStopped,
          timeoutMs: options.referenceContextTimeoutMs,
        });
        if (outcome.kind === 'cancelled') return null;
        if (outcome.kind === 'failed') logReferenceOutcome(outcome);
        // A stop can land while the reference read is on the wire. `hardAbort`
        // then saw a turn start pending (we claimed `turnStarted` above) and
        // settled by closing the connection; starting a turn now would open
        // one nobody observes.
        if (aborted || ended || isStopped()) return null;
        const referenceContext = outcome.kind === 'attached' ? outcome.text : null;
        const turnInput = await buildInput(input.text, input.images, input.parts, referenceContext);
        if (aborted || ended || isStopped()) return null;
        const started = await connection.request<Dict>(
          'turn/start',
          {
            ...turnParams(turnInput),
            // The turn belongs to this message, not to the run's first prompt;
            // the read side aliases turns by this client id.
            clientUserMessageId: input.uuid,
          },
          TURN_TIMEOUT_MS,
        );
        const startedTurnId = turnIdOf(started) ?? asString(asObject(started?.turn)?.id);
        if (startedTurnId) currentTurnId = startedTurnId;
        if (outcome.kind === 'attached') logReferenceOutcome(outcome, startedTurnId ?? input.uuid);
        finishingTurn = false;
        // The turn is on the wire even when the answer omitted its id (an
        // older runtime): reporting null would make the manager queue the same
        // message again. The client's own id is the turn id the live view uses
        // until `turn/started` names the runtime turn.
        return startedTurnId ?? input.uuid;
      } catch (error) {
        log('goal_follow_up_failed', { error: errorMessage(error) });
        if (aborted || ended) return null;
        // The message did not land. A runtime rejection is definitive (no turn
        // exists); a timeout may have started one. Either way the loop cannot
        // keep waiting for a turn that may never come: pause the goal and end
        // the run so the queued message gets a turn_end and a fresh run.
        if (error instanceof CodexRpcError) {
          turnStarted = false;
          await pauseGoal();
          await endGoalLoop('interrupted');
        } else {
          // Unknown: destroy the connection so an unobserved turn cannot
          // outlive this run, then settle.
          await pauseGoal();
          finishGoalLoop('interrupted', true);
        }
        return null;
      }
    }
    if (!currentTurnId || !connection.hasActiveTurn(threadId)) return null;
    // `turn/steer` answers over the wire. Awaiting the answer is what makes
    // the message real: a refused steer (the turn just ended, the id moved,
    // or the runtime predates the method) must come back as null so the
    // manager queues the text instead of showing a bubble that never lands.
    const expected = currentTurnId;
    try {
      const outcome = await resolveReferenceContext({
        text: input.text,
        sessionId: options.sessionId ?? null,
        prepare: options.referenceContext,
        stopSignal: stop.signal,
        isStopped,
        timeoutMs: options.referenceContextTimeoutMs,
      });
      if (outcome.kind === 'cancelled') return null;
      if (outcome.kind === 'failed') logReferenceOutcome(outcome);
      if (aborted || ended || isStopped()) return null;
      const referenceContext = outcome.kind === 'attached' ? outcome.text : null;
      const steerInput = await buildInput(input.text, input.images, input.parts, referenceContext);
      if (aborted || ended || isStopped()) return null;
      const response = await connection.request<Dict>('turn/steer', {
        threadId,
        expectedTurnId: expected,
        input: steerInput,
        clientUserMessageId: input.uuid,
      });
      const next = asString(asObject(response)?.turnId);
      if (outcome.kind === 'attached') logReferenceOutcome(outcome, expected);
      if (next) currentTurnId = next;
      return next || expected;
    } catch (error) {
      log('steer_failed', { error: errorMessage(error) });
      return null;
    }
  };

  /**
   * Settle this turn locally. The connection and its process stay; only the
   * turn slot, the thread subscription and the run's waiting cards end.
   */
  const finishAbortLocally = (closeConnection: boolean) => {
    if (ended) return;
    ended = true;
    markStopped();
    finishingTurn = true;
    clearTimers();
    if (threadId && turnClaimed) connection.endTurn(threadId);
    notifyProcessExit();
    finalStatus = 'interrupted';
    emit({ type: 'turn_end', runId, sessionId, aborted: true });
    log('run_aborted', { stage: threadId ? 'turn' : 'before-thread', connectionClosed: closeConnection });
    cleanupTemp();
    if (threadId) {
      if (closeConnection) {
        // The runtime turn could not be confirmed gone. Closing the process is
        // the only way to be sure it cannot swallow the next prompt; the
        // session stays resumable because the next run rebuilds the owner.
        connection.unsubscribe(threadId, sink);
        void connection.close('interrupted');
      } else if (!retainEndedTasks(threadId)) {
        connection.unsubscribe(threadId, sink);
      }
    } else {
      // A draft that never became a session has no thread to keep warm.
      if (connectionKey) dropExecutionConnection(connectionKey, connection);
      void connection.close('closed');
    }
  };

  /**
   * Hard abort. A runtime turn that has already started cannot be released
   * locally: the runtime does not refuse a second `turn/start`, it merges the
   * next input into the still-running turn. Keep the slot claimed until the
   * runtime confirms, or rebuild the connection when it does not answer.
   */
  const hardAbort = () => {
    if (ended || gapAbortPending) return;
    aborted = true;
    markStopped();
    // Stop the automatic continuation before ending the run. The turn itself,
    // when one is in flight, is interrupted below like any other turn.
    const goalTurn = goalLoop && currentTurnId !== null;
    // Between automatic turns the runtime may already have started the next
    // one, while `turn/started` is still in flight. Local flags cannot tell,
    // so a gap stop asks the runtime before releasing the slot.
    const goalGap = goalLoop && currentTurnId === null && !turnStarted;
    // A goal read or command is about to answer, or its stop is already being
    // settled, and may leave an active goal behind. Keep the slot; that caller
    // pauses the goal and settles this run.
    // `goalEnding` is another read that may leave a turn running: the loop has
    // already dropped `goalLoop`, so the gap test above is false while its
    // `thread/read` is on the wire. Deferring to that caller keeps the slot
    // until the runtime has answered.
    const goalAwaitInFlight = goalAwaitPending > 0 || goalAwaitSettling || goalEnding;
    void pauseGoal();
    clearTimers();
    resolveApprovals(false);
    settleQuestions();
    const turnInFlight =
      goalTurn || Boolean(threadId && turnClaimed && turnStarted && connection.hasActiveTurn(threadId));
    if (!turnInFlight) {
      if (goalAwaitInFlight && threadId && turnClaimed) {
        abortAfterGoalAwait = true;
        return;
      }
      if (goalGap && threadId && turnClaimed) {
        gapAbortPending = true;
        void (async () => {
          const state = await runtimeTurnLive();
          if (ended) return;
          if (state !== 'idle') {
            // The runtime named a live turn we cannot target, or could not
            // answer at all. Closing the connection is the only way to be sure
            // it cannot swallow the next prompt.
            log('run_abort_unconfirmed', { reason: `runtime-${state}-turn` });
            finishAbortLocally(true);
            return;
          }
          finishAbortLocally(false);
        })();
        return;
      }
      finishAbortLocally(false);
      return;
    }
    if (!currentTurnId) {
      // `turn/start` is on the wire but its id is not known yet, so there is
      // nothing to target with turn/interrupt.
      log('run_abort_unconfirmed', { reason: 'turn-id-unknown' });
      finishAbortLocally(true);
      return;
    }
    void connection.request('turn/interrupt', { threadId, turnId: currentTurnId }, 5_000).catch(() => {});
    // turn/completed ends the run through completeTurn (which releases the
    // slot). If it never arrives, closing the connection destroys the turn.
    stopTimer = setTimeout(() => {
      stopTimer = null;
      if (ended) return;
      log('run_abort_unconfirmed', { reason: 'timeout' });
      finishAbortLocally(true);
    }, INTERRUPT_TIMEOUT_MS);
    stopTimer.unref?.();
  };

  const interrupt = () => {
    if (ended) return;
    if (!threadId || !currentTurnId || !turnStarted || !connection.hasActiveTurn(threadId)) {
      hardAbort();
      return;
    }
    aborted = true;
    markStopped();
    // Stopping the run stops the loop with it; an active goal would otherwise
    // let the runtime start turns after this run's sink is gone.
    void pauseGoal();
    // A question card is not an approval: the cut turn means the runtime must
    // get an answer now instead of waiting for a click that will not come.
    settleQuestions();
    void connection.request('turn/interrupt', { threadId, turnId: currentTurnId }, 5_000).catch(() => {});
    // The runtime answers an interrupt with the cut turn's completion. If it
    // never does, the turn would keep the thread's only turn slot and the next
    // message would be merged into it (the runtime does not refuse a second
    // `turn/start`), so the session's connection is rebuilt instead.
    stopTimer = setTimeout(() => {
      stopTimer = null;
      if (ended) return;
      hardAbort();
      void connection.close('interrupted');
    }, INTERRUPT_TIMEOUT_MS);
    stopTimer.unref?.();
  };

  const reinitialize = async (): Promise<CapabilitiesPayload | null> => {
    if (ended) return null;
    try {
      // The manager persists the list against this run's backend.
      return await loadCodexCapabilities(connection);
    } catch {
      return null;
    }
  };

  const handle: RunHandle = {
    runId,
    sessionId,
    abort: () => hardAbort(),
    forceClose: () => {
      // The edit gate calls this when an edit could not be confirmed. A Codex
      // edit is confirmed by the runtime's own `thread/revert` answer, so this
      // path is only a failed edit's cleanup: drop this run's subscription and
      // let the owner idle-close when the tasks are done.
      if (threadId && connection.runningTaskCount(threadId) === 0) connection.unsubscribe(threadId, sink);
    },
    // A runtime-confirmed cut needs no transcript checkpoint: the old turns
    // are already gone from the rollout the reader will fetch.
    editApplied: () => editApplied,
    interrupt,
    tasks: taskSource,
    // `turn/steer` injects into the running turn (the runtime keeps the same
    // turn id); only a goal loop's gap starts a turn, which the manager
    // already adopts.
    steerOpensTurn: false,
    // The runtime reports each turn's `duration_ms`; Hermit does not keep a
    // second activity clock for Codex and records no Hermit duration.
    workedTime: 'native',
    steer,
    setPermissionMode: async (next) => {
      const nextPolicy = policyForMode(next);
      // Approval policy is fixed when a turn starts; a mode change made while
      // this run is live applies to the next turn, not retroactively. In a
      // goal loop the next turns are started by the runtime, which reads the
      // thread's own settings instead of this run's turn params: write the
      // change there first, or the UI would report a mode the automatic turns
      // never see. A failed write leaves the old mode in place.
      if (goalLoop && threadId) {
        await connection.request('thread/settings/update', threadSettingsParams(nextPolicy), TURN_TIMEOUT_MS);
      }
      permissionMode = next;
      policy = nextPolicy;
      log('mode_change', { mode: next, appliesTo: goalLoop ? 'runtime-turns' : 'next-turn' });
    },
    setModel: async (next) => {
      // Same rule as the permission switch: a goal loop's next turns are
      // started by the runtime and read the thread's own model.
      if (goalLoop && threadId) {
        await connection.request(
          'thread/settings/update',
          threadSettingsParams(policy, { model: next }),
          TURN_TIMEOUT_MS,
        );
      }
      model = next;
      log('model_change', { appliesTo: goalLoop ? 'runtime-turns' : 'next-turn' });
    },
    setEffort: async (next) => {
      // A null selects the model's default; only the collaboration mode can
      // clear a thread-level effort, so it is always included here.
      if (goalLoop && threadId) {
        await connection.request(
          'thread/settings/update',
          threadSettingsParams(policy, { effort: next }),
          TURN_TIMEOUT_MS,
        );
      }
      effort = next;
      return next;
    },
    getEffort: async () => effort ?? null,
    getContextUsage: async () => lastContext,
    reinitialize,
    answerPermission: (requestId, allow, _remember) => {
      const pending = pendingApprovals.get(requestId);
      if (!pending) return false;
      pendingApprovals.delete(requestId);
      // The card declares `canPersistAllow: false` and this runtime has no
      // rule store to replay a remembered choice from. A hand-written client
      // that still sends `remember` must not widen the grant for the life of
      // the resident process.
      pending.resolve({ decision: allow ? 'accept' : 'decline' });
      emit({ type: 'permission_resolved', requestId, allow, runId });
      return true;
    },
    answerQuestion: (requestId, answers) => {
      const pending = pendingQuestions.get(requestId);
      if (!pending) return false;
      pendingQuestions.delete(requestId);
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve(codexAnswers(pending.entries, answers));
      emit({ type: 'question_resolved', requestId, runId, answers: answers ?? null });
      return true;
    },
    rejectQuestion: (requestId) => {
      const pending = pendingQuestions.get(requestId);
      if (!pending) return false;
      pendingQuestions.delete(requestId);
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve({ answers: {} });
      emit({ type: 'question_resolved', requestId, runId, rejected: true });
      return true;
    },
    answerApproval: () => false,
  };

  void (async () => {
    try {
      // Start after the manager has recorded the run and echoed the seed
      // prompt: a spawn that fails immediately must not emit `turn_end`
      // before `startRun` returns.
      await Promise.resolve();
      if (aborted) {
        ended = true;
        markStopped();
        finalStatus = 'interrupted';
        emit({ type: 'turn_end', runId, sessionId, aborted: true });
        enterPhase('close');
        log('run_aborted', { stage: 'before-spawn' });
        notifyProcessExit();
        cleanupTemp();
        if (connectionKey) {
          dropExecutionConnection(connectionKey, connection);
          void connection.close('closed');
        }
        return;
      }

      enterPhase('initialize');
      const initializeStartedAt = Date.now();
      await startupRpc('ensure', () => connection.ensure());
      enterPhase('thread');
      log('connection_acquired', {
        generation: connection.currentGeneration,
        pid: connection.pid,
        durationMs: Date.now() - initializeStartedAt,
      });
      if (aborted || ended) return;

      // Resume without a sink would drop frames the runtime sends while it
      // loads the thread. Claiming the slot and the sink in one step also makes
      // a concurrent second run fail before either subscribes: a separate
      // subscribe followed by startTurn leaves a window where both subscribe
      // and the runtime merges the loser's input into the winner's turn.
      if (threadId) {
        if (!connection.claimThread(threadId, sink)) throw new ThreadBusyError();
        turnClaimed = true;
      }

      const threadStartedAt = Date.now();
      const response = options.sessionId
        ? await startupRpc('thread/resume', () =>
            connection.request<Dict>(
              'thread/resume',
              { threadId: options.sessionId, ...threadParams() },
              THREAD_TIMEOUT_MS,
            ),
          )
        : await startupRpc('thread/start', () =>
            connection.request<Dict>('thread/start', threadParams(), THREAD_TIMEOUT_MS),
          );
      if (aborted || ended) return;

      const thread = asObject(response?.thread);
      const nextThreadId = asString(thread?.id) ?? asString(response?.threadId) ?? options.sessionId;
      if (!nextThreadId) throw new Error('codex did not return a thread id');
      if (!threadId) {
        if (!connection.claimThread(nextThreadId, sink)) throw new ThreadBusyError();
        turnClaimed = true;
      }
      adoptThread(nextThreadId);
      const reportedModel = asString(response?.model) ?? model;
      if (reportedModel) model = reportedModel;
      contextWindow =
        asNumber(response?.modelContextWindow) ?? asNumber(response?.model_context_window) ?? contextWindow;
      log('thread_ready', {
        threadId: nextThreadId,
        resume: Boolean(options.sessionId),
        model: reportedModel,
        durationMs: Date.now() - threadStartedAt,
      });
      announceSession(reportedModel);
      reportStage('preparing');
      void refreshModels();
      // The goal lives in the runtime, not the rollout: read it back after the
      // thread loads so a reconnect shows the bar before the next turn ends.
      // An older runtime without the method answers METHOD_NOT_FOUND; goals
      // are then simply unavailable, not an error on an ordinary prompt.
      try {
        goalAwaitPending += 1;
        try {
          const goalResponse = await connection.request<Dict>(
            'thread/goal/get',
            { threadId: nextThreadId },
            THREAD_TIMEOUT_MS,
          );
          const rawGoal = asObject(goalResponse?.goal);
          const goal = codexGoalState(rawGoal);
          activeGoal = goal;
          goalStatus = asString(rawGoal?.status) ?? null;
          // Only `active` keeps starting turns on its own. A paused, blocked
          // or limited goal stays visible but must not hold an ordinary run
          // open.
          if (goalStatus === 'active') goalLoop = true;
          if (sessionId) options.onGoal(sessionId, goal);
        } finally {
          goalAwaitPending -= 1;
        }
      } catch {
        /* optional capability */
      }
      // The read is one more await in the start sequence: a stop can land while
      // it is on the wire. If the abort deferred its settlement for this
      // answer, the slot is still ours: pause the goal it may have left active
      // and confirm with the runtime before dropping the sink. Returning
      // otherwise would let it keep starting turns with nobody watching, or
      // start a prompt turn unseen.
      if (aborted || ended) {
        if (abortAfterGoalAwait) await settleGoalAwaitAbort();
        else if (goalLoop) await pauseGoal();
        return;
      }
      // Background terminals carry over from the previous turn: publish the
      // level the connection already knows before polling again.
      if (connection.tasks(nextThreadId).length > 0) emitTasks();
      connection.startTaskPolling(nextThreadId);

      // An edit-and-resend cuts the branch before the new prompt. This run
      // claimed the thread's turn slot, so no other turn can be running; the
      // manager also refuses an edit while the session has a live run.
      if (options.sessionId && options.resumeSessionAt) {
        enterPhase('edit');
        await revertForEdit(nextThreadId, options.resumeSessionAt);
        if (aborted || ended) return;
      }

      // `/goal` is a native goal mutation, not a prompt. A set or resume keeps
      // this run as the goal's loop; the runtime starts the automatic turns
      // itself and the sink above answers their approvals and questions.
      const goalCommand = parseCodexGoalCommand(options.text);
      if (goalCommand) {
        enterPhase('turn');
        // The runtime will start this goal's turns itself; put the mode and
        // policy on the thread before it does. Clearing has nothing to run.
        if (goalCommand.kind !== 'clear') {
          await syncGoalThreadSettings();
          if (aborted || ended) {
            if (abortAfterGoalAwait) await settleGoalAwaitAbort();
            else if (goalLoop) await pauseGoal();
            return;
          }
        }
        const goalStartedAt = Date.now();
        // This branch never sends a prompt turn of its own; a queued message
        // delivered from the goal update below is the run's only turn.
        startupPending = false;
        let active = false;
        let resultingStatus: string | null = null;
        let goalError: unknown;
        goalAwaitPending += 1;
        try {
          const applied = await applyGoalCommand(goalCommand);
          active = applied.active;
          resultingStatus = applied.status;
        } catch (error) {
          goalError = error;
        } finally {
          goalAwaitPending -= 1;
        }
        if (goalError === undefined) {
          log('goal_applied', {
            action: goalCommand.kind,
            resultingStatus,
            durationMs: Date.now() - goalStartedAt,
            source: 'run',
          });
        }
        // A stop can land while the command is on the wire. The abort keeps
        // the slot for this answer: pause the goal the command may have left
        // active and confirm with the runtime before releasing, instead of
        // returning with automatic turns that have nobody watching. A failure
        // while stopped is moot; the settle above owns the outcome.
        if (aborted || ended) {
          if (abortAfterGoalAwait) await settleGoalAwaitAbort();
          else if (goalLoop) await pauseGoal();
          return;
        }
        if (goalError !== undefined) throw goalError;
        reportStage('running');
        if (active) {
          // The runtime owns the next turns from here. Keep the thread slot
          // and the sink: releasing either would leave its automatic turns
          // running with nobody to show or approve them.
          return;
        }
        await endGoalLoop('completed');
        return;
      }

      enterPhase('turn');
      const turnRequestedAt = Date.now();
      startupPending = false;
      turnStarted = true;
      if (isCompactCommand(options.text)) {
        // The runtime starts a compaction turn of its own and reports it as
        // `item/completed` with a `contextCompaction` item; the notification
        // path above already tracks the turn id and ends the run.
        await connection.request('thread/compact/start', { threadId: nextThreadId }, TURN_TIMEOUT_MS);
        log('compact_started', { durationMs: Date.now() - turnRequestedAt });
        reportStage('running');
      } else {
        const outcome = await resolveReferenceContext({
          text: options.text,
          sessionId: options.sessionId ?? null,
          prepare: options.referenceContext,
          stopSignal: stop.signal,
          isStopped,
          timeoutMs: options.referenceContextTimeoutMs,
        });
        if (outcome.kind === 'cancelled') return;
        if (outcome.kind === 'failed') logReferenceOutcome(outcome);
        if (aborted || ended || isStopped()) return;
        const referenceContext = outcome.kind === 'attached' ? outcome.text : null;
        const turnInput = await buildInput(options.text, options.images, options.parts, referenceContext);
        if (aborted || ended || isStopped()) return;
        const started = await connection.request<Dict>('turn/start', turnParams(turnInput), TURN_TIMEOUT_MS);
        const startedTurnId = turnIdOf(started) ?? asString(asObject(started?.turn)?.id);
        if (startedTurnId) currentTurnId = startedTurnId;
        if (outcome.kind === 'attached') logReferenceOutcome(outcome, startedTurnId ?? options.turnUuid);
        log('turn_started', { durationMs: Date.now() - turnRequestedAt });
        reportStage('running');
      }
    } catch (error) {
      if (ended) return;
      ended = true;
      markStopped();
      finishingTurn = true;
      // A goal read back as active before this turn failed would keep starting
      // runtime turns with no sink once the thread idles. Pause it while the
      // connection is still up; waiting for the answer is what makes the pause
      // durable before the teardown below may close the process.
      await pauseGoal();
      clearTimers();
      resolveApprovals(false);
      settleQuestions();
      // A `turn/start` that timed out (or a failure after one was sent) may
      // still have started a runtime turn. Releasing the slot would let the
      // next prompt merge into it, so rebuild the owner instead. A runtime
      // rejection is definitive: no turn was started.
      const turnUnconfirmed = Boolean(threadId && turnStarted && connection.ready && !(error instanceof CodexRpcError));
      if (threadId && turnClaimed && !turnUnconfirmed) connection.endTurn(threadId);
      if (turnUnconfirmed && threadId) {
        connection.unsubscribe(threadId, sink);
        void connection.close('closed');
      } else if (connectionKey) {
        dropExecutionConnection(connectionKey, connection);
      }
      if (aborted) {
        finalStatus = 'interrupted';
        emit({ type: 'turn_end', runId, sessionId, aborted: true });
      } else if (error instanceof ThreadBusyError) {
        finalStatus = 'failed';
        finalErrorCode = 'session_busy';
        emit({
          type: 'turn_end',
          runId,
          sessionId,
          error: error.message,
          errorCode: 'session_busy',
          detail: error.message,
        });
      } else if (error instanceof EditResendError) {
        finalStatus = 'failed';
        finalErrorCode = error.code;
        emit({
          type: 'turn_end',
          runId,
          sessionId,
          error: error.message,
          errorCode: error.code,
          detail: error.message,
        });
      } else if (codexControlErrorCode(error) !== null) {
        const code = codexControlErrorCode(error)!;
        finalStatus = 'failed';
        finalErrorCode = code;
        emit({
          type: 'turn_end',
          runId,
          sessionId,
          error: errorMessage(error),
          errorCode: code,
          detail: errorMessage(error),
        });
      } else if (error instanceof CodedError) {
        finalStatus = 'failed';
        finalErrorCode = error.code;
        emit({
          type: 'turn_end',
          runId,
          sessionId,
          error: error.message,
          errorCode: error.code,
          detail: error.message,
        });
      } else {
        const message = errorMessage(error);
        // A runtime rejection keeps the runtime's words; a failure Hermit
        // itself detected gets a stable code so the client can word it.
        const coded = !(error instanceof CodexRpcError);
        const detail = 'codex app-server could not start the turn';
        if (coded) {
          finalStatus = 'crashed';
          finalErrorCode = 'run_crashed';
        } else {
          finalStatus = 'failed';
        }
        emit({
          type: 'turn_end',
          runId,
          sessionId,
          error: coded ? detail : message,
          ...(coded ? { errorCode: 'run_crashed' as const, detail } : {}),
        });
        log('start_failed', { error: message });
      }
      log('turn_end', {
        turnStatus: finalStatus,
        aborted,
        ...(aborted ? {} : { error: errorMessage(error) }),
      });
      if (threadId) {
        if (!retainEndedTasks(threadId)) connection.unsubscribe(threadId, sink);
      }
      cleanupTemp();
      notifyProcessExit();
    }
  })();

  return handle;
}
