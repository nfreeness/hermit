import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { readdir as readdirAsync, readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createLogger } from '../logging/index.js';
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

export function backgroundJobsDir(): string {
  return JOBS_DIR;
}
const SHORT_ID = /^[0-9a-f]{8}$/i;
const logger = createLogger({}, 'state');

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

function parsedJob(shortId: string, parsed: Record<string, unknown> | null): JobSnapshot {
  if (!parsed) {
    return {
      shortId,
      sessionId: shortId,
      stateClass: 'unreadable',
      phase: 'running',
      action: 'stop',
      blocked: false,
      unreadable: true,
      cwd: null,
    };
  }
  const sessionIdRaw =
    typeof parsed.sessionId === 'string' && parsed.sessionId.trim()
      ? parsed.sessionId.trim()
      : typeof parsed.resumeSessionId === 'string' && parsed.resumeSessionId.trim()
        ? parsed.resumeSessionId.trim()
        : null;
  const cwd = payloadCwd(parsed);
  const rawState = typeof parsed.state === 'string' ? parsed.state : '';
  const knownState = rawState === 'working' || rawState === 'blocked' || rawState === 'done' || rawState === 'stopped';
  if (!sessionIdRaw || !knownState) {
    return {
      shortId,
      sessionId: sessionIdRaw ?? shortId,
      stateClass: 'unreadable',
      phase: 'running',
      action: 'stop',
      blocked: false,
      unreadable: true,
      cwd,
    };
  }
  if (rawState === 'stopped') {
    return {
      shortId,
      sessionId: sessionIdRaw,
      stateClass: 'stopped',
      phase: null,
      action: null,
      blocked: false,
      unreadable: false,
      cwd,
    };
  }
  if (rawState === 'done') {
    const active = hasActiveBackgroundTasks(parsed);
    return {
      shortId,
      sessionId: sessionIdRaw,
      stateClass: 'done',
      phase: active ? 'running' : 'finished',
      action: active ? 'stop' : 'release',
      blocked: false,
      unreadable: false,
      cwd,
    };
  }
  const blocked =
    rawState === 'blocked' ||
    parsed.tempo === 'blocked' ||
    nonEmptyValue(parsed.needs) ||
    nonEmptyValue(parsed.needsAsk) ||
    nonEmptyValue(parsed.block);
  return {
    shortId,
    sessionId: sessionIdRaw,
    stateClass: blocked ? 'blocked' : 'working',
    phase: blocked ? 'blocked' : 'running',
    action: 'stop',
    blocked,
    unreadable: false,
    cwd,
  };
}

function parseStateText(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsedValue: unknown = JSON.parse(raw);
    if (parsedValue && typeof parsedValue === 'object' && !Array.isArray(parsedValue)) {
      return parsedValue as Record<string, unknown>;
    }
  } catch {
    // Missing, mid-write or unreadable state: the job directory still exists.
  }
  return null;
}

// Single textual call sites for the reviewed sync census. The full sync scan
// remains for tests and backgroundOwnedIds; request/guard paths use the
// targeted `refreshBackgroundJobs(sessionId)` below.
function syncStat(file: string): { stat: Stats } | { error: NodeJS.ErrnoException } {
  try {
    return { stat: statSync(file) };
  } catch (error) {
    return { error: error as NodeJS.ErrnoException };
  }
}

function syncReaddir(dir: string): string[] {
  return readdirSync(dir);
}

function syncReadText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function fsErrorReason(error: unknown, fallback: string): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === 'string' && code ? code : fallback;
}

type JobDirRead = { ok: true; job: JobSnapshot | null } | { ok: false; reason: string };
type JobsDirCheck = { ok: true; present: boolean } | { ok: false; reason: string };

/**
 * A missing jobs root means "no jobs"; path errors (EACCES/EIO/ENOTDIR) must
 * stay fail-closed so the write guard never reads an unavailable directory as
 * "no jobs" while an external background job may still own the session.
 */
