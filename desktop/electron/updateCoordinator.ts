import {
  ACTIVITY_CHECK_INTERVAL_MS,
  STARTUP_CHECK_DELAY_MS,
  classifyUpdateError,
  isBusyPhase,
  isNewerVersion,
  nextCheckDelayMs,
  normalizeProgress,
  type UpdatePresentation,
} from './updatePolicy.js';

/**
 * The updater library surface the coordinator needs. Keeping it behind this
 * interface lets the state machine run in unit tests and in the dev shell's
 * mock mode without touching electron-updater or the network.
 */
export interface UpdateAdapter {
  check(): Promise<{ version: string } | null>;
  download(onProgress: (percent: number) => void): Promise<void>;
  install(): void;
}

export type InstallResult = 'installed' | 'cancelled' | 'failed';

export interface UpdateCoordinatorOptions {
  adapter: UpdateAdapter;
  currentVersion: string;
  supported: boolean;
  /** Main owns the quit handshake: busy check, server drain, quitAndInstall. */
  install: () => Promise<InstallResult>;
  broadcast: (state: UpdatePresentation) => void;
  now?: () => number;
  random?: () => number;
  startupDelayMs?: number;
  activityIntervalMs?: number;
  /** Keep `verifying` on screen long enough to be read; 0 in tests. */
  verifyDelayMs?: number;
  log?: (message: string) => void;
}

export interface UpdateCoordinator {
  start(): void;
  state(): UpdatePresentation;
  check(manual: boolean): Promise<UpdatePresentation>;
  download(): Promise<UpdatePresentation>;
  install(): Promise<UpdatePresentation>;
  /** A window gained focus or the machine resumed; checked at most twice an hour. */
  noteActivity(): void;
  /** The native installer reports asynchronously; surface it while installing. */
  reportError(error: unknown): void;
  dispose(): void;
}

const noop = (): void => undefined;

