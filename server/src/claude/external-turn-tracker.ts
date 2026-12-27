import type { ReadModelProfile, ServerMsg } from '@hermit/protocol';
import type { SessionPulse } from './parser.js';
import { externalSource, type ExternalSession } from './session-registry.js';
import { classifyWaiting, externalWaitingEpisode } from './waiting.js';

// Kept on this module because the turn tracker is the public surface tests and
// notification policy already import.
export { classifyWaiting };

/**
 * Turns written by an interactive Claude Code process (terminal or Claude
 * Desktop) are invisible to Hermit's run manager: it has no event stream for
 * them, only the registry row and the transcript. This tracker turns those two
 * facts into the same completion/waiting semantics Hermit's own runs have.
 *
 * It is deliberately a state machine, not a calculation: a turn is only
 * reported once the registry says the writer is no longer busy, and a
 * completion that still owns background work is held until the CLI settles.
 * Every notification carries a stable key so a re-evaluation cannot repeat it.
 */

const WAIT_NOTIFY_MS = 3_000;
/**
 * A fallback completion needs the transcript to be quiet this long. Without
 * it a stale `idle` registry snapshot (the registry row is written before the
 * first assistant row) could report a turn that is still generating.
 */
const ACTIVITY_SETTLE_MS = 1_500;
const PRUNE_AFTER_MS = 60 * 60_000;
const RETRY_MAX = 2;
/** Bounded per session; only recent turns can still be the transcript's end. */
const HANDLED_TURNS_MAX = 16;

type ExternalTurnEnd = NonNullable<SessionPulse['lastTurnEnd']>;

interface TrackedSession {
  seen: boolean;
  lastHandledTurnKey: string | null;
  pendingTurn: ExternalTurnEnd | null;
  /** A registry fallback already reported this turn; do not report its real end again. */
  fallbackCovered: boolean;
  /** Message count when that fallback ran; a later turn has a larger count. */
  fallbackCoveredCount: number | null;
  /** Message count after the last settled idle evaluation. */
  settledCount: number;
  wasBusy: boolean;
  /**
   * The registry itself was seen busy/held for the current turn. `wasBusy` is
   * not enough: `initialState` also sets it from recent transcript activity,
   * which is a guess, not an observation. Only this flag lets a tty-classified
   * writer use the no-`turn_duration` fallback below.
   */
  observedBusy: boolean;
  waitingEpisode: string | null;
  waitingNotified: string | null;
  waitTimer: NodeJS.Timeout | null;
  lastPulse: SessionPulse | null;
  lastSeenAt: number;
}

interface ExternalTurnTrackerDeps {
  externalSessions(): Map<string, ExternalSession>;
  /** Force a registry read; used by the 3s waiting confirmation. */
  externalSessionsFresh(): Map<string, ExternalSession> | Promise<Map<string, ExternalSession>>;
  isLocalRunning(sessionId: string): boolean;
  readPulse(sessionId: string): Promise<SessionPulse | null>;
  /**
   * The runtime's read declaration. `externalSessions` says whether a process
   * registry is the evidence for an outside writer; `resume` says whether the
   * session can be continued at all (a runtime with no resume has no external
   * turn to track).
   */
  readModelProfile?(sessionId: string): ReadModelProfile | null;
  hasVisibleViewer(sessionId: string): boolean;
  getSessionState(sessionId: string): {
    unreadAt?: string;
    archivedAt?: string;
    waitingAck?: string;
  };
  setUnread(sessionId: string, unread: boolean, info?: { turnId?: string }): Promise<unknown> | unknown;
  notifyReadModel(ids: string[]): void;
  broadcast(message: ServerMsg): void;
  now?: () => number;
  log?: (message: string, error?: unknown) => void;
}

function interactiveEntrypoint(entrypoint: string | undefined): boolean {
  const source = externalSource(entrypoint);
  return source === 'terminal' || source === 'desktop';
}

