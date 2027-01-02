/**
 * F2a switch (`HERMIT_SUPERVISOR`) resolution.
 *
 * The pure tri-state parser/decider lives in `../feature-flags.ts` so the dev
 * script can reuse the exact same rules without importing server modules. This
 * module keeps the process-local once-per-value warning helper and re-exports
 * the decision API for existing server callers.
 */
import { ROLE_LAYOUT_ENV, RUNNER_PROCESS_ENV, SUPERVISOR_ENV } from '../feature-flags.js';

export { ROLE_LAYOUT_ENV, RUNNER_PROCESS_ENV, SUPERVISOR_ENV };
export {
  featureFlagsInvalidMessage,
  parseSupervisorFlag,
  resolveSupervisorDecision,
  roleLayoutOn,
  validateRoleLayoutFlags,
  validateSupervisorFlags,
} from '../feature-flags.js';

export interface SupervisorFlagLogger {
  warn(message: string, data?: Record<string, unknown>): void;
}

let warnedValue: string | null = null;
let warnedRoleLayoutValue: string | null = null;
let warnedRunnerProcessValue: string | null = null;

/** Log `feature_flag_invalid` once per distinct invalid value. */
export function warnInvalidSupervisorFlag(log: SupervisorFlagLogger, rawValue: string): void {
  if (warnedValue === rawValue) return;
  warnedValue = rawValue;
  try {
    log.warn('feature_flag_invalid', { flag: SUPERVISOR_ENV, value: rawValue.slice(0, 64) });
  } catch {
    /* logging must never fail startup */
  }
}

/** Log `feature_flag_invalid` for `HERMIT_ROLE_LAYOUT` once per distinct invalid value. */
export function warnInvalidRoleLayoutFlag(log: SupervisorFlagLogger, rawValue: string): void {
  if (warnedRoleLayoutValue === rawValue) return;
  warnedRoleLayoutValue = rawValue;
  try {
    log.warn('feature_flag_invalid', { flag: ROLE_LAYOUT_ENV, value: rawValue.slice(0, 64) });
  } catch {
    /* logging must never fail startup */
  }
}

/** Log `feature_flag_invalid` for `HERMIT_RUNNER_PROCESS` once per distinct invalid value. */
export function warnInvalidRunnerProcessFlag(log: SupervisorFlagLogger, rawValue: string): void {
  if (warnedRunnerProcessValue === rawValue) return;
  warnedRunnerProcessValue = rawValue;
  try {
    log.warn('feature_flag_invalid', { flag: RUNNER_PROCESS_ENV, value: rawValue.slice(0, 64) });
  } catch {
    /* logging must never fail startup */
  }
}

/** Test seam: let a later invalid value log again in the same process. */
export function resetSupervisorFlagForTests(): void {
  warnedValue = null;
  warnedRoleLayoutValue = null;
  warnedRunnerProcessValue = null;
}
