import {
  splitPreferences,
  type AccountPreferences,
  type ConfigRecoveryInfo,
  type DeviceDefaults,
  type Preferences,
} from '@hermit/protocol';
import {
  failurePreferenceAction,
  preferenceRevision,
  settlePreferenceAction,
  shouldAcceptPreference,
  shouldDeferForPending,
  shouldReplaceDeferred,
  type PreferenceSource,
} from './preferenceOrder';

export interface PreferenceWriteOptions {
  request: () => Promise<Preferences>;
  optimistic?: (current: AccountPreferences | null) => AccountPreferences | null;
  /** Also refresh the session list when the write fails (move-like commands). */
  refreshSessionsOnFailure?: boolean;
  /** Called with the refetched snapshot, e.g. to reset local shortcut overrides. */
  onFailure?: (error: unknown, fresh: Preferences | null) => void;
  /** Toast text or formatter; `undefined` uses error.message, `null` stays silent. */
  failureMessage?: string | ((error: unknown) => string) | null;
}

export interface PreferenceWriteResult {
  ok: boolean;
  seq: number;
  preferences?: Preferences;
  error?: unknown;
}

/** Side effects the account state cannot own: React state, device prefs and toasts. */
export interface PreferenceSyncHost {
  commitAccount(next: AccountPreferences | null): void;
  adoptDeviceDefaults(device: DeviceDefaults): void;
  setConfigRecovery(next: ConfigRecoveryInfo | null): void;
  fetchPreferences(): Promise<Preferences>;
  reportError(message: string): void;
  refreshSessions(): void;
}

/**
 * Account preference state shared by hello, broadcasts, list refreshes and
 * command responses. Optimistic edits live on top until a ticket settles;
 * non-command snapshots wait behind pending writes and the newest deferred
 * snapshot is applied when they finish. A failed optimistic write rolls back
 * to the last server-confirmed account when the refetch also fails, unless a
 * newer server snapshot has been applied in the meantime.
 */
export class PreferenceSync {
  private account: AccountPreferences | null = null;
  private confirmedAccount: AccountPreferences | null = null;
  private lastEpoch: string | null | undefined = undefined;
  private lastRevision = -1;
  private seq = 0;
  private readonly pending = new Map<
    number,
    { optimistic: boolean; startEpoch: string | null | undefined; startRevision: number }
  >();
  private deferred: Preferences | null = null;
  private readonly host: PreferenceSyncHost;

  constructor(host: PreferenceSyncHost) {
    this.host = host;
  }

  private commitAccount(next: AccountPreferences | null): void {
    this.account = next;
    this.host.commitAccount(next);
  }

  private deferPreferences(next: Preferences): void {
    if (shouldReplaceDeferred(this.deferred, next)) this.deferred = next;
  }

  private hasNewerOptimistic(ticket: number): boolean {
    for (const [id, entry] of this.pending) {
      if (id > ticket && entry.optimistic) return true;
    }
    return false;
  }

  private restoreFailureBaseline(
    ticket: number,
    entry: { optimistic: boolean; startEpoch: string | null | undefined; startRevision: number } | undefined,
  ): void {
    if (!entry || this.hasNewerOptimistic(ticket)) return;
    // A server snapshot accepted after the write began already superseded the
    // optimistic edit; restoring the baseline must not roll it back.
    if (this.lastEpoch !== entry.startEpoch || this.lastRevision !== entry.startRevision) return;
    if (JSON.stringify(this.account) !== JSON.stringify(this.confirmedAccount)) {
      this.commitAccount(this.confirmedAccount);
    }
  }

  applyServerPreferences = (next: Preferences, source: PreferenceSource = 'command'): void => {
    const { account, device } = splitPreferences(next);
    this.host.adoptDeviceDefaults(device);
    if (!account && next.configRecovery === undefined) return;

    if (shouldDeferForPending(source, this.pending.size)) {
      this.deferPreferences(next);
      return;
    }

    const version = preferenceRevision(next);
    if (!shouldAcceptPreference(source, version, this.lastEpoch, this.lastRevision)) return;

    const epochChanged = this.lastEpoch !== undefined && version.epoch !== this.lastEpoch;
    this.lastEpoch = version.epoch;
    if (epochChanged || version.revision > this.lastRevision) this.lastRevision = version.revision;
    this.host.setConfigRecovery(next.configRecovery ?? null);
    if (account) {
      this.confirmedAccount = account;
      // Same revision can arrive as a broadcast before or after the command
      // response; skip the render when the account fields already match.
      if (JSON.stringify(this.account) !== JSON.stringify(account)) this.commitAccount(account);
    }
  };

