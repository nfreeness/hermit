/**
 * The cost summary's read state machine, shared by the desktop and the phone
 * page. It keeps user-driven query changes apart from background freshness:
 * a new query switches targets at once and cancels the old request, while
 * transcript revisions, returning to the page and pending-index polling
 * coalesce behind one in-flight request per query.
 *
 * The module does not touch React, timers or fetch directly: the binding
 * injects the clock, timers, visibility and request function, so the unit
 * suite drives every ordering rule with a fake clock and deferred answers.
 */

import type { CostCoverage, CostPeriodKind, CostSessionSort, CostSortOrder, CostSummary } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import type { CostZone } from './options';

export interface CostsQuery {
  period: CostPeriodKind;
  queryStart: string;
  queryEnd: string;
  projectPath: string;
  zone: CostZone;
  sessionSort: CostSessionSort;
  sessionOrder: CostSortOrder;
  source: string;
}

/** How many settled answers stay in memory; one page of 100 rows each at most. */
export const COSTS_SUMMARY_CACHE_LIMIT = 8;
/** Transcript revisions inside this window fold into one background check. */
export const TICK_DEBOUNCE_MS = 1_500;
/** Minimum gap between revision-triggered background checks for the same query. */
export const TICK_THROTTLE_MS = 5_000;
/** Cadence while the server reports an unfinished ledger or summary query. */
export const POLL_INTERVAL_MS = 1_500;

export function summaryCacheKey(query: CostsQuery): string {
  return [
    query.period,
    query.queryStart,
    query.queryEnd,
    query.projectPath,
    query.zone,
    query.sessionSort,
    query.sessionOrder,
    query.source,
  ].join('\u0000');
}

/**
 * A snapshot with no sessions, projects or models and every day bucket empty.
 * The server materializes one zero-filled point per day of the period, so a
 * cold skeleton for a single day still carries one day entry: emptiness cannot
 * be a day-count check. A settled answer can also be legitimately empty (a
 * period with no activity); its `summaryPending` flag is what tells the two
 * apart.
 */
export function isEmptySnapshot(summary: CostSummary): boolean {
  return (
    summary.totalSessions === 0 &&
    summary.totalCostUsd === 0 &&
    summary.totalMessages === 0 &&
    summary.projects.length === 0 &&
    summary.models.length === 0 &&
    summary.sessions.length === 0 &&
    summary.days.every((day) => day.messageCount === 0 && day.sessionCount === 0 && day.costUsd === 0)
  );
}

/**
 * Whether a response may be painted as the query's numbers. A cold skeleton
 * (`summaryPending` and empty) is not a result; showing it would paint a fake
 * `$0.00` page. An empty error fallback is likewise not a result. Older
 * servers omit the two flags, which read as false and keep the response
 * displayable.
 */
export function isDisplayableSummary(summary: CostSummary | null | undefined): boolean {
  if (!summary) return false;
  if (!isEmptySnapshot(summary)) return true;
  return !summary.coverage.summaryPending && !summary.coverage.summaryError;
}

/** Only a settled answer may be cached; pending snapshots and failures are not. */
export function isSettledSummary(summary: CostSummary): boolean {
  return !summary.coverage.summaryPending && !summary.coverage.summaryError;
}

/**
 * What the header slot says while the ledger is moving. The order is fixed so
 * the desktop status bar and the phone status line always agree:
 * pricing recalc → indexing observed files → pending summary query → indexing
 * without period files → incomplete files.
 */
export function coverageStatus(coverage: CostCoverage): { text: string; busy: boolean } | null {
  if (coverage.pricingStale) return { text: t`价格表已更新，正在重算费用…`, busy: true };
  if (coverage.indexing && coverage.pendingFiles > 0) {
    return { text: t`正在索引 ${coverage.pendingFiles} 个文件…`, busy: true };
  }
  if (coverage.summaryPending) return { text: t`正在更新费用摘要…`, busy: true };
  if (coverage.indexing) return { text: t`正在更新费用索引…`, busy: true };
  return coverage.filesComplete ? null : { text: t`部分文件尚未索引`, busy: false };
}

interface CacheEntry {
  day: string;
  summary: CostSummary;
}

/**
 * Module-level answers that survived a closed page. Entries carry the day
 * they were written: preset periods resolve their range when asked, so a
 * cached "today" must not survive midnight and pose as the new day's totals.
 */
