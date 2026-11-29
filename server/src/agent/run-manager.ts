import { randomUUID } from 'node:crypto';
import type {
  ApprovalRequest,
  BackgroundTaskInfo,
  ContextUsage,
  EffortLevel,
  GoalState,
  ImageRef,
  Item,
  PendingQuestion,
  PermissionMode,
  QueuedMessage,
  QueueState,
  RunSnapshot,
  ServerErrorCode,
  ServerMsg,
  TaskOutput,
} from '@hermit/protocol';
import { getCapabilities, setCapabilities } from '../claude/capabilities.js';
import { isExternallyHolding } from '../claude/session-registry.js';
import type { PermissionModeAvailability } from '../claude/settings.js';
import { QUEUE_FILE, isPermissionMode, readJson, writeJsonAtomic } from '../config.js';
import { getSessionState, setSessionContext, setSessionModeState } from '../state/app-state.js';
import { attachmentById } from '../state/attachments.js';
import { markRunEnded, markRunStarted } from '../state/run-state.js';
import { recordTurn } from '../state/telemetry.js';
import type { CapabilitiesPayload, ResolvedPrompt, RunHandle, SessionPromptBinding, StartRun } from './harness.js';
import {
  buildPlanApprovalOptions,
  normalizeStartMode,
  planResumeMode,
  resolveReleaseEffort,
  resolveReleaseMode,
  resolveSessionMode,
  sameGoalLifecycle,
  startBypassAvailable,
  type ObservedSessionMode,
} from './mode-policy.js';
import { findTaskOutputFile, readTaskOutputFile, rememberedTaskOutputFile } from './task-outputs.js';

// Kept on this module because the release policy has always been part of the
// run manager's public surface; the pure rules live in `mode-policy.ts`.
export { resolveReleaseEffort, resolveReleaseMode } from './mode-policy.js';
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
}

interface StartRunInput {
  runId: string;
  sessionId: string | null;
  cwd: string;
  text: string;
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
  effort?: EffortLevel | null;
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
  sessionPreferredEffort?: EffortLevel | null;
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
}

interface RunManagerCallbacks {
  broadcast: (message: ServerMsg) => void;
  onSessionChanged: (ids: string[]) => void;
  /**
   * A turn ended. Runs before the session refresh so a listener that writes
   * application state (the unread mark) is visible to the list the client
   * fetches in response. `aborted` lets the listener skip a turn the user
   * stopped or the server interrupted on shutdown.
   */
  onTurnEnd?: (sessionId: string, info: { aborted: boolean; error?: string }) => void;
  /**
   * Goal recorded in the session transcript. `/goal clear` and other local
   * commands change it without an `active_goal` event, so the manager reads it
   * after each turn. `undefined` means the transcript is not readable yet.
   */
  readGoal?: (sessionId: string) => GoalState | null | undefined;
  /**
   * Mode facts recorded in the session transcript. Used as a fallback for
   * sessions that predate Hermit's own mode record; app-state wins when it
   * exists.
   */
  readSessionModeInfo?: (sessionId: string) => ObservedSessionMode | null;
  /** Which modes the project's Claude settings disable; drives plan targets. */
  readModeAvailability?: (cwd: string) => PermissionModeAvailability;
  /** The session's project directory, for an idle mode change with no run. */
  readSessionCwd?: (sessionId: string) => string | null;
  /** The effort the session last ran with, for a restart fallback. */
  readSessionEffort?: (sessionId: string) => EffortLevel | null | undefined;
  /**
   * Whether the session's current view now contains the turn a pending edit
   * started. Reads the transcript after the CLI exits; false means the new
   * branch is not on disk (yet), so the gate must not release the session.
   */
  verifyEditCheckpoint?: (sessionId: string, turnUuid: string) => boolean | Promise<boolean>;
  /** Persist the effort the CLI actually applied and tell the read model. */
  onEffortChanged?: (
    sessionId: string,
    value: { preferredEffort?: EffortLevel | null; effort?: EffortLevel | null },
  ) => void;
  /**
   * Build the additional context for a prompt that names other conversations.
   * The harness calls it per submitted prompt; the run manager only forwards it.
   */
  referenceContext?: (text: string, sessionId: string | null) => Promise<string | null>;
}

