import { createDesktopHostPaths, loginShellPath as resolveLoginShellPath } from '@hermit/runtime/paths';

/**
 * Formal instance state — deliberately not Electron's `userData`.
 *
 * `HERMIT_DESKTOP_HOME` / `HERMIT_DESKTOP_PORT` exist for isolated acceptance
 * runs; the shipped app always uses `~/.hermit-ai` on 8787. The mapping lives
 * in `@hermit/runtime/paths`; this module only binds it once for the desktop
 * entry.
 */
export const DESKTOP_HOST_PATHS = createDesktopHostPaths({
  env: process.env,
  resourcesPath: process.resourcesPath ?? '',
});

export const HERMIT_HOME = DESKTOP_HOST_PATHS.home;
export const LOG_DIR = DESKTOP_HOST_PATHS.logsDir;
export const LOG_FILE = DESKTOP_HOST_PATHS.logFile;
/** Native-shell events (renderer crashes, unresponsive windows); never the token. */
export const DESKTOP_LOG_FILE = DESKTOP_HOST_PATHS.desktopLogFile;
/**
 * A pre-JSONL desktop.log kept aside on the one-time migration.
 * @public
 */
export const DESKTOP_LOG_LEGACY_FILE = DESKTOP_HOST_PATHS.desktopLogLegacyFile;
/**
 * Run marker of the desktop shell; removed on a clean exit.
 * @public
 */
export const DESKTOP_RUN_MARKER_FILE = DESKTOP_HOST_PATHS.desktopRunMarkerFile;
export const TOKEN_FILE = DESKTOP_HOST_PATHS.tokenFile;
export const INSTANCE_FILE = DESKTOP_HOST_PATHS.instanceFile;
/**
 * Exclusive state-dir lock written by the server; `{pid, bootId, startedAt, processStart?}`.
 * @public
 */
export const INSTANCE_LOCK_FILE = DESKTOP_HOST_PATHS.instanceLockFile;
/** Explicit-stop intent marker shared with the server (`{version:1, pid, …}`). */
export const STOP_MARKER_FILE = DESKTOP_HOST_PATHS.stopMarkerFile;
/** @public */
export const PROCESSES_FILE = DESKTOP_HOST_PATHS.processesFile;
export const UPDATE_STATE_FILE = DESKTOP_HOST_PATHS.updateStateFile;
export const PORT = DESKTOP_HOST_PATHS.port;

/**
 * The `pnpm dev` instance's state — mirrors `scripts/dev-server.mjs`. The dev
 * shell does not own that server, but it needs its token to open the page
 * already authorized and its port for the tray label.
 */
export const DEV_HOME = DESKTOP_HOST_PATHS.devHome;
export const DEV_PORT = DESKTOP_HOST_PATHS.devPort;

export function stageServerDir(): string {
  // The override lets isolated acceptance/soak runs launch the unpackaged
  // shell against a staged server without packaging the app.
  return DESKTOP_HOST_PATHS.stageServerDir;
}

/**
 * A packaged app starts with launchd's PATH, which has none of the user's
 * shell additions — homebrew node, nvm, pyenv, etc. Ask the login shell once.
 */
export function loginShellPath(): string {
  return resolveLoginShellPath();
}
