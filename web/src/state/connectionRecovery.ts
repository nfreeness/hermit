import type { ClientLogDataValue, ClientLogMsg, ServerLogLevel } from '@hermit/protocol';
import type { ConnectionStatus } from '../connectionController';

/** How long an initial `connecting` may take before it deserves a notice. */
export const NOTICE_CONNECTING_DELAY_MS = 1_500;
/** A data scope gets one automatic retry before its failure surfaces. */
export const RECONCILE_AUTO_RETRY_MAX = 1;
/** Backoff before that automatic retry. */
export const RECONCILE_RETRY_DELAY_MS = 600;

export type ReconcileScope =
  | 'list'
  | 'activeContent'
  | 'activeState'
  | 'outline'
  | 'subagents'
  | 'systemPrompts'
  | 'listState';

export type ReconcileReason =
  | 'hello'
  | 'online'
  | 'visible'
  | 'resume'
  | 'focus'
  | 'manual'
  | 'skip'
  | 'state_gap'
  | 'request_failed'
  | 'epoch_changed'
  | 'open'
  | 'switch';

export type FailureClassification = 'transport' | 'data';
export type RequestFailureKind = 'timeout' | 'http' | 'network' | 'parse' | 'other';

export interface FailureContext {
  connStatus: ConnectionStatus;
  /** The request started while the connection was not online or in recovery. */
  startedOffline?: boolean;
  /** The page was in a recovery window when the request was issued. */
  inRecovery?: boolean;
  kind?: RequestFailureKind;
  httpStatus?: number;
}

/**
 * Transport vs data failure for a request. Only connection status, recovery
 * context and HTTP outcome decide; `navigator.onLine` is never an input.
 */
export function classifyRequestFailure(context: FailureContext): FailureClassification {
  if (context.connStatus !== 'online' || context.startedOffline || context.inRecovery) return 'transport';
  return 'data';
}

export type NoticeSlot = 'connection' | 'data' | 'restorePrompt' | 'jumpNotice';

export interface NoticeSlots {
  connection: boolean;
  data: boolean;
  restorePrompt: boolean;
  jumpNotice: boolean;
}

/** One slot at most, in fixed priority: connection > data > restorePrompt > jumpNotice. */
export function activeNoticeSlot(slots: NoticeSlots): NoticeSlot | null {
  if (slots.connection) return 'connection';
  if (slots.data) return 'data';
  if (slots.restorePrompt) return 'restorePrompt';
  if (slots.jumpNotice) return 'jumpNotice';
  return null;
}

/**
 * Connection notice visibility. `recovering` stays silent inside the grace
 * window; `reconnecting` is only entered after the grace expires or on an
 * explicit retry. `connecting` appears after its short delay.
 */
export function connectionNoticeVisible(status: ConnectionStatus, statusSince: number, now: number): boolean {
  if (status === 'reconnecting') return true;
  if (status === 'connecting') return now - statusSince >= NOTICE_CONNECTING_DELAY_MS;
  return false;
}

/** Data errors never compete with an unhealthy connection or its first reconcile. */
export function dataNoticeVisible(status: ConnectionStatus, reconciling: boolean, hasDataError: boolean): boolean {
  return status === 'online' && !reconciling && hasDataError;
}

export interface ReconcilePlanOptions {
  visible: boolean;
  activeSessionId: string | null;
  /** Scopes that need a revalidation after being hidden or offline. */
  stale?: readonly ReconcileScope[];
}

/** Which scopes a reason reconciles; hidden pages only mark stale, never fetch. */
export function planReconcileScopes(reason: ReconcileReason, options: ReconcilePlanOptions): ReconcileScope[] {
  if (!options.visible) return [];
  const active = options.activeSessionId !== null;
  const activeScopes: ReconcileScope[] = active ? ['activeContent', 'activeState', 'outline'] : [];
  switch (reason) {
    case 'hello':
      return ['list', ...activeScopes, ...(active ? (['subagents', 'systemPrompts'] as ReconcileScope[]) : [])];
    case 'online':
    case 'manual':
      return ['list', ...activeScopes, ...(active ? (['subagents'] as ReconcileScope[]) : [])];
    case 'visible':
    case 'resume':
    case 'focus':
      return ['list', 'activeState', ...(active ? (['activeContent', 'outline'] as ReconcileScope[]) : [])];
    case 'open':
    case 'switch':
      return active ? ['activeContent', 'activeState', 'outline'] : [];
    case 'skip':
      return active ? ['activeContent'] : [];
    case 'state_gap':
      return active ? ['activeState'] : [];
    case 'request_failed':
      return active ? ['activeContent'] : [];
    case 'epoch_changed':
      return ['list', ...activeScopes];
  }
}

export interface ScopeState {
  status: 'idle' | 'running' | 'error';
  reason?: ReconcileReason;
  error?: FailureClassification;
  attempts: number;
  token: number;
}

export interface ReconcileContext {
  connGen: number;
  epoch: string | null;
  scope: ReconcileScope;
  attempt: number;
  /** False once a newer generation/epoch or scope call superseded this run. */
  isCurrent(): boolean;
}

