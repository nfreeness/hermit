import type { AccountPreferences, Preferences, SessionSummary } from '@hermit/protocol';
import { applySessionPatch, mergeSessionPatch, stripPendingPatchKeys } from './sessionListSync';

export type SessionMutationKind = 'pin' | 'move' | 'unread' | 'archive' | 'rename' | 'model' | 'effort' | 'waiting-ack';

/** Normalized response of every optimistic session write. */
export interface SessionMutationResponse {
  session?: SessionSummary;
  /** Rename answers with the stored title instead of a full summary. */
  title?: string;
  /** Commands such as pin/move also return the account preferences snapshot. */
  preferences?: Preferences;
}

/** Values read at the moment the request is actually sent. */
export interface MutationRequestContext {
  /** Last server-authoritative row (no local optimistic patch). */
  getAuthoritative: () => SessionSummary | undefined;
  /** Current effective row on screen (local overlays applied). */
  getRow: () => SessionSummary | undefined;
}

export interface QueuedSessionIntent {
  id: number;
  kind: SessionMutationKind;
  /** Displayed target values; a key present with `undefined` deletes the field. */
  patch: Partial<SessionSummary>;
  /** Captured rollback values for the keys in `patch`. */
  restore: Partial<SessionSummary>;
  request: (context: MutationRequestContext) => Promise<SessionMutationResponse>;
  /** Waiting intents with the same key are replaced by a newer intent. */
  replaceKey?: string;
  /** Enqueue is skipped while an intent with the same key is pending. */
  dedupeKey?: string;
  /**
   * The request returns preferences in the same response; a preference-write
   * ticket is opened when the request is sent (optimistic when an updater is
   * supplied) and settled with the response or refetched on failure.
   */
  preferences?: {
    refreshOnFailure?: boolean;
    optimistic?: (current: AccountPreferences | null) => AccountPreferences | null;
  };
  onSuccess?: (res: SessionMutationResponse) => void;
  onFailure?: (error: unknown, superseded: boolean) => void;
  /** A result that proves the local patch should not override the row. */
  guardAgainstResult?: (session: SessionSummary) => boolean;
  /** Suppress the failure toast (best-effort background acknowledgements). */
  silentFailure?: boolean;
  forgotten?: boolean;
}

export interface EnqueueSessionMutation {
  sessionId: string;
  kind: SessionMutationKind;
  patch: Partial<SessionSummary>;
  request: (context: MutationRequestContext) => Promise<SessionMutationResponse>;
  replaceKey?: string;
  dedupeKey?: string;
  preferences?: {
    refreshOnFailure?: boolean;
    optimistic?: (current: AccountPreferences | null) => AccountPreferences | null;
  };
  onSuccess?: (res: SessionMutationResponse) => void;
  onFailure?: (error: unknown, superseded: boolean) => void;
  guardAgainstResult?: (session: SessionSummary) => boolean;
  silentFailure?: boolean;
}

export interface SessionMutationResult {
  ok: boolean;
  superseded: boolean;
}

/**
 * Local store operations the queue needs. Implemented by `useSessionsData`
 * over `SessionListStore`; tests inject a small fake.
 */
export interface OptimisticSessionHost {
  getRow(id: string): SessionSummary | undefined;
  getServerRow(id: string): SessionSummary | undefined;
  /** Write a sticky overlay patch over `base` and show the result. */
  showSticky(id: string, base: SessionSummary | undefined, patch: Partial<SessionSummary>): void;
  /** Record a complete row returned by the server as the authoritative row. */
  setServerRow(id: string, row: SessionSummary): void;
  /** Confirm a complete row: update serverRows and write it non-sticky. */
  confirmRow(id: string, row: SessionSummary): void;
  /** Confirm a server field patch (rename title): patch serverRows and write non-sticky. */
  confirmServerPatch(id: string, patch: Partial<SessionSummary>): void;
  /** Confirm a command patch with no server row payload (move): write non-sticky only. */
  confirmLocalPatch(id: string, patch: Partial<SessionSummary>): void;
  /** Write the captured restore values back non-sticky. */
  rollback(id: string, restore: Partial<SessionSummary>): void;
  /** The server reported the session missing (404): drop local state. */
  onSessionMissing(id: string): void;
  /** A sticky intent cleared; refetch immediately when a server row was blocked. */
  onStickyCleared(id: string): boolean;
  /** Schedule the normal batched authoritative refresh for one id. */
  requestRefresh(id: string): void;
  /** Surface a non-superseded failure (toast). */
  onError(error: unknown, sessionId: string, kind: SessionMutationKind): void;
  isNotFound(error: unknown): boolean;
  /** Preference-write ticket hooks for pin/move responses. */
  beginPreferenceWrite(opts?: {
    optimistic?: (current: AccountPreferences | null) => AccountPreferences | null;
  }): number;
  settlePreferenceWrite(ticket: number, preferences: Preferences): void;
  endPreferenceWrite(ticket: number): void;
  refreshPreferencesOnFailure(ticket: number): void;
}

