/**
 * F1: Runner-domain storage split and API-only writeback.
 *
 * Default off: the server keeps the legacy single-store paths and direct
 * API-domain writes. Tests and isolated runs opt in with one boolean
 * environment variable; anything other than an explicit true/false value is
 * treated as off and logged once per distinct value with the stable
 * `feature_flag_invalid` event.
 */
import type { Logger } from '../logging/logger.js';
import { createLogger } from '../logging/index.js';
import { parseBooleanFlag, RUNNER_STORAGE_ENV } from '../feature-flags.js';

export { RUNNER_STORAGE_ENV };

let warnedValue: string | null = null;

export function runnerStorageEnabled(log?: Logger, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[RUNNER_STORAGE_ENV];
  const parsed = parseBooleanFlag(raw);
  if (parsed.enabled) return true;
  if (raw !== undefined && parsed.invalidValue !== undefined && warnedValue !== raw) {
    warnedValue = raw;
    try {
      (log ?? createLogger({}, 'server')).warn('feature_flag_invalid', {
        flag: RUNNER_STORAGE_ENV,
        value: raw.slice(0, 64),
      });
    } catch {
      /* logging must never fail startup or a request */
    }
  }
  return false;
}

/** Test seam: let a later invalid value log again in the same process. */
export function resetRunnerStorageFlagForTests(): void {
  warnedValue = null;
}
