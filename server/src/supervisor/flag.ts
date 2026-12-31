/**
 * F2a switch (`HERMIT_SUPERVISOR`) resolution.
 *
 * Tri-state:
 * - `1`/`true`: explicitly on; requires F1 (`HERMIT_RUNNER_STORAGE`) on, otherwise
 *   startup is refused with `feature_flags_invalid`.
 * - `0`/`false`: explicitly off (legacy single process).
 * - unset/empty: auto; Supervisor when `state-migration.json` is committed
 *   (including an interrupted/half state) or a valid `runtime/supervisor.json`
 *   exists, otherwise legacy single process.
 * - anything else: treated as off and reported once per raw value with
 *   `feature_flag_invalid`.
 *
 * Pure apart from the once-per-value warning helper so the entry dispatcher can
 * resolve the launch mode before the process log role is selected.
 */
import {
  parseSupervisorFlag,
  runnerStorageOn,
  RUNNER_STORAGE_ENV,
  SUPERVISOR_ENV,
  type SupervisorFlagParse,
} from '../feature-flags.js';

export { SUPERVISOR_ENV };
export type { SupervisorFlagParse };
export { parseSupervisorFlag };

export interface SupervisorFlagState {
  migrationCommitted: boolean;
  supervisorStateValid: boolean;
}

export type SupervisorDecision =
  | { kind: 'legacy' }
  | { kind: 'supervisor' }
  | {
      kind: 'reject';
      code: 'feature_flags_invalid';
      reason: 'supervisor_requires_runner_storage';
      flags: string[];
    };

export type ComboValidation =
  | { ok: true }
  | { ok: false; reason: 'supervisor_requires_runner_storage'; flags: string[] };

/** Combination rules for an explicit-on F2a switch. */
export function validateSupervisorFlags(
  env: NodeJS.ProcessEnv = process.env,
  parsed?: SupervisorFlagParse,
): ComboValidation {
  const flag = parsed ?? parseSupervisorFlag(env[SUPERVISOR_ENV]);
  if (flag.mode !== 'on') return { ok: true };
  if (runnerStorageOn(env)) return { ok: true };
  return {
    ok: false,
    reason: 'supervisor_requires_runner_storage',
    flags: [SUPERVISOR_ENV, RUNNER_STORAGE_ENV],
  };
}

export interface SupervisorResolution {
  decision: SupervisorDecision;
  /** Raw invalid `HERMIT_SUPERVISOR` value, when present (decision is legacy). */
  invalidValue?: string;
}

export function resolveSupervisorDecision(env: NodeJS.ProcessEnv, state: SupervisorFlagState): SupervisorResolution {
  const parsed = parseSupervisorFlag(env[SUPERVISOR_ENV]);
  if (parsed.invalidValue !== undefined) {
    return { decision: { kind: 'legacy' }, invalidValue: parsed.invalidValue };
  }
  if (parsed.mode === 'off') return { decision: { kind: 'legacy' } };
  if (parsed.mode === 'on') {
    const combo = validateSupervisorFlags(env, parsed);
    if (!combo.ok) {
      return {
        decision: {
          kind: 'reject',
          code: 'feature_flags_invalid',
          reason: combo.reason,
          flags: combo.flags,
        },
      };
    }
    return { decision: { kind: 'supervisor' } };
  }
  if (state.migrationCommitted || state.supervisorStateValid) {
    return { decision: { kind: 'supervisor' } };
  }
  return { decision: { kind: 'legacy' } };
}

export interface SupervisorFlagLogger {
  warn(message: string, data?: Record<string, unknown>): void;
}

let warnedValue: string | null = null;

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

/** Test seam: let a later invalid value log again in the same process. */
export function resetSupervisorFlagForTests(): void {
  warnedValue = null;
}

/** Human-readable refusal line for stderr (contains the stable event code). */
export function featureFlagsInvalidMessage(decision: Extract<SupervisorDecision, { kind: 'reject' }>): string {
  return `[hermit] ${decision.code}: ${decision.flags.join(',')}（${decision.reason}）`;
}
