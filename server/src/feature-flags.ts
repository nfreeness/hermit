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
