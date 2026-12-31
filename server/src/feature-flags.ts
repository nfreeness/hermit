/**
 * Parsing for the server's boolean environment switches.
 *
 * Kept free of logging so entry dispatchers can resolve flags before the log
 * role is chosen. Each owning flag module keeps its own once-per-value warning
 * and its own reset seam for tests.
 */
export const RUNNER_STORAGE_ENV = 'HERMIT_RUNNER_STORAGE';
export const PROTOCOL_V2_ENV = 'HERMIT_PROTOCOL_V2';
export const SUPERVISOR_ENV = 'HERMIT_SUPERVISOR';

export interface BooleanFlagParse {
  enabled: boolean;
  /** The raw value when it is neither a boolean literal nor empty. */
  invalidValue?: string;
}

/** `1`/`true` -> on, `0`/`false`/empty/unset -> off, anything else -> invalid (treated as off). */
export function parseBooleanFlag(raw: string | undefined): BooleanFlagParse {
  if (raw === undefined) return { enabled: false };
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return { enabled: true };
  if (normalized === '0' || normalized === 'false' || normalized === '') return { enabled: false };
  return { enabled: false, invalidValue: raw };
}

export type SupervisorSwitch = 'on' | 'off' | 'auto';

export interface SupervisorFlagParse {
  mode: SupervisorSwitch;
  /** Set when the raw value is not a recognized value; mode is then `off`. */
  invalidValue?: string;
}

/** Tri-state switch: `1`/`true` on, `0`/`false` off, unset/empty auto, else invalid (off). */
export function parseSupervisorFlag(raw: string | undefined): SupervisorFlagParse {
  if (raw === undefined) return { mode: 'auto' };
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return { mode: 'auto' };
  if (normalized === '1' || normalized === 'true') return { mode: 'on' };
  if (normalized === '0' || normalized === 'false') return { mode: 'off' };
  return { mode: 'off', invalidValue: raw };
}

/** Whether F1 (runner storage) is explicitly on in `env`. */
export function runnerStorageOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const parsed = parseBooleanFlag(env[RUNNER_STORAGE_ENV]);
  return parsed.enabled && parsed.invalidValue === undefined;
}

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

/** Human-readable refusal line for stderr (contains the stable event code). */
export function featureFlagsInvalidMessage(decision: Extract<SupervisorDecision, { kind: 'reject' }>): string {
  return `[hermit] ${decision.code}: ${decision.flags.join(',')}（${decision.reason}）`;
}