interface InternalIntent extends QueuedSessionIntent {
  resolve: (result: SessionMutationResult) => void;
}

interface SessionQueue {
  active: InternalIntent | null;
  waiting: InternalIntent[];
  /** Best known row before the pending patches (captured before the first patch). */
  baseRow?: SessionSummary;
}

function aggregatePatches(intents: readonly QueuedSessionIntent[]): Partial<SessionSummary> {
  let patch: Partial<SessionSummary> = {};
  for (const intent of intents) patch = mergeSessionPatch(patch, intent.patch);
  return patch;
}

function captureRestore(patch: Partial<SessionSummary>, base: SessionSummary | undefined): Partial<SessionSummary> {
  const restore: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) {
    const value = base ? (base as unknown as Record<string, unknown>)[key] : undefined;
    restore[key] = value;
  }
  return restore as Partial<SessionSummary>;
}

function sameReplaceKey(intent: QueuedSessionIntent, key: string | undefined, kind: SessionMutationKind): boolean {
  const intentKey = intent.replaceKey ?? intent.kind;
  const wanted = key ?? kind;
  // Automatic unread clears opt out of coalescing by giving a unique key or
  // `replaceKey: null` through an empty string convention below.
  return intentKey === wanted;
}

/**
 * Per-window optimistic queue: one FIFO request chain per session, sticky
 * overlay patches while requests are pending, rollback on failure, and
 * same-kind coalescing for queued intents.
 */
export class OptimisticSessionQueue {
  private readonly host: OptimisticSessionHost;
  private readonly queues = new Map<string, SessionQueue>();
  private readonly listeners = new Set<() => void>();
  private nextId = 1;
  private pendingSnapshot: ReadonlyMap<string, ReadonlySet<SessionMutationKind>> = new Map();