function checkJobsDirSync(jobsDir: string): JobsDirCheck {
  const result = syncStat(jobsDir);
  if ('error' in result) {
    if (result.error.code === 'ENOENT') return { ok: true, present: false };
    return { ok: false, reason: fsErrorReason(result.error, 'jobs directory unreadable') };
  }
  if (!result.stat.isDirectory()) return { ok: false, reason: 'ENOTDIR' };
  return { ok: true, present: true };
}

async function checkJobsDirAsync(jobsDir: string): Promise<JobsDirCheck> {
  try {
    const info = await statAsync(jobsDir);
    if (!info.isDirectory()) return { ok: false, reason: 'ENOTDIR' };
    return { ok: true, present: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, present: false };
    return { ok: false, reason: fsErrorReason(error, 'jobs directory unreadable') };
  }
}

function readJobDirSync(jobsDir: string, shortId: string): JobDirRead {
  const dir = path.join(jobsDir, shortId);
  const dirStat = syncStat(dir);
  if ('error' in dirStat) {
    if (dirStat.error.code === 'ENOENT') return { ok: true, job: null };
    return { ok: false, reason: fsErrorReason(dirStat.error, 'job directory unreadable') };
  }
  if (!dirStat.stat.isDirectory()) return { ok: true, job: null };
  const raw = syncReadText(path.join(dir, 'state.json'));
  return { ok: true, job: parsedJob(shortId, parseStateText(raw)) };
}