interface InterjectInput {
  /** Client-minted uuid of this send; becomes the turn id once it runs. */
  clientId?: string;
  sessionId: string | null;
  runId?: string;
  cwd: string;
  text: string;
  images: ImageRef[];
  permissionMode: PermissionMode;
  planBaseMode?: PermissionMode | null;
  model?: string;
  effort?: EffortLevel | null;
  /** Draft only, when no RunEntry survives to inherit the binding from. */
  systemPromptId?: string;
  mode: 'now' | 'queue';
  /** The key that sent it; a queued message keeps this until it runs. */
  deviceId?: string | null;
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
  cwd: string;
  startedAt: string;
  /** The key that started it, including queued messages it later released. */
  deviceId: string | null;
  /** The turn the run is on now; a "send now" message moves it forward. */
  turnUuid: string;
  /**
   * The UI turn's clock: its start and the working time banked so far. A
   * message sent while the run is working joins this turn; one sent after the
   * previous turn ended starts a new clock.
   */
  clock: TurnClock;
  status: 'running' | 'requires_action' | 'idle';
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
  permissions: Set<string>;
  permissionMode?: PermissionMode;
  /** While in plan, the mode the plan is layered on. */
  planBaseMode?: PermissionMode | null;
  /** This session has run bypass, so plan approval may offer it. */
  bypassAvailable?: boolean;
  model?: string;
  preferredEffort?: EffortLevel | null;
  effort?: EffortLevel | null;
  /** The prompt fixed for this run; persisted when the session id is adopted. */
  promptBinding?: SessionPromptBinding;
  /** What the harness was told to send for this run. */
  resolvedPrompt?: ResolvedPrompt;
  /**
   * The turn is over but the CLI still owns background work. The run stays
   * open (and keeps the process), yet it is not working: the prompt is free.
   */
  paused: boolean;
  costUsd?: number;
  durationMs?: number;
  error?: string;
  endedAt?: string;
  cleanupTimer?: NodeJS.Timeout;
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
const SNAPSHOT_TTL_MS = 30_000;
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
  private runBySession = new Map<string, string>();
  private editGates = new Map<string, EditGate>();
  private callbacks: RunManagerCallbacks;
  private queues = new Map<string, QueueEntry>();
  private queueSaveTimer: NodeJS.Timeout | null = null;
  /** Last goal reported to clients per session, for transcript reconciliation. */
  private sessionGoals = new Map<string, GoalState | null>();
  /**
   * The permission mode each conversation last ran under. A queued message is
   * released into a fresh CLI process, so its launch mode has to be the one in
   * force for the conversation, not the one it was typed under — the user may
   * have changed the mode while it waited.
   */
  private sessionModes = new Map<string, PermissionMode>();
  /** The effort each conversation last ran under, for queued release. */
  private sessionEfforts = new Map<string, EffortLevel | null>();

  constructor(
    callbacks: RunManagerCallbacks,
    /** The harness every turn runs on. The manager never imports one itself. */
    private startRun: StartRun,
    /** System-prompt content and per-session bindings. */
    private prompts: PromptStore,
  ) {
    this.callbacks = callbacks;
    this.restoreQueues();
  }

  private queueKey(sessionId: string | null, runId?: string | null): string | null {
    if (sessionId) return `s:${sessionId}`;
    if (runId) return `d:${runId}`;
    return null;
  }

  private restoreQueues(): void {
    const value = readJson<QueueFile>(QUEUE_FILE, { queues: [] });
    if (!value || !Array.isArray(value.queues)) return;
    for (const stored of value.queues) {
      if (!stored || !Array.isArray(stored.items) || stored.items.length === 0) continue;
      const key = this.queueKey(stored.sessionId, stored.runId);
      if (!key) continue;
      this.queues.set(key, {
        sessionId: stored.sessionId ?? null,
        ...(stored.runId ? { runId: stored.runId } : {}),
        items: stored.items.filter((item) => item && typeof item.id === 'string'),
        // Never auto-run work that was queued before a restart.
        paused: true,
      });
    }
  }