  constructor(host: OptimisticSessionHost) {
    this.host = host;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getPendingSnapshot = (): ReadonlyMap<string, ReadonlySet<SessionMutationKind>> => this.pendingSnapshot;

  hasPending(sessionId: string, kind?: SessionMutationKind): boolean {
    const state = this.queues.get(sessionId);
    if (!state) return false;
    if (!kind) return state.active !== null || state.waiting.length > 0;
    if (state.active?.kind === kind) return true;
    return state.waiting.some((intent) => intent.kind === kind);
  }

  /** Resolve the base row that rollback values and sticky display build on. */
  private resolveBase(sessionId: string, state: SessionQueue | undefined): SessionSummary | undefined {
    const pending = state !== undefined && (state.active !== null || state.waiting.length > 0);
    if (!pending) {
      // No optimistic patch is on screen: the visible row already is the
      // confirmed state and a rollback must restore exactly what the user saw.
      return this.host.getRow(sessionId) ?? this.host.getServerRow(sessionId);
    }
    // While pending, prefer the confirmed baseline captured before the sticky
    // patches: a no-row success (move) updates that baseline without writing a
    // server row, and rollback must not resurrect an older server value.
    return state.baseRow ?? this.host.getServerRow(sessionId) ?? this.host.getRow(sessionId);
  }

  enqueue(input: EnqueueSessionMutation): Promise<SessionMutationResult> {
    const { sessionId, kind } = input;
    const replaceKey = input.replaceKey ?? kind;
    let state = this.queues.get(sessionId);
    if (!state) {
      state = { active: null, waiting: [], baseRow: this.resolveBase(sessionId, undefined) };
      this.queues.set(sessionId, state);
    }
    if (input.dedupeKey !== undefined) {
      const dup =
        state.active?.dedupeKey === input.dedupeKey ||
        state.waiting.some((intent) => intent.dedupeKey === input.dedupeKey);
      if (dup) return Promise.resolve({ ok: true, superseded: true });
    }
    const base = this.resolveBase(sessionId, state);
    if (base && !state.active && state.waiting.length === 0) state.baseRow = base;

    let resolve!: (result: SessionMutationResult) => void;
    const promise = new Promise<SessionMutationResult>((done) => {
      resolve = done;
    });
    const intent: InternalIntent = {
      id: this.nextId++,
      kind,
      patch: input.patch,
      restore: captureRestore(input.patch, base),
      request: input.request,
      replaceKey,
      ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
      ...(input.preferences ? { preferences: input.preferences } : {}),
      ...(input.onSuccess ? { onSuccess: input.onSuccess } : {}),
      ...(input.onFailure ? { onFailure: input.onFailure } : {}),
      ...(input.guardAgainstResult ? { guardAgainstResult: input.guardAgainstResult } : {}),
      ...(input.silentFailure ? { silentFailure: true } : {}),
      resolve,
    };

    // Same replace key already waiting: keep only the newest intent.
    if (replaceKey) {
      for (let index = state.waiting.length - 1; index >= 0; index -= 1) {
        const waiting = state.waiting[index];
        if (!waiting) continue;
        if (sameReplaceKey(waiting, replaceKey, kind)) {
          state.waiting.splice(index, 1);
          waiting.forgotten = true;
          waiting.resolve({ ok: true, superseded: true });
        }
      }
    }
    state.waiting.push(intent);
    const allPending = [...(state.active ? [state.active] : []), ...state.waiting];
    this.host.showSticky(sessionId, base, aggregatePatches(allPending));
    this.updatePending();
    this.startNext(sessionId);
    return promise;
  }

  /** Drop every pending intent for a session that no longer exists locally. */
  forget(sessionId: string): void {
    const state = this.queues.get(sessionId);
    if (!state) return;
    this.queues.delete(sessionId);
    if (state.active) {
      state.active.forgotten = true;
      state.active.resolve({ ok: false, superseded: true });
    }
    for (const intent of state.waiting) {
      intent.forgotten = true;
      intent.resolve({ ok: false, superseded: true });
    }
    state.waiting = [];
    this.updatePending();
  }

  private startNext(sessionId: string): void {
    const state = this.queues.get(sessionId);
    if (!state || state.active) return;
    const next = state.waiting.shift();
    if (!next) {
      this.queues.delete(sessionId);
      this.updatePending();
      return;
    }
    state.active = next;
    // Recompute the display and the rollback values from the latest
    // authoritative row before replaying the promoted patch.
    const base = this.resolveBase(sessionId, state);
    if (base) state.baseRow = base;
    next.restore = captureRestore(next.patch, base);
    this.host.showSticky(sessionId, base, aggregatePatches([next, ...state.waiting]));
    this.updatePending();
    void this.runActive(sessionId, state, next);
  }

  private async runActive(sessionId: string, state: SessionQueue, intent: InternalIntent): Promise<void> {
    const host = this.host;
    const ticket = intent.preferences
      ? host.beginPreferenceWrite(
          intent.preferences.optimistic ? { optimistic: intent.preferences.optimistic } : undefined,
        )
      : null;
    let response: SessionMutationResponse;
    try {
      response = await intent.request({
        getAuthoritative: () => host.getServerRow(sessionId),
        getRow: () => host.getRow(sessionId),
      });
    } catch (error) {
      try {
        if (intent.preferences?.refreshOnFailure && ticket !== null) host.refreshPreferencesOnFailure(ticket);
      } finally {
        if (ticket !== null) host.endPreferenceWrite(ticket);
      }
      this.handleFailure(sessionId, state, intent, error);
      return;
    }
    try {
      if (ticket !== null && response.preferences) host.settlePreferenceWrite(ticket, response.preferences);
    } finally {
      if (ticket !== null) host.endPreferenceWrite(ticket);
    }
    if (intent.forgotten) {
      intent.resolve({ ok: false, superseded: true });
      return;
    }
    this.handleSuccess(sessionId, state, intent, response);
  }

  private handleSuccess(
    sessionId: string,
    state: SessionQueue,
    intent: InternalIntent,
    response: SessionMutationResponse,
  ): void {
    const host = this.host;
    state.active = null;
    const waiting = state.waiting;
    const guarded = response.session !== undefined && (intent.guardAgainstResult?.(response.session) ?? false);
    const session = guarded ? undefined : response.session;
    const title = response.title;

    const effectiveBefore = host.getRow(sessionId);
    const pendingPatches = [intent.patch, ...waiting.map((item) => item.patch)];
    const stripped = effectiveBefore ? stripPendingPatchKeys(effectiveBefore, pendingPatches) : undefined;

    let confirmedBase: SessionSummary | undefined;
    if (session) {
      host.setServerRow(sessionId, session);
      confirmedBase = session;
    } else if (title !== undefined) {
      const serverRow = host.getServerRow(sessionId);
      if (serverRow) {
        confirmedBase = applySessionPatch(serverRow, { title });
        host.setServerRow(sessionId, confirmedBase);
      } else if (state.baseRow) {
        confirmedBase = applySessionPatch(state.baseRow, { title });
      } else if (stripped) {
        confirmedBase = applySessionPatch(stripped, { title });
      }
    } else if (state.baseRow) {
      confirmedBase = applySessionPatch(state.baseRow, intent.patch);
    } else if (stripped) {
      confirmedBase = applySessionPatch(stripped, intent.patch);
    }
    if (confirmedBase) state.baseRow = confirmedBase;

    if (waiting.length > 0) {
      host.showSticky(sessionId, confirmedBase, aggregatePatches(waiting));
      intent.onSuccess?.(response);
      intent.resolve({ ok: true, superseded: false });
      this.updatePending();
      this.startNext(sessionId);
      return;
    }
    if (session) host.confirmRow(sessionId, session);
    else if (title !== undefined) host.confirmServerPatch(sessionId, { title });
    else host.confirmLocalPatch(sessionId, intent.patch);
    host.onStickyCleared(sessionId);
    intent.onSuccess?.(response);
    intent.resolve({ ok: true, superseded: false });
    this.queues.delete(sessionId);
    this.updatePending();
  }

  private handleFailure(sessionId: string, state: SessionQueue, intent: InternalIntent, error: unknown): void {
    const host = this.host;
    if (intent.forgotten) {
      intent.resolve({ ok: false, superseded: true });
      return;
    }
    state.active = null;
    const waiting = state.waiting;
    const superseded = waiting.some((item) => item.kind === intent.kind);
    if (host.isNotFound(error)) {
      for (const item of waiting) {
        item.forgotten = true;
        item.resolve({ ok: false, superseded: true });
      }
      state.waiting = [];
      this.queues.delete(sessionId);
      host.onSessionMissing(sessionId);
      intent.resolve({ ok: false, superseded: true });
      this.updatePending();
      return;
    }
    intent.onFailure?.(error, superseded);
    if (waiting.length > 0) {
      const base = this.resolveBase(sessionId, state);
      if (base) state.baseRow = base;
      host.showSticky(sessionId, base, aggregatePatches(waiting));
      if (!superseded && !intent.silentFailure) host.onError(error, sessionId, intent.kind);
      intent.resolve({ ok: false, superseded });
      this.updatePending();
      this.startNext(sessionId);
      return;
    }
    if (state.baseRow) state.baseRow = applySessionPatch(state.baseRow, intent.restore);
    host.rollback(sessionId, intent.restore);
    const refreshed = host.onStickyCleared(sessionId);
    if (!refreshed) host.requestRefresh(sessionId);
    if (!superseded && !intent.silentFailure) host.onError(error, sessionId, intent.kind);
    intent.resolve({ ok: false, superseded });
    this.queues.delete(sessionId);
    this.updatePending();
  }

  private updatePending(): void {
    if (this.queues.size === 0) {
      if (this.pendingSnapshot.size === 0) return;
      this.pendingSnapshot = new Map();
    } else {
      const next = new Map<string, ReadonlySet<SessionMutationKind>>();
      for (const [id, state] of this.queues) {
        const kinds = new Set<SessionMutationKind>();
        if (state.active) kinds.add(state.active.kind);
        for (const intent of state.waiting) kinds.add(intent.kind);
        if (kinds.size > 0) next.set(id, kinds);
      }
      this.pendingSnapshot = next;
    }
    for (const listener of [...this.listeners]) listener();
  }
}
