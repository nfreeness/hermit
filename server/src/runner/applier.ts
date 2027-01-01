import { readFileSync } from 'node:fs';
import type { Logger } from '../logging/logger.js';
import { writeJsonAtomic } from '../config.js';
import { canWritePersistentState } from '../supervisor/writer-gate.js';
import {
  defaultOutboxStorage,
  errorReason,
  readOutbox,
  readOutboxMeta,
  type OutboxEnvelope,
  type OutboxStorage,
} from './outbox.js';

/**
 * API-side outbox applier.
 *
 * Events are applied in seq order. Each business write is idempotent on its
 * own (telemetry `appliedEventIds`, turn-duration overwrite, state.json
 * `(generation, version)`, prompt binding natural key), and the ack cursor is
 * persisted only *after* the business write succeeds. A crash between the two
 * replays the event; the idempotency keys absorb it.
 */
export const MAX_RECENT_EVENT_IDS = 1024;
export const MAX_NATURAL_KEYS = 1024;

export interface OutboxAckGeneration {
  appliedSeq: number;
  appliedCriticalSeq: number;
  recentEventIds: string[];
  skipped?: Array<{ fromSeq: number; toSeq: number; reason: string }>;
  closed?: { observedThroughSeq: number; drainedAt: string };
  updatedAt: string;
}

export interface OutboxAckFile {
  v: 1;
  generations: Record<string, OutboxAckGeneration>;
}

export function parseOutboxAck(text: string): OutboxAckFile {
  try {
    const raw = JSON.parse(text) as Partial<OutboxAckFile>;
    if (!raw || typeof raw !== 'object' || raw.v !== 1 || !raw.generations || typeof raw.generations !== 'object') {
      return { v: 1, generations: {} };
    }
    const generations: Record<string, OutboxAckGeneration> = {};
    for (const [key, value] of Object.entries(raw.generations)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Partial<OutboxAckGeneration>;
      if (typeof entry.appliedSeq !== 'number' || !Number.isFinite(entry.appliedSeq)) continue;
      generations[key] = {
        appliedSeq: Math.max(0, Math.floor(entry.appliedSeq)),
        appliedCriticalSeq:
          typeof entry.appliedCriticalSeq === 'number' && Number.isFinite(entry.appliedCriticalSeq)
            ? Math.max(0, Math.floor(entry.appliedCriticalSeq))
            : 0,
        recentEventIds: Array.isArray(entry.recentEventIds)
          ? entry.recentEventIds.filter((id): id is string => typeof id === 'string')
          : [],
        ...(Array.isArray(entry.skipped) ? { skipped: entry.skipped } : {}),
        ...(entry.closed && typeof entry.closed === 'object' ? { closed: entry.closed } : {}),
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date(0).toISOString(),
      };
    }
    return { v: 1, generations };
  } catch {
    return { v: 1, generations: {} };
  }
}

export function readOutboxAckFile(file: string): OutboxAckFile {
  try {
    return parseOutboxAck(readFileSync(file, 'utf8'));
  } catch {
    return { v: 1, generations: {} };
  }
}

export function writeOutboxAckFile(file: string, ack: OutboxAckFile): void {
  writeJsonAtomic(file, ack);
}

export function emptyAckGeneration(nowIso: string): OutboxAckGeneration {
  return { appliedSeq: 0, appliedCriticalSeq: 0, recentEventIds: [], updatedAt: nowIso };
}

export type OutboxHandler = (event: OutboxEnvelope) => void | Promise<void>;

export interface CoreApplierDeps {
  recordTurn: (
    sessionId: string | null,
    costUsd: number | undefined,
    durationMs: number | undefined,
    eventId: string,
  ) => void;
  recordTurnDuration: (sessionId: string, turnId: string, workedMs: number) => void | Promise<void>;
  applyRuntimeState: (
    sessionId: string,
    input: {
      generation: number;
      version: number;
      mode: { permissionMode: string; planBaseMode: string | null; bypassAvailable: boolean } | null;
      context: unknown;
      appliedEffort: string | null;
      appliedFastMode?: boolean | null;
      appliedUltracode?: boolean | null;
    },
  ) => void | Promise<unknown>;
  applySessionEffort: (
    sessionId: string,
    input: {
      preferredEffort?: string | null;
      effort?: string | null;
      generation?: number;
      version?: number;
    },
  ) => void | Promise<unknown>;
  applySessionOptions: (
    sessionId: string,
    input: {
      preferredFastMode?: boolean | null;
      fastMode?: boolean;
      preferredUltracode?: boolean | null;
      ultracode?: boolean;
      generation?: number;
      version?: number;
    },
  ) => void | Promise<unknown>;
  savePromptBinding: (sessionId: string, binding: unknown) => void;
}