  private scheduleQueueSave(): void {
    if (this.queueSaveTimer) clearTimeout(this.queueSaveTimer);
    this.queueSaveTimer = setTimeout(() => {
      this.queueSaveTimer = null;
      const queues: StoredQueue[] = [];
      for (const entry of this.queues.values()) {
        if (entry.items.length === 0) continue;
        queues.push({
          sessionId: entry.sessionId,
          ...(entry.sessionId ? {} : entry.runId ? { runId: entry.runId } : {}),
          items: entry.items,
          paused: entry.paused,
        });
      }
      try {
        writeJsonAtomic(QUEUE_FILE, { queues } satisfies QueueFile);
      } catch {
        /* best effort */
      }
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
      items: entry.items.map(({ deviceId: _deviceId, prompt: _prompt, ...item }) => item),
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
      if (candidate && !candidate.endedAt) activeId = runId;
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
    if (previous && previous !== sessionId) {
      if (this.runBySession.get(previous) === entry.runId) {
        this.runBySession.delete(previous);
      }
      this.migrateQueue(entry.runId, sessionId, previous);
    } else {
      this.migrateQueue(entry.runId, sessionId);
    }
    entry.sessionId = sessionId;
    entry.handle.sessionId = sessionId;
    // A draft learns its id here, and `/clear` moves it: persist the prompt
    // binding before the turn can end, so a resume never falls back to none.
    if (previous !== sessionId && entry.promptBinding) {
      try {
        this.prompts.saveBinding(sessionId, entry.promptBinding);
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

  private startQueued(input: {
    sessionId: string | null;
    cwd: string;
    text: string;
    imageIds: string[];
    permissionMode: PermissionMode;
    planBaseMode?: PermissionMode | null;
    model?: string;
    effort?: EffortLevel | null;
    sessionPreferredEffort?: EffortLevel | null;
    /** Reuse the queue item's id as the turn uuid so the transcript agrees. */
    turnUuid?: string;
    deviceId?: string | null;
    /** Prompt fixed when the item was queued; never re-resolved on release. */
    promptBinding?: SessionPromptBinding;
  }): { ok: true; runId: string } | { ok: false; error: string; code?: ServerErrorCode } {
    const images: ImageRef[] = [];
    for (const id of input.imageIds) {
      const image = attachmentById(id);
      if (image) images.push(image);
    }
    const runId = randomUUID();
    const result = this.start({
      runId,
      sessionId: input.sessionId,
      cwd: input.cwd,
      text: input.text,
      permissionMode: input.permissionMode,
      ...(input.planBaseMode !== undefined ? { planBaseMode: input.planBaseMode } : {}),
      images,
      ...(input.turnUuid ? { turnUuid: input.turnUuid } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.sessionPreferredEffort !== undefined ? { sessionPreferredEffort: input.sessionPreferredEffort } : {}),
      ...(input.promptBinding ? { promptBinding: input.promptBinding } : {}),
      deviceId: input.deviceId ?? null,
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
  interject(
    input: InterjectInput,
  ): { ok: true; itemId?: string; runId?: string } | { ok: false; error: string; code?: ServerErrorCode } {
    const active = this.activeEntry(input.sessionId, input.runId);
    // A draft run learns its session id while running; queue items follow it.
    const sessionId = input.sessionId ?? active?.sessionId ?? null;
    const itemId = typeof input.clientId === 'string' && input.clientId ? input.clientId : randomUUID();
    // A run that just ended may still be in `runs` (cleanup is deferred); its
    // binding is the one the turn actually used. After cleanup, a draft client
    // can still name the prompt it is showing.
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

    if (input.mode === 'now') {
      if (active) {
        if (input.effort !== undefined) {
          active.preferredEffort = input.effort;
          void active.handle.setEffort?.(input.effort).catch((error) => {
            console.warn('[effort] 运行中切换失败', error);
          });
        }
        const wasPaused = active.paused;
        const turnId = active.handle.steer({
          text: input.text,
          images: input.images,
          uuid: itemId,
        });
        if (turnId) {
          const now = Date.now();
          // A message sent while the model is working joins the running turn:
          // the CLI keeps its promptId, and so does the live view. Only a run
          // paused on background work starts a turn of its own.
          if (wasPaused) {
            active.turnUuid = turnId;
            beginTurnClock(active.clock, now);
          } else {
            resumeTurnClock(active.clock, now);
          }
          // The transcript row for this message carries the uuid we minted, so
          // the live bubble and the row it becomes are the same item. The clock
          // is read at this instant, not from the bank: a steer into a working
          // turn leaves its activity segment open, and sending only the bank
          // would make the client restart the timer at zero.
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
            },
          });
          return { ok: true, itemId, runId: active.runId };
        }
        // The stream is already closed and the run is settling: queue it and
        // let the pending dispatch start it once the run has ended.
      } else {
        if (sessionId && this.hasPendingEditGate(sessionId)) {
          return { ok: false, error: '正在确认编辑结果，请稍候', code: 'edit_confirming' };
        }
        const started = this.startQueued({
          sessionId,
          cwd: input.cwd,
          text: input.text,
          imageIds: input.images.map((image) => image.id),
          permissionMode: input.permissionMode,
          ...(input.planBaseMode !== undefined ? { planBaseMode: input.planBaseMode } : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          turnUuid: itemId,
          ...(inheritedPrompt ? { promptBinding: inheritedPrompt } : {}),
          deviceId: input.deviceId ?? null,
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
      imageIds: input.images.map((image) => image.id),
      permissionMode: input.permissionMode,
      ...(input.planBaseMode !== undefined ? { planBaseMode: input.planBaseMode } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(inheritedPrompt ? { prompt: inheritedPrompt } : {}),
      createdAt: new Date().toISOString(),
      deviceId: input.deviceId ?? null,
    };
    queue.items.push(item);
    this.broadcastQueue(queue);
    this.dispatchNext(sessionId, input.runId ?? active?.runId);
    return { ok: true, itemId: item.id };
  }

  /**
   * Called when the terminal registry reports an idle session: flush messages
   * queued while a Claude Code CLI process owned the turn.
   */
  flushIdleExternalQueues(): void {
    for (const [key, queue] of [...this.queues.entries()]) {
      if (!key.startsWith('s:') || queue.items.length === 0 || queue.paused) continue;
      const sessionId = key.slice(2);
      if (isExternallyHolding(sessionId)) continue;
      if (this.hasPendingEditGate(sessionId)) continue;
      if (this.activeEntry(sessionId)) continue;
      this.dispatchNext(sessionId);
    }
  }

  private availability(cwd: string): PermissionModeAvailability {
    try {
      return this.callbacks.readModeAvailability?.(cwd) ?? { autoDisabled: false, bypassDisabled: false };
    } catch {
      return { autoDisabled: false, bypassDisabled: false };
    }
  }

  private cwdFor(sessionId: string): string {
    return this.sessionCwd(sessionId) ?? this.callbacks.readSessionCwd?.(sessionId) ?? '';
  }

  private observedMode(sessionId: string): ObservedSessionMode | null {
    try {
      return this.callbacks.readSessionModeInfo?.(sessionId) ?? null;
    } catch {
      return null;
    }
  }

  private persistMode(
    sessionId: string,
    permissionMode: PermissionMode,
    planBaseMode: PermissionMode | null,
    bypassAvailable: boolean,
  ): Promise<void> {
    return setSessionModeState(sessionId, { permissionMode, planBaseMode, bypassAvailable }).then(() => undefined);
  }

  /** Tell every window the run's mode moved; the run feed carries the base. */
  private broadcastRunMode(entry: RunEntry): void {
    if (!entry.permissionMode) return;
    this.callbacks.broadcast({
      type: 'run_status',
      runId: entry.runId,
      sessionId: entry.sessionId,
      state: entry.status,
      permissionMode: entry.permissionMode,
      planBaseMode: entry.planBaseMode ?? null,
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.editFrom ? { editFrom: entry.editFrom } : {}),
      ...(entry.editFromAt ? { editFromAt: entry.editFromAt } : {}),
      ...(entry.sessionId ? { queuedCount: this.queuedCount(entry.sessionId) } : {}),
    });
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
    return planResumeMode(entry.bypassAvailable === true, this.availability(entry.cwd));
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

  private releaseEffort(sessionId: string | null, queued: EffortLevel | null | undefined): EffortLevel | null {
    return resolveReleaseEffort(
      sessionId ? this.sessionEfforts.get(sessionId) : undefined,
      queued,
      sessionId ? this.callbacks.readSessionEffort?.(sessionId) : undefined,
    );
  }

  /** The session's latest stored choice, for a release that runs another one. */
  private storedEffort(sessionId: string | null): EffortLevel | null | undefined {
    return sessionId ? this.callbacks.readSessionEffort?.(sessionId) : undefined;
  }

  private dispatchNext(sessionId: string | null, runId?: string | null): void {
    const key = this.queueKey(sessionId, runId);
    if (!key) return;
    if (sessionId && this.hasPendingEditGate(sessionId)) return;
    if (sessionId && isExternallyHolding(sessionId)) return;
    const queue = this.queues.get(key);
    if (!queue || queue.paused || queue.items.length === 0) return;
    if (this.activeEntry(sessionId, runId)) return;
    const item = queue.items.shift()!;
    this.broadcastQueue(queue);
    const target = item.sessionId ?? sessionId;
    const storedEffort = this.storedEffort(target);
    const result = this.startQueued({
      sessionId: target,
      cwd: item.cwd,
      text: item.text,
      imageIds: item.imageIds,
      permissionMode: this.releaseMode(target, item.permissionMode),
      ...(!target && item.planBaseMode !== undefined ? { planBaseMode: item.planBaseMode } : {}),
      effort: this.releaseEffort(target, item.effort),
      ...(storedEffort !== undefined ? { sessionPreferredEffort: storedEffort } : {}),
      turnUuid: item.id,
      ...(item.model ? { model: item.model } : {}),
      ...(item.prompt ? { promptBinding: item.prompt } : {}),
      deviceId: item.deviceId ?? null,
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
    }
  }

  queueEdit(sessionId: string | null, runId: string | null, itemId: string, text: string): boolean {
    const queue = this.queueOrExisting(this.resolveSession(sessionId, runId), runId);
    const item = queue?.items.find((entry) => entry.id === itemId);
    if (!queue || !item) return false;
    item.text = text;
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

  queueSendNow(
    sessionId: string | null,
    runId: string | null,
    itemId?: string,
  ): { ok: true } | { ok: false; error: string; code: ServerErrorCode } {
    const sid = this.resolveSession(sessionId, runId);
    // Keep the item in the queue: the transcript is still being confirmed.
    if (sid && this.hasPendingEditGate(sid)) {
      return { ok: false, error: '正在确认编辑结果，请稍候', code: 'edit_confirming' };
    }
    const queue = this.queueOrExisting(sid, runId);
    if (!queue) return { ok: false, error: '队列为空或消息已失效', code: 'queue_empty' };
    queue.paused = false;
    const active = this.activeEntry(sid, runId);
    if (itemId) {
      const index = queue.items.findIndex((entry) => entry.id === itemId);
      if (index < 0) return { ok: false, error: '这条排队消息已失效', code: 'queued_message_expired' };
      const [item] = queue.items.splice(index, 1);
      if (active) {
        // "Send now" is Ctrl+Enter: the running request is cut and this queued
        // message becomes the next turn, in the process that is already alive.
        // The item's captured effort governs this turn; the session keeps its
        // latest choice for the next one, so do not overwrite preferredEffort.
        if (item.effort !== undefined) {
          void active.handle.setEffort?.(item.effort).catch((error) => {
            console.warn('[effort] 运行中切换失败', error);
          });
        }
        const wasPaused = active.paused;
        const turnId = active.handle.steer({
          text: item.text,
          images: item.imageIds.map((id) => attachmentById(id)).filter((image): image is ImageRef => Boolean(image)),
          uuid: item.id,
        });
        if (turnId) {
          const now = Date.now();
          // A paused run has finished its reply, so this message opens the
          // next turn; a working run keeps the turn it is on.
          if (wasPaused) {
            active.turnUuid = turnId;
            beginTurnClock(active.clock, now);
          } else {
            resumeTurnClock(active.clock, now);
          }
          this.emit(active, {
            type: 'user_item',
            runId: active.runId,
            turnStartedAt: active.clock.turnStartedAt,
            // Read at this instant: a steer into a working turn keeps its
            // activity segment open, so the bank alone would lose the segment.
            turnActiveMs: activeMsAt(active.clock, now),
            item: {
              kind: 'user',
              id: item.id,
              turnId: active.turnUuid,
              text: item.text,
              timestamp: new Date().toISOString(),
            },
          });
          this.broadcastQueue(queue);
          return { ok: true };
        }
        queue.items.unshift(item);
        this.broadcastQueue(queue);
        return { ok: false, error: '当前运行已结束，请重新发送', code: 'run_not_active' };
      }
      const target = item.sessionId ?? sid;
      const storedEffort = this.storedEffort(target);
      const started = this.startQueued({
        sessionId: target,
        cwd: item.cwd,
        text: item.text,
        imageIds: item.imageIds,
        permissionMode: this.releaseMode(target, item.permissionMode),
        ...(!target && item.planBaseMode !== undefined ? { planBaseMode: item.planBaseMode } : {}),
        effort: this.releaseEffort(target, item.effort),
        ...(storedEffort !== undefined ? { sessionPreferredEffort: storedEffort } : {}),
        turnUuid: item.id,
        ...(item.model ? { model: item.model } : {}),
        ...(item.prompt ? { promptBinding: item.prompt } : {}),
        deviceId: item.deviceId ?? null,
      });
      if (!started.ok) {
        queue.items.unshift(item);
        queue.paused = true;
        this.broadcastQueue(queue);
        return { ...started, code: started.code ?? 'queue_start_failed' };
      }
      this.broadcastQueue(queue);
      return { ok: true };
    }
    this.broadcastQueue(queue);
    this.dispatchNext(sid, runId);
    return { ok: true };
  }

  queueResume(sessionId: string | null, runId: string | null): boolean {
    const sid = this.resolveSession(sessionId, runId);
    const queue = this.queueOrExisting(sid, runId);
    if (!queue) return false;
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
      return entry.handle.backgroundTaskCount();
    } catch {
      /* a dying handle is not worth failing health over */
      return 0;
    }
  }

  /**
   * Abort every run and wait for the turn_end that follows, so shutdown can
   * reap whatever the CLI did not. Whatever is still alive after `graceMs` is
   * the process sweep's problem.
   */
  async abortAllAndWait(graceMs = 5000): Promise<void> {
    const active = this.openRunCount();
    if (active > 0) console.error(`[runs] abort_all reason=shutdown active=${active}`);
    for (const entry of this.runs.values()) {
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
    if (input.sessionId && this.hasPendingEditGate(input.sessionId)) {
      return {
        ok: false,
        error: '正在确认编辑结果，请稍候',
        code: 'edit_confirming',
      };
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
    const availability = this.availability(input.cwd);
    let launchMode: PermissionMode;
    let launchBase: PermissionMode | null;
    let bypassAvailable: boolean;
    let persistLaunch = false;
    if (input.sessionId) {
      const stored = getSessionState(input.sessionId);
      const observed = this.observedMode(input.sessionId);
      const resolved = resolveSessionMode({
        stored,
        observed,
        requested: input.permissionMode,
        requestedBase: input.planBaseMode ?? null,
        availability,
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

    let prompt: { resolved: ResolvedPrompt; binding?: SessionPromptBinding };
    try {
      prompt = this.prompts.bindingForRun({
        sessionId: input.sessionId,
        explicit: input.promptBinding,
        draftSystemPromptId: input.systemPromptId,
      });
    } catch (error) {
      const code = error instanceof PromptStoreError ? error.code : 'system_prompt_unknown';
      return { ok: false, error: error instanceof Error ? error.message : '提示词解析失败', code };
    }

    const now = Date.now();
    const entry: RunEntry = {
      // Assigned right after startRun returns; callbacks cannot fire before
      // the current synchronous block finishes.
      handle: null as unknown as RunHandle,
      runId: input.runId,
      sessionId: input.sessionId,
      cwd: input.cwd,
      startedAt: new Date(now).toISOString(),
      deviceId: input.deviceId ?? null,
      turnUuid: input.turnUuid ?? randomUUID(),
      clock: startTurnClock(now),
      status: 'running',
      paused: false,
      events: [],
      seq: 0,
      approvals: new Map(),
      questions: new Map(),
      permissions: new Set(),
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
      ...(editFrom ? { editFrom } : {}),
      ...(editFromAt ? { editFromAt } : {}),
      processExitSeen: false,
    };
    this.runs.set(input.runId, entry);

    // The turn id the harness will stamp on this prompt's user message.
    const turnUuid = entry.turnUuid;

    const handle = this.startRun({
      runId: input.runId,
      sessionId: input.sessionId,
      cwd: input.cwd,
      text: input.text,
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
      ...(input.resumeSessionAt ? { resumeSessionAt: input.resumeSessionAt } : {}),
      ...(this.callbacks.referenceContext ? { referenceContext: this.callbacks.referenceContext } : {}),
      emit: (message) => this.emit(entry, message),
      onSession: (sessionId) => {
        this.adoptSession(entry, sessionId);
        this.callbacks.onSessionChanged([sessionId]);
      },
      onProcessExit: () => this.handleProcessExit(entry),
      onSessionTitle: (sessionId) => {
        // The harness only calls this after the backend wrote a title itself;
        // re-read that session so the list and header pick it up.
        this.callbacks.onSessionChanged([sessionId]);
      },
      onCapabilities: (cwd, data) => {
        // `commands_changed` only carries commands; keep the models/agents we
        // already learned from the init handshake instead of wiping them.
        const previous = getCapabilities(cwd);
        setCapabilities(
          cwd,
          data.models ?? previous.models,
          data.commands ?? previous.commands,
          data.agents ?? previous.agents,
        );
      },
      onContext: (sessionId, usage) => {
        void setSessionContext(sessionId, usage).catch((error) => {
          console.warn('[state] 保存上下文用量失败', error);
        });
        this.emit(entry, { type: 'context_update', sessionId, usage });
      },
      onGoal: (sessionId, goal) => {
        this.sessionGoals.set(sessionId, goal);
        this.emit(entry, { type: 'goal_update', sessionId, goal });
      },
    });
    entry.handle = handle;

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
      markRunStarted(input.runId, sessionId, input.cwd);
    }

    // Echo the prompt before any harness event so a reconnecting client can
    // rebuild the current turn from the run snapshot. The id is the turn uuid,
    // so the live bubble and the jsonl row it becomes are the same item.
    const seedItem = {
      kind: 'user' as const,
      id: turnUuid,
      turnId: turnUuid,
      text: input.text,
      timestamp: entry.startedAt,
      ...(input.images.length > 0 ? { images: input.images } : {}),
    };
    entry.seedItem = seedItem;
    this.emit(entry, {
      type: 'user_item',
      runId: input.runId,
      turnStartedAt: entry.clock.turnStartedAt,
      turnActiveMs: entry.clock.activeMs,
      item: seedItem,
    });
    this.callbacks.broadcast({
      type: 'run_status',
      runId: input.runId,
      sessionId: input.sessionId,
      state: 'running',
      permissionMode: launchMode,
      planBaseMode: launchBase,
      ...(input.model ? { model: input.model } : {}),
      ...(editFrom ? { editFrom } : {}),
      ...(editFromAt ? { editFromAt } : {}),
      queuedCount: input.sessionId ? this.queuedCount(input.sessionId) : 0,
    });

    return { ok: true };
  }

  private emit(entry: RunEntry, message: ServerMsg): void {
    if (!this.runs.has(entry.runId)) return;
    if (message.type !== 'hello') {
      entry.events.push(message);
      entry.seq += 1;
      if (entry.events.length > EVENT_LIMIT) {
        entry.events.splice(0, 1000);
      }
    }
    this.track(entry, message);
    this.callbacks.broadcast(message);
    if (message.type === 'turn_end') {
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
  private reconcileGoal(entry: RunEntry): void {
    const sessionId = entry.sessionId;
    if (!sessionId) return;
    const recorded = this.callbacks.readGoal?.(sessionId);
    if (recorded === undefined) return;
    const current = this.sessionGoals.get(sessionId) ?? null;
    if (sameGoalLifecycle(current, recorded)) return;
    this.sessionGoals.set(sessionId, recorded);
    this.emit(entry, { type: 'goal_update', sessionId, goal: recorded });
  }

  private track(entry: RunEntry, message: ServerMsg): void {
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
      case 'background_tasks':
        // Level state: the newest snapshot owns what the run is running now.
        entry.tasks = message.tasks;
        break;
      case 'effort_update':
        if (message.effort !== undefined) entry.effort = message.effort;
        if (entry.preferredEffort !== undefined) {
          message.preferredEffort = entry.preferredEffort;
        }
        if (entry.sessionId) {
          if (entry.preferredEffort !== undefined) {
            this.sessionEfforts.set(entry.sessionId, entry.preferredEffort);
          }
          this.callbacks.onEffortChanged?.(entry.sessionId, {
            ...(entry.preferredEffort !== undefined ? { preferredEffort: entry.preferredEffort } : {}),
            ...(message.effort !== undefined ? { effort: message.effort } : {}),
          });
        }
        break;
      case 'approval_request':
        for (const approval of message.approvals) entry.approvals.set(approval.id, approval);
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
        break;
      case 'question_resolved':
        entry.questions.delete(message.requestId);
        break;
      case 'permission_request':
        entry.permissions.add(message.requestId);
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
        break;
      case 'user_item':
        // A message joins the running turn or opens the next one; either way
        // the run is working again.
        resumeTurnClock(entry.clock, Date.now());
        entry.paused = false;
        break;
      case 'assistant_started': {
        // A wake-up turn continues the same UI turn, so the clock keeps its
        // origin and only the activity segment restarts. The value is read at
        // this instant, not from the bank: for a regular mid-turn model message
        // the segment is already open, and the client re-bases its clock on
        // every event that carries the field. After a pause the segment starts
        // here, so the value is just the bank.
        const now = Date.now();
        resumeTurnClock(entry.clock, now);
        message.turnActiveMs = activeMsAt(entry.clock, now);
        entry.paused = false;
        // The UI turn id is the one this run is on, not the internal id the
        // runner uses to match results: a message sent mid-turn joins the
        // transcript turn it was sent into.
        message.turnId = entry.turnUuid;
        break;
      }
      case 'turn_end': {
        settleTurnClock(entry.clock, Date.now());
        // The CLI's own duration is per activity stretch, not wall clock. A
        // run that paused on background work gets the turn's banked activity
        // instead, so the finished line matches the live clock.
        if (message.durationMs === undefined) message.durationMs = entry.clock.activeMs;
        entry.status = 'idle';
        entry.paused = false;
        entry.endedAt = new Date().toISOString();
        entry.costUsd = message.costUsd;
        entry.durationMs = message.durationMs;
        entry.error = message.error;
        recordTurn(entry.sessionId, message.costUsd, message.durationMs);
        // An edit run is not released here: its new branch is only on disk
        // once the CLI exits and stamps the leaf. Hold the session until then
        // so no queued or follow-up run resumes the old branch.
        if (entry.editFrom && entry.sessionId) {
          this.callbacks.onSessionChanged([entry.sessionId]);
          this.beginEditGate(entry, message.aborted === true || Boolean(message.error));
          break;
        }
        this.forgetRunSessions(entry.runId);
        this.clearSessionRefresh(entry);
        if (entry.sessionId) {
          this.callbacks.onTurnEnd?.(entry.sessionId, {
            aborted: message.aborted === true,
            ...(message.error ? { error: message.error } : {}),
          });
          this.callbacks.onSessionChanged([entry.sessionId]);
        }
        this.scheduleCleanup(entry);
        break;
      }
      default:
        break;
    }
    this.recomputeStatus(entry);
  }

  private recomputeStatus(entry: RunEntry): void {
    if (entry.endedAt) return;
    const next =
      entry.approvals.size > 0 || entry.questions.size > 0 || entry.permissions.size > 0
        ? 'requires_action'
        : 'running';
    if (next === entry.status) return;
    entry.status = next;
    this.callbacks.broadcast({
      type: 'run_status',
      runId: entry.runId,
      sessionId: entry.sessionId,
      state: next,
      ...(entry.permissionMode ? { permissionMode: entry.permissionMode } : {}),
      planBaseMode: entry.planBaseMode ?? null,
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.editFrom ? { editFrom: entry.editFrom } : {}),
      ...(entry.editFromAt ? { editFromAt: entry.editFromAt } : {}),
      ...(entry.sessionId ? { queuedCount: this.queuedCount(entry.sessionId) } : {}),
    });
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

  /** Read back the transcript after the CLI exits; true means the branch is active. */
  private async verifyEditGate(entry: RunEntry, gate: EditGate): Promise<void> {
    const sessionId = entry.sessionId;
    if (!sessionId || gate.phase !== 'awaiting-exit') return;
    gate.phase = 'verifying';
    let ok = false;
    try {
      ok = Boolean(await this.callbacks.verifyEditCheckpoint?.(sessionId, gate.turnUuid));
    } catch (error) {
      console.warn('[runs] edit_gate_verify_failed', error);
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
    this.forgetRunSessions(entry.runId);
    this.clearSessionRefresh(entry);
    this.callbacks.onSessionChanged([sessionId]);
    this.scheduleCleanup(entry);
    this.dispatchNext(sessionId, entry.runId);
    if (markUnread) {
      this.callbacks.onTurnEnd?.(sessionId, {
        aborted: gate.aborted,
        ...(entry.error ? { error: entry.error } : {}),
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
    let ok = false;
    try {
      ok = Boolean(await this.callbacks.verifyEditCheckpoint?.(sessionId, gate.turnUuid));
    } catch {
      ok = false;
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
    this.clearEditGate(sessionId, gate);
    console.warn(`[runs] edit_gate_failed reason=${reason} run=${entry.runId} session=${sessionId}`);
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
    if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = setTimeout(() => {
      if (this.runs.get(entry.runId) !== entry) return;
      this.forgetRunSessions(entry.runId);
      this.clearSessionRefresh(entry);
      this.runs.delete(entry.runId);
      this.callbacks.broadcast({
        type: 'run_removed',
        runId: entry.runId,
        sessionId: entry.sessionId,
      });
    }, SNAPSHOT_TTL_MS);
    entry.cleanupTimer.unref?.();
  }

  answerPermission(requestId: string, allow: boolean, remember: boolean, message?: string): boolean {
    for (const entry of this.runs.values()) {
      if (!entry.permissions.has(requestId)) continue;
      const ok = entry.handle.answerPermission(requestId, allow, remember, message);
      if (ok) entry.permissions.delete(requestId);
      return ok;
    }
    return false;
  }

  answerQuestion(
    requestId: string,
    answers: Record<string, string> | null,
    annotations?: Record<string, { preview?: string; notes?: string }>,
  ): boolean {
    for (const entry of this.runs.values()) {
      if (!entry.questions.has(requestId)) continue;
      const ok = entry.handle.answerQuestion(requestId, answers, annotations);
      if (ok) entry.questions.delete(requestId);
      return ok;
    }
    return false;
  }

  rejectQuestion(
    requestId: string,
    kind?: 'chat',
    answers?: Record<string, string> | null,
    annotations?: Record<string, { preview?: string; notes?: string }>,
  ): boolean {
    for (const entry of this.runs.values()) {
      if (!entry.questions.has(requestId)) continue;
      const ok = entry.handle.rejectQuestion(requestId, kind, answers, annotations);
      if (ok) entry.questions.delete(requestId);
      return ok;
    }
    return false;
  }

  async answerApproval(
    approvalId: string,
    approved: boolean,
    message?: string,
    optionId?: string,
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
      if (!ok) return { ok: false, error: '这个确认请求已失效', code: 'approval_expired' };
      entry.approvals.delete(approvalId);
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
  abort(runId: string, options: { hard?: boolean; pauseQueue?: boolean; reason?: string } = {}): boolean {
    const entry = this.runs.get(runId);
    if (!entry) return false;
    // Diagnostics only: which path stopped a run, and whether it had already
    // settled. A silent turn end (no error, no answer) needs this line.
    console.error(
      `[runs] abort run=${runId} session=${entry.sessionId ?? '-'} hard=${options.hard === true} reason=${options.reason ?? 'unspecified'} status=${entry.status} ended=${Boolean(entry.endedAt)}`,
    );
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
        console.error('[runs] 中止设备运行时失败', error);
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

  stopTask(runId: string, taskId: string): Promise<boolean> {
    const entry = this.runs.get(runId);
    if (!entry || entry.endedAt) return Promise.resolve(false);
    return entry.handle.stopTask(taskId);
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
    const live = entry ? await entry.handle.taskOutput(taskId) : null;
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

  async setPermissionMode(runId: string, mode: PermissionMode): Promise<boolean> {
    const entry = this.runs.get(runId);
    if (!entry || entry.endedAt) return false;
    return this.applyEntryMode(entry, mode);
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
    const availability = this.availability(this.cwdFor(sessionId));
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
      const candidates = [stored.permissionMode, observed?.mode, stored.planBaseMode, observed?.planBaseMode];
      const known = candidates.find((value): value is PermissionMode => isPermissionMode(value) && value !== 'plan');
      base = normalizeStartMode(known ?? 'default', availability);
    }
    const bypassAvailable =
      stored.bypassAvailable === true || observed?.bypassAvailable === true || startBypassAvailable(nextMode, base);
    try {
      await this.persistMode(sessionId, nextMode, base, bypassAvailable);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '保存会话权限模式失败',
        code: 'permission_mode_persist_failed',
      };
    }
    this.sessionModes.set(sessionId, nextMode);
    this.callbacks.broadcast({
      type: 'session_mode',
      sessionId,
      permissionMode: nextMode,
      planBaseMode: base,
    });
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
    const entry = runId ? this.runs.get(runId) : sessionId ? this.activeEntry(sessionId) : null;
    if (entry && !entry.endedAt) {
      if (entry.permissionMode !== 'plan') {
        return { ok: false, error: '当前不在计划模式', code: 'exit_plan_not_in_plan' };
      }
      const target = planResumeMode(entry.bypassAvailable === true, this.availability(entry.cwd));
      return (await this.applyEntryMode(entry, target))
        ? { ok: true }
        : { ok: false, error: '权限模式没有生效', code: 'permission_mode_not_applied' };
    }
    if (!sessionId) return { ok: false, error: '会话不存在', code: 'session_missing' };
    const stored = getSessionState(sessionId);
    const observed = this.observedMode(sessionId);
    const current = isPermissionMode(stored.permissionMode) ? stored.permissionMode : observed?.mode;
    if (current !== 'plan') {
      return { ok: false, error: '当前不在计划模式', code: 'exit_plan_not_in_plan' };
    }
    const availability = this.availability(this.cwdFor(sessionId));
    const bypassAvailable = stored.bypassAvailable === true || observed?.bypassAvailable === true;
    const target = planResumeMode(bypassAvailable, availability);
    try {
      await this.persistMode(sessionId, target, null, bypassAvailable);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : '保存会话权限模式失败',
        code: 'permission_mode_persist_failed',
      };
    }
    this.sessionModes.set(sessionId, target);
    this.callbacks.broadcast({ type: 'session_mode', sessionId, permissionMode: target, planBaseMode: null });
    return { ok: true };
  }

  async setModel(runId: string, model: string): Promise<boolean> {
    const entry = this.runs.get(runId);
    if (!entry) return false;
    await entry.handle.setModel(model);
    entry.model = model;
    this.callbacks.broadcast({
      type: 'run_status',
      runId,
      sessionId: entry.sessionId,
      state: entry.status,
      ...(entry.permissionMode ? { permissionMode: entry.permissionMode } : {}),
      model,
      ...(entry.editFrom ? { editFrom: entry.editFrom } : {}),
      ...(entry.editFromAt ? { editFromAt: entry.editFromAt } : {}),
    });
    return true;
  }

  async setEffort(runId: string, effort: EffortLevel | null): Promise<boolean> {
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
    setCapabilities(entry.cwd, mapped.models, mapped.commands, mapped.agents);
    this.callbacks.broadcast({
      type: 'models_update',
      cwd: entry.cwd,
      models: mapped.models,
    });
    this.callbacks.broadcast({
      type: 'commands_update',
      cwd: entry.cwd,
      commands: mapped.commands,
    });
    return mapped;
  }

  async waitForIdle(sessionId: string, timeoutMs = 30_000): Promise<boolean> {
    const started = Date.now();
    while (this.runBySession.has(sessionId)) {
      if (Date.now() - started > timeoutMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return true;
  }

  snapshots(): RunSnapshot[] {
    return [...this.runs.values()].map((entry) => ({
      runId: entry.runId,
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      startedAt: entry.startedAt,
      turnStartedAt: entry.clock.turnStartedAt,
      turnActiveMs: activeMsAt(entry.clock, Date.now()),
      status: entry.status,
      ...(entry.paused ? { paused: true } : {}),
      ...(entry.permissionMode ? { permissionMode: entry.permissionMode } : {}),
      ...(entry.planBaseMode !== undefined ? { planBaseMode: entry.planBaseMode } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
      ...(entry.editFrom ? { editFrom: entry.editFrom } : {}),
      ...(entry.editFromAt ? { editFromAt: entry.editFromAt } : {}),
      ...(entry.editFrom && entry.seedItem ? { seedItems: [entry.seedItem] } : {}),
      events: entry.events.slice(),
      seq: entry.seq,
    }));
  }

  pendingApprovals(): ApprovalRequest[] {
    return [...this.runs.values()].flatMap((entry) => [...entry.approvals.values()]);
  }

  pendingQuestions(): PendingQuestion[] {
    return [...this.runs.values()].flatMap((entry) => [...entry.questions.values()]);
  }

  goalFor(sessionId: string): GoalState | null {
    const runId = this.runBySession.get(sessionId);
    if (!runId) return null;
    for (let i = this.runs.get(runId)?.events.length ?? 0; i > 0; i--) {
      const event = this.runs.get(runId)!.events[i - 1];
      if (event.type === 'goal_update' && event.sessionId === sessionId) {
        return event.goal;
      }
    }
    return null;
  }

  shutdown(): void {
    if (this.queueSaveTimer) clearTimeout(this.queueSaveTimer);
    const active = this.openRunCount();
    if (active > 0) console.error(`[runs] abort_all reason=shutdown_sync active=${active}`);
    for (const entry of this.runs.values()) {
      if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
      this.clearSessionRefresh(entry);
      try {
        entry.handle.abort();
      } catch {
        /* ignore */
      }
    }
    this.runs.clear();
    this.runBySession.clear();
  }
}
