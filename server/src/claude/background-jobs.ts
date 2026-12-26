import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CLAUDE_CONFIG_DIR } from '../config.js';
import { sanitizeEnv } from '../process/claude-spawn.js';
import { claudeBinary } from './extensions.js';

/**
 * Claude Code background sessions live under `<config>/jobs/<shortId>`. A
 * plain `--resume` is refused while the job exists — including after the job
 * finished (`state: "done"`) — and only a stopped job releases the transcript
 * to a foreground process. Hermit reads the same ownership before it tries to
 * resume, instead of spawning a CLI that exits with code 1.
 */
const JOBS_DIR = path.join(CLAUDE_CONFIG_DIR, 'jobs');
const CACHE_MS = 400;
const SHORT_ID = /^[0-9a-f]{8}$/i;

export type BackgroundJobStateClass = 'working' | 'blocked' | 'done' | 'stopped' | 'unreadable';
export type BackgroundJobPhase = 'running' | 'blocked' | 'finished';
export type BackgroundJobAction = 'stop' | 'release';

export interface JobSnapshot {
  shortId: string;
  sessionId: string;
  /**
   * Raw CLI state class. A `done` job can still have active background tasks
   * (`inFlight.tasks`/`queued` > 0); its `phase`/`action` are then
   * `running`/`stop` (stopping it removes the exited job with `claude rm`), and
   * only a `done` job with no active tasks is `finished`/`release`.
   */
  stateClass: BackgroundJobStateClass;
  /** Null for a stopped job (it owns nothing). */
  phase: BackgroundJobPhase | null;
  action: BackgroundJobAction | null;
  blocked: boolean;
  unreadable: boolean;
  cwd?: string | null;
}

export type BackgroundJobScan = { ok: true; jobs: JobSnapshot[] } | { ok: false; reason: string };

function nonEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return false;
}