/** The core (storage-level) handlers every applier uses. */
export function createCoreOutboxHandlers(deps: CoreApplierDeps): Record<string, OutboxHandler> {
  return {
    'telemetry.turn': (event) => {
      const payload = (event.payload ?? {}) as { sessionId?: string | null; costUsd?: number; durationMs?: number };
      deps.recordTurn(payload.sessionId ?? event.sessionId ?? null, payload.costUsd, payload.durationMs, event.eventId);
    },
    'turnDuration.record': async (event) => {
      const payload = (event.payload ?? {}) as { sessionId?: string; turnId?: string; workedMs?: number };
      if (
        !payload.sessionId ||
        !payload.turnId ||
        typeof payload.workedMs !== 'number' ||
        !Number.isFinite(payload.workedMs) ||
        payload.workedMs < 0
      ) {
        return;
      }
      await deps.recordTurnDuration(payload.sessionId, payload.turnId, payload.workedMs);
    },
    'session.runtimeState.changed': async (event) => {
      if (!event.sessionId) return;
      const payload = (event.payload ?? {}) as {
        version?: number;
        mode?: { permissionMode: string; planBaseMode: string | null; bypassAvailable: boolean } | null;
        context?: unknown;
        appliedEffort?: string | null;
        appliedFastMode?: boolean | null;
        appliedUltracode?: boolean | null;
      };
      if (typeof payload.version !== 'number' || !Number.isFinite(payload.version)) return;
      await deps.applyRuntimeState(event.sessionId, {
        generation: event.generation,
        version: payload.version,
        mode: payload.mode ?? null,
        context: payload.context ?? null,
        appliedEffort: typeof payload.appliedEffort === 'string' ? payload.appliedEffort : null,
        appliedFastMode: typeof payload.appliedFastMode === 'boolean' ? payload.appliedFastMode : null,
        appliedUltracode: typeof payload.appliedUltracode === 'boolean' ? payload.appliedUltracode : null,
      });
    },
    'session.effort.changed': async (event) => {
      if (!event.sessionId) return;
      const payload = (event.payload ?? {}) as {
        preferredEffort?: string | null;
        effort?: string | null;
        version?: number;
      };
      await deps.applySessionEffort(event.sessionId, {
        ...(payload.preferredEffort !== undefined ? { preferredEffort: payload.preferredEffort } : {}),
        ...(payload.effort !== undefined ? { effort: payload.effort } : {}),
        generation: event.generation,
        ...(typeof payload.version === 'number' ? { version: payload.version } : {}),
      });
    },
    'session.options.changed': async (event) => {
      if (!event.sessionId) return;
      const payload = (event.payload ?? {}) as {
        preferredFastMode?: boolean | null;
        fastMode?: boolean;
        preferredUltracode?: boolean | null;
        ultracode?: boolean;
        version?: number;
      };
      await deps.applySessionOptions(event.sessionId, {
        ...(payload.preferredFastMode !== undefined ? { preferredFastMode: payload.preferredFastMode } : {}),
        ...(typeof payload.fastMode === 'boolean' ? { fastMode: payload.fastMode } : {}),
        ...(payload.preferredUltracode !== undefined ? { preferredUltracode: payload.preferredUltracode } : {}),
        ...(typeof payload.ultracode === 'boolean' ? { ultracode: payload.ultracode } : {}),
        generation: event.generation,
        ...(typeof payload.version === 'number' ? { version: payload.version } : {}),
      });
    },
    'session.promptBinding.changed': (event) => {
      if (!event.sessionId) return;
      const payload = (event.payload ?? {}) as { binding?: unknown };
      if (payload.binding === undefined) return;
      deps.savePromptBinding(event.sessionId, payload.binding);
    },
  };
}

export function naturalKeyFor(event: OutboxEnvelope): string | null {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  if (event.type === 'run.turnEnd') {
    const runId = event.runId ?? (typeof payload.runId === 'string' ? payload.runId : '');
    const turnId = typeof payload.turnId === 'string' ? payload.turnId : '';
    return runId && turnId ? `turnEnd:${runId}:${turnId}` : null;
  }
  if (event.type === 'session.promptBinding.changed') {
    const runId = typeof payload.runId === 'string' ? payload.runId : '';
    const turn = typeof payload.turn === 'string' ? payload.turn : '';
    return event.sessionId && runId && turn ? `promptBinding:${event.sessionId}:${runId}:${turn}` : null;
  }
  return null;
}

export interface OutboxConsumerHooks {
  afterApplyBeforeAck?: (event: OutboxEnvelope) => void;
  afterAckBeforeCompact?: (generation: number, appliedSeq: number) => void;
  afterGapSkipBeforeAck?: (generation: number, gap: { fromSeq: number; toSeq: number }) => void;
}

