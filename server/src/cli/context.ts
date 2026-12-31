import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createHostAdapter, type HostAdapter } from '@hermit/platform';
import type { HostPlatform } from '@hermit/platform/identity';
import { createHostPaths, DEFAULT_PORT, loginShellPath, type HostPaths } from '@hermit/runtime/paths';
import { createDesktopLog, type DesktopLogData } from '@hermit/runtime/log';
import { LocalServer } from '@hermit/runtime/localServer';
import type { RuntimeLayout } from '@hermit/runtime/runtime';
import { CliError } from './errors.js';
import type { ParsedCliArgs } from './args.js';
import { loadInstalledLayout } from './runtimeState.js';

/** Slow hosts may take longer than the desktop shell's 10s stop budget. */
export const CLI_STOP_WAIT_MS = 30_000;

export interface CliIO {
  env: NodeJS.ProcessEnv;
  platform: HostPlatform;
  arch: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  isTty: boolean;
  confirm: (question: string) => Promise<boolean>;
  now: () => number;
  /** Directory of the archive/stage containing this CLI entry (default source). */
  defaultArchiveRoot: () => string;
  host?: HostAdapter;
}

export interface CliContext {
  args: ParsedCliArgs;
  io: CliIO;
  paths: HostPaths;
  host: HostAdapter;
  log: (msg: string, data?: DesktopLogData) => void;
}

export interface CliOutcome {
  ok: boolean;
  exitCode: number;
  data?: Record<string, unknown>;
  lines?: string[];
  rawLines?: string[];
  error?: { code: string; reason?: string; message: string; details?: Record<string, unknown> };
  logFields?: CliLogFields;
}

export interface CliLogFields {
  buildKey?: string;
  pid?: number;
  removedBuilds?: number;
  removedDeps?: number;
  removedNodes?: number;
  removedTemps?: number;
  removedLocks?: number;
  freedBytes?: number;
  deferred?: number;
}

function promptOnTerminal(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
    rl.once('close', () => {
      if (!answered) resolve(false);
    });
  });
}

/** Archive/stage root containing this CLI entry (`<root>/server/src/cli/index.ts`). */
export function archiveRootFromCliEntry(entryUrl: string): string {
  const cliDir = path.dirname(fileURLToPath(entryUrl));
  const serverDir = path.resolve(cliDir, '..', '..');
  return path.dirname(serverDir);
}

export function defaultCliIO(env: NodeJS.ProcessEnv = process.env): CliIO {
  const platform = (
    ['darwin', 'linux', 'win32'].includes(process.platform) ? process.platform : 'linux'
  ) as HostPlatform;
  return {
    env,
    platform,
    arch: process.arch,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    isTty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: promptOnTerminal,
    now: () => Date.now(),
    defaultArchiveRoot: () => '',
  };
}

export function resolveCliHome(args: Pick<ParsedCliArgs, 'home' | 'stateDir'>, env: NodeJS.ProcessEnv): string {
  const raw =
    args.stateDir ??
    args.home ??
    (env.HERMIT_DESKTOP_HOME || env.HERMIT_STATE_DIR || env.HERMIT_HOME || path.join(os.homedir(), '.hermit-ai'));
  return path.resolve(raw);
}

export function resolveCliPort(args: Pick<ParsedCliArgs, 'port'>, env: NodeJS.ProcessEnv): number {
  if (args.port !== undefined) return args.port;
  const envPort = Number(env.HERMIT_DESKTOP_PORT);
  if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) return envPort;
  return DEFAULT_PORT;
}

export function resolveCliPaths(
  args: Pick<ParsedCliArgs, 'home' | 'stateDir' | 'port'>,
  env: NodeJS.ProcessEnv,
): HostPaths {
  const home = resolveCliHome(args, env);
  const port = resolveCliPort(args, env);
  return createHostPaths({
    home,
    port,
    stageServerDir: path.join(home, 'runtime', 'current', 'server'),
    devHome: env.HERMIT_DESKTOP_DEV_HOME || path.join(os.homedir(), '.hermit-ai-dev'),
    devPort: Number(env.HERMIT_DESKTOP_DEV_PORT) || 8788,
  });
}

export function createCliContext(args: ParsedCliArgs, io: CliIO, options: { log?: boolean } = {}): CliContext {
  const paths = resolveCliPaths(args, io.env);
  const host =
    io.host ??
    createHostAdapter({
      platform: io.platform,
      env: io.env,
      home: paths.home,
      defaultHome: path.join(os.homedir(), '.hermit-ai'),
      now: io.now,
    });
  let log: (msg: string, data?: DesktopLogData) => void = () => {};
  if (options.log !== false) {
    const desktopLog = createDesktopLog(paths);
    try {
      desktopLog.initDesktopLog({ env: io.env, now: io.now, echo: false });
    } catch {
      /* logging is best effort; commands still work */
    }
    log = (msg, data = {}) => {
      try {
        desktopLog.logDesktopEvent(msg, undefined, data, { always: true });
      } catch {
        /* ignore */
      }
    };
  }
  return { args, io, paths, host, log };
}

/**
 * Shared lifecycle instance for CLI commands. It keeps the same spawn,
 * adopt, stop, lock and marker semantics as the desktop shell while rejecting
 * Electron-only layouts for a CLI-owned process.
 */
export function createCliLocalServer(
  ctx: CliContext,
  overrides: { ensureOwnRuntime?: () => Promise<RuntimeLayout> } = {},
): LocalServer {
  return new LocalServer(ctx.paths, ctx.host, {
    dev: false,
    envPath: loginShellPath({ platform: ctx.io.platform, env: ctx.io.env }),
    buildId: 'cli',
    owner: 'cli',
    allowElectron: false,
    service: ctx.host.service,
    log: (msg, data) => ctx.log(msg, data),
    ensureOwnRuntime: async () => {
      if (overrides.ensureOwnRuntime) return overrides.ensureOwnRuntime();
      const layout = await loadInstalledLayout(ctx);
      if (!layout) {
        throw new CliError('runtime_incomplete', '尚未安装便携运行时（请先运行 hermit install）', 1, {
          reason: 'not_installed',
        });
      }
      return layout;
    },
  });
}
