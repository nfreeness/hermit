/**
 * Deferred startup window policy.
 *
 * The first window is created while the local server is still starting:
 * - a visible window paints the cached skeleton and loads the real page once
 *   the server is ready, without popping back up if the user closed it;
 * - a hidden window (login item) loads nothing at all until the user first
 *   shows it (tray, activate, menu command, second instance);
 * - menu commands that land before the server is ready are queued and never
 *   trigger a load against a server that is not listening.
 */
export const DEFERRED_LOAD_MAX_RETRIES = 3;
export const DEFERRED_LOAD_RETRY_BASE_MS = 1_000;
export const DEFERRED_LOAD_RETRY_MAX_MS = 30_000;

export interface DeferredEntry {
  sessionId: string | null;
  fresh: boolean;
  focused: boolean;
  /** Created while the server was starting with a visible skeleton. */
  createdVisible: boolean;
  /** The user asked to see the window (tray, activate, menu, second-instance). */
  showRequested: boolean;
  /** The user closed or hid the window; server-ready must not pop it back. */
  hiddenByUser: boolean;
  loading: boolean;
  attempts: number;
}

export type ServerReadyAction = 'load-and-show' | 'load-only' | 'stay-pending';

export interface DeferredLoadPlan {
  sessionId: string | null;
  fresh: boolean;
  focused: boolean;
  /** Whether this load should bring the window in front. */
  show: boolean;
}

export function deferredRetryDelay(attempt: number): number {
  return Math.min(DEFERRED_LOAD_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1), DEFERRED_LOAD_RETRY_MAX_MS);
}

export class DeferredLoads {
  private readonly entries = new Map<number, DeferredEntry>();

  add(
    id: number,
    options: {
      sessionId?: string | null;
      fresh?: boolean;
      focused?: boolean;
      createdVisible: boolean;
    },
  ): void {
    this.entries.set(id, {
      sessionId: options.sessionId ?? null,
      fresh: options.fresh === true,
      focused: options.focused === true,
      createdVisible: options.createdVisible,
      showRequested: false,
      hiddenByUser: false,
      loading: false,
      attempts: 0,
    });
  }

  has(id: number): boolean {
    return this.entries.has(id);
  }

  get(id: number): DeferredEntry | undefined {
    return this.entries.get(id);
  }

  /** The user closed or hid the window before its real page loaded. */
  markHiddenByUser(id: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.hiddenByUser = true;
    entry.showRequested = false;
  }

  /** The window became visible again (ready-to-show or an explicit show). */
  markShown(id: number): void {
    const entry = this.entries.get(id);
    if (entry) entry.hiddenByUser = false;
  }

  /** An explicit show request clears an earlier user hide. */
  requestShow(id: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.showRequested = true;
    entry.hiddenByUser = false;
  }

  /**
   * What the server-ready pass should do with a still-pending window. A
   * hidden login-item window stays pending until it is first shown.
   */
  planServerReady(id: number): ServerReadyAction {
    const entry = this.entries.get(id);
    if (!entry || entry.loading) return 'stay-pending';
    if (entry.showRequested) return 'load-and-show';
    if (!entry.createdVisible) return 'stay-pending';
    return 'load-only';
  }

  /**
   * Reserve the pending load. Returns null when nothing is pending or another
   * load is already in flight, so two entry points cannot load twice.
   */
  begin(id: number, options: { show: boolean }): DeferredLoadPlan | null {
    const entry = this.entries.get(id);
    if (!entry || entry.loading) return null;
    entry.loading = true;
    return {
      sessionId: entry.sessionId,
      fresh: entry.fresh,
      focused: entry.focused,
      // A load for a window the user hid never brings it back on its own.
      show: options.show && !entry.hiddenByUser,
    };
  }

  /**
   * A failed load goes back to pending so the next server-ready/show/retry can
   * try again; retries are bounded, but the window never becomes permanently
   * stuck on an error page.
   */
  fail(id: number): { attempts: number; retryDelayMs: number | null } {
    const entry = this.entries.get(id);
    if (!entry) return { attempts: 0, retryDelayMs: null };
    entry.loading = false;
    entry.attempts += 1;
    return {
      attempts: entry.attempts,
      retryDelayMs: entry.attempts <= DEFERRED_LOAD_MAX_RETRIES ? deferredRetryDelay(entry.attempts) : null,
    };
  }

  /**
   * What a server recovery pass (supervisor or manual restart) should do with
   * a pending window.
   *
   * A window that never attempted its real load stays with the normal
   * server-ready/show path, and a hidden window stays pending until the user
   * shows it again. A visible window whose load failed is driven again with a
   * fresh retry budget, even when its earlier retries already ran out while
   * the server was down. An in-flight load keeps its flight and only gets the
   * fresh budget, so a failure after recovery schedules a new retry.
   */
  planRecovery(id: number, options: { loadFailed: boolean }): { show: boolean } | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.attempts === 0 && !options.loadFailed) return null;
    if (entry.hiddenByUser || (!entry.showRequested && !entry.createdVisible)) return null;
    entry.attempts = 0;
    if (entry.loading) return null;
    return { show: entry.showRequested };
  }

  /** The real page loaded; the window is no longer pending. */
  complete(id: number): void {
    this.entries.delete(id);
  }

  remove(id: number): void {
    this.entries.delete(id);
  }
}

/**
 * Whether a starting navigation installs a new document (and so invalidates
 * the renderer's ready listener). In-page history updates are same-document
 * navigations and keep the live renderer; `did-start-loading` cannot be used
 * to tell them apart because it fires for both.
 */
export function replacesDocument(nav: { isMainFrame: boolean; isSameDocument: boolean }): boolean {
  return nav.isMainFrame && !nav.isSameDocument;
}