export interface OutboxConsumerOptions {
  generation: number;
  outboxFile: string;
  metaFile: string;
  ackFile: string;
  handlers: Record<string, OutboxHandler>;
  extraHandlers?: Record<string, OutboxHandler>;
  storage?: OutboxStorage;
  compact?: (appliedSeq: number) => void;
  log?: Logger;
  now?: () => Date;
  hooks?: OutboxConsumerHooks;
}

export interface DrainSummary {
  generation: number;
  applied: number;
  skipped: number;
  appliedSeq: number;
  appliedCriticalSeq: number;
  closed: boolean;
}

export type GenerationState = 'live' | 'retired' | 'dead';

export class OutboxConsumer {
  readonly generation: number;
  private readonly options: OutboxConsumerOptions;
  private readonly storage: OutboxStorage;
  private readonly naturalKeys = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: OutboxConsumerOptions) {
    this.options = options;
    this.generation = options.generation;
    this.storage = options.storage ?? defaultOutboxStorage;
  }

  private nowIso(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  private logEvent(event: string, fields: Record<string, unknown>): void {
    try {
      this.options.log?.warn(event, fields);
    } catch {
      /* logging must never break replay */
    }
  }

  private rememberNaturalKey(key: string): void {
    if (this.naturalKeys.size >= MAX_NATURAL_KEYS) {
      const oldest = this.naturalKeys.values().next().value;
      if (oldest !== undefined) this.naturalKeys.delete(oldest);
    }
    this.naturalKeys.add(key);
  }

  private persistAck(ack: OutboxAckFile, entry: OutboxAckGeneration): void {
    entry.updatedAt = this.nowIso();
    ack.generations[String(this.generation)] = entry;
    writeOutboxAckFile(this.options.ackFile, ack);
  }

  private async runDrain(generationState: GenerationState): Promise<DrainSummary> {
    const ack = readOutboxAckFile(this.options.ackFile);
    if (!canWritePersistentState()) {
      const existing = ack.generations[String(this.generation)];
      return {
        generation: this.generation,
        applied: 0,
        skipped: 0,
        appliedSeq: existing?.appliedSeq ?? 0,
        appliedCriticalSeq: existing?.appliedCriticalSeq ?? 0,
        closed: Boolean(existing?.closed),
      };
    }
    const key = String(this.generation);
    const entry: OutboxAckGeneration = ack.generations[key]
      ? {
          ...ack.generations[key]!,
          recentEventIds: [...ack.generations[key]!.recentEventIds],
          ...(ack.generations[key]!.skipped ? { skipped: [...ack.generations[key]!.skipped!] } : {}),
        }
      : emptyAckGeneration(this.nowIso());
    const meta = readOutboxMeta(this.options.metaFile, this.generation, this.storage);
    const baseline = Math.max(entry.appliedSeq, meta.compactedThroughSeq);
    let dirty = false;
    if (baseline > entry.appliedSeq) {
      // The ack cursor was lost or lagged behind compaction; <= baseline was
      // already applied by definition.
      entry.appliedSeq = baseline;
      entry.appliedCriticalSeq = Math.max(entry.appliedCriticalSeq, baseline);
      dirty = true;
    }
    const result = readOutbox({
      outboxFile: this.options.outboxFile,
      metaFile: this.options.metaFile,
      generation: this.generation,
      appliedSeq: entry.appliedSeq,
      storage: this.storage,
    });
    let applied = 0;
    let skipped = 0;
    const isTerminal = generationState === 'retired' || generationState === 'dead';
    let expected = entry.appliedSeq + 1;
    for (const event of result.events) {
      if (event.seq < expected) continue;
      if (event.seq > expected) {
        const gap = { fromSeq: expected, toSeq: event.seq - 1 };
        if (!isTerminal) {
          this.logEvent('runner_outbox_gap', {
            generation: this.generation,
            fromSeq: gap.fromSeq,
            toSeq: gap.toSeq,
            state: generationState,
            result: 'waiting',
          });
          break;
        }
        entry.skipped = [...(entry.skipped ?? []), { ...gap, reason: 'corrupt_or_truncated' }];
        entry.appliedSeq = gap.toSeq;
        entry.appliedCriticalSeq = Math.max(entry.appliedCriticalSeq, gap.toSeq);
        skipped += 1;
        this.logEvent('runner_outbox_skipped', {
          generation: this.generation,
          fromSeq: gap.fromSeq,
          toSeq: gap.toSeq,
          reason: 'corrupt_or_truncated',
          result: 'skipped',
        });
        this.options.hooks?.afterGapSkipBeforeAck?.(this.generation, gap);
        this.persistAck(ack, entry);
        dirty = false;
        expected = event.seq;
      }
      if (entry.recentEventIds.includes(event.eventId)) {
        entry.appliedSeq = event.seq;
        if (event.critical) entry.appliedCriticalSeq = Math.max(entry.appliedCriticalSeq, event.seq);
        this.persistAck(ack, entry);
        dirty = false;
        expected = event.seq + 1;
        continue;
      }
      const naturalKey = naturalKeyFor(event);
      if (naturalKey && this.naturalKeys.has(naturalKey)) {
        entry.appliedSeq = event.seq;
        if (event.critical) entry.appliedCriticalSeq = Math.max(entry.appliedCriticalSeq, event.seq);
        entry.recentEventIds.push(event.eventId);
        if (entry.recentEventIds.length > MAX_RECENT_EVENT_IDS) {
          entry.recentEventIds.splice(0, entry.recentEventIds.length - MAX_RECENT_EVENT_IDS);
        }
        this.persistAck(ack, entry);
        dirty = false;
        expected = event.seq + 1;
        continue;
      }
      const handler = this.options.handlers[event.type];
      const extra = this.options.extraHandlers?.[event.type];
      try {
        if (handler) await handler(event);
        if (extra) await extra(event);
      } catch (error) {
        this.logEvent('runner_outbox_apply_failed', {
          generation: this.generation,
          type: event.type,
          seq: event.seq,
          reason: errorReason(error),
          result: 'failed',
        });
        throw error;
      }
      if (!handler && !extra) {
        this.logEvent('runner_outbox_unknown_event', {
          generation: this.generation,
          type: event.type,
          seq: event.seq,
          result: 'skipped',
        });
      }
      this.options.hooks?.afterApplyBeforeAck?.(event);
      entry.appliedSeq = event.seq;
      if (event.critical) entry.appliedCriticalSeq = Math.max(entry.appliedCriticalSeq, event.seq);
      entry.recentEventIds.push(event.eventId);
      if (entry.recentEventIds.length > MAX_RECENT_EVENT_IDS) {
        entry.recentEventIds.splice(0, entry.recentEventIds.length - MAX_RECENT_EVENT_IDS);
      }
      if (naturalKey) this.rememberNaturalKey(naturalKey);
      applied += 1;
      expected = event.seq + 1;
      this.persistAck(ack, entry);
      dirty = false;
      this.options.hooks?.afterAckBeforeCompact?.(this.generation, event.seq);
    }
    const metaLastSeq = result.meta?.lastSeq ?? 0;
    if (isTerminal && metaLastSeq > entry.appliedSeq) {
      // The file ended before the last appended seq (truncated/corrupt tail):
      // only a retired/dead generation may skip the missing suffix, and only
      // after the whole file has been read to EOF.
      const gap = { fromSeq: entry.appliedSeq + 1, toSeq: metaLastSeq };
      entry.skipped = [...(entry.skipped ?? []), { ...gap, reason: 'corrupt_or_truncated' }];
      entry.appliedSeq = gap.toSeq;
      entry.appliedCriticalSeq = Math.max(entry.appliedCriticalSeq, gap.toSeq);
      skipped += 1;
      this.logEvent('runner_outbox_skipped', {
        generation: this.generation,
        fromSeq: gap.fromSeq,
        toSeq: gap.toSeq,
        reason: 'corrupt_or_truncated',
        result: 'skipped',
      });
      this.options.hooks?.afterGapSkipBeforeAck?.(this.generation, gap);
      this.persistAck(ack, entry);
      dirty = false;
    }
    if (isTerminal && !entry.closed) {
      const observedThroughSeq = Math.max(result.lastSeqObserved, entry.appliedSeq);
      entry.closed = { observedThroughSeq, drainedAt: this.nowIso() };
      dirty = true;
    }
    if (dirty) this.persistAck(ack, entry);
    if (this.options.compact && entry.appliedSeq > 0) {
      try {
        this.options.compact(entry.appliedSeq);
      } catch (error) {
        this.logEvent('runner_outbox_compact_failed', {
          generation: this.generation,
          appliedSeq: entry.appliedSeq,
          reason: errorReason(error),
          result: 'failed',
        });
      }
    }
    return {
      generation: this.generation,
      applied,
      skipped,
      appliedSeq: entry.appliedSeq,
      appliedCriticalSeq: entry.appliedCriticalSeq,
      closed: Boolean(entry.closed),
    };
  }

  /** Serialized drain; safe to call from every publish and from recovery. */
  drain(options: { generationState?: GenerationState } = {}): Promise<DrainSummary> {
    const run = () => this.runDrain(options.generationState ?? 'live');
    const next = this.chain.then(run, run);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
