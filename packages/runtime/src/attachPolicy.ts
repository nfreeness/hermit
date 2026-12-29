/**
 * Pure attach / recovery policy for the desktop shell's `LocalServer`.
 *
 * No Electron or filesystem imports so `tests/unit/desktopLifecycle.test.ts`
 * can exercise the decision table directly. All lifecycle timings come from
 * this one block: the startup grace and the readiness wait share the same
 * constant, so "still starting" can never be misread as "stuck" while inside
 * the grace window (the deadline is `startedAt + STARTUP_GRACE_MS`, never a
 * second stand-alone poll cap).
 */

import { resolveSignalTarget, type ClaimStatus, type HostPlatform } from '@hermit/platform';

export type { ClaimStatus };

export type ProbeResult = 'hermit' | 'unauthorized' | 'foreign' | 'down' | 'shuttingDown';

/** How long a newly started server may take before it is treated as stuck. */
export const STARTUP_GRACE_MS = 30_000;
/** How long a draining server gets to finish before startup gives up. */
export const DRAIN_WAIT_MS = 8_000;
/** Graceful shutdown budget of an unresponsive server (SIGTERM → recheck). */
export const UNRESPONSIVE_TERM_WAIT_MS = 8_000;
/** Budget after SIGKILL before giving up on the process disappearing. */
export const UNRESPONSIVE_KILL_WAIT_MS = 2_000;
/** How long a shell waits for a server to exit after the stop API accepted. */
export const STOP_WAIT_MS = 10_000;
/** Graceful budget for the old-server signal fallback. */
export const SIGNAL_TERM_WAIT_MS = 8_000;
/** Budget after the fallback escalates to SIGKILL. */
export const SIGNAL_KILL_WAIT_MS = 2_000;
/** Short HTTP timeout for the stop API and capability probe. */
export const STOP_API_TIMEOUT_MS = 3_000;
export const CAPABILITIES_TIMEOUT_MS = 1_500;
/** Liveness poll interval for an adopted server. */
export const ADOPTED_WATCH_INTERVAL_MS = 10_000;
/** Readiness / drain / exit poll interval. */
export const WAIT_POLL_MS = 150;
/** Minimum gap between throttled `server_health_failed` warnings. */
export const HEALTH_FAILED_LOG_INTERVAL_MS = 60_000;

/** Epoch ms at which a booting server stops being "still starting". */
export function bootWaitDeadlineMs(startedAtMs: number): number {
  return startedAtMs + STARTUP_GRACE_MS;
}

/** Remaining startup grace; 0 once the deadline has been reached. */
export function bootWaitRemainingMs(startedAtMs: number, nowMs: number): number {
  if (!Number.isFinite(startedAtMs)) return 0;
  return Math.max(0, bootWaitDeadlineMs(startedAtMs) - nowMs);
}

/** True only when the process started inside the startup grace window. */
export function withinBootGrace(startedAtMs: number | undefined, nowMs: number): boolean {
  return startedAtMs !== undefined && Number.isFinite(startedAtMs) && nowMs < bootWaitDeadlineMs(startedAtMs);
}

export type AttachFailureReason = 'token_mismatch' | 'port_foreign' | 'port_hermit' | 'drain_timeout' | 'unverifiable';

export interface AttachClaimView {
  owner: 'instance' | 'lock';
  /** `live` from verified identity; `unverifiable` when `ps` could not tell. */
  status: 'live' | 'unverifiable';
  pid: number;
  /** Port to probe for this claim. */
  port: number;
  buildId?: string;
  bootId?: string;
  processStart?: string;
  startedAt?: string;
  /** Epoch ms of process start (`lstart` or recorded `startedAt`). */
  startedAtMs?: number;
}

export type AttachDecision =
  | {
      action: 'adopt';
      owner: 'instance' | 'lock' | 'unverifiable';
      pid: number;
      port: number;
      buildId?: string;
      bootId?: string;
      processStart?: string;
      startedAt?: string;
    }
  | {
      action: 'wait';
      reason: 'boot' | 'drain';
      port: number;
      pid?: number;
      deadlineMs: number;
      waitMs: number;
    }
  | {
      action: 'recover_unresponsive';
      pid: number;
      port: number;
      processStart?: string;
      bootId?: string;
      startedAt?: string;
    }
  | { action: 'spawn'; port: number }
  | { action: 'fail'; reason: AttachFailureReason; port: number; pid?: number };

function claimIdentity(
  input: AttachClaimView,
): Pick<Extract<AttachDecision, { action: 'adopt' }>, 'buildId' | 'bootId' | 'processStart' | 'startedAt'> {
  return {
    ...(input.buildId ? { buildId: input.buildId } : {}),
    ...(input.bootId ? { bootId: input.bootId } : {}),
    ...(input.processStart ? { processStart: input.processStart } : {}),
    ...(input.startedAt ? { startedAt: input.startedAt } : {}),
  };
}

/**
 * Decision for a recorded process that identity checks still see as live (or
 * unverifiable) on its port. `probe` and `healthPid` come from the health
 * response for that port.
 */
