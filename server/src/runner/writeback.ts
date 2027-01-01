import path from 'node:path';
import type { ContextUsage, PermissionMode } from '@hermit/protocol';
import type { Logger } from '../logging/logger.js';
import type { SessionPromptBinding } from '../agent/harness.js';
import type { PromptStore } from '../agent/system-prompts.js';
import { setSessionContext as setStateSessionContext, setSessionModeState } from '../state/app-state.js';
import { recordTurn as recordTelemetryTurn } from '../state/telemetry.js';
import { recordTurnDuration as recordStateTurnDuration } from '../state/turn-durations.js';
import {
  MERGEABLE_EVENT_TYPES,
  RunnerOutbox,
  type OutboxEnvelope,
  type OutboxInput,
  type OutboxStorage,
} from './outbox.js';
import {
  OUTBOX_FILE_NAME,
  OUTBOX_META_FILE_NAME,
  SESSION_RUNTIME_FILE_NAME,
  outboxFilePath,
  outboxMetaFilePath,
  sessionRuntimeFilePath,
} from './paths.js';
import { SessionRuntimeStore, runtimeStatePayload, type SessionRuntimeSeed } from './session-runtime.js';

/**
 * Seam between RunManager and the API-domain persistence it used to write
 * directly. F1 off keeps the legacy direct calls; F1 on routes every write
 * through the Runner outbox so the API applier is the only writer.
 */
export interface RunnerWriteback {
  recordTurn(sessionId: string | null, costUsd: number | undefined, durationMs: number | undefined): void;
  recordTurnDuration(sessionId: string, turnId: string, workedMs: number): void;
  setSessionMode(
    sessionId: string,
    value: { permissionMode: PermissionMode; planBaseMode: PermissionMode | null; bypassAvailable: boolean },
    stillWanted?: () => boolean,
  ): Promise<void>;
  setSessionContext(sessionId: string, context: ContextUsage | null): Promise<void>;
  savePromptBinding(sessionId: string, binding: SessionPromptBinding, meta: { runId: string; turn: string }): void;
  persistEffort(sessionId: string, value: { preferredEffort?: string | null; effort?: string | null }): void;
  persistOptions(
    sessionId: string,
    value: {
      preferredFastMode?: boolean | null;
      fastMode?: boolean;
      preferredUltracode?: boolean | null;
      ultracode?: boolean;
    },
  ): void;
  isDispatchPaused(): boolean;
  /** Subscribe to backpressure clearing; returns an unsubscribe function. */
  onDispatchResumed(listener: () => void): () => void;
  flush(): void;
}

export function createLegacyRunnerWriteback(prompts: PromptStore): RunnerWriteback {
  return {
    recordTurn(sessionId, costUsd, durationMs) {
      recordTelemetryTurn(sessionId, costUsd, durationMs);
    },
    recordTurnDuration(sessionId, turnId, workedMs) {
      recordStateTurnDuration(sessionId, turnId, workedMs);
    },
    async setSessionMode(sessionId, value, stillWanted) {
      await setSessionModeState(sessionId, value, stillWanted);
    },
    async setSessionContext(sessionId, context) {
      await setStateSessionContext(sessionId, context);
    },
    savePromptBinding(sessionId, binding) {
      prompts.saveBinding(sessionId, binding);
    },
    persistEffort() {
      /* legacy path writes through the API callbacks directly */
    },
    persistOptions() {
      /* legacy path writes through the API callbacks directly */
    },
    isDispatchPaused() {
      return false;
    },
    onDispatchResumed() {
      return () => {};
    },
    flush() {
      /* nothing buffered in the legacy path */
    },
  };
}

export interface RunnerDomainOptions {
  generation: number;
  dir?: string;
  log?: Logger;
  storage?: OutboxStorage;
  now?: () => number;
  seed?: (sessionId: string) => SessionRuntimeSeed;
  maxBytes?: number;
  maxEvents?: number;
  onPublish?: () => void;
}

/**
 * The Runner domain's writeback surface for P1: the generation's outbox plus
 * the authoritative `session-runtime.json` snapshot. Same process as the API
 * for now; P2c swaps the `onPublish` callback for the real RPC reverse frame.
 */
