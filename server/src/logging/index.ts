/**
 * The process-wide logger.
 *
 * File output goes to `STATE_DIR/logs/server.jsonl`; the human-readable mirror
 * stays on the console (which the desktop shell redirects to `server.log`).
 * The baseline level comes from `HERMIT_LOG_LEVEL` or
 * `STATE_DIR/logs/config.json`, and the diagnostics API can layer a temporary
 * per-module override on top; every logger resolves its module's level on each
 * write.
 *
 * Under `node --test` the file sink is disabled: a test that happens to drive
 * a runner must not append to the real instance's state directory. Tests of
 * the logger itself construct a `Logger` with an explicit file.
 */

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Logger } from './logger.js';
import { logLevelController, logLevelInitialWarnings, type LogLevelChangeEvent } from './config.js';
import { configureBootLifecycle } from './lifecycle.js';
import { getProcessLogRole } from './role.js';
import { LAST_RUN_FILE, LOGS_DIR, PORT, SERVER_LOG_FILE, STATE_DIR } from '../config.js';
import { resolveServerRuntimeIdentity } from '../state/runtime-marker.js';

const RUNNING_TESTS = process.env.NODE_TEST_CONTEXT !== undefined;

/** Random per-process id so two instances' lines cannot be confused. */
export const BOOT_ID = randomBytes(6).toString('hex');

const LOG_ROLE = getProcessLogRole();
const RUNNER_GENERATION_RAW = LOG_ROLE === 'runner' ? process.env.HERMIT_RUNNER_GENERATION : undefined;
const RUNNER_LOG_GENERATION =
  RUNNER_GENERATION_RAW !== undefined && /^[1-9][0-9]*$/.test(RUNNER_GENERATION_RAW)
    ? RUNNER_GENERATION_RAW
    : 'unknown';
const ROLE_LOG_FILE =
  LOG_ROLE === 'supervisor'
    ? path.join(LOGS_DIR, `supervisor-${BOOT_ID}.jsonl`)
    : LOG_ROLE === 'api'
      ? path.join(LOGS_DIR, `api-${BOOT_ID}.jsonl`)
      : LOG_ROLE === 'runner'
        ? path.join(LOGS_DIR, `runner-${RUNNER_LOG_GENERATION}.jsonl`)
        : SERVER_LOG_FILE;

/** Supervisor boot id inherited by the supervised API (and its boot marker). */
const SUPERVISOR_BOOT_ID =
  LOG_ROLE === 'api' && process.env.HERMIT_SUPERVISOR_BOOT_ID ? process.env.HERMIT_SUPERVISOR_BOOT_ID : undefined;
const SEQUENCE = LOG_ROLE === 'legacy' ? undefined : { value: 0 };

function createRootLogger(): Logger {
  const bindings =
    LOG_ROLE === 'legacy'
      ? { bootId: BOOT_ID }
      : {
          bootId: BOOT_ID,
          role: LOG_ROLE,
          pid: process.pid,
          ...(LOG_ROLE === 'runner'
            ? {
                generation: /^[1-9][0-9]*$/.test(RUNNER_LOG_GENERATION)
                  ? Number(RUNNER_LOG_GENERATION)
                  : RUNNER_LOG_GENERATION,
              }
            : {}),
          ...(SUPERVISOR_BOOT_ID ? { supervisorBootId: SUPERVISOR_BOOT_ID } : {}),
        };
  return new Logger(
    {
      file: RUNNING_TESTS ? null : ROLE_LOG_FILE,
      scope: 'server',
      levelFor: (scope) => logLevelController.effective(scope),
      console: !RUNNING_TESTS,
      ...(SEQUENCE ? { sequence: SEQUENCE } : {}),
    },
    bindings,
  );
}

let rootLogger: Logger = createRootLogger();

/**
 * Replace the process-wide root logger (tests and alternate hosts). Passing
 * null restores the default root logger for this process role.
 */
export function setRootLogger(logger: Logger | null): void {
  rootLogger = logger ?? createRootLogger();
}

const RUNTIME_IDENTITY = resolveServerRuntimeIdentity({
  entryPath: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../index.ts'),
  env: process.env,
});

const OWNER =
  process.env.HERMIT_OWNER === 'desktop' || process.env.HERMIT_OWNER === 'dev' ? process.env.HERMIT_OWNER : 'cli';

configureBootLifecycle({
  logger: {
    logAlways: (level, message, data) => rootLogger.logAlways(level, message, data),
    error: (message, data) => rootLogger.error(message, data),
  },
  markerFile: LAST_RUN_FILE,
  logFile: ROLE_LOG_FILE,
  bootId: BOOT_ID,
  pid: process.pid,
  port: PORT,
  owner: OWNER,
  buildId: RUNTIME_IDENTITY.buildId ?? (process.env.HERMIT_BUILD_ID || ''),
  ...(SUPERVISOR_BOOT_ID ? { supervisorBootId: SUPERVISOR_BOOT_ID } : {}),
  // Only the legacy single process starts with marker ownership; the active
  // supervised API enables it when it is granted the write lease.
  writeMarker: LOG_ROLE === 'legacy',
  ...(RUNTIME_IDENTITY.runtimeBuildKey ? { runtimeBuildKey: RUNTIME_IDENTITY.runtimeBuildKey } : {}),
  ...(RUNTIME_IDENTITY.runtimePlatform ? { runtimePlatform: RUNTIME_IDENTITY.runtimePlatform } : {}),
  ...(RUNTIME_IDENTITY.runtimeArch ? { runtimeArch: RUNTIME_IDENTITY.runtimeArch } : {}),
  ...(RUNTIME_IDENTITY.runtimeLauncher ? { runtimeLauncher: RUNTIME_IDENTITY.runtimeLauncher } : {}),
  stateDir: STATE_DIR,
  node: process.version,
  startedAt: new Date().toISOString(),
  logConfigWarnings: logLevelInitialWarnings,
  logConfigSource: logLevelController.base.source === 'env' ? 'env' : 'file',
});

logLevelController.setOnChange((event: LogLevelChangeEvent) => {
  rootLogger.logAlways('info', 'log_level_changed', {
    reason: event.reason,
    base: event.base,
    override: event.override,
  });
});

/** A logger bound to one run/session/request and its log module. */
export function createLogger(bindings: Record<string, unknown> = {}, scope = 'server'): Logger {
  if (Object.keys(bindings).length === 0 && scope === 'server') return rootLogger;
  return rootLogger.child(bindings, scope);
}

/** Resolve once every queued line of the process-wide file sink has landed. */
export function flushLogs(): Promise<void> {
  return rootLogger.flush();
}

export { Logger } from './logger.js';
export {
  isServerLogLevel,
  isServerLogSource,
  normalizeLogLimit,
  parseLogCursor,
  readLogsWithMeta,
  type LogCursor,
} from './read.js';
export { CLIENT_LOG_FILE, DESKTOP_LOG_FILE, SERVER_LOG_FILE } from '../config.js';