export type ReconcileHandler = (context: ReconcileContext) => Promise<void>;

export type ReconcileResult = 'ok' | 'failed' | 'stale';

export interface ReconcileOutcome {
  connGen: number;
  scope: ReconcileScope;
  reason: ReconcileReason;
  result: ReconcileResult;
  attempts: number;
  classification?: FailureClassification;
  durationMs: number;
}

export interface RecoveryDeps {
  now?(): number;
  retryDelayMs?: number;
  maxRetries?: number;
  log?(level: ServerLogLevel, msg: ClientLogMsg, data?: Record<string, ClientLogDataValue>): void;
  /** Map an error to a classification; defaults to transport off-online, data online. */
  classify?(error: unknown, connStatus: ConnectionStatus): FailureClassification;
  /** Wait before an automatic retry; tests inject an immediate implementation. */
  wait?(ms: number): Promise<void>;
}

interface Inflight {
  connGen: number;
  epoch: string | null;
  token: number;
  promise: Promise<ReconcileOutcome>;
  queuedReason: ReconcileReason | null;
  queuedHandler: ReconcileHandler | null;
}

function defaultClassify(error: unknown, connStatus: ConnectionStatus): FailureClassification {
  const explicit = (error as { classification?: unknown } | null)?.classification;
  if (explicit === 'transport' || explicit === 'data') return explicit;
  if (connStatus !== 'online') return 'transport';
  return 'data';
}

/**
 * Generation-bound reconcile coordinator. Each scope is single-flight; a new
 * connection generation or epoch discards in-flight outcomes instead of
 * applying them, and a scope that fails gets one automatic retry before its
 * data error is surfaced.
 */
export class ReconcileCoordinator {
  private readonly deps: RecoveryDeps;
  private connGen = 0;
  private epoch: string | null = null;
  private status: ConnectionStatus = 'connecting';
  private readonly scopes = new Map<ReconcileScope, ScopeState>();
  private readonly inflight = new Map<ReconcileScope, Inflight>();
  private token = 0;
  private lastReconcileLogKey = '';

  constructor(deps: RecoveryDeps = {}) {
    this.deps = deps;
  }

  get currentConnGen(): number {
    return this.connGen;
  }

  get currentEpoch(): string | null {
    return this.epoch;
  }

  get currentStatus(): ConnectionStatus {
    return this.status;
  }

  setConnection(next: { status: ConnectionStatus; connGen: number; epoch: string | null }): {
    connGenChanged: boolean;
    epochChanged: boolean;
    statusChanged: boolean;
  } {
    const connGenChanged = next.connGen !== this.connGen;
    const epochChanged = next.epoch !== this.epoch;
    const statusChanged = next.status !== this.status;
    this.status = next.status;
    if (connGenChanged || epochChanged) {
      this.connGen = next.connGen;
      this.epoch = next.epoch;
      // Old-generation outcomes are stale and must not apply anywhere.
      for (const scope of this.scopes.keys()) {
        this.scopes.set(scope, { status: 'idle', attempts: 0, token: ++this.token });
      }
      this.inflight.clear();
    }
    return { connGenChanged, epochChanged, statusChanged };
  }

  /** The connection left online: in-flight work is stale, errors are suppressed. */
  noteOffline(): void {
    this.status = 'reconnecting';
    for (const scope of this.scopes.keys()) {
      const state = this.scopes.get(scope)!;
      this.scopes.set(scope, { ...state, status: 'idle', token: ++this.token });
    }
    this.inflight.clear();
  }

  scopeState(scope: ReconcileScope): ScopeState {
    return this.scopes.get(scope) ?? { status: 'idle', attempts: 0, token: 0 };
  }

  scopeError(scope: ReconcileScope): FailureClassification | null {
    const state = this.scopes.get(scope);
    return state?.status === 'error' ? (state.error ?? 'data') : null;
  }

  isReconciling(scope?: ReconcileScope): boolean {
    if (scope) return this.inflight.has(scope);
    return this.inflight.size > 0;
  }

  reconcile(scope: ReconcileScope, reason: ReconcileReason, handler: ReconcileHandler): Promise<ReconcileOutcome> {
    return this.reconcileInternal(scope, reason, handler, true);
  }

  private reconcileInternal(
    scope: ReconcileScope,
    reason: ReconcileReason,
    handler: ReconcileHandler,
    logOutcome: boolean,
  ): Promise<ReconcileOutcome> {
    const existing = this.inflight.get(scope);
    if (existing && existing.connGen === this.connGen && existing.epoch === this.epoch) {
      existing.queuedReason = reason;
      existing.queuedHandler = handler;
      return existing.promise;
    }
    const token = ++this.token;
    this.scopes.set(scope, { status: 'running', reason, attempts: 0, token });
    const start = this.now();
    const inflight: Inflight = {
      connGen: this.connGen,
      epoch: this.epoch,
      token,
      promise: Promise.resolve(null as unknown as ReconcileOutcome),
      queuedReason: null,
      queuedHandler: null,
    };
    const promise = this.runLoop(scope, reason, handler, inflight, token, start, logOutcome);
    inflight.promise = promise;
    this.inflight.set(scope, inflight);
    return promise;
  }