/** Raw scan of the jobs directory; never creates or modifies files. */
export function scanBackgroundJobs(jobsDir: string): BackgroundJobScan {
  let names: string[];
  try {
    names = syncReaddir(jobsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, jobs: [] };
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const jobs: JobSnapshot[] = [];
  for (const name of names) {
    if (!SHORT_ID.test(name)) continue;
    const shortId = name.toLowerCase();
    const result = readJobDirSync(jobsDir, shortId);
    if (!result.ok) return { ok: false, reason: result.reason };
    if (result.job) jobs.push(result.job);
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

let publishedSnapshot: BackgroundJobScan = { ok: false, reason: 'jobs snapshot not initialized' };
let publishedJobsDir: string | null = null;
let lastLoggedJobsState: string | null = null;
let lastTargetedDegradedLogAt = 0;
let lastTargetedFailureLogAt = 0;

interface AsyncJobCacheEntry {
  dir: string;
  key: string;
  job: JobSnapshot;
}

const asyncJobCache = new Map<string, AsyncJobCacheEntry>();
const asyncRefreshInFlight = new Map<string, Promise<BackgroundJobScan>>();
let refreshPublishHookForTests: (() => Promise<void> | void) | null = null;

/** Test seam: hold a completed display scan before it publishes its snapshot. */
export function __setJobRefreshPublishHookForTests(hook: (() => Promise<void> | void) | null): void {
  refreshPublishHookForTests = hook;
}

/** Latest published jobs snapshot; display/read paths only read this memory value. */
export function getBackgroundJobsSnapshot(): BackgroundJobScan {
  return publishedSnapshot;
}

function jobStateKey(jobs: readonly JobSnapshot[]): string {
  return `${jobSnapshotKey(jobs)}|${jobs.map((job) => job.cwd ?? '').join(',')}`;
}

function snapshotState(result: BackgroundJobScan): 'ok' | 'degraded' | 'unavailable' {
  if (!result.ok) return 'unavailable';
  return result.jobs.some((job) => job.unreadable) ? 'degraded' : 'ok';
}

function publishJobsSnapshot(
  result: BackgroundJobScan,
  source: 'watcher' | 'poll' | 'targeted',
  jobsDir: string,
): void {
  const previous = publishedSnapshot;
  const changed =
    previous.ok !== result.ok || (previous.ok && result.ok && jobStateKey(previous.jobs) !== jobStateKey(result.jobs));
  publishedSnapshot = result;
  publishedJobsDir = jobsDir;
  const state = snapshotState(result);
  if (state !== lastLoggedJobsState || changed) {
    logger.info('jobs_snapshot_refresh', {
      state,
      source,
      changed,
      ...(result.ok ? {} : { reason: result.reason.slice(0, 120) }),
    });
    if (state !== 'ok' && state !== lastLoggedJobsState) {
      logger.warn('jobs_snapshot_degraded', {
        state,
        source,
        ...(result.ok ? { reason: 'unreadable_job' } : { reason: result.reason.slice(0, 120) }),
      });
    }
    lastLoggedJobsState = state;
  }
}

async function readJobDirAsync(jobsDir: string, shortId: string): Promise<JobDirRead> {
  const dir = path.join(jobsDir, shortId);
  try {
    if (!(await statAsync(dir)).isDirectory()) return { ok: true, job: null };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, job: null };
    return { ok: false, reason: fsErrorReason(error, 'job directory unreadable') };
  }
  const stateFile = path.join(dir, 'state.json');
  let key = 'missing';
  try {
    const info = await statAsync(stateFile);
    key = `${info.mtimeMs}:${info.size}`;
  } catch {
    key = 'missing';
  }
  const cacheKey = `${jobsDir}\0${shortId}`;
  const cached = asyncJobCache.get(cacheKey);
  if (cached && cached.dir === jobsDir && cached.key === key) return { ok: true, job: cached.job };
  let raw: string | null = null;
  if (key !== 'missing') {
    try {
      raw = await readFileAsync(stateFile, 'utf8');
    } catch {
      raw = null;
    }
  }
  const job = parsedJob(shortId, parseStateText(raw));
  asyncJobCache.set(cacheKey, { dir: jobsDir, key, job });
  return { ok: true, job };
}

/**
 * Incrementally refresh the shared jobs snapshot off the hot path. Only job
 * entries whose state.json mtime/size changed are re-read; missing directories
 * drop out of the snapshot.
 */
export function refreshBackgroundJobsAsync(
  jobsDir = JOBS_DIR,
  source: 'watcher' | 'poll' | 'targeted' = 'poll',
): Promise<BackgroundJobScan> {
  const inFlight = asyncRefreshInFlight.get(jobsDir);
  if (inFlight) return inFlight;
  const run = (async (): Promise<BackgroundJobScan> => {
    let names: string[];
    try {
      names = await readdirAsync(jobsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        const empty: BackgroundJobScan = { ok: true, jobs: [] };
        publishJobsSnapshot(empty, source, jobsDir);
        return empty;
      }
      const reason = (error as NodeJS.ErrnoException)?.code ?? 'jobs directory unreadable';
      const failed: BackgroundJobScan = { ok: false, reason };
      publishJobsSnapshot(failed, source, jobsDir);
      return failed;
    }
    const seen = new Set<string>();
    const jobs: JobSnapshot[] = [];
    for (const name of names) {
      if (!SHORT_ID.test(name)) continue;
      const shortId = name.toLowerCase();
      seen.add(shortId);
      const result = await readJobDirAsync(jobsDir, shortId);
      if (!result.ok) {
        const failed: BackgroundJobScan = { ok: false, reason: result.reason };
        publishJobsSnapshot(failed, source, jobsDir);
        return failed;
      }
      if (result.job) jobs.push(result.job);
    }
    for (const key of [...asyncJobCache.keys()]) {
      if (!key.startsWith(`${jobsDir}\0`)) continue;
      const shortId = key.slice(jobsDir.length + 1);
      if (!seen.has(shortId)) asyncJobCache.delete(key);
    }
    jobs.sort((a, b) => a.shortId.localeCompare(b.shortId));
    const result: BackgroundJobScan = { ok: true, jobs };
    await refreshPublishHookForTests?.();
    publishJobsSnapshot(result, source, jobsDir);
    return result;
  })().finally(() => {
    if (asyncRefreshInFlight.get(jobsDir) === run) asyncRefreshInFlight.delete(jobsDir);
  });
  asyncRefreshInFlight.set(jobsDir, run);
  return run;
}

function targetedFailure(reason: string): BackgroundJobScan {
  const now = Date.now();
  if (now - lastTargetedFailureLogAt > 30_000) {
    lastTargetedFailureLogAt = now;
    logger.warn('jobs_snapshot_degraded', {
      state: 'unavailable',
      source: 'targeted',
      reason: reason.slice(0, 120),
    });
  }
  return { ok: false, reason };
}

function targetedCandidates(sessionId: string, jobsDir: string): Set<string> {
  const candidates = new Set<string>();
  const short = sessionId.toLowerCase().slice(0, 8);
  if (SHORT_ID.test(short)) candidates.add(short);
  if (publishedJobsDir === jobsDir && publishedSnapshot.ok) {
    for (const job of publishedSnapshot.jobs) {
      if (job.sessionId.toLowerCase() === sessionId.toLowerCase() && SHORT_ID.test(job.shortId)) {
        candidates.add(job.shortId);
      }
    }
  }
  return candidates;
}

/**
 * Targeted synchronous fresh read for the Claude write guard: reads only the
 * deterministic shortId directory plus shortIds the shared snapshot mapped to
 * this session, one state.json each; never lists the jobs directory. Missing
 * job directories are empty; root/candidate directory read errors fail closed.
 */
export function refreshBackgroundJobs(sessionId: string, jobsDir = JOBS_DIR): BackgroundJobScan {
  const root = checkJobsDirSync(jobsDir);
  if (!root.ok) return targetedFailure(root.reason);
  if (!root.present) return { ok: true, jobs: [] };
  const candidates = targetedCandidates(sessionId, jobsDir);
  const jobs: JobSnapshot[] = [];
  for (const shortId of candidates) {
    const result = readJobDirSync(jobsDir, shortId);
    if (!result.ok) return targetedFailure(result.reason);
    if (result.job) jobs.push(result.job);
  }
  jobs.sort((a, b) => a.shortId.localeCompare(b.shortId));
  if (jobs.some((job) => job.unreadable) && Date.now() - lastTargetedDegradedLogAt > 30_000) {
    lastTargetedDegradedLogAt = Date.now();
    logger.warn('jobs_snapshot_degraded', { state: 'degraded', source: 'targeted', reason: 'unreadable_job' });
  }
  return { ok: true, jobs };
}

/** Targeted async fresh read for async occupancy/guard refreshes. */
export async function readBackgroundJobsForSessionAsync(
  sessionId: string,
  jobsDir = JOBS_DIR,
): Promise<BackgroundJobScan> {
  const root = await checkJobsDirAsync(jobsDir);
  if (!root.ok) return targetedFailure(root.reason);
  if (!root.present) return { ok: true, jobs: [] };
  const candidates = targetedCandidates(sessionId, jobsDir);
  const jobs: JobSnapshot[] = [];
  for (const shortId of candidates) {
    const result = await readJobDirAsync(jobsDir, shortId);
    if (!result.ok) return targetedFailure(result.reason);
    if (result.job) jobs.push(result.job);
  }
  jobs.sort((a, b) => a.shortId.localeCompare(b.shortId));
  return { ok: true, jobs };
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
  /** CLI exit code; null when the CLI did not report one (timeout or spawn failure). */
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

async function runClaudeCli(
  binary: string,
  args: string[],
  options: { cwd?: string | null; configDir: string; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  // A job's cwd can be a worktree that was removed after its branch was
  // cleaned up. `stop`/`rm` identify the job by id and do not need that
  // directory, so fall back to home instead of failing without spawning.
  let cwd = options.cwd ?? undefined;
  if (cwd) {
    try {
      if (!(await statAsync(cwd)).isDirectory()) cwd = undefined;
    } catch {
      cwd = undefined;
    }
  }
  if (!cwd) cwd = homedir();
  return new Promise((resolve) => {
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
    const entryResult = await readJobDirAsync(jobsDir, target.shortId);
    if (!entryResult.ok) {
      results.push({ shortId: target.shortId, ok: false, code: 'session_background_action_failed', ...executed });
      sawFailed = true;
      continue;
    }
    const entry = entryResult.job ?? undefined;
    if (remove) {
      const ok = entry === undefined;
      results.push(
        ok
          ? { shortId: target.shortId, ok: true, ...executed }
          : { shortId: target.shortId, ok: false, code: 'session_background_action_failed', ...executed },
      );
      if (!ok) sawFailed = true;
    } else {
      const ok = entry === undefined || entry.stateClass === 'stopped';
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
