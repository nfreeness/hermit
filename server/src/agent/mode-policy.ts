import type { EffortLevel, GoalState, PermissionMode, PlanApprovalOption } from '@hermit/protocol';
import { isEffortLevel } from '@hermit/protocol';
import { isPermissionMode } from '../config.js';
import type { PermissionModeAvailability } from '../claude/settings.js';

/**
 * The two mode questions are deliberately separate:
 *
 * - starting a run normalizes the requested mode against the settings that
 *   disable auto/bypass;
 * - leaving plan picks the CLI's plan-exit target (bypass when the session has
 *   the bypass fact, otherwise auto, otherwise acceptEdits).
 *
 * Mixing them made an auto-disabled session fall back to acceptEdits at launch,
 * which is wider than the CLI's default.
 */

export interface StoredSessionMode {
  permissionMode?: PermissionMode | null;
  planBaseMode?: PermissionMode | null;
  bypassAvailable?: boolean;
}

export interface ObservedSessionMode {
  mode: string | null;
  planBaseMode?: PermissionMode | null;
  bypassAvailable?: boolean;
}

export interface ResolvedSessionMode {
  mode: PermissionMode;
  base: PermissionMode | null;
  bypassAvailable: boolean;
}

function validBase(value: PermissionMode | null | undefined): PermissionMode | null {
  return value && value !== 'plan' ? value : null;
}

export function normalizeStartMode(
  requested: PermissionMode,
  availability: PermissionModeAvailability,
): PermissionMode {
  if (requested === 'bypassPermissions') {
    if (!availability.bypassDisabled) return 'bypassPermissions';
    return availability.autoDisabled ? 'default' : 'auto';
  }
  if (requested === 'auto') return availability.autoDisabled ? 'default' : 'auto';
  return requested;
}

/**
 * Bypass is a session fact: a bypass base under plan counts even though the
 * CLI never ran the session in bypass, because the user explicitly chose it
 * before entering plan and the plan approval should be able to resume it.
 */
export function startBypassAvailable(mode: PermissionMode, base: PermissionMode | null): boolean {
  return mode === 'bypassPermissions' || base === 'bypassPermissions';
}

/**
 * Choose the mode for an existing session. A stored Hermit choice wins over
 * the transcript; the client's value is only a fallback. A client that is
 * entering plan may send it before the `set_session_mode` write lands, so a
 * plan request is honored and uses the stored mode as its base.
 */
export function resolveSessionMode(input: {
  stored?: StoredSessionMode | null;
  known?: PermissionMode | string | null;
  observed?: ObservedSessionMode | null;
  requested: PermissionMode;
  requestedBase?: PermissionMode | null;
  availability: PermissionModeAvailability;
}): ResolvedSessionMode {
  const storedMode = isPermissionMode(input.stored?.permissionMode) ? input.stored.permissionMode : null;
  const knownMode = isPermissionMode(input.known) ? input.known : null;
  const observedMode = isPermissionMode(input.observed?.mode) ? input.observed.mode : null;
  const storedBase = validBase(input.stored?.planBaseMode);
  const observedBase = validBase(input.observed?.planBaseMode);
  const requestedBase = validBase(input.requestedBase);

  const requestedPlan = input.requested === 'plan' && storedMode !== 'plan';
  let mode: PermissionMode;
  let base: PermissionMode | null;
  if (requestedPlan) {
    mode = 'plan';
    // A plan observation has no usable base of its own; use the base the
    // transcript recorded beside it instead of letting the plan value fall
    // through to the default. The client's requested base is only a last
    // resort: the server's stored/observed history wins.
    base =
      validBase(storedMode) ??
      validBase(knownMode) ??
      validBase(observedMode) ??
      observedBase ??
      requestedBase ??
      'default';
  } else {
    mode = storedMode ?? knownMode ?? observedMode ?? input.requested;
    base = mode === 'plan' ? (storedBase ?? observedBase ?? requestedBase ?? 'default') : null;
  }

  mode = normalizeStartMode(mode, input.availability);
  if (mode === 'plan') {
    if (base) base = normalizeStartMode(base, input.availability);
    if (!validBase(base)) base = 'default';
  } else {
    base = null;
  }

  const bypassAvailable =
    input.stored?.bypassAvailable === true ||
    input.observed?.bypassAvailable === true ||
    startBypassAvailable(mode, base);

  return { mode, base, bypassAvailable };
}

/**
 * The target Claude Code uses when leaving plan. bypass is a session fact, not
 * merely the mode immediately before plan; auto falls back to acceptEdits when
 * the settings disable auto. This is intentionally not `normalizeStartMode`:
 * the CLI uses two different fallback tables.
 */
export function planResumeMode(bypassAvailable: boolean, availability: PermissionModeAvailability): PermissionMode {
  if (bypassAvailable && !availability.bypassDisabled) return 'bypassPermissions';
  if (!availability.autoDisabled) return 'auto';
  return 'acceptEdits';
}

/**
 * The approve choices a plan card may offer. The CLI's raw plan is empty in a
 * few cases (fork slug drift, a model that exits without writing the file); the
 * CLI then only switches back to default, so the card must not widen it just
 * because Hermit recovered text for display.
 */
export function buildPlanApprovalOptions(
  planEmpty: boolean,
  bypassAvailable: boolean,
  availability: PermissionModeAvailability,
): PlanApprovalOption[] {
  if (planEmpty) return [{ id: 'primary', targetMode: 'default' }];
  const primary = planResumeMode(bypassAvailable, availability);
  return [
    { id: 'primary', targetMode: primary },
    { id: 'secondary', targetMode: 'default' },
  ];
}

/** Whether two goal snapshots describe the same goal in the same state. */
export function sameGoalLifecycle(a: GoalState | null, b: GoalState | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.condition === b.condition &&
    a.active === b.active &&
    Boolean(a.met) === Boolean(b.met) &&
    Boolean(a.failed) === Boolean(b.failed)
  );
}

/**
 * Which permission mode a queued message should launch under. Each queued item
 * carries the mode it was typed under, but a queue can wait long enough for the
 * user to change the mode, and a queue restored from disk can carry no mode at
 * all. So the order is: the mode the conversation is on now, then the item's
 * own value, then what the transcript recorded, and only then the harness default.
 */
export function resolveReleaseMode(
  known: PermissionMode | undefined,
  queued: PermissionMode | undefined,
  recorded: string | null | undefined,
): PermissionMode {
  return known ?? (isPermissionMode(queued) ? queued : isPermissionMode(recorded) ? recorded : 'default');
}

/**
 * Which effort a released message should run with. A queued item captured the
 * choice it was typed under; that wins over the current session preference so
 * the model/effort pair the user queued stays together. Missing values fall
 * back to the session choice, then to "let the CLI decide".
 */
export function resolveReleaseEffort(
  known: EffortLevel | null | undefined,
  queued: EffortLevel | null | undefined,
  recorded: EffortLevel | null | undefined,
): EffortLevel | null {
  if (queued === null || isEffortLevel(queued)) return queued;
  if (known === null || isEffortLevel(known)) return known;
  if (recorded === null || isEffortLevel(recorded)) return recorded;
  return null;
}