export class ExternalTurnTracker {
  private readonly states = new Map<string, TrackedSession>();
  /**
   * Turns Hermit itself ran, per session. Unlike the 2s watcher suppression
   * this is not a time window: a Codex rollout can append a metadata row hours
   * after `task_complete`, and the transcript still names that same end.
   * A set, not one key: a failed run may end without writing its own end row,
   * and replacing the previous key would let that older, already-handled end
   * surface again. The keys only suppress candidates; the state machine's own
   * `lastHandledTurnKey` stays authoritative for what it has reported.
   */
  private readonly handledTurns = new Map<string, Set<string>>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly retries = new Map<string, number>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly recheckTimers = new Map<string, NodeJS.Timeout>();
  private readonly startedAt: number;

  constructor(private readonly deps: ExternalTurnTrackerDeps) {
    this.startedAt = this.now();
  }

  /** Sessions whose transcript changed; the registry map is this flush's snapshot. */
  async onProjectFlush(
    ids: readonly string[],
    externals: Map<string, ExternalSession> | Promise<Map<string, ExternalSession>>,
  ): Promise<void> {
    const registry = await externals;
    const targets = new Set(ids);
    // A session that was busy and whose registry row vanished must get one
    // final evaluation even if its transcript never changes again.
    for (const [id, state] of this.states) {
      if (state.wasBusy) targets.add(id);
    }
    await Promise.all(
      [...targets].map((id) =>
        this.enqueue(id, () => this.evaluate(id, registry.get(id))).catch((error) => {
          this.log(`evaluate ${id} after transcript flush failed`, error);
        }),
      ),
    );
    this.prune(registry);
  }

  /** The registry changed: status, waitingFor or a vanished process. */
  async onRegistryChange(): Promise<void> {
    const externals = await this.deps.externalSessionsFresh();
    const targets = new Set<string>(externals.keys());
    for (const id of this.states.keys()) targets.add(id);
    await Promise.all(
      [...targets].map((id) =>
        this.enqueue(id, () => this.evaluate(id, externals.get(id))).catch((error) => {
          this.log(`evaluate ${id} after registry change failed`, error);
        }),
      ),
    );
    this.prune(externals);
  }

  /**
   * A turn Hermit ran itself reached its end. Its transcript row is not an
   * external completion, no matter when a later watcher flush observes it.
   * `turnId` is the live turn id: the rollout's client id on Codex, the
   * prompt uuid on Claude. Claude's end row uses its own uuid, so that key
   * never matches — which is fine, because the set is only consulted for
   * transcript end keys and never replaces the state's own dedupe key.
   */
  markHandled(sessionId: string, turnId: string | undefined): void {
    if (!turnId) return;
    const keys = this.handledTurns.get(sessionId) ?? new Set<string>();
    // Re-insert so the oldest key is the one evicted at the cap.
    keys.delete(turnId);
    keys.add(turnId);
    if (keys.size > HANDLED_TURNS_MAX) {
      const oldest = keys.values().next().value;
      if (oldest !== undefined) keys.delete(oldest);
    }
    this.handledTurns.set(sessionId, keys);
    // Never overwrite `lastHandledTurnKey`: Claude's prompt uuid and its
    // `turn_duration` uuid are different namespaces, and clobbering the
    // reported key would replay an earlier external turn.
    const state = this.states.get(sessionId);
    if (state?.pendingTurn?.key === turnId) state.pendingTurn = null;
  }

  private isHandled(id: string, key: string): boolean {
    return this.handledTurns.get(id)?.has(key) === true;
  }

  shutdown(): void {
    for (const state of this.states.values()) this.cancelWait(state);
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    for (const timer of this.recheckTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.recheckTimers.clear();
    this.retries.clear();
    this.states.clear();
    this.handledTurns.clear();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private log(message: string, error?: unknown): void {
    this.deps.log?.(message, error);
  }

  private enqueue(id: string, run: () => Promise<void>): Promise<void> {
    const previous = this.inflight.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    this.inflight.set(id, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.inflight.get(id) === next) this.inflight.delete(id);
      });
    return next;
  }

