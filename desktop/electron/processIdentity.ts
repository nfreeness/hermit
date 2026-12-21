import { execFileSync } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';

/**
 * Process identity checks for desktop ownership files (`server.json`,
 * `instance.lock`).
 *
 * Mirrors the server's rules in `server/src/process/command.ts`,
 * `server/src/process/tree.ts` and `server/src/state/instance.ts`; the desktop
 * bundle cannot import server sources at runtime. `tests/unit/desktopIdentity.test.ts`
 * checks the two sides agree, and `desktop/scripts/install.mjs` imports this
 * module directly so the installer does not keep a third copy.
 */

export interface ProcessIdentity {
  /** `ps -o lstart=` start time: the stable identity of a pid. */
  lstart: string;
  command: string;
}

/** `lstart` has second precision; `startedAt` is taken slightly after exec. */
export const IDENTITY_START_SLACK_MS = 10_000;

const LSTART_PATTERN = String.raw`\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}`;
const PS_IDENTITY_LINE = new RegExp(`^\\s*(${LSTART_PATTERN})\\s+(.*)$`);
const PS_TIMEOUT_MS = 2_000;
const PS_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Whether a command line belongs to a Hermit server process. Accepts the
 * relative `pnpm dev|start` form (`tsx src/index.ts`, whose process command
 * names the tsx loader path) as well as absolute and packaged entries.
 */
export function isHermitServerCommand(command: string): boolean {
  const normalized = command.replace(/\s+/g, ' ');
  const namesServerEntry = /(?:^|\s)(?:\S*\/)?src\/index\.ts(?:\s|$)/.test(normalized);
  if (!namesServerEntry) return false;
  if (/\btsx\b/.test(normalized)) return true;
  return /(?:^|\/)server\/src\/index\.ts(?:\s|$)/.test(normalized) && /hermit/i.test(normalized);
}

/** Epoch ms of a `ps -o lstart=` value; `ps` runs with TZ=UTC, so parse as UTC. */
export function parseLstart(lstart: string): number {
  const utc = Date.parse(`${lstart} UTC`);
  return Number.isNaN(utc) ? Date.parse(lstart) : utc;
}

/**
 * Identity of one pid via `ps -o lstart=,command=` (`LC_ALL=C`, `TZ=UTC`).
 * `null` when the pid is gone, `ps` failed, or the platform is unsupported:
 * callers cannot prove a mismatch from `null` and must stay conservative.
 */
export function processIdentityOf(pid: number): ProcessIdentity | null {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stdout = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
      maxBuffer: PS_MAX_BUFFER,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    for (const line of stdout.split('\n')) {
      const match = PS_IDENTITY_LINE.exec(line);
      if (match?.[1] && match[2] !== undefined) {
        return { lstart: match[1].replace(/\s+/g, ' '), command: match[2].trim() };
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface RecordedOwner {
  pid: number;
  /** Legacy field: process start time recorded just after spawn. */
  startedAt?: string;
  /** `ps -o lstart=` of the recorded process, when available. */
  processStart?: string;
}

export interface InstanceLockRecord extends RecordedOwner {
  bootId: string;
  startedAt: string;
}

export interface ClaimLookup {
  alive(pid: number): boolean;
  identityOf(pid: number): ProcessIdentity | null;
}

const defaultLookup: ClaimLookup = { alive: isProcessAlive, identityOf: processIdentityOf };

/**
 * `live`: the recorded process identity still matches.
 * `stale`: the pid is dead, or the live process's start time / command line
 * proves it is not the recorded owner (recycled pid).
 * `unverifiable`: the pid is alive but `ps` could not tell; callers must not
 * kill or reclaim it.
 */
export type ClaimStatus = 'live' | 'stale' | 'unverifiable';

export function recordedProcessStatus(
  record: RecordedOwner,
  options: { requireHermitCommand: boolean },
  lookup: ClaimLookup = defaultLookup,
): ClaimStatus {
  if (!lookup.alive(record.pid)) return 'stale';
  const live = lookup.identityOf(record.pid);
  if (!live) return 'unverifiable';
  if (options.requireHermitCommand && !isHermitServerCommand(live.command)) return 'stale';
  if (record.processStart) return live.lstart === record.processStart ? 'live' : 'stale';
  const actual = parseLstart(live.lstart);
  const recorded = record.startedAt ? Date.parse(record.startedAt) : Number.NaN;
  if (Number.isNaN(actual) || Number.isNaN(recorded)) return 'stale';
  return Math.abs(actual - recorded) <= IDENTITY_START_SLACK_MS ? 'live' : 'stale';
}

/** Parse `instance.lock` content with the same validation as the server. */
export function parseInstanceLock(raw: unknown): InstanceLockRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) return null;
  if (typeof record.bootId !== 'string' || record.bootId.length === 0) return null;
  if (typeof record.startedAt !== 'string' || Number.isNaN(Date.parse(record.startedAt))) return null;
  if (
    record.processStart !== undefined &&
    (typeof record.processStart !== 'string' || record.processStart.length === 0)
  ) {
    return null;
  }
  return {
    pid: record.pid,
    bootId: record.bootId,
    startedAt: record.startedAt,
    ...(typeof record.processStart === 'string' ? { processStart: record.processStart } : {}),
  };
}

function unlinkQuietly(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/**
 * Remove `instance.lock` only when its own recorded identity is proven stale
 * (unreadable content, dead pid, or a live process whose start time / Hermit
 * command line no longer matches). A matching or unverifiable live holder is
 * left for the server's own identity check to reclaim or reject.
 */
export function clearStaleInstanceLock(file: string, lookup: ClaimLookup = defaultLookup): void {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
    unlinkQuietly(file);
    return;
  }
  const lock = parseInstanceLock(raw);
  if (!lock) {
    unlinkQuietly(file);
    return;
  }
  const status = recordedProcessStatus(lock, { requireHermitCommand: !lock.processStart }, lookup);
  if (status === 'stale') unlinkQuietly(file);
}
