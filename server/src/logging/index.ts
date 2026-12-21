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
import { Logger } from './logger.js';
import { logLevelController, logLevelInitialWarnings, type LogLevelChangeEvent } from './config.js';
import { SERVER_LOG_FILE } from '../config.js';

const RUNNING_TESTS = process.env.NODE_TEST_CONTEXT !== undefined;

/** Random per-process id so two instances' lines cannot be confused. */
export const BOOT_ID = randomBytes(6).toString('hex');

const rootLogger = new Logger(
  {
    file: RUNNING_TESTS ? null : SERVER_LOG_FILE,
    scope: 'server',
    levelFor: (scope) => logLevelController.effective(scope),
    console: !RUNNING_TESTS,
  },
  { bootId: BOOT_ID },
);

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

export interface ServerBootLogFields {
  pid: number;
  port: number;
  owner: string;
  buildId: string;
  stateDir: string;
  node: string;
}

/**
 * Startup lifecycle lines. Written past the level floor so an `error`-level
 * instance still records why it started and whether its config was rejected.
 */
export function logServerBoot(fields: ServerBootLogFields): void {
  const base = logLevelController.base;
  if (logLevelInitialWarnings.length > 0) {
    rootLogger.logAlways('warn', 'log_config_invalid', {
      source: base.source === 'env' ? 'env' : 'file',
      warnings: logLevelInitialWarnings.map((warning) => warning.slice(0, 200)),
    });
  }
  rootLogger.logAlways('info', 'server_started', {
    bootId: BOOT_ID,
    pid: fields.pid,
    port: fields.port,
    owner: fields.owner,
    buildId: fields.buildId,
    stateDir: fields.stateDir,
    node: fields.node,
  });
}

/** Normal-exit lifecycle line, kept out of the level filter on purpose. */
export function logServerStopped(reason: string, uptimeMs: number): void {
  rootLogger.logAlways('info', 'server_stopped', { reason, uptimeMs });
}

export { Logger } from './logger.js';
export { isServerLogLevel, isServerLogSource, normalizeLogLimit, readLogs } from './read.js';
export { CLIENT_LOG_FILE, DESKTOP_LOG_FILE, SERVER_LOG_FILE } from '../config.js';