  private initialState(id: string, pulse: SessionPulse, busy: boolean): TrackedSession {
    const state: TrackedSession = {
      seen: true,
      lastHandledTurnKey: null,
      pendingTurn: null,
      fallbackCovered: false,
      fallbackCoveredCount: null,
      settledCount: pulse.messageCount,
      wasBusy: busy,
      observedBusy: busy,
      waitingEpisode: null,
      waitingNotified: null,
      waitTimer: null,
      lastPulse: pulse,
      lastSeenAt: this.now(),
    };
    const end = pulse.lastTurnEnd;
    // A turn Hermit ran itself is not external, even when the first watcher
    // flush to observe it lands after the time-based suppression.
    if (end && this.isHandled(id, end.key)) {
      state.lastHandledTurnKey = end.key;
      return state;
    }
    // A turn that ended before this tracker existed belongs to the previous
    // server life; keep the key so the first evaluation does not replay it.
    if (end && (!end.at || Date.parse(end.at) < this.startedAt)) {
      state.lastHandledTurnKey = end.key;
    } else if (end) {
      // The turn ended after the tracker started; the normal idle path below
      // reports it, and seeding a fake busy turn would double-count.
      return state;
    }
    // The first evaluation can land after a whole turn already finished. A
    // registry-only writer (Claude Desktop) has no turn_duration, so the pulse
    // timestamp is the only evidence the turn ran after the tracker started —
    // even when an older turn_duration from a previous turn is still present.
    const recent = pulse.lastActivityAt !== null && Date.parse(pulse.lastActivityAt) >= this.startedAt;
    if (!busy && recent && !pulse.interrupted) {
      // Pretend the turn was observed while busy: the idle branch below then
      // reports the same registry fallback a later evaluation would.
      state.wasBusy = true;
      state.settledCount = 0;
    }
    return state;
  }