function payloadCwd(state: Record<string, unknown>): string | null {
  for (const key of ['cwd', 'worktreePath', 'projectPath']) {
    const value = state[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/**
 * A job whose turn ended (`state: "done"`) can still have background work in
 * flight, e.g. a `run_in_background` Bash task that outlives the turn:
 * `inFlight.tasks > 0`. `inFlight.queued > 0` is pending work as well. The
 * `fan` list keeps completed entries (with `doneAt`), so its length is not an
 * activity signal. Older jobs without `inFlight` and malformed fields are
 * treated as having no active work instead of inventing a running job.
 */
function hasActiveBackgroundTasks(state: Record<string, unknown>): boolean {
  const inFlight = state.inFlight;
  if (!inFlight || typeof inFlight !== 'object' || Array.isArray(inFlight)) return false;
  const { tasks, queued } = inFlight as Record<string, unknown>;
  const positive = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value) && value > 0;
  return positive(tasks) || positive(queued);
}

/** Raw scan of the jobs directory; never creates or modifies files. */
export function scanBackgroundJobs(jobsDir: string): BackgroundJobScan {
  let names: string[];
  try {
    names = readdirSync(jobsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, jobs: [] };
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const jobs: JobSnapshot[] = [];
  for (const name of names) {
    if (!SHORT_ID.test(name)) continue;
    const shortId = name.toLowerCase();
    const dir = path.join(jobsDir, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    let parsed: Record<string, unknown> | null = null;
    try {
      const parsedValue: unknown = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8'));
      if (parsedValue && typeof parsedValue === 'object' && !Array.isArray(parsedValue)) {
        parsed = parsedValue as Record<string, unknown>;
      }
    } catch {
      // Missing, mid-write or unreadable state: the job directory still exists.
    }
    if (!parsed) {
      jobs.push({
        shortId,
        sessionId: shortId,
        stateClass: 'unreadable',
        phase: 'running',
        action: 'stop',
        blocked: false,
        unreadable: true,
        cwd: null,
      });
      continue;
    }
    const sessionIdRaw =
      typeof parsed.sessionId === 'string' && parsed.sessionId.trim()
        ? parsed.sessionId.trim()
        : typeof parsed.resumeSessionId === 'string' && parsed.resumeSessionId.trim()
          ? parsed.resumeSessionId.trim()
          : null;
    const cwd = payloadCwd(parsed);
    const rawState = typeof parsed.state === 'string' ? parsed.state : '';
    const knownState =
      rawState === 'working' || rawState === 'blocked' || rawState === 'done' || rawState === 'stopped';
    if (!sessionIdRaw || !knownState) {
      jobs.push({
        shortId,
        sessionId: sessionIdRaw ?? shortId,
        stateClass: 'unreadable',
        phase: 'running',
        action: 'stop',
        blocked: false,
        unreadable: true,
        cwd,
      });
      continue;
    }
    if (rawState === 'stopped') {
      jobs.push({
        shortId,
        sessionId: sessionIdRaw,
        stateClass: 'stopped',
        phase: null,
        action: null,
        blocked: false,
        unreadable: false,
        cwd,
      });
      continue;
    }
    if (rawState === 'done') {
      const active = hasActiveBackgroundTasks(parsed);
      jobs.push({
        shortId,
        sessionId: sessionIdRaw,
        stateClass: 'done',
        phase: active ? 'running' : 'finished',
        action: active ? 'stop' : 'release',
        blocked: false,
        unreadable: false,
        cwd,
      });
      continue;
    }
    const blocked =
      rawState === 'blocked' ||
      parsed.tempo === 'blocked' ||
      nonEmptyValue(parsed.needs) ||
      nonEmptyValue(parsed.needsAsk) ||
      nonEmptyValue(parsed.block);
    jobs.push({
      shortId,
      sessionId: sessionIdRaw,
      stateClass: blocked ? 'blocked' : 'working',
      phase: blocked ? 'blocked' : 'running',
      action: 'stop',
      blocked,
      unreadable: false,
      cwd,
    });
  }
  jobs.sort((a, b) => a.shortId.localeCompare(b.shortId));
  return { ok: true, jobs };
}

/** Stable key of the full job snapshot (state changes, not just id sets). */
export function jobSnapshotKey(jobs: readonly JobSnapshot[]): string {
  return [...jobs]
    .sort((a, b) => a.shortId.localeCompare(b.shortId))
    .map(
      (job) =>
        `${job.shortId}:${job.sessionId}:${job.stateClass}:${job.phase ?? '-'}:${job.action ?? '-'}:${job.blocked ? 1 : 0}:${job.unreadable ? 1 : 0}`,
    )
    .join('|');
}

export function jobsForSession(jobs: readonly JobSnapshot[], sessionId: string): JobSnapshot[] {
  const lower = sessionId.toLowerCase();
  const short = lower.slice(0, 8);
  return jobs.filter(
    (job) => job.sessionId.toLowerCase() === lower || (job.unreadable && job.sessionId.toLowerCase() === short),
  );
}

export interface SessionJobAggregate {
  phase: BackgroundJobPhase;
  action: BackgroundJobAction;
  blocked: boolean;
  jobs: JobSnapshot[];
}

/**
 * Aggregate one session's jobs: running/unreadable (including a done job with
 * active background tasks) beats blocked beats finished; stopped and absent
 * jobs own nothing.
 */
export function aggregateBackgroundJobs(jobs: readonly JobSnapshot[]): SessionJobAggregate | null {
  const active = jobs.filter((job) => job.phase !== null);
  if (active.length === 0) return null;
  const running = active.filter((job) => job.phase === 'running');
  const blocked = active.filter((job) => job.phase === 'blocked');
  const finished = active.filter((job) => job.phase === 'finished');
  if (running.length > 0) {
    return { phase: 'running', action: 'stop', blocked: false, jobs: active };
  }
  if (blocked.length > 0) {
    return { phase: 'blocked', action: 'stop', blocked: true, jobs: active };
  }
  return { phase: 'finished', action: 'release', blocked: false, jobs: finished };
}

let cached: { at: number; jobsDir: string; result: BackgroundJobScan } | null = null;

export function scanBackgroundJobsCached(jobsDir = JOBS_DIR): BackgroundJobScan {
  const now = Date.now();
  if (cached && cached.jobsDir === jobsDir && now - cached.at < CACHE_MS) return cached.result;
  cached = { at: now, jobsDir, result: scanBackgroundJobs(jobsDir) };
  return cached.result;
}

/** Rescan now, so a caller that reacts to an ownership change sees it. */
export function refreshBackgroundJobs(jobsDir = JOBS_DIR): BackgroundJobScan {
  cached = { at: Date.now(), jobsDir, result: scanBackgroundJobs(jobsDir) };
  return cached.result;
}

/** Short ids of background jobs that still own their conversation. */
export function backgroundOwnedIds(jobsDir: string): Set<string> {
  const owned = new Set<string>();
  const scan = scanBackgroundJobs(jobsDir);
  if (!scan.ok) return owned;
  for (const job of scan.jobs) {
    if (job.stateClass !== 'stopped') owned.add(job.shortId);
  }
  return owned;
}

export type BackgroundActionFailure = 'session_background_dirty' | 'session_background_action_failed';

export type BackgroundJobCommand = 'rm' | 'stop';

export interface BackgroundActionJobResult {
  shortId: string;
  ok: boolean;
  code?: BackgroundActionFailure;
  /** CLI command actually used for this target; absent when the target is refused before the CLI runs. */
  command?: BackgroundJobCommand;
  /** CLI exit code; null when the CLI did not report one (timeout, missing cwd or spawn failure). */
  exitCode?: number | null;
  /** Time spent on the CLI call for this target, in milliseconds. */
  durationMs?: number;
}

export interface BackgroundActionOptions {
  jobsDir?: string;
  /** Test seam: override the CLI binary. */
  binary?: string;
  timeoutMs?: number;
}

function runClaudeCli(
  binary: string,
  args: string[],
  options: { cwd?: string | null; configDir: string; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let cwd = options.cwd ?? undefined;
    if (cwd && !existsSync(cwd)) {
      resolve({ code: null, stdout: '', stderr: '', error: 'job cwd does not exist' });
      return;
    }
    if (!cwd) cwd = undefined;
    const env = sanitizeEnv({ ...process.env, CLAUDE_CONFIG_DIR: options.configDir });
    execFile(
      binary,
      args,
      {
        ...(cwd ? { cwd } : {}),
        env,
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const rawCode = (error as { code?: unknown }).code;
        const exitCode = typeof rawCode === 'number' ? rawCode : null;
        resolve({
          code: exitCode,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          error: error.message,
        });
      },
    );
  });
}

function isDirtyOutput(result: { stdout: string; stderr: string }): boolean {
  const text = `${result.stdout}\n${result.stderr}`;
  return /\bkept\s/.test(text) || text.includes('uncommitted changes');
}

/**
 * Execute stop/release for the given targets. Targets are re-validated against
 * the action: release only runs against finished jobs, and stop only against
 * running/blocked jobs (including a `done` job that still has active background
 * tasks).
 *
 * CLI semantics (observed on `claude --bg` jobs): `claude stop` stops a live
 * session (its daemon), but on a `done` job it only settles the daemon and
 * hands the background shells off to `adopt.json`, leaving `state.json` and the
 * job directory in place. `claude rm` removes an already-exited session — the
 * job directory disappears and its background shells are terminated — so a
 * `done` job with active tasks is stopped with `rm` (same native command as
 * release), not with `stop`. One job failing does not prevent the others from
 * running; the aggregate result is the most specific failure (dirty beats
 * action_failed).
 */
export async function runBackgroundJobAction(
  action: BackgroundJobAction,
  targets: readonly JobSnapshot[],
  options: BackgroundActionOptions = {},
): Promise<{ ok: boolean; code?: BackgroundActionFailure; results: BackgroundActionJobResult[] }> {
  const jobsDir = options.jobsDir ?? JOBS_DIR;
  const configDir = path.dirname(jobsDir);
  const binary = options.binary ?? claudeBinary();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const results: BackgroundActionJobResult[] = [];
  let sawDirty = false;
  let sawFailed = false;

  for (const target of targets) {
    if (!SHORT_ID.test(target.shortId)) {
      results.push({ shortId: target.shortId, ok: false, code: 'session_background_action_failed' });
      sawFailed = true;
      continue;
    }
    const allowed =
      action === 'release' ? target.phase === 'finished' : target.phase === 'running' || target.phase === 'blocked';
    if (!allowed) {
      results.push({ shortId: target.shortId, ok: false, code: 'session_background_action_failed' });
      sawFailed = true;
      continue;
    }
    // A stop target whose CLI state is `done` is an exited session with active
    // background tasks; `rm` is the CLI command that removes it. Live targets
    // (working/blocked/unreadable) and release targets keep their semantics.
    const remove = action === 'release' || target.stateClass === 'done';
    const command = remove ? 'rm' : 'stop';
    const startedAt = Date.now();
    const run = await runClaudeCli(binary, [command, target.shortId], {
      cwd: target.cwd ?? null,
      configDir,
      timeoutMs,
    });
    const durationMs = Date.now() - startedAt;
    const executed = { command, exitCode: run.code, durationMs } as const;
    if (run.code !== 0) {
      if (remove && isDirtyOutput(run)) {
        results.push({ shortId: target.shortId, ok: false, code: 'session_background_dirty', ...executed });
        sawDirty = true;
      } else {
        results.push({ shortId: target.shortId, ok: false, code: 'session_background_action_failed', ...executed });
        sawFailed = true;
      }
      continue;
    }
    const after = scanBackgroundJobs(jobsDir);
    const entry = after.ok ? after.jobs.find((job) => job.shortId === target.shortId) : undefined;
    if (remove) {
      const ok = after.ok && entry === undefined;
      results.push(
        ok
          ? { shortId: target.shortId, ok: true, ...executed }
          : { shortId: target.shortId, ok: false, code: 'session_background_action_failed', ...executed },
      );
      if (!ok) sawFailed = true;
    } else {
      const ok = after.ok && (entry === undefined || entry.stateClass === 'stopped');
      results.push(
        ok
          ? { shortId: target.shortId, ok: true, ...executed }
          : { shortId: target.shortId, ok: false, code: 'session_background_action_failed', ...executed },
      );
      if (!ok) sawFailed = true;
    }
  }

  if (sawDirty) return { ok: false, code: 'session_background_dirty', results };
  if (sawFailed) return { ok: false, code: 'session_background_action_failed', results };
  return { ok: true, results };
}