export function decideExistingClaim(
  input: AttachClaimView & { probe: ProbeResult; healthPid?: number; nowMs: number },
): AttachDecision {
  const { port, pid, probe, nowMs } = input;
  const owner = input.status === 'unverifiable' ? 'unverifiable' : input.owner;

  if (probe === 'hermit') {
    if (input.healthPid !== undefined && input.healthPid !== pid) {
      // Something else answers on the recorded port: never adopt or kill it as
      // if it were our recorded process.
      return { action: 'fail', reason: 'port_hermit', port, pid };
    }
    return { action: 'adopt', owner, pid, port, ...claimIdentity(input) };
  }
  if (probe === 'unauthorized') {
    // The token file and the live server disagree. Never kill or delete here:
    // the user must decide which key is right.
    return { action: 'fail', reason: 'token_mismatch', port, pid };
  }
  if (probe === 'foreign') {
    return { action: 'fail', reason: 'port_foreign', port, pid };
  }
  if (probe === 'shuttingDown') {
    return {
      action: 'wait',
      reason: 'drain',
      port,
      pid,
      deadlineMs: nowMs + DRAIN_WAIT_MS,
      waitMs: DRAIN_WAIT_MS,
    };
  }
  // probe === 'down'
  if (input.status === 'unverifiable') {
    // A live pid we cannot identify is never killed: conservative failure.
    return { action: 'fail', reason: 'unverifiable', port, pid };
  }
  const startedAtMs = input.startedAtMs;
  if (startedAtMs === undefined || !Number.isFinite(startedAtMs)) {
    // Without a start time the grace window cannot be proven: never kill.
    return { action: 'fail', reason: 'unverifiable', port, pid };
  }
  if (!withinBootGrace(startedAtMs, nowMs)) {
    return {
      action: 'recover_unresponsive',
      pid,
      port,
      ...(input.processStart ? { processStart: input.processStart } : {}),
      ...(input.bootId ? { bootId: input.bootId } : {}),
      ...(input.startedAt ? { startedAt: input.startedAt } : {}),
    };
  }
  const deadlineMs = bootWaitDeadlineMs(startedAtMs);
  return {
    action: 'wait',
    reason: 'boot',
    port,
    pid,
    deadlineMs,
    waitMs: Math.max(0, deadlineMs - nowMs),
  };
}

/**
 * Decision when no live/unverifiable claim owns the configured port:
 * another Hermit on the port is never adopted, a foreign listener is never
 * touched, a draining Hermit is waited out, and a free port is spawned.
 */
export function decideUnclaimedPort(input: {
  probe: ProbeResult;
  port: number;
  healthPid?: number;
  nowMs: number;
}): AttachDecision {
  const { probe, port, nowMs } = input;
  if (probe === 'hermit' || probe === 'unauthorized') {
    return {
      action: 'fail',
      reason: 'port_hermit',
      port,
      ...(input.healthPid !== undefined ? { pid: input.healthPid } : {}),
    };
  }
  if (probe === 'foreign') {
    return { action: 'fail', reason: 'port_foreign', port };
  }
  if (probe === 'shuttingDown') {
    return {
      action: 'wait',
      reason: 'drain',
      port,
      ...(input.healthPid !== undefined ? { pid: input.healthPid } : {}),
      deadlineMs: nowMs + DRAIN_WAIT_MS,
      waitMs: DRAIN_WAIT_MS,
    };
  }
  return { action: 'spawn', port };
}

/**
 * Which stale ownership files can be proven stale and removed. A live or
 * unverifiable holder is never listed here.
 */
export function planStaleCleanup(input: { instanceStatus: ClaimStatus | null; lockStatus: ClaimStatus | null }): {
  clearInstance: boolean;
  clearLock: boolean;
} {
  return {
    clearInstance: input.instanceStatus === 'stale',
    clearLock: input.lockStatus === 'stale',
  };
}

export type AdoptedLossDecision = 'keep_watching' | 'warn_unverifiable' | 'stopped' | 'recover';

/**
 * What the adopted-server watch should do for one tick. A matching explicit
 * stop marker always wins: the shell enters `stopped` and never auto-restarts.
 */
export function decideAdoptedLoss(status: ClaimStatus, markerMatched: boolean): AdoptedLossDecision {
  if (status === 'live') return 'keep_watching';
  if (status === 'unverifiable') return 'warn_unverifiable';
  return markerMatched ? 'stopped' : 'recover';
}

/**
 * Signal target for a verified process. Only a process that leads its own
 * group (`pgid === pid`) is signalled as a group (`-pid`); otherwise only the
 * single pid is touched so an unrelated group is never hit.
 */
export function stopSignalTarget(
  pid: number,
  pgid: number | null | undefined,
  platform: HostPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
): number {
  return resolveSignalTarget(pid, pgid, platform);
}

/** Whether the health payload's boot id still matches the recorded one. */
export function bootIdMatches(recorded: string | undefined, live: string | undefined): boolean {
  return !recorded || !live || recorded === live;
}