  private async evaluate(id: string, external: ExternalSession | undefined): Promise<void> {
    // A local Hermit run owns the session; the registry row for the same
    // process (sdk-ts) must not drive a second state machine.
    if (this.deps.isLocalRunning(id)) {
      const state = this.states.get(id);
      if (state) {
        // Drop the external writer's busy/reminder state, but keep a pending
        // turn: `scheduleRegistryNotify()` releases queued messages before the
        // tracker evaluates, so a real external turn can end in the same
        // 1.2s window this run starts. Clearing it would swallow that
        // completion; Hermit's own `sdk-ts` turn is rejected by `shouldReport`.
        state.wasBusy = false;
        state.observedBusy = false;
        this.cancelWait(state);
      }
      return;
    }

    // A runtime that cannot resume a session has no external writer to track:
    // there is no continuation to report, only the transcript Hermit indexed.
    const profile = this.deps.readModelProfile?.(id) ?? null;
    if (profile?.resume === 'none') return;

    // A dead pid leaves its registry row behind (with `busy`/`held` false).
    // That is a vanished writer, not an idle one: treating it as present would
    // report a crash as a completed turn.
    const writer = external?.alive === true ? external : undefined;
    const present = writer !== undefined;
    if (writer && writer.source !== 'terminal' && writer.source !== 'desktop') {
      return;
    }

    const pulse = await this.deps.readPulse(id);
    if (!pulse) {
      this.scheduleRetry(id);
      return;
    }
    this.retries.delete(id);

    const now = this.now();
    let state = this.states.get(id);
    if (!state) {
      if (!present) {
        // A one-shot process (e.g. `claude -p`) can finish before the registry
        // row is ever seen. The transcript is the only evidence; a turn that
        // began under this tracker still refreshes the projection. A registry
        // runtime with no interactive entrypoint has no attention to raise, so
        // it refreshes without entering the tracking state machine.
        const end = pulse.lastTurnEnd;
        if (!end) return;
        if (!end.at || Date.parse(end.at) < this.startedAt) return;
        if (!this.hasContent(end)) return;
        const registryTracked = profile ? profile.externalSessions : true;
        if (registryTracked && !interactiveEntrypoint(end.entrypoint)) {
          this.deps.notifyReadModel([id]);
          return;
        }
      }
      state = this.initialState(id, pulse, present ? writer.busy || writer.held : false);
      this.states.set(id, state);
    }
    state.lastPulse = pulse;
    state.lastSeenAt = now;

    const busy = present && (writer.busy || writer.held);
    if (busy) {
      state.observedBusy = true;
      if (!state.wasBusy) {
        state.wasBusy = true;
        state.fallbackCovered = false;
        state.fallbackCoveredCount = null;
      }
      const end = pulse.lastTurnEnd;
      if (
        end &&
        end.key !== state.lastHandledTurnKey &&
        end.key !== state.pendingTurn?.key &&
        !this.isHandled(id, end.key)
      ) {
        // A turn_duration can be written while background work still runs.
        // Hold it until the registry leaves busy, so `open` is meaningful.
        state.pendingTurn = end;
      }
      this.handleWaiting(id, state, writer);
      return;
    }

    this.cancelWait(state);
    const fallbackKey = `registry:${id}:${pulse.messageCount}`;
    const lastEnd = pulse.lastTurnEnd;
    const candidate =
      state.pendingTurn ??
      (lastEnd && lastEnd.key !== state.lastHandledTurnKey && !this.isHandled(id, lastEnd.key) ? lastEnd : null);

    if (candidate) {
      // A registry fallback covers exactly the turn it reported. If the
      // transcript gained messages since then, this candidate belongs to a
      // later turn and must still notify.
      const covered = state.fallbackCovered && state.fallbackCoveredCount === pulse.messageCount;
      state.fallbackCovered = false;
      state.fallbackCoveredCount = null;
      if (covered) {
        // Record the real end key so later evaluations cannot notify twice.
        state.lastHandledTurnKey = candidate.key;
        state.pendingTurn = null;
      } else {
        const report = this.shouldReport(candidate, present, id);
        if (report) {
          try {
            await this.markDone(id, candidate, pulse.lastAssistantPreview);
          } catch (error) {
            // Keep the key unhandled: the next evaluation retries the write.
            this.log(`mark done ${id} failed`, error);
            return;
          }
        } else if (this.hasContent(candidate) && (present || !candidate.open)) {
          // The turn ended in a runtime that cannot raise attention (a
          // non-interactive entrypoint) or while the user was already looking.
          // The projection still has to catch up now, not on the 60s reconcile.
          this.deps.notifyReadModel([id]);
        }
        state.lastHandledTurnKey = candidate.key;
        state.pendingTurn = null;
      }
    } else if (present) {
      // No turn_duration at all (older CLI, Claude Desktop, or the final row
      // is still being written). The live idle row plus quiet transcript is
      // the evidence a turn finished. A process that vanished without a
      // terminal row is indistinguishable from a crash, so it is never
      // reported here.
      const grew = pulse.messageCount > state.settledCount;
      // Starting the server mid-turn is not growth after the baseline: the
      // whole turn may already be in the transcript. The busy→idle transition
      // we observed is itself the evidence that the turn ended.
      const observedTurn = state.wasBusy;
      // `turnHadContent` is what separates a real turn from a command-only
      // write (a slash command runs without a busy turn of its own).
      // A tty-classified row can share its transcript with a Hermit run.
      // Without a `turn_duration`, the only evidence this was the external
      // writer's turn is that the registry was seen busy during it; growth
      // alone also happens when Hermit ran the turn.
      const observedByRegistry = !writer.interactiveByTty || state.observedBusy;
      if ((grew || observedTurn) && observedByRegistry && pulse.turnHadContent && !pulse.interrupted) {
        const activityAt = pulse.lastActivityAt ? Date.parse(pulse.lastActivityAt) : NaN;
        const age = Number.isFinite(activityAt) ? now - activityAt : Infinity;
        if (age < ACTIVITY_SETTLE_MS) {
          // Still writing, or a stale registry snapshot from before the turn
          // flipped to busy. Leave the baseline alone and look again later.
          this.scheduleRecheck(id, ACTIVITY_SETTLE_MS - age + 50);
          return;
        }
        if (fallbackKey !== state.lastHandledTurnKey && !this.deps.getSessionState(id).archivedAt) {
          // The snapshot that triggered this evaluation can be older than the
          // turn; only a fresh registry read may declare the prompt free.
          const live = (await this.deps.externalSessionsFresh()).get(id);
          if (!live?.alive || live.busy || live.held) return;
          if (this.deps.hasVisibleViewer(id)) {
            // The user is looking at the turn already; refresh the projection
            // without raising the attention toast.
            this.deps.notifyReadModel([id]);
          } else {
            try {
              await this.markDone(
                id,
                {
                  key: fallbackKey,
                  at: new Date(now).toISOString(),
                  pendingAgents: 0,
                  pendingWorkflows: 0,
                  open: false,
                  aborted: false,
                  hadContent: true,
                },
                pulse.lastAssistantPreview,
              );
            } catch (error) {
              this.log(`mark done ${id} failed`, error);
              return;
            }
          }
          state.lastHandledTurnKey = fallbackKey;
          state.fallbackCovered = true;
          state.fallbackCoveredCount = pulse.messageCount;
        }
      }
    }

    state.wasBusy = false;
    state.observedBusy = false;
    state.settledCount = pulse.messageCount;
  }