  private async runLoop(
    scope: ReconcileScope,
    reason: ReconcileReason,
    handler: ReconcileHandler,
    inflight: Inflight,
    token: number,
    start: number,
    logOutcome: boolean,
  ): Promise<ReconcileOutcome> {
    const maxRetries = this.deps.maxRetries ?? RECONCILE_AUTO_RETRY_MAX;
    const retryDelay = this.deps.retryDelayMs ?? RECONCILE_RETRY_DELAY_MS;
    const epoch = inflight.epoch;
    const connGen = inflight.connGen;
    const isCurrent = (): boolean =>
      this.connGen === connGen && this.epoch === epoch && this.scopes.get(scope)?.token === token;
    let attempt = 0;
    try {
      for (;;) {
        attempt += 1;
        try {
          await handler({ connGen, epoch, scope, attempt, isCurrent });
          if (!isCurrent()) {
            return this.outcome(connGen, scope, reason, 'stale', attempt, undefined, start);
          }
          this.scopes.set(scope, { status: 'idle', reason, attempts: attempt, token });
          if (logOutcome) {
            this.deps.log?.('info', 'conn_reconcile', {
              connGen,
              epoch: epoch ?? '',
              reason,
              scopes: scope,
              durationMs: Math.max(0, this.now() - start),
              outcome: 'ok',
            });
          }
          return this.outcome(connGen, scope, reason, 'ok', attempt, undefined, start);
        } catch (error) {
          if (!isCurrent()) {
            return this.outcome(connGen, scope, reason, 'stale', attempt, undefined, start);
          }
          if (attempt <= maxRetries) {
            if (retryDelay > 0) await this.wait(retryDelay);
            if (!isCurrent()) {
              return this.outcome(connGen, scope, reason, 'stale', attempt, undefined, start);
            }
            continue;
          }
          const classify = this.deps.classify ?? defaultClassify;
          const classification = classify(error, this.status);
          this.scopes.set(scope, { status: 'error', reason, error: classification, attempts: attempt, token });
          if (logOutcome) {
            this.deps.log?.('warn', 'conn_reconcile', {
              connGen,
              epoch: epoch ?? '',
              reason,
              scopes: scope,
              durationMs: Math.max(0, this.now() - start),
              outcome: `failed:${classification}`,
            });
          }
          return this.outcome(connGen, scope, reason, 'failed', attempt, classification, start);
        }
      }
    } finally {
      const isOwn = this.inflight.get(scope) === inflight;
      if (isOwn) this.inflight.delete(scope);
      const queuedHandler = inflight.queuedHandler;
      const queuedReason = inflight.queuedReason;
      if (isOwn && queuedHandler && queuedReason && this.connGen === connGen && this.epoch === epoch) {
        // Await the queued run before this scope's promise settles so callers
        // syncing React state in `finally` see the final idle/error state.
        await this.reconcile(scope, queuedReason, queuedHandler);
      }
    }
  }

  private outcome(
    connGen: number,
    scope: ReconcileScope,
    reason: ReconcileReason,
    result: ReconcileResult,
    attempts: number,
    classification: FailureClassification | undefined,
    start: number,
  ): ReconcileOutcome {
    return {
      connGen,
      scope,
      reason,
      result,
      attempts,
      ...(classification ? { classification } : {}),
      durationMs: Math.max(0, this.now() - start),
    };
  }

  /** Run several scopes for one reason; logs one merged `conn_reconcile` line. */
  async reconcileScopes(
    reason: ReconcileReason,
    scopes: readonly ReconcileScope[],
    handlers: Partial<Record<ReconcileScope, ReconcileHandler>>,
  ): Promise<ReconcileOutcome[]> {
    const unique = [...new Set(scopes)].filter((scope) => handlers[scope]);
    if (unique.length === 0) return [];
    const start = this.now();
    const connGen = this.connGen;
    const epoch = this.epoch;
    const outcomes = await Promise.all(
      unique.map((scope) => this.reconcileInternal(scope, reason, handlers[scope]!, false)),
    );
    const failed = outcomes.filter((entry) => entry.result === 'failed');
    const stale = outcomes.every((entry) => entry.result === 'stale');
    const key = `${connGen}:${epoch ?? ''}:${reason}:${unique.join(',')}:${failed.length > 0 ? `fail:${failed.map((entry) => entry.classification).join(',')}` : stale ? 'stale' : 'ok'}`;
    if (key !== this.lastReconcileLogKey) {
      this.lastReconcileLogKey = key;
      this.deps.log?.(failed.length > 0 ? 'warn' : 'info', 'conn_reconcile', {
        connGen,
        epoch: epoch ?? '',
        reason,
        scopes: unique.join(','),
        durationMs: Math.max(0, this.now() - start),
        outcome: stale
          ? 'stale'
          : failed.length > 0
            ? `failed:${failed.map((entry) => entry.classification ?? 'data').join(',')}`
            : 'ok',
      });
    }
    return outcomes;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private wait(ms: number): Promise<void> {
    if (this.deps.wait) return this.deps.wait(ms);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
