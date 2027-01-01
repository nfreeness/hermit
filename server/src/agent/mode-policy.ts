import type { GoalState, PermissionMode, PlanApprovalOption } from '@hermit/protocol';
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

interface StoredSessionMode {
  permissionMode?: PermissionMode | null;
  planBaseMode?: PermissionMode | null;
  bypassAvailable?: boolean;
}

export interface ObservedSessionMode {
  mode: string | null;
  planBaseMode?: PermissionMode | null;
  bypassAvailable?: boolean;
}

interface ResolvedSessionMode {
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
 * Choose the mode for an existing session. Hermit's own choice wins over the
 * transcript; the client's value is only a fallback. `known` is the choice
 * this process is already running under, and it outranks the stored value:
 * the file write is asynchronous, so a start that follows a mode change can
 * still read the old mode from disk. A client that is entering plan may send
 * it before the `set_session_mode` write lands, so a plan request is honored
 * and uses the live mode as its base.
 */
export function resolveSessionMode(input: {
  stored?: StoredSessionMode | null;
  known?: PermissionMode | string | null;
  observed?: ObservedSessionMode | null;
  requested: PermissionMode;
  requestedBase?: PermissionMode | null;
  availability: PermissionModeAvailability;
  /**
   * The modes the session's own runtime can run. A stored/observed value
   * outside this list is treated as absent — an upgraded session may still
   * carry a mode its backend dropped (Codex lost `auto`), and replaying it
   * would make every send fail. The client's explicit request is validated at
   * the run boundary, not here.
   */
  supportedModes?: PermissionMode[];
}): ResolvedSessionMode {
  const usable = (mode: PermissionMode | null): PermissionMode | null =>
    mode && (!input.supportedModes || input.supportedModes.includes(mode)) ? mode : null;
  const storedMode = usable(isPermissionMode(input.stored?.permissionMode) ? input.stored.permissionMode : null);
  const knownMode = usable(isPermissionMode(input.known) ? input.known : null);
  const observedMode = usable(isPermissionMode(input.observed?.mode) ? input.observed.mode : null);
  const storedBase = usable(validBase(input.stored?.planBaseMode));
  const observedBase = usable(validBase(input.observed?.planBaseMode));
  const requestedBase = usable(validBase(input.requestedBase));
  // If the client's mode is not runnable here, resolution falls back to the
  // runtime's default; the caller still rejects the explicit request.
  const requestedMode = usable(input.requested) ?? usable('default') ?? input.requested;

  // The in-process choice is newer than the file whenever both exist: every
  // stored write follows a `sessionModes` update, and the write may still be
  // in flight when the next start resolves.
  const currentMode = knownMode ?? storedMode;
  const requestedPlan = input.requested === 'plan' && currentMode !== 'plan';
  let mode: PermissionMode;
  let base: PermissionMode | null;
  if (requestedPlan) {
    mode = 'plan';
    // A plan observation has no usable base of its own; use the base the
    // transcript recorded beside it instead of letting the plan value fall
    // through to the default. The client's requested base is only a last
    // resort: the server's stored/observed history wins.
    base =
      validBase(knownMode) ??
      validBase(storedMode) ??
      validBase(observedMode) ??
      observedBase ??
      requestedBase ??
      'default';
  } else {
    mode = currentMode ?? observedMode ?? requestedMode;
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
    Boolean(a.failed) === Boolean(b.failed) &&
    Boolean(a.paused) === Boolean(b.paused) &&
    Boolean(a.blocked) === Boolean(b.blocked) &&
    a.limited === b.limited &&
    a.tokenBudget === b.tokenBudget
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
  known: string | null | undefined,
  queued: string | null | undefined,
  recorded: string | null | undefined,
): string | null {
  // Every non-undefined value is a valid effort now, including the explicit
  // `null` ("no override"), so the first captured value wins.
  if (queued !== undefined) return queued;
  if (known !== undefined) return known;
  if (recorded !== undefined) return recorded;
  return null;
}

/**
 * Which tri-state boolean option (fast mode, Ultracode) a released message
 * should launch under. Same order as effort: the queued snapshot keeps the
 * model/option pair, then the session's latest choice, then what was recorded;
 * an explicit `null` means "no override" and is a captured value.
 */
export function resolveReleaseBoolean(
  known: boolean | null | undefined,
  queued: boolean | null | undefined,
  recorded: boolean | null | undefined,
): boolean | null {
  if (queued !== undefined) return queued;
  if (known !== undefined) return known;
  if (recorded !== undefined) return recorded;
  return null;
}
