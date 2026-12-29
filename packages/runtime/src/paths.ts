import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { hostPlatform, type HostPlatform, type SyncExec } from '@hermit/platform/identity';

/**
 * Paths owned by one Hermit home (state directory) and the stage/runtime the
 * host launches from.
 *
 * Constructing these values is explicit: the factory reads only its input and
 * never `process.resourcesPath`, `HERMIT_HOME` or Electron at module load. The
 * desktop shell binds the concrete desktop paths in `desktop/electron/paths.ts`;
 * a CLI or service host passes its own values.
 */
export interface HostPaths {
  home: string;
  configFile: string;
  logsDir: string;
  logFile: string;
  desktopLogFile: string;
  desktopLogLegacyFile: string;
  desktopRunMarkerFile: string;
  tokenFile: string;
  instanceFile: string;
  instanceLockFile: string;
  stopMarkerFile: string;
  processesFile: string;
  updateStateFile: string;
  port: number;
  devHome: string;
  devPort: number;
  /** Stage server directory (`<stage>/server`) used when preparing runtimes. */
  stageServerDir: string;
  /** Stage root (`<stage>`), the parent of {@link stageServerDir}. */
  stageRoot: string;
  /** True when the stage directory was overridden and runs in place. */
  stageDirect: boolean;
}

export interface HostPathsOptions {
  home: string;
  port?: number;
  stageServerDir: string;
  stageDirect?: boolean;
  devHome?: string;
  devPort?: number;
}

export const DEFAULT_PORT = 8787;
export const DEFAULT_DEV_PORT = 8788;

export function createHostPaths(options: HostPathsOptions): HostPaths {
  const home = options.home;
  const logsDir = path.join(home, 'logs');
  return {
    home,
    configFile: path.join(home, 'config.json'),
    logsDir,
    logFile: path.join(logsDir, 'server.log'),
    desktopLogFile: path.join(logsDir, 'desktop.log'),
    desktopLogLegacyFile: path.join(logsDir, 'desktop.log.legacy'),
    desktopRunMarkerFile: path.join(logsDir, 'desktop-run.json'),
    tokenFile: path.join(home, 'token'),
    instanceFile: path.join(home, 'server.json'),
    instanceLockFile: path.join(home, 'instance.lock'),
    stopMarkerFile: path.join(home, 'server.stop.json'),
    processesFile: path.join(home, 'processes.json'),
    updateStateFile: path.join(home, 'update-state.json'),
    port: options.port ?? DEFAULT_PORT,
    devHome: options.devHome ?? path.join(path.dirname(home), '.hermit-ai-dev'),
    devPort: options.devPort ?? DEFAULT_DEV_PORT,
    stageServerDir: options.stageServerDir,
    stageRoot: path.dirname(options.stageServerDir),
    stageDirect: options.stageDirect ?? false,
  };
}

export interface DesktopHostPathsOptions {
  env?: NodeJS.ProcessEnv;
  /** Electron `process.resourcesPath`; passed in by the desktop entry. */
  resourcesPath?: string;
  homeDir?: string;
}

/**
 * Desktop entry mapping: `HERMIT_DESKTOP_HOME`/`PORT`/`STAGE_DIR` overrides,
 * otherwise `~/.hermit-ai` on 8787 and `<resourcesPath>/stage/server`.
 */
export function createDesktopHostPaths(options: DesktopHostPathsOptions = {}): HostPaths {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const home = env.HERMIT_DESKTOP_HOME || path.join(homeDir, '.hermit-ai');
  const port = Number(env.HERMIT_DESKTOP_PORT) || DEFAULT_PORT;
  const stageOverride = env.HERMIT_DESKTOP_STAGE_DIR || '';
  const resourcesPath = options.resourcesPath ?? '';
  const stageServerDir = stageOverride || path.join(resourcesPath, 'stage', 'server');
  return createHostPaths({
    home,
    port,
    stageServerDir,
    stageDirect: stageOverride.length > 0,
    devHome: env.HERMIT_DESKTOP_DEV_HOME || path.join(homeDir, '.hermit-ai-dev'),
    devPort: Number(env.HERMIT_DESKTOP_DEV_PORT) || DEFAULT_DEV_PORT,
  });
}

const FALLBACK_PATH_SUFFIX = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

export interface LoginShellPathOptions {
  platform?: HostPlatform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Test hook for the login-shell probe; defaults to `execFileSync`. */
  execSync?: SyncExec;
}

/**
 * A packaged app or detached service starts with a minimal PATH that misses
 * the user's shell additions (homebrew node, nvm, pyenv, ...). Ask the login
 * shell once on POSIX hosts; Windows has no login shell to probe and keeps the
 * inherited PATH.
 */
export function loginShellPath(options: LoginShellPathOptions = {}): string {
  const platform = options.platform ?? hostPlatform();
  const env = options.env ?? process.env;
  if (platform === 'win32') return env.PATH ?? '';
  const homeDir = options.homeDir ?? os.homedir();
  const fallbackPath = [
    '/usr/local/bin',
    '/opt/homebrew/bin',
    path.join(homeDir, '.local/bin'),
    ...FALLBACK_PATH_SUFFIX,
  ].join(':');
  const shell = env.SHELL || '/bin/zsh';
  try {
    const output = options.execSync
      ? options.execSync(shell, ['-ilc', 'printf "%s" "$PATH"'], { timeoutMs: 3000 }).stdout
      : execFileSync(shell, ['-ilc', 'printf "%s" "$PATH"'], {
          encoding: 'utf8',
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
    const value = output.trim().split('\n').filter(Boolean).pop()?.trim();
    if (value && value.includes('/')) return value;
  } catch {
    /* fall through */
  }
  return `${env.PATH ? `${env.PATH}:` : ''}${fallbackPath}`;
}