  applyOptimisticPreferences = (updater: (current: AccountPreferences | null) => AccountPreferences | null): void => {
    const current = this.account;
    const next = updater(current);
    if (next !== current) this.commitAccount(next);
  };

  beginPreferenceWrite = (opts?: {
    optimistic?: (current: AccountPreferences | null) => AccountPreferences | null;
  }): number => {
    const ticket = ++this.seq;
    this.pending.set(ticket, {
      optimistic: !!opts?.optimistic,
      startEpoch: this.lastEpoch,
      startRevision: this.lastRevision,
    });
    if (opts?.optimistic) this.applyOptimisticPreferences(opts.optimistic);
    return ticket;
  };

  settlePreferenceWrite = (ticket: number, next: Preferences): void => {
    const entry = this.pending.get(ticket);
    if (!entry) return;
    const optimisticPending = [...this.pending.values()].some((item) => item.optimistic);
    const action = settlePreferenceAction(entry.optimistic, ticket, this.seq, optimisticPending);
    if (action === 'apply') this.applyServerPreferences(next, 'command');
    else this.deferPreferences(next);
  };

  private flushDeferredIfIdle(): void {
    if (this.pending.size > 0) return;
    const deferred = this.deferred;
    this.deferred = null;
    // A command source makes the revision check apply but does not defer
    // again; the snapshot is the newest the server sent while we were busy.
    if (deferred) this.applyServerPreferences(deferred, 'command');
  }

  endPreferenceWrite = (ticket: number): void => {
    this.pending.delete(ticket);
    this.flushDeferredIfIdle();
  };

  runPreferenceWrite = async (options: PreferenceWriteOptions): Promise<PreferenceWriteResult> => {
    const ticket = this.beginPreferenceWrite(options.optimistic ? { optimistic: options.optimistic } : undefined);
    try {
      const saved = await options.request();
      this.settlePreferenceWrite(ticket, saved);
      return { ok: true, seq: ticket, preferences: saved };
    } catch (error) {
      if (options.refreshSessionsOnFailure) this.host.refreshSessions();
      let fresh: Preferences | null = null;
      try {
        fresh = await this.host.fetchPreferences();
      } catch {
        fresh = null;
      }
      if (fresh) {
        if (failurePreferenceAction(ticket, this.seq, this.hasNewerOptimistic(ticket)) === 'apply') {
          // A failed write refetches authority at the same revision; it must
          // replace the optimistic edit instead of being deduplicated.
          this.applyServerPreferences(fresh, 'failure');
        } else {
          this.deferPreferences(fresh);
        }
      } else {
        // Refetch failed: fall back to the last server-confirmed account, but
        // never over a newer optimistic write in flight or an applied snapshot.
        this.restoreFailureBaseline(ticket, this.pending.get(ticket));
      }
      options.onFailure?.(error, fresh);
      if (options.failureMessage !== null) {
        const message =
          typeof options.failureMessage === 'function'
            ? options.failureMessage(error)
            : (options.failureMessage ?? (error instanceof Error ? error.message : String(error)));
        this.host.reportError(message);
      }
      return { ok: false, seq: ticket, error };
    } finally {
      this.endPreferenceWrite(ticket);
    }
  };

  /** Refetch the server snapshot after a session-mutation preference failure. */
  refreshPreferencesOnFailure = (ticket: number): void => {
    const entry = this.pending.get(ticket);
    void this.host.fetchPreferences().then(
      (fresh) => {
        const newerOptimistic = this.hasNewerOptimistic(ticket);
        if (failurePreferenceAction(ticket, this.seq, newerOptimistic) === 'apply') {
          this.applyServerPreferences(fresh, 'failure');
        } else {
          this.deferPreferences(fresh);
          // The failed ticket may already have ended before the refetch landed;
          // flush instead of leaving the snapshot stranded when nothing is pending.
          this.flushDeferredIfIdle();
        }
      },
      () => {
        // Without a refetched snapshot the optimistic edit would stay on
        // screen; restore the server-confirmed baseline unless a newer
        // optimistic write or server snapshot already superseded it.
        this.restoreFailureBaseline(ticket, entry);
      },
    );
  };
}