export class RunnerDomain implements RunnerWriteback {
  readonly generation: number;
  readonly outboxFile: string;
  readonly metaFile: string;
  private readonly options: RunnerDomainOptions;
  private readonly onPublish?: () => void;
  private readonly dispatchResumedListeners = new Set<() => void>();
  private outboxInstance: RunnerOutbox | null = null;
  private sessionRuntimeInstance: SessionRuntimeStore | null = null;
  private flushScheduled = false;

  constructor(options: RunnerDomainOptions) {
    this.generation = options.generation;
    this.options = options;
    const dir = options.dir;
    this.outboxFile = dir ? path.join(dir, OUTBOX_FILE_NAME) : outboxFilePath(options.generation);
    this.metaFile = dir ? path.join(dir, OUTBOX_META_FILE_NAME) : outboxMetaFilePath(options.generation);
    this.onPublish = options.onPublish;
  }

  /**
   * Constructed lazily on first use: reading the generation's outbox files is
   * forbidden before the instance guard and state initialization complete.
   */
  get outbox(): RunnerOutbox {
    if (!this.outboxInstance) {
      const options = this.options;
      this.outboxInstance = new RunnerOutbox({
        generation: options.generation,
        outboxFile: this.outboxFile,
        metaFile: this.metaFile,
        ...(options.log ? { log: options.log } : {}),
        ...(options.storage ? { storage: options.storage } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
        ...(options.maxEvents !== undefined ? { maxEvents: options.maxEvents } : {}),
        onBackpressureCleared: () => this.notifyDispatchResumed(),
      });
    }
    return this.outboxInstance;
  }

  get sessionRuntime(): SessionRuntimeStore {
    if (!this.sessionRuntimeInstance) {
      const options = this.options;
      const dir = options.dir;
      this.sessionRuntimeInstance = new SessionRuntimeStore({
        generation: options.generation,
        file: dir ? path.join(dir, SESSION_RUNTIME_FILE_NAME) : sessionRuntimeFilePath(options.generation),
        ...(options.seed ? { seed: options.seed } : {}),
        ...(options.log ? { log: options.log } : {}),
      });
    }
    return this.sessionRuntimeInstance;
  }

  private notifyDispatchResumed(): void {
    for (const listener of [...this.dispatchResumedListeners]) {
      try {
        listener();
      } catch {
        /* resuming dispatch must never break the outbox path */
      }
    }
  }

  onDispatchResumed(listener: () => void): () => void {
    this.dispatchResumedListeners.add(listener);
    return () => {
      this.dispatchResumedListeners.delete(listener);
    };
  }

  private published(): void {
    try {
      this.onPublish?.();
    } catch {
      /* scheduling the applier must never break the runner path */
    }
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      this.flushPending();
    });
  }

  private flushPending(): void {
    const appended = this.outbox.flush();
    if (appended.length > 0) this.published();
  }

  /**
   * Critical events append immediately (their seq must be durable before the
   * runner moves on). Best-effort events are queued for the next microtask so
   * bursts merge before append and never consume a seq.
   */
  emit(input: OutboxInput): OutboxEnvelope | null {
    const critical = input.critical ?? !MERGEABLE_EVENT_TYPES.has(input.type);
    this.outbox.enqueue(input);
    if (!critical) {
      this.scheduleFlush();
      return null;
    }
    const appended = this.outbox.flush();
    this.published();
    return appended.at(-1) ?? null;
  }

  private emitRuntimeState(sessionId: string, snapshot: ReturnType<SessionRuntimeStore['get']>): void {
    this.emit({
      type: 'session.runtimeState.changed',
      sessionId,
      critical: true,
      payload: runtimeStatePayload(snapshot),
    });
  }

  recordTurn(sessionId: string | null, costUsd: number | undefined, durationMs: number | undefined): void {
    this.emit({
      type: 'telemetry.turn',
      critical: true,
      ...(sessionId ? { sessionId } : {}),
      payload: { sessionId, costUsd, durationMs },
    });
  }

  recordTurnDuration(sessionId: string, turnId: string, workedMs: number): void {
    this.emit({
      type: 'turnDuration.record',
      sessionId,
      critical: true,
      payload: { sessionId, turnId, workedMs },
    });
  }

  async setSessionMode(
    sessionId: string,
    value: { permissionMode: PermissionMode; planBaseMode: PermissionMode | null; bypassAvailable: boolean },
    stillWanted?: () => boolean,
  ): Promise<void> {
    if (stillWanted && !stillWanted()) return;
    const snapshot = this.sessionRuntime.updateMode(sessionId, {
      permissionMode: value.permissionMode,
      planBaseMode: value.planBaseMode,
      bypassAvailable: value.bypassAvailable,
    });
    this.emitRuntimeState(sessionId, snapshot);
  }

  async setSessionContext(sessionId: string, context: ContextUsage | null): Promise<void> {
    const snapshot = this.sessionRuntime.updateContext(sessionId, context);
    this.emitRuntimeState(sessionId, snapshot);
  }

  persistEffort(sessionId: string, value: { preferredEffort?: string | null; effort?: string | null }): void {
    let version: number | undefined;
    if (value.effort !== undefined) {
      const current = this.sessionRuntime.read(sessionId) ?? this.sessionRuntime.get(sessionId);
      if (current.appliedEffort !== value.effort) {
        const snapshot = this.sessionRuntime.updateAppliedEffort(sessionId, value.effort);
        version = snapshot.version;
        this.emitRuntimeState(sessionId, snapshot);
      }
    }
    if (value.preferredEffort !== undefined || value.effort !== undefined) {
      this.emit({
        type: 'session.effort.changed',
        sessionId,
        critical: true,
        payload: {
          ...(value.preferredEffort !== undefined ? { preferredEffort: value.preferredEffort } : {}),
          ...(value.effort !== undefined ? { effort: value.effort } : {}),
          ...(version !== undefined ? { version } : {}),
        },
      });
    }
  }

  persistOptions(
    sessionId: string,
    value: {
      preferredFastMode?: boolean | null;
      fastMode?: boolean;
      preferredUltracode?: boolean | null;
      ultracode?: boolean;
    },
  ): void {
    let version: number | undefined;
    const applied: { fastMode?: boolean; ultracode?: boolean } = {};
    if (typeof value.fastMode === 'boolean') applied.fastMode = value.fastMode;
    if (typeof value.ultracode === 'boolean') applied.ultracode = value.ultracode;
    if (applied.fastMode !== undefined || applied.ultracode !== undefined) {
      const current = this.sessionRuntime.read(sessionId) ?? this.sessionRuntime.get(sessionId);
      const fastChanged = applied.fastMode !== undefined && current.appliedFastMode !== applied.fastMode;
      const ultracodeChanged = applied.ultracode !== undefined && current.appliedUltracode !== applied.ultracode;
      if (fastChanged || ultracodeChanged) {
        const snapshot = this.sessionRuntime.updateAppliedOptions(sessionId, applied);
        version = snapshot.version;
        this.emitRuntimeState(sessionId, snapshot);
      }
    }
    if (
      value.preferredFastMode !== undefined ||
      typeof value.fastMode === 'boolean' ||
      value.preferredUltracode !== undefined ||
      typeof value.ultracode === 'boolean'
    ) {
      this.emit({
        type: 'session.options.changed',
        sessionId,
        critical: true,
        payload: {
          ...(value.preferredFastMode !== undefined ? { preferredFastMode: value.preferredFastMode } : {}),
          ...(typeof value.fastMode === 'boolean' ? { fastMode: value.fastMode } : {}),
          ...(value.preferredUltracode !== undefined ? { preferredUltracode: value.preferredUltracode } : {}),
          ...(typeof value.ultracode === 'boolean' ? { ultracode: value.ultracode } : {}),
          ...(version !== undefined ? { version } : {}),
        },
      });
    }
  }

  savePromptBinding(sessionId: string, binding: SessionPromptBinding, meta: { runId: string; turn: string }): void {
    this.emit({
      type: 'session.promptBinding.changed',
      sessionId,
      runId: meta.runId,
      critical: true,
      payload: {
        sessionId,
        backend: binding.backend,
        binding,
        runId: meta.runId,
        turn: meta.turn,
      },
    });
  }

  isDispatchPaused(): boolean {
    return this.outboxInstance?.isBackpressured() ?? false;
  }

  flush(): void {
    if (!this.outboxInstance) return;
    this.flushPending();
  }
}
