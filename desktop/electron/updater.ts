import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { autoUpdater } from 'electron-updater';
import { LOG_DIR } from './paths.js';
import type { UpdateAdapter } from './updateCoordinator.js';

export { createUpdateCoordinator } from './updateCoordinator.js';
export type {
  InstallResult,
  UpdateAdapter,
  UpdateCoordinator,
  UpdateCoordinatorOptions,
} from './updateCoordinator.js';

/* ------------------------------ adapters --------------------------------- */

const updaterLogFile = path.join(LOG_DIR, 'updater.log');

function writeUpdaterLog(level: string, message: unknown): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const text = typeof message === 'string' ? message : String(message);
    appendFileSync(updaterLogFile, `${new Date().toISOString()} ${level} ${text}\n`);
  } catch {
    /* logging must never break the updater */
  }
}

/** electron-updater's Logger shape, writing to the app's own state directory. */
export const updateLogger = {
  info: (message: unknown): void => writeUpdaterLog('info', message),
  warn: (message: unknown): void => writeUpdaterLog('warn', message),
  error: (message: unknown): void => writeUpdaterLog('error', message),
  debug: (message: unknown): void => writeUpdaterLog('debug', message),
};

/**
 * Feed override for acceptance runs. Only HTTPS, or loopback HTTP, so a stray
 * environment variable cannot downgrade a shipped app to a plaintext feed.
 */
export function feedUrlFromEnv(): string | undefined {
  const raw = process.env.HERMIT_UPDATE_URL?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
      writeUpdaterLog('warn', `ignoring non-HTTPS update feed: ${url.origin}`);
      return undefined;
    }
    if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
    return url.toString();
  } catch {
    writeUpdaterLog('warn', 'ignoring malformed HERMIT_UPDATE_URL');
    return undefined;
  }
}

export interface ElectronUpdaterOptions {
  feedUrl?: string;
  /** Squirrel reports installer failures after `quitAndInstall()` returns. */
  onError?: (error: unknown) => void;
}

/**
 * The feed URL baked into the signed bundle. `app-update.yml` is the only
 * place the repository appears in the shipped app; read it instead of keeping
 * a second copy in TypeScript. Only used when HERMIT_UPDATE_URL is absent.
 */
export function packagedFeedUrl(): string | undefined {
  try {
    const file = path.join(process.resourcesPath, 'app-update.yml');
    const line = readFileSync(file, 'utf8')
      .split('\n')
      .map((entry) => entry.trim())
      .find((entry) => entry.startsWith('url:'));
    const raw = line?.slice('url:'.length).trim();
    if (!raw) return undefined;
    // Accept the plain scalar electron-builder writes, plus the equally valid
    // single/double-quoted forms.
    const value = raw.replace(/^(['"])(.*)\1$/, '$2');
    return new URL(value).toString();
  } catch (error) {
    writeUpdaterLog('warn', `cannot read app-update.yml: ${String(error)}`);
    return undefined;
  }
}

/** The real updater: check and download here, install through Squirrel.Mac. */
export function createElectronUpdaterAdapter(options: ElectronUpdaterOptions = {}): UpdateAdapter {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = updateLogger;

  // Always set the feed explicitly: an acceptance run overrides it, and the
  // packaged build reads the same URL from its signed app-update.yml. Keeping
  // one resolved URL means a check and a retry cannot disagree.
  const feedUrl = options.feedUrl ?? packagedFeedUrl();
  if (feedUrl) autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
  if (options.onError) autoUpdater.on('error', options.onError);

  return {
    async check(): Promise<{ version: string } | null> {
      const result = await autoUpdater.checkForUpdates();
      const version = result?.updateInfo?.version;
      return typeof version === 'string' && version ? { version } : null;
    },
    download(onProgress: (percent: number) => void): Promise<void> {
      const handler = (progress: { percent?: number }): void => {
        if (typeof progress.percent === 'number') onProgress(progress.percent);
      };
      autoUpdater.on('download-progress', handler);
      return autoUpdater
        .downloadUpdate()
        .then(() => undefined)
        .finally(() => autoUpdater.removeListener('download-progress', handler));
    },
    install(): void {
      // `isSilent` + `isForceRunAfter`: no installer UI, relaunch when done.
      autoUpdater.quitAndInstall(true, true);
    },
  };
}