  private hasContent(end: ExternalTurnEnd): boolean {
    return !end.aborted && end.hadContent;
  }

  private shouldReport(candidate: ExternalTurnEnd, present: boolean, id: string): boolean {
    if (!this.hasContent(candidate)) return false;
    // A turn_duration names its writer. If an SDK process (Hermit itself, or
    // another SDK app) wrote it, this is not an interactive turn even when a
    // stale terminal state still tracks the same session.
    if (candidate.entrypoint && !interactiveEntrypoint(candidate.entrypoint)) {
      return false;
    }
    // The process left while its own transcript still listed background work:
    // it was killed or crashed, not finished.
    if (!present && candidate.open) return false;
    if (this.deps.hasVisibleViewer(id)) return false;
    if (this.deps.getSessionState(id).archivedAt) return false;
    return true;
  }

  private async markDone(id: string, candidate: ExternalTurnEnd, preview?: string): Promise<void> {
    // A turn end is a projection signal even when unread was already set: the
    // list must catch up now, not on the 60s reconcile. Attention is a
    // separate concern, so this runs before the unread write can fail.
    this.deps.notifyReadModel([id]);
    const state = this.deps.getSessionState(id);
    if (!state.unreadAt) {
      await this.deps.setUnread(id, true, candidate.turnId ? { turnId: candidate.turnId } : {});
    }
    this.deps.broadcast({
      type: 'session_attention',
      sessionId: id,
      kind: 'done',
      reason: 'external-turn-end',
      key: `done:${candidate.key}`,
      ...(candidate.durationMs !== undefined ? { durationMs: candidate.durationMs } : {}),
      ...(preview ? { preview } : {}),
    });
  }

