import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/**
 * Formal instance state — deliberately not Electron's `userData`.
 *
 * `HERMIT_DESKTOP_HOME` / `HERMIT_DESKTOP_PORT` exist for isolated acceptance
 * runs; the shipped app always uses `~/.hermit-ai` on 8787.
 */
export const HERMIT_HOME = process.env.HERMIT_DESKTOP_HOME || path.join(os.homedir(), '.hermit-ai');
export const LOG_DIR = path.join(HERMIT_HOME, 'logs');
export const LOG_FILE = path.join(LOG_DIR, 'server.log');
/** Native-shell events (renderer crashes, unresponsive windows); never the token. */
export const DESKTOP_LOG_FILE = path.join(LOG_DIR, 'desktop.log');
/** A pre-JSONL desktop.log kept aside on the one-time migration. */
export const DESKTOP_LOG_LEGACY_FILE = path.join(LOG_DIR, 'desktop.log.legacy');
/** Run marker of the desktop shell; removed on a clean exit. */
export const DESKTOP_RUN_MARKER_FILE = path.join(LOG_DIR, 'desktop-run.json');
export const TOKEN_FILE = path.join(HERMIT_HOME, 'token');
export const INSTANCE_FILE = path.join(HERMIT_HOME, 'server.json');
/** Exclusive state-dir lock written by the server; `{pid, bootId, startedAt, processStart?}`. */
export const INSTANCE_LOCK_FILE = path.join(HERMIT_HOME, 'instance.lock');
/** Explicit-stop intent marker shared with the server (`{version:1, pid, …}`). */
export const STOP_MARKER_FILE = path.join(HERMIT_HOME, 'server.stop.json');
export const PROCESSES_FILE = path.join(HERMIT_HOME, 'processes.json');
export const UPDATE_STATE_FILE = path.join(HERMIT_HOME, 'update-state.json');
export const PORT = Number(process.env.HERMIT_DESKTOP_PORT) || 8787;

/**
 * The `pnpm dev` instance's state — mirrors `scripts/dev-server.mjs`. The dev
 * shell does not own that server, but it needs its token to open the page
 * already authorized and its port for the tray label.
 */
export const DEV_HOME = process.env.HERMIT_DESKTOP_DEV_HOME || path.join(os.homedir(), '.hermit-ai-dev');
export const DEV_PORT = Number(process.env.HERMIT_DESKTOP_DEV_PORT) || 8788;

export function stageServerDir(): string {
  // The override lets isolated acceptance/soak runs launch the unpackaged
  // shell against a staged server without packaging the app.
  return process.env.HERMIT_DESKTOP_STAGE_DIR || path.join(process.resourcesPath, 'stage', 'server');
}

const FALLBACK_PATH = [
  '/usr/local/bin',
  '/opt/homebrew/bin',
  path.join(os.homedir(), '.local/bin'),
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
].join(':');

/**
 * A packaged app starts with launchd's PATH, which has none of the user's
 * shell additions — homebrew node, nvm, pyenv, etc. Ask the login shell once.
 */
export function loginShellPath(): string {
  const shell = process.env.SHELL || '/bin/zsh';
  try {
    const output = execFileSync(shell, ['-ilc', 'printf "%s" "$PATH"'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const value = output.trim().split('\n').filter(Boolean).pop()?.trim();
    if (value && value.includes('/')) return value;
  } catch {
    /* fall through */
  }
  return `${process.env.PATH ? `${process.env.PATH}:` : ''}${FALLBACK_PATH}`;
}
