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
export const ROLE_LAYOUT_ENV = 'HERMIT_ROLE_LAYOUT';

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

/** Whether F4a (role layout) is explicitly on in `env`; invalid values read as off. */
export function roleLayoutOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const parsed = parseBooleanFlag(env[ROLE_LAYOUT_ENV]);
  return parsed.enabled && parsed.invalidValue === undefined;
}

export type SupervisorRejectReason = 'supervisor_requires_runner_storage' | 'role_layout_requires_supervisor';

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
      reason: SupervisorRejectReason;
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

export type RoleLayoutComboValidation =
  | { ok: true }
  | { ok: false; reason: 'role_layout_requires_supervisor'; flags: string[] };

/** F4a requires F2a to resolve to Supervisor (explicit on or auto hit). */
export function validateRoleLayoutFlags(
  env: NodeJS.ProcessEnv = process.env,
  resolvedSupervisor: boolean,
): RoleLayoutComboValidation {
  if (!roleLayoutOn(env)) return { ok: true };
  if (resolvedSupervisor) return { ok: true };
  return {
    ok: false,
    reason: 'role_layout_requires_supervisor',
    flags: [ROLE_LAYOUT_ENV, SUPERVISOR_ENV],
  };
}

export interface SupervisorResolution {
  decision: SupervisorDecision;
  /** Raw invalid `HERMIT_SUPERVISOR` value, when present (decision is legacy). */
  invalidValue?: string;
}

export function resolveSupervisorDecision(env: NodeJS.ProcessEnv, state: SupervisorFlagState): SupervisorResolution {
  const parsed = parseSupervisorFlag(env[SUPERVISOR_ENV]);
  let decision: SupervisorDecision;
  if (parsed.invalidValue !== undefined) {
    decision = { kind: 'legacy' };
  } else if (parsed.mode === 'off') {
    decision = { kind: 'legacy' };
  } else if (parsed.mode === 'on') {
    const combo = validateSupervisorFlags(env, parsed);
    decision = combo.ok
      ? { kind: 'supervisor' }
      : { kind: 'reject', code: 'feature_flags_invalid', reason: combo.reason, flags: combo.flags };
  } else {
    decision = state.migrationCommitted || state.supervisorStateValid ? { kind: 'supervisor' } : { kind: 'legacy' };
  }
  if (decision.kind !== 'reject') {
    const roleCombo = validateRoleLayoutFlags(env, decision.kind === 'supervisor');
    if (!roleCombo.ok) {
      decision = {
        kind: 'reject',
        code: 'feature_flags_invalid',
        reason: roleCombo.reason,
        flags: roleCombo.flags,
      };
    }
  }
  return decision.kind === 'legacy' && parsed.invalidValue !== undefined
    ? { decision, invalidValue: parsed.invalidValue }
    : { decision };
}

/** Human-readable refusal line for stderr (contains the stable event code). */
export function featureFlagsInvalidMessage(decision: Extract<SupervisorDecision, { kind: 'reject' }>): string {
  return `[hermit] ${decision.code}: ${decision.flags.join(',')}（${decision.reason}）`;
}
