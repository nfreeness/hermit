import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  BackgroundTaskInfo,
  ContextUsage,
  ImageRef,
  InputPart,
  NoticeLevel,
  ServerErrorCode,
  UserQuestion,
} from '@hermit/protocol';
import { errorMessage } from '../../coded-error.js';
import { asArray, asObject, asString } from '../../json-guards.js';
import { createLogger } from '../../logging/index.js';
import { readAttachment } from '../../state/attachments.js';
import type { CapabilitiesPayload, RunHandle, RunOptions } from '../../agent/harness.js';
import type { BackgroundTaskSource } from '../../agent/task-source.js';
import {
  acquireExecutionConnection,
  adoptExecutionConnection,
  dropExecutionConnection,
  type CodexConnection,
  type CodexConnectionClosedEvent,
  type CodexThreadSink,
} from '../connection.js';
import { CodexRpcError, METHOD_NOT_FOUND } from './client.js';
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

/**
 * `/compact` is the runtime's compaction command, but app-server has a method
 * for it (`thread/compact/start`), not a slash command the model reads. The
 * extra words Claude accepts after the command have no parameter here and are
 * dropped.
 */
const COMPACT_COMMAND = /^\/compact(?:\s|$)/;

export function isCompactCommand(text: string): boolean {
  return COMPACT_COMMAND.test(text.trim());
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
  let processExitNotified = false;
  let currentTurnId: string | null = null;
  let turnStarted = false;
  /** Turns an edit removed; their late completion frames are not this run's. */
  const staleTurnIds = new Set<string>();
  /** The branch cut for an edit run has already happened in the runtime. */
  let editApplied = false;
  /** This run claimed the thread's turn slot; only then may it release it. */
  let turnClaimed = false;
  let lastContext: ContextUsage | null = null;
  let contextWindow: number | null = null;
  let lastUsageRaw: unknown = null;
  let tempDir: string | null = null;
  let stopTimer: NodeJS.Timeout | null = null;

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

  const logBase = createLogger({ runId, backend: options.backend });
  let boundKey = '';
  let boundLog = logBase;
  const log = (event: string, detail?: Record<string, unknown>) => {
    try {
      const now = Date.now();
      const key = `${sessionId ?? ''}\u0000${currentTurnId ?? ''}`;
      if (key !== boundKey) {
        boundKey = key;
        boundLog = logBase.child({
          ...(sessionId ? { sessionId } : {}),
          ...(currentTurnId ? { turnId: currentTurnId } : {}),
        });
      }
      // Standard fields win over a detail of the same name, so a caller cannot
      // accidentally overwrite the run's identity or phase.
      boundLog.info(event, {
        ...detail,
        phase,
        elapsedMs: now - runStartedAt,
        phaseMs: now - phaseStartedAt,
        ...(finalStatus ? { status: finalStatus } : {}),
        ...(finalErrorCode ? { errorCode: finalErrorCode } : {}),
      });
    } catch {
      /* diagnostics must never change how a run behaves */
    }
  };

  const clearTimers = () => {
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  const cleanupTemp = () => {
    if (!tempDir) return;
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* the temp directory is best effort */
    }
    tempDir = null;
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

  const imageInputs = (images: ImageRef[]): unknown[] => {
    const inputs: unknown[] = [];
    for (const image of images) {
      const read = readAttachment(image.id);
      if (!read) continue;
      if (!tempDir) tempDir = mkdtempSync(path.join(tmpdir(), 'hermit-codex-'));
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
        writeFileSync(file, read.buffer, { mode: 0o600 });
        inputs.push({ type: 'localImage', path: file });
      } catch {
        /* an unreadable attachment is left out rather than failing the turn */
      }
    }
    return inputs;
  };

  const buildInput = (text: string, images: ImageRef[], parts?: InputPart[], context?: string | null): unknown[] => {
    const input: unknown[] = [];
    // Native skill items go first, the way the runtime's own composer orders
    // them; several ride one turn, so a message can invoke more than one.
    for (const part of parts ?? []) {
      if (part.kind !== 'skill') continue;
      input.push({ type: 'skill', name: part.name, ...(part.path ? { path: part.path } : {}) });
    }
    if (text) input.push({ type: 'text', text });
    // A session snapshot is user text here: the runtime has no prompt hook and
    // its resume path ignores developer instructions.
    if (context) input.push({ type: 'text', text: context });
    input.push(...imageInputs(images));
    if (input.length === 0) input.push({ type: 'text', text: '' });
    return input;
  };

  const timestampOf = (params: Dict): string | null => {
    const started = asNumber(params.startedAtMs);
    return started === undefined ? null : new Date(started).toISOString();
  };

  const ensureAssistant = (itemId: string, timestamp: string | null): LiveAssistant | null => {
    const existing = assistants.get(itemId);
    if (existing) return existing;
    const raw = rawItems.get(itemId);
    if (!raw) return null;
    const plan = planItem(raw);
    if (plan.kind === 'ignore' || plan.kind === 'notice') return null;
    const blockId = `${itemId}:0`;
    const block = blockFor(plan, itemId);
    const live: LiveAssistant = {
      itemId,
      blockId,
      kind: plan.kind,
      text: plan.kind === 'tool' ? '' : plan.text,
      output: '',
      input: plan.kind === 'tool' ? plan.input : undefined,
      sawDelta: false,
    };
    assistants.set(itemId, live);
    emit({ type: 'assistant_started', runId, itemId, timestamp, ...(currentTurnId ? { turnId: currentTurnId } : {}) });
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
      if (connection.runningTaskCount(threadId) > 0) {
        // Live terminals keep this run as the inventory keeper and keep the
        // connection from idle-closing.
        connection.startTaskPolling(threadId);
      } else {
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
      case 'turn/started':
        currentTurnId = turnIdOf(frame) ?? asString(asObject(frame.turn)?.id) ?? currentTurnId;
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

  const turnParams = (input: unknown[]): Dict => {
    const runtimeEffort = effortForRuntime(effort);
    // The runtime's plan mode is sticky for the thread, so every turn states
    // the mode it wants instead of only the plan turns. The settings carry the
    // current model and effort because the mode takes precedence over both.
    const collaborationMode =
      model === undefined
        ? undefined
        : {
            mode: policy.plan ? 'plan' : 'default',
            settings: {
              model,
              reasoning_effort: runtimeEffort ?? null,
              // `null` would inject the built-in marker on every turn; an
              // empty string keeps the thread's own prompt history untouched.
              developer_instructions: policy.plan ? null : '',
            },
          };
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
    // Compaction is its own RPC and cuts whatever turn is open, so it cannot
    // ride `turn/steer`. Null tells the manager to queue it; the next run
    // compacts once this turn has ended.
    if (isCompactCommand(input.text)) return null;
    if (ended || !threadId || !currentTurnId || !connection.hasActiveTurn(threadId)) return null;
    // `turn/steer` answers over the wire. Awaiting the answer is what makes
    // the message real: a refused steer (the turn just ended, the id moved,
    // or the runtime predates the method) must come back as null so the
    // manager queues the text instead of showing a bubble that never lands.
    const expected = currentTurnId;
    try {
      const referenceContext = options.referenceContext
        ? await options.referenceContext(input.text, options.sessionId ?? null).catch(() => null)
        : null;
      const response = await connection.request<Dict>('turn/steer', {
        threadId,
        expectedTurnId: expected,
        input: buildInput(input.text, input.images, input.parts, referenceContext),
        clientUserMessageId: input.uuid,
      });
      const next = asString(asObject(response)?.turnId);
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
      } else if (connection.runningTaskCount(threadId) > 0) {
        connection.startTaskPolling(threadId);
      } else {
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
    if (ended) return;
    aborted = true;
    clearTimers();
    resolveApprovals(false);
    settleQuestions();
    const turnInFlight = Boolean(threadId && turnClaimed && turnStarted && connection.hasActiveTurn(threadId));
    if (!turnInFlight) {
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
    steer,
    setPermissionMode: async (next) => {
      // Approval policy is fixed when a turn starts; a mode change made while
      // this run is live applies to the next turn, not retroactively.
      permissionMode = next;
      policy = policyForMode(next);
      log('mode_change', { mode: next, appliesTo: 'next-turn' });
    },
    setModel: async (next) => {
      model = next;
      log('model_change', { appliesTo: 'next-turn' });
    },
    setEffort: async (next) => {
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
      await connection.ensure();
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
        ? await connection.request<Dict>(
            'thread/resume',
            { threadId: options.sessionId, ...threadParams() },
            THREAD_TIMEOUT_MS,
          )
        : await connection.request<Dict>('thread/start', threadParams(), THREAD_TIMEOUT_MS);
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
      void refreshModels();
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

      enterPhase('turn');
      const turnRequestedAt = Date.now();
      turnStarted = true;
      if (isCompactCommand(options.text)) {
        // The runtime starts a compaction turn of its own and reports it as
        // `item/completed` with a `contextCompaction` item; the notification
        // path above already tracks the turn id and ends the run.
        await connection.request('thread/compact/start', { threadId: nextThreadId }, TURN_TIMEOUT_MS);
        log('compact_started', { durationMs: Date.now() - turnRequestedAt });
      } else {
        // The runtime has no prompt hook, so a referenced-session snapshot goes
        // in the user text. The read side recognizes the block and keeps it out
        // of the bubble; the user's own text is untouched.
        const referenceContext = options.referenceContext
          ? await options.referenceContext(options.text, options.sessionId ?? null).catch(() => null)
          : null;
        const started = await connection.request<Dict>(
          'turn/start',
          turnParams(buildInput(options.text, options.images, options.parts, referenceContext)),
          TURN_TIMEOUT_MS,
        );
        const startedTurnId = turnIdOf(started) ?? asString(asObject(started?.turn)?.id);
        if (startedTurnId) currentTurnId = startedTurnId;
        log('turn_started', { durationMs: Date.now() - turnRequestedAt });
      }
    } catch (error) {
      if (ended) return;
      ended = true;
      finishingTurn = true;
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
      if (threadId) {
        if (connection.runningTaskCount(threadId) > 0) connection.startTaskPolling(threadId);
        else connection.unsubscribe(threadId, sink);
      }
      cleanupTemp();
      notifyProcessExit();
    }
  })();

  return handle;
}
