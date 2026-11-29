/**
 * Application-update state that crosses the IPC boundary.
 *
 * The renderer only needs to know which phase the updater is in, which version
 * it offers and why an action failed. Technical details (feed URLs, paths,
 * raw library errors) stay in the main process and go to `updater.log`.
 */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'ready'
  | 'error';

export type UpdateErrorCode =
  | 'offline'
  | 'check_failed'
  | 'manifest_invalid'
  | 'download_failed'
  | 'checksum'
  | 'disk_full'
  | 'permission'
  | 'install_failed'
  | 'not_in_applications';

export type UpdateOperation = 'check' | 'download' | 'install';

export interface UpdatePresentation {
  phase: UpdatePhase;
  currentVersion: string;
  version?: string;
  /** 0–100 while `downloading`; omitted in every other phase. */
  percent?: number;
  error?: UpdateErrorCode;
  /** Which action failed, so the renderer can offer the right retry. */
  failedOperation?: UpdateOperation;
  /** Monotonic per main-process session; a late snapshot never overwrites a newer one. */
  revision: number;
  /** False for dev and non-macOS builds: the rail hides the entry. */
  supported: boolean;
}

export const STARTUP_CHECK_DELAY_MS = 10_000;
/** A focus/resume event is a cheap signal; one check per half hour is enough. */
export const ACTIVITY_CHECK_INTERVAL_MS = 30 * 60_000;
const RETRY_BASE_MS = 30 * 60_000;
const RETRY_MAX_MS = 2 * 60 * 60_000;

/** Phases in which a new check must not start. */
export function isBusyPhase(phase: UpdatePhase): boolean {
  return phase === 'checking' || phase === 'downloading' || phase === 'verifying' || phase === 'installing';
}

/** Phases that deserve a rail entry. Everything else stays out of the way. */
export function isVisiblePhase(phase: UpdatePhase): boolean {
  return (
    phase === 'available' ||
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'installing' ||
    phase === 'ready' ||
    phase === 'error'
  );
}

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[] | null;
}

function parseVersion(value: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(value.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : null,
  };
}

function comparePrerelease(left: string[] | null, right: string[] | null): number {
  // A release outranks any prerelease of the same core version.
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      const diff = Number(a) - Number(b);
      if (diff !== 0) return Math.sign(diff);
      continue;
    }
    if (aNumeric) return -1;
    if (bNumeric) return 1;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

/**
 * Strict semver comparison. Returns null for a malformed version instead of
 * guessing: an invalid feed must fail closed, never look like a new release.
 */
export function compareVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  const core =
    a.major !== b.major
      ? Math.sign(a.major - b.major)
      : a.minor !== b.minor
        ? Math.sign(a.minor - b.minor)
        : Math.sign(a.patch - b.patch);
  if (core !== 0) return core;
  return comparePrerelease(a.prerelease, b.prerelease);
}

/** True only for a strictly newer, well-formed version. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const result = compareVersions(candidate, current);
  return result !== null && result > 0;
}

/**
 * Progress is monotonic and clamped. electron-updater can report a lower
 * percentage after a retry or a chunked response; a bar that jumps backwards
 * reads as a second download.
 */
export function normalizeProgress(previous: number | undefined, raw: number): number {
  const value = Number.isFinite(raw) ? Math.min(100, Math.max(0, raw)) : (previous ?? 0);
  const floor = previous ?? 0;
  return Math.round(Math.max(floor, value));
}

/**
 * Delay before the next automatic check after `attempt` failures. A stable
 * network resets the counter; a broken feed backs off to two hours.
 */
export function nextCheckDelayMs(attempt: number, random: () => number = Math.random): number {
  const step = Math.max(1, Math.trunc(attempt));
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (step - 1));
  const jitter = 1 + (random() * 0.4 - 0.2);
  return Math.round(base * jitter);
}

function textOf(error: unknown): string {
  if (error instanceof Error) return `${error.name} ${error.message} ${String(error.stack ?? '')}`;
  if (error && typeof error === 'object') {
    const value = error as Record<string, unknown>;
    return [value.code, value.message, value.error].filter((part) => typeof part === 'string').join(' ');
  }
  return String(error);
}

/**
 * A stable code the renderer can translate. Classify on the structured code
 * first and the message second; `operation` is the fallback, never the guess.
 */
export function classifyUpdateError(error: unknown, operation: UpdateOperation): UpdateErrorCode {
  const message = textOf(error);
  const code = error && typeof error === 'object' ? String((error as { code?: unknown }).code ?? '') : '';

  if (/ENOSPC|no space left/i.test(`${code} ${message}`)) return 'disk_full';
  if (/EACCES|EPERM|operation not permitted|permission denied/i.test(`${code} ${message}`)) return 'permission';
  if (/ERR_CHECKSUM_MISMATCH|checksum|sha512|invalid signature|not signed/i.test(`${code} ${message}`))
    return 'checksum';
  if (
    /ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|ERR_UPDATER_INVALID_VERSION|ERR_UPDATER_INVALID_UPDATE_INFO|ERR_UPDATER_ZIP_FILE_NOT_FOUND|not found|404/i.test(
      `${code} ${message}`,
    )
  ) {
    return 'manifest_invalid';
  }
  if (
    /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|net::ERR_|offline|network/i.test(
      `${code} ${message}`,
    )
  ) {
    return 'offline';
  }

  if (operation === 'download') return 'download_failed';
  if (operation === 'install') return 'install_failed';
  return 'check_failed';
}