  private handleWaiting(id: string, state: TrackedSession, external: ExternalSession): void {
    // Only a CLI blocked on the reader, not one that is generating.
    if (!external.held || external.busy) {
      this.cancelWait(state);
      return;
    }
    const episode = externalWaitingEpisode(external);
    if (state.waitingEpisode !== episode) {
      this.cancelWait(state);
      state.waitingEpisode = episode;
      state.waitingNotified = null;
    }
    if (state.waitTimer || state.waitingNotified === episode) return;
    const kind = classifyWaiting(external.waitingFor);
    // `dialog open` is a transient state the user may never need to act on;
    // an unrecognised reason must not produce a notification.
    if (kind !== 'input' && kind !== 'approval') return;
    state.waitTimer = setTimeout(() => {
      state.waitTimer = null;
      void this.confirmWaiting(id, state, episode, kind);
    }, WAIT_NOTIFY_MS);
    state.waitTimer.unref?.();
  }

  private async confirmWaiting(
    id: string,
    state: TrackedSession,
    episode: string,
    kind: 'input' | 'approval',
  ): Promise<void> {
    if (this.deps.isLocalRunning(id)) return;
    const external = (await this.deps.externalSessionsFresh()).get(id);
    if (
      !external ||
      (external.source !== 'terminal' && external.source !== 'desktop') ||
      !external.held ||
      external.busy
    ) {
      return;
    }
    if (externalWaitingEpisode(external) !== episode) return;
    if (classifyWaiting(external.waitingFor) !== kind) return;
    if (this.deps.hasVisibleViewer(id)) return;
    const sessionState = this.deps.getSessionState(id);
    if (sessionState.archivedAt) return;
    // A window has already shown this stay on the prompt. The acknowledgement
    // is what removes the reminder — a system notification is one.
    if (sessionState.waitingAck === episode) {
      state.waitingNotified = episode;
      return;
    }
    state.waitingNotified = episode;
    this.deps.broadcast({
      type: 'session_attention',
      sessionId: id,
      kind: 'needs-reply',
      reason: 'external-waiting',
      key: `waiting:${episode}`,
      waitKind: kind,
    });
  }

  private cancelWait(state: TrackedSession): void {
    if (state.waitTimer) {
      clearTimeout(state.waitTimer);
      state.waitTimer = null;
    }
  }

  /**
   * Look at this session again after the transcript has had time to settle.
   * The flush that saw the new messages may have run before the registry was
   * readable as idle (or before the writer flipped to busy).
   */
  private scheduleRecheck(id: string, delayMs: number): void {
    if (this.recheckTimers.has(id)) return;
    const timer = setTimeout(
      () => {
        this.recheckTimers.delete(id);
        void this.enqueue(id, async () => this.evaluate(id, (await this.deps.externalSessionsFresh()).get(id))).catch(
          (error) => this.log(`recheck ${id} failed`, error),
        );
      },
      Math.max(50, delayMs),
    );
    timer.unref?.();
    this.recheckTimers.set(id, timer);
  }

  private scheduleRetry(id: string): void {
    if (this.retryTimers.has(id)) return;
    const attempt = (this.retries.get(id) ?? 0) + 1;
    if (attempt > RETRY_MAX) {
      this.retries.delete(id);
      this.log(`pulse read for ${id} failed ${RETRY_MAX + 1} times; giving up`);
      return;
    }
    this.retries.set(id, attempt);
    const timer = setTimeout(() => {
      this.retryTimers.delete(id);
      void this.enqueue(id, () => this.evaluate(id, this.deps.externalSessions().get(id))).catch((error) =>
        this.log(`pulse retry ${id} failed`, error),
      );
    }, 500 * attempt);
    timer.unref?.();
    this.retryTimers.set(id, timer);
  }

  private prune(externals: Map<string, ExternalSession>): void {
    const now = this.now();
    for (const [id, state] of this.states) {
      if (now - state.lastSeenAt <= PRUNE_AFTER_MS) continue;
      // A dead row is not a live writer; its state can age out like any other.
      if (externals.get(id)?.alive === true) continue;
      this.cancelWait(state);
      this.states.delete(id);
    }
  }
}
