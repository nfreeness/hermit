/**
 * The process-wide logger.
 *
 * File output goes to `STATE_DIR/logs/server.jsonl`; the human-readable mirror
 * stays on the console (which the desktop shell redirects to `server.log`).
 * `HERMIT_LOG_LEVEL` sets the floor for both, default `info`.
 *
 * Under `node --test` the file sink is disabled: a test that happens to drive
 * a runner must not append to the real instance's state directory. Tests of
 * the logger itself construct a `Logger` with an explicit file.
 */

import { normalizeLogLevel, Logger } from './logger.js';
import { SERVER_LOG_FILE } from '../config.js';

const RUNNING_TESTS = process.env.NODE_TEST_CONTEXT !== undefined;

export const logger = new Logger({
  file: RUNNING_TESTS ? null : SERVER_LOG_FILE,
  level: normalizeLogLevel(process.env.HERMIT_LOG_LEVEL),
  console: !RUNNING_TESTS,
});

/** A logger bound to one run/session/request. */
export function createLogger(bindings: Record<string, unknown> = {}): Logger {
  return Object.keys(bindings).length > 0 ? logger.child(bindings) : logger;
}

export { Logger, LOG_LEVELS, isLogLevel, normalizeLogLevel } from './logger.js';
export type { LogBindings, LogData, LogLevel, LoggerOptions } from './logger.js';
export { redactRecord, redactText } from './redact.js';
export {
  DEFAULT_LOG_LIMIT,
  MAX_LOG_LIMIT,
  isServerLogLevel,
  normalizeLogLimit,
  readLogs,
  type ReadLogsOptions,
} from './read.js';
export { SERVER_LOG_FILE, LOGS_DIR } from '../config.js';