export class SummaryCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly limit: number;

  constructor(limit: number = COSTS_SUMMARY_CACHE_LIMIT) {
    this.limit = limit;
  }

  read(key: string, today: string): CostSummary | null {
    const hit = this.entries.get(key);
    if (!hit) return null;
    if (hit.day !== today) {
      this.entries.delete(key);
      return null;
    }
    // Re-insert so the map's order stays least- to most-recently used.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.summary;
  }

  write(key: string, summary: CostSummary, today: string): void {
    this.entries.delete(key);
    this.entries.set(key, { day: today, summary });
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface CostsFetchOptions {
  force: boolean;
  signal: AbortSignal;
}

export interface CostsReadEnv {
  fetchSummary(query: CostsQuery, options: CostsFetchOptions): Promise<CostSummary>;
  now(): number;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  isVisible(): boolean;
  onVisibilityChange(listener: () => void): () => void;
  todayKey(): string;
  describeError(cause: unknown): string;
  summaryErrorText(): string;
  isSourceInvalid(cause: unknown): boolean;
  retryAfterMs(cause: unknown): number;
  onSourceInvalid(): void;
}

export interface CostsReadState {
  key: string;
  /** Only a displayable summary belonging to `key`; null shows the skeleton. */
  summary: CostSummary | null;
  /** Latest coverage for the current query, even while the body is a skeleton. */
  coverage: CostCoverage | null;
  /** No displayable summary yet and a request is expected or in flight. */
  loading: boolean;
  /** Any current-key request is in flight. */
  refreshing: boolean;
  /** Request failed with nothing to display; the error block offers retry. */
  error: string | null;
  /** Data is shown, but the last update failed; show the non-blocking notice. */
  stale: boolean;
  /** Retry-After from the last failure, counted down by one shot timer. */
  retryAfterMs: number;
}

interface CurrentRequest {
  token: number;
  controller: AbortController;
  resolve: () => void;
}

export class CostsReader {
  private readonly env: CostsReadEnv;
  private readonly cache: SummaryCache;
  private readonly listeners = new Set<() => void>();
  private readonly removeVisibility: () => void;

  private state: CostsReadState;
  private query: CostsQuery;
  private key: string;
  private active = false;
  private visible: boolean;
  private disposed = false;

  /** Bumped on every query change; responses from older generations are dropped. */
  private generation = 0;
  /** Bumped on every request; only the current token may settle state. */
  private requestSeq = 0;
  private current: CurrentRequest | null = null;

  private initialPending = true;
  private dirty = false;
  private pollTrailing = false;
  private pollSuppressed = false;
  private failureNotice = false;
  private lastTickAt: number | null = null;
  private debounceTimer: unknown = null;
  private throttleTimer: unknown = null;
  private pollTimer: unknown = null;
  private retryAfterTimer: unknown = null;

  constructor(options: { key: string; query: CostsQuery; env: CostsReadEnv; cache?: SummaryCache }) {
    this.env = options.env;
    this.cache = options.cache ?? new SummaryCache();
    this.key = options.key;
    this.query = options.query;
    this.visible = this.env.isVisible();
    const cached = this.cache.read(this.key, this.env.todayKey());
    this.state = {
      key: this.key,
      summary: cached,
      coverage: cached?.coverage ?? null,
      loading: cached === null,
      refreshing: false,
      error: null,
      stale: cached ? Boolean(cached.coverage.summaryError) : false,
      retryAfterMs: 0,
    };
    this.removeVisibility = this.env.onVisibilityChange(() => this.handleVisibility());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getState = (): CostsReadState => this.state;

  setQuery(key: string, query: CostsQuery): void {
    if (this.disposed || key === this.key) return;
    this.abortCurrent();
    this.generation += 1;
    this.clearBackgroundTimers();
    this.clearRetryAfterTimer();
    this.dirty = false;
    this.pollTrailing = false;
    this.pollSuppressed = false;
    this.failureNotice = false;
    this.lastTickAt = null;
    this.key = key;
    this.query = query;
    const cached = this.cache.read(key, this.env.todayKey());
    this.state = {
      key,
      summary: cached,
      coverage: cached?.coverage ?? null,
      loading: cached === null,
      refreshing: false,
      error: null,
      stale: cached ? Boolean(cached.coverage.summaryError) : false,
      retryAfterMs: 0,
    };
    this.initialPending = true;
    this.publish();
    if (this.active && this.visible) {
      this.initialPending = false;
      void this.startRequest(false);
    }
  }

  setActive(active: boolean): void {
    if (this.disposed || this.active === active) return;
    this.active = active;
    if (!active) {
      if (this.debounceTimer !== null || this.throttleTimer !== null) this.dirty = true;
      this.clearBackgroundTimers();
      return;
    }
    this.resume();
  }

  /** Transcript revision: a background check, never caused by the user changing query. */
  notifyRevision(): void {
    this.scheduleTick(false);
  }

  /** Manual refresh / retry: immediate, aborting an in-flight background check. */
  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.clearBackgroundTimers();
    this.clearRetryAfterTimer();
    this.dirty = false;
    this.pollTrailing = false;
    this.pollSuppressed = false;
    if (this.state.retryAfterMs !== 0) this.update({ retryAfterMs: 0 });
    if (!this.active || !this.visible) {
      if (this.state.summary === null) this.initialPending = true;
      else this.dirty = true;
      return Promise.resolve();
    }
    this.abortCurrent();
    return this.startRequest(true);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortCurrent();
    this.clearBackgroundTimers();
    this.clearRetryAfterTimer();
    this.removeVisibility();
    this.listeners.clear();
  }

  private publish(): void {
    const summary = this.state.summary;
    this.state = {
      ...this.state,
      stale: summary !== null && (this.failureNotice || Boolean(summary.coverage.summaryError)),
    };
    for (const listener of [...this.listeners]) listener();
  }

  private update(patch: Partial<CostsReadState>): void {
    this.state = { ...this.state, ...patch };
    this.publish();
  }

  private isCurrent(token: number, generation: number): boolean {
    return !this.disposed && generation === this.generation && this.current !== null && this.current.token === token;
  }

  private abortCurrent(): void {
    const current = this.current;
    if (!current) return;
    this.current = null;
    current.controller.abort();
    current.resolve();
  }

  private startRequest(force: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const token = ++this.requestSeq;
    const generation = this.generation;
    const key = this.key;
    const query = this.query;
    const controller = new AbortController();
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.current = { token, controller, resolve: settle };
    const hasSummary = this.state.summary !== null;
    this.update({
      refreshing: true,
      loading: hasSummary ? this.state.loading : true,
      error: hasSummary ? this.state.error : null,
    });
    void this.env.fetchSummary(query, { force, signal: controller.signal }).then(
      (summary) => {
        if (!this.isCurrent(token, generation)) return;
        this.current = null;
        this.applyResponse(summary, key);
        settle();
      },
      (cause: unknown) => {
        if (!this.isCurrent(token, generation)) return;
        this.current = null;
        this.applyError(cause);
        settle();
      },
    );
    return promise;
  }

  private applyResponse(summary: CostSummary, key: string): void {
    this.clearRetryAfterTimer();
    this.clearPollTimer();
    const patch: Partial<CostsReadState> = { refreshing: false, retryAfterMs: 0 };
    if (!isDisplayableSummary(summary)) {
      patch.coverage = summary.coverage;
      this.failureNotice = false;
      if (summary.coverage.summaryError) {
        // An error fallback is not a result; keep already shown numbers if any.
        const previous = this.state.summary;
        patch.summary = previous ? { ...previous, coverage: summary.coverage } : null;
        patch.error = previous ? null : this.env.summaryErrorText();
        patch.loading = false;
        this.pollSuppressed = true;
      } else {
        // Cold skeleton: keep painting the skeleton while the query runs.
        patch.error = null;
        patch.loading = this.state.summary === null ? true : this.state.loading;
        this.pollSuppressed = false;
      }
    } else {
      const previous = this.state.summary;
      // A pending old snapshot from a restarted or older server must not cover
      // newer numbers already displayed from the client cache.
      const keepNewer =
        Boolean(summary.coverage.summaryPending) && previous !== null && previous.generatedAt > summary.generatedAt;
      patch.summary = keepNewer ? { ...previous!, coverage: summary.coverage } : summary;
      patch.coverage = summary.coverage;
      patch.error = null;
      patch.loading = false;
      this.failureNotice = false;
      this.pollSuppressed = Boolean(summary.coverage.summaryError);
      if (isSettledSummary(summary)) {
        this.cache.write(key, summary, this.env.todayKey());
      }
    }
    this.update(patch);
    this.afterSettle();
  }

  private applyError(cause: unknown): void {
    if (this.env.isSourceInvalid(cause)) {
      this.failureNotice = false;
      this.pollSuppressed = false;
      this.pollTrailing = false;
      this.dirty = false;
      this.clearBackgroundTimers();
      this.update({
        refreshing: false,
        error: null,
        loading: this.state.summary === null ? true : this.state.loading,
      });
      this.env.onSourceInvalid();
      return;
    }
    const retryAfterMs = this.env.retryAfterMs(cause);
    const hasSummary = this.state.summary !== null;
    this.failureNotice = hasSummary;
    this.pollSuppressed = true;
    this.pollTrailing = false;
    this.dirty = false;
    this.clearBackgroundTimers();
    if (retryAfterMs > 0) this.scheduleRetryAfter(retryAfterMs);
    else this.clearRetryAfterTimer();
    this.update({
      refreshing: false,
      loading: false,
      error: hasSummary ? null : this.env.describeError(cause),
      retryAfterMs: retryAfterMs > 0 ? retryAfterMs : 0,
    });
  }

  private afterSettle(): void {
    if (this.disposed) return;
    if (this.dirty) {
      if (this.active && this.visible) this.fireDebouncedTick();
    } else if (this.pollTrailing) {
      this.pollTrailing = false;
      if (this.active && this.visible && !this.pollSuppressed && this.shouldPoll()) {
        void this.startRequest(false);
        return;
      }
    }
    this.armPoll();
  }

  private shouldPoll(): boolean {
    const coverage = this.state.coverage;
    if (!coverage) return false;
    return Boolean(coverage.summaryPending || coverage.indexing || coverage.pricingStale);
  }

  private armPoll(): void {
    this.clearPollTimer();
    if (this.disposed || !this.active || !this.visible || this.pollSuppressed) return;
    if (!this.shouldPoll()) return;
    this.pollTimer = this.env.setTimer(() => {
      this.pollTimer = null;
      this.firePoll();
    }, POLL_INTERVAL_MS);
  }

  private firePoll(): void {
    if (this.disposed || !this.active || !this.visible) return;
    if (this.current) {
      // Single-flight: remember the poll and run it once the answer lands.
      this.pollTrailing = true;
      return;
    }
    if (this.pollSuppressed || !this.shouldPoll()) return;
    void this.startRequest(false);
  }

  private scheduleTick(immediate: boolean): void {
    if (this.disposed) return;
    // A revision during server-requested backoff waits for a later trigger
    // instead of bypassing Retry-After.
    if (this.state.retryAfterMs > 0) {
      this.dirty = true;
      return;
    }
    if (!this.active || !this.visible) {
      this.dirty = true;
      this.clearBackgroundTimers();
      return;
    }
    this.clearTickTimers();
    if (immediate) {
      this.fireDebouncedTick();
      return;
    }
    this.debounceTimer = this.env.setTimer(() => {
      this.debounceTimer = null;
      this.fireDebouncedTick();
    }, TICK_DEBOUNCE_MS);
  }

  private fireDebouncedTick(): void {
    if (this.disposed) return;
    if (this.state.retryAfterMs > 0) {
      this.dirty = true;
      return;
    }
    if (!this.active || !this.visible) {
      this.dirty = true;
      this.clearTickTimers();
      return;
    }
    if (this.current) {
      // The answer in flight will apply; check once more after it settles.
      this.dirty = true;
      return;
    }
    const now = this.env.now();
    if (this.lastTickAt !== null) {
      const wait = TICK_THROTTLE_MS - (now - this.lastTickAt);
      if (wait > 0) {
        this.dirty = true;
        if (this.throttleTimer !== null) return;
        this.throttleTimer = this.env.setTimer(() => {
          this.throttleTimer = null;
          this.fireDebouncedTick();
        }, wait);
        return;
      }
    }
    this.dirty = false;
    this.pollTrailing = false;
    this.lastTickAt = now;
    void this.startRequest(false);
  }

  private handleVisibility(): void {
    if (this.disposed) return;
    const visible = this.env.isVisible();
    if (visible === this.visible) return;
    this.visible = visible;
    if (!visible) {
      if (this.debounceTimer !== null || this.throttleTimer !== null) this.dirty = true;
      this.clearBackgroundTimers();
      return;
    }
    if (this.active) this.resume();
  }

  private resume(): void {
    if (this.disposed || !this.active || !this.visible) return;
    if (this.initialPending) {
      this.initialPending = false;
      void this.startRequest(false);
      return;
    }
    if (this.dirty) {
      this.clearTickTimers();
      this.fireDebouncedTick();
      return;
    }
    if (!this.pollSuppressed && this.shouldPoll()) {
      if (this.current) {
        this.armPoll();
        return;
      }
      this.clearPollTimer();
      this.firePoll();
    }
  }

  private clearTickTimers(): void {
    if (this.debounceTimer !== null) {
      this.env.clearTimer(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.throttleTimer !== null) {
      this.env.clearTimer(this.throttleTimer);
      this.throttleTimer = null;
    }
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      this.env.clearTimer(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearBackgroundTimers(): void {
    this.clearTickTimers();
    this.clearPollTimer();
  }

  private scheduleRetryAfter(ms: number): void {
    this.clearRetryAfterTimer();
    this.retryAfterTimer = this.env.setTimer(() => {
      this.retryAfterTimer = null;
      if (this.disposed) return;
      this.update({ retryAfterMs: 0 });
    }, ms);
  }

  private clearRetryAfterTimer(): void {
    if (this.retryAfterTimer !== null) {
      this.env.clearTimer(this.retryAfterTimer);
      this.retryAfterTimer = null;
    }
  }
}