export function createUpdateCoordinator(options: UpdateCoordinatorOptions): UpdateCoordinator {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const log = options.log ?? noop;
  const startupDelayMs = options.startupDelayMs ?? STARTUP_CHECK_DELAY_MS;
  const activityIntervalMs = options.activityIntervalMs ?? ACTIVITY_CHECK_INTERVAL_MS;
  const verifyDelayMs = options.verifyDelayMs ?? 250;

  let state: UpdatePresentation = {
    phase: 'idle',
    currentVersion: options.currentVersion,
    revision: 0,
    supported: options.supported,
  };
  let revision = 0;
  /** Bumped whenever an action starts; late results from an older action are dropped. */
  let generation = 0;
  let disposed = false;
  let checkPromise: Promise<UpdatePresentation> | null = null;
  /** A manual request that joined an in-flight background check. */
  let manualCheckRequested = false;
  let downloadPromise: Promise<UpdatePresentation> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  let lastCheckAt = 0;
  let lastPercent = 0;

  const publish = (patch: Partial<UpdatePresentation>): UpdatePresentation => {
    revision += 1;
    state = { ...state, ...patch, revision };
    options.broadcast(state);
    return state;
  };

  const clearRetry = (): void => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const scheduleRetry = (): void => {
    clearRetry();
    const delay = nextCheckDelayMs(Math.max(1, attempts), random);
    log(`next update check in ${Math.round(delay / 60_000)}min`);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void check(false);
    }, delay);
  };

  const check = (manual: boolean): Promise<UpdatePresentation> => {
    if (disposed || !options.supported) return Promise.resolve(state);
    if (checkPromise) {
      // The user pressed "check" while the startup/focus poll was still in
      // flight. Make that check report its failure: silencing it would tell
      // the user "up to date" when nothing was reached.
      if (manual) manualCheckRequested = true;
      return checkPromise;
    }
    if (isBusyPhase(state.phase)) return Promise.resolve(state);
    // An offered or downloaded package is never replaced by a background poll.
    // A manual check is the user's explicit "look again".
    if (!manual && (state.phase === 'available' || state.phase === 'ready' || state.phase === 'error')) {
      return Promise.resolve(state);
    }

    clearRetry();
    lastCheckAt = now();
    manualCheckRequested = manual;
    generation += 1;
    const gen = generation;
    publish({ phase: 'checking', error: undefined, failedOperation: undefined, percent: undefined });

    checkPromise = (async () => {
      try {
        const found = await options.adapter.check();
        if (disposed || gen !== generation) return state;
        attempts = 0;
        if (found && isNewerVersion(found.version, options.currentVersion)) {
          log(`update available: ${found.version}`);
          return publish({ phase: 'available', version: found.version });
        }
        return publish({ phase: 'idle', version: undefined });
      } catch (error) {
        if (disposed || gen !== generation) return state;
        attempts += 1;
        log(`update check failed (${attempts}): ${describe(error)}`);
        if (manual || manualCheckRequested) {
          return publish({
            phase: 'error',
            error: classifyUpdateError(error, 'check'),
            failedOperation: 'check',
          });
        }
        // A background failure is not worth a red rail entry. A background
        // check only starts from idle (offers and ready packages are skipped),
        // so returning to idle is the whole rollback.
        publish({ phase: 'idle', error: undefined, failedOperation: undefined });
        scheduleRetry();
        return state;
      } finally {
        checkPromise = null;
        manualCheckRequested = false;
      }
    })();

    return checkPromise;
  };

  const download = (): Promise<UpdatePresentation> => {
    if (disposed || !options.supported) return Promise.resolve(state);
    if (downloadPromise) return downloadPromise;
    const retryable = state.phase === 'error' && state.failedOperation === 'download';
    if (state.phase !== 'available' && !retryable) return Promise.resolve(state);
    const version = state.version;
    if (!version) return Promise.resolve(state);

    generation += 1;
    const gen = generation;
    lastPercent = 0;
    publish({ phase: 'downloading', percent: 0, error: undefined, failedOperation: undefined });

    downloadPromise = (async () => {
      try {
        await options.adapter.download((raw) => {
          if (disposed || gen !== generation) return;
          const percent = normalizeProgress(lastPercent, raw);
          if (percent === lastPercent) return;
          lastPercent = percent;
          publish({ percent });
        });
        if (disposed || gen !== generation) return state;
        // Download completion is not readiness: the library only hands the
        // archive to Squirrel after it has verified the bytes.
        publish({ phase: 'verifying', percent: 100 });
        if (verifyDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, verifyDelayMs));
        if (disposed || gen !== generation) return state;
        log(`update downloaded: ${version}`);
        return publish({ phase: 'ready', percent: undefined });
      } catch (error) {
        if (disposed || gen !== generation) return state;
        log(`update download failed: ${describe(error)}`);
        return publish({
          phase: 'error',
          error: classifyUpdateError(error, 'download'),
          failedOperation: 'download',
          percent: undefined,
        });
      } finally {
        downloadPromise = null;
      }
    })();

    return downloadPromise;
  };

  const install = async (): Promise<UpdatePresentation> => {
    if (disposed || !options.supported) return state;
    // A failed install keeps the downloaded package; retrying is meaningful.
    const installable = state.phase === 'ready' || (state.phase === 'error' && state.failedOperation === 'install');
    if (!installable) return state;
    publish({ phase: 'installing', error: undefined, failedOperation: undefined });
    try {
      const result = await options.install();
      if (disposed) return state;
      if (result === 'installed') return state; // The app is quitting.
      if (result === 'cancelled') return publish({ phase: 'ready', percent: undefined });
      log('update install failed');
      return publish({ phase: 'error', error: 'install_failed', failedOperation: 'install' });
    } catch (error) {
      log(`update install failed: ${describe(error)}`);
      return publish({
        phase: 'error',
        error: classifyUpdateError(error, 'install'),
        failedOperation: 'install',
      });
    }
  };

  return {
    start(): void {
      if (disposed || !options.supported) return;
      // Do not let the first window focus pre-empt the delayed startup check;
      // activity is throttled from launch, not from the first focus.
      lastCheckAt = now();
      startupTimer = setTimeout(() => {
        startupTimer = null;
        void check(false);
      }, startupDelayMs);
    },
    state(): UpdatePresentation {
      return state;
    },
    check,
    download,
    install,
    noteActivity(): void {
      if (disposed || !options.supported) return;
      if (now() - lastCheckAt < activityIntervalMs) return;
      void check(false);
    },
    reportError(error: unknown): void {
      log(`updater error: ${describe(error)}`);
      if (disposed || state.phase !== 'installing') return;
      publish({
        phase: 'error',
        error: classifyUpdateError(error, 'install'),
        failedOperation: 'install',
      });
    },
    dispose(): void {
      disposed = true;
      generation += 1;
      clearRetry();
      if (startupTimer) clearTimeout(startupTimer);
      startupTimer = null;
    },
  };
}

export function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
