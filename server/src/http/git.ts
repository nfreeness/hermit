import { realpath } from 'node:fs/promises';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Router, type Response } from 'express';
import { sendError } from './errors.js';
import { requestSignal } from './request-signal.js';
import type { GitDiff, GitFile, GitStatus } from '@hermit/protocol';
import type { TranscriptSource } from '../agent/transcript.js';
import { projectRootAsync, resolveWithinAsync } from './paths.js';
import {
  CommandCanceledError,
  CommandQueueFullError,
  gitCommandRunner,
  isCommandCanceled,
  type CommandResult,
} from '../process/command-runner.js';

const MAX_DIFF = 1024 * 1024;
const GIT_CACHE_MAX_ENTRIES = 32;
const GIT_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const GIT_CACHE_TTL_MS = 2_000;

function runGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<CommandResult> {
  return gitCommandRunner.run('git', ['-C', cwd, ...args], {
    timeoutMs: options.timeoutMs ?? 15_000,
    maxBuffer: 4 * 1024 * 1024,
    signal: options.signal,
  });
}

function parseStatus(text: string): { status: GitStatus; branch?: string } {
  const files: GitFile[] = [];
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;

  for (const line of text.split('\n')) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      const header = line.slice(3);
      const upstreamMatch = /^([^.]+)\.\.\.([^\s[]+)(?:\s+\[([^\]]+)\])?/.exec(header);
      if (upstreamMatch) {
        branch = upstreamMatch[1];
        upstream = upstreamMatch[2];
        const flags = upstreamMatch[3] ?? '';
        const aheadMatch = /ahead (\d+)/.exec(flags);
        const behindMatch = /behind (\d+)/.exec(flags);
        if (aheadMatch) ahead = Number(aheadMatch[1]);
        if (behindMatch) behind = Number(behindMatch[1]);
      } else if (header.startsWith('No commits yet on ')) {
        branch = header.slice('No commits yet on '.length).trim();
      } else {
        branch = header.split('...')[0] || header;
      }
      continue;
    }
    const indexCode = line[0] ?? ' ';
    const worktreeCode = line[1] ?? ' ';
    const filePath = line.slice(3).trim();
    if (!filePath) continue;
    const staged = indexCode !== ' ' && indexCode !== '?';
    const status = (indexCode === '?' ? '?' : worktreeCode !== ' ' ? worktreeCode : indexCode).trim() || 'M';
    files.push({ path: filePath, status, staged });
  }

  return {
    status: {
      isRepo: true,
      ...(branch ? { branch } : {}),
      ...(upstream ? { upstream } : {}),
      ...(ahead !== undefined ? { ahead } : {}),
      ...(behind !== undefined ? { behind } : {}),
      files,
    },
    branch,
  };
}

function truncateDiff(diff: string): { diff: string; truncated: boolean } {
  if (diff.length <= MAX_DIFF) return { diff, truncated: false };
  return { diff: diff.slice(0, MAX_DIFF) + '\n…', truncated: true };
}

interface GitCacheEntry {
  at: number;
  bytes: number;
  value: unknown;
}

const gitCache = new Map<string, GitCacheEntry>();
const gitInflight = new Map<string, GitInflightEntry>();
const gitCacheStatsData = { hits: 0, misses: 0, evictions: 0, entries: 0, bytes: 0 };

/**
 * One shared git command for a key. The command owns its own AbortController:
 * a caller's signal only cancels that caller's wait. The subprocess is
 * aborted when every waiter has disconnected, so one window closing never
 * fails another window's request.
 */
interface GitInflightEntry {
  promise: Promise<unknown>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

export interface GitCacheStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
  inflight: number;
  runner: ReturnType<typeof gitCommandRunner.statsSnapshot>;
}

export function gitCacheStats(): GitCacheStats {
  return {
    ...gitCacheStatsData,
    entries: gitCache.size,
    bytes: [...gitCache.values()].reduce((sum, entry) => sum + entry.bytes, 0),
    inflight: gitInflight.size,
    runner: gitCommandRunner.statsSnapshot(),
  };
}

/** Drop cached git answers for one repository, or all repositories. */
export function invalidateGitCache(repoRoot?: string): void {
  if (!repoRoot) {
    gitCache.clear();
    gitInflight.clear();
    return;
  }
  const resolved = path.resolve(repoRoot);
  for (const key of [...gitCache.keys()]) {
    if (key.includes(`\u0000${resolved}\u0000`)) gitCache.delete(key);
  }
  for (const key of [...gitInflight.keys()]) {
    if (key.includes(`\u0000${resolved}\u0000`)) gitInflight.delete(key);
  }
}

async function statPart(file: string): Promise<string> {
  try {
    const info = await stat(file);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return '-';
  }
}

/**
 * Repository snapshot used as a cache key: HEAD/index identity, the checkout
 * root and (for a single-file diff) that file's stat. A changed index, HEAD,
 * root listing or target file is a different key; explicit invalidation
 * covers edits elsewhere in the worktree.
 */
async function repoSnapshot(cwd: string, target?: string): Promise<string> {
  const gitDir = path.join(cwd, '.git');
  const parts = await Promise.all([
    statPart(path.join(gitDir, 'HEAD')),
    statPart(path.join(gitDir, 'index')),
    statPart(cwd),
    target ? statPart(target) : Promise.resolve('-'),
  ]);
  return parts.join('|');
}

function storeCache(key: string, value: unknown): void {
  const bytes = Buffer.byteLength(JSON.stringify(value));
  if (bytes > GIT_CACHE_MAX_BYTES) return;
  gitCache.delete(key);
  gitCache.set(key, { at: Date.now(), bytes, value });
  while (gitCache.size > GIT_CACHE_MAX_ENTRIES || totalBytes() > GIT_CACHE_MAX_BYTES) {
    const first = gitCache.keys().next().value;
    if (first === undefined) break;
    gitCache.delete(first);
    gitCacheStatsData.evictions += 1;
  }
}

function totalBytes(): number {
  let total = 0;
  for (const entry of gitCache.values()) total += entry.bytes;
  return total;
}

/**
 * Wait for a shared command on behalf of one caller. Its own signal only
 * rejects this wait; the shared subprocess is aborted once no waiter remains.
 */
function waitForShared<T>(entry: GitInflightEntry, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let active = true;
    entry.waiters += 1;
    const onAbort = () => {
      if (!active) return;
      active = false;
      entry.waiters -= 1;
      signal.removeEventListener('abort', onAbort);
      if (entry.waiters === 0 && !entry.settled) entry.controller.abort();
      reject(new CommandCanceledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    (entry.promise as Promise<T>).then(
      (value) => {
        if (!active) return;
        active = false;
        entry.waiters -= 1;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (!active) return;
        active = false;
        entry.waiters -= 1;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Share one in-flight command per key across callers with independent waits. */
function sharedGit<T>(
  key: string,
  signal: AbortSignal,
  compute: (signal: AbortSignal) => Promise<T>,
  onResult?: (value: T) => void,
): Promise<T> {
  if (signal.aborted) return Promise.reject(new CommandCanceledError());
  let entry = gitInflight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const created: GitInflightEntry = {
      promise: Promise.resolve(),
      controller,
      waiters: 0,
      settled: false,
    };
    const promise = compute(controller.signal).then(
      (value) => {
        created.settled = true;
        if (gitInflight.get(key) === created) gitInflight.delete(key);
        onResult?.(value);
        return value;
      },
      (error: unknown) => {
        created.settled = true;
        if (gitInflight.get(key) === created) gitInflight.delete(key);
        throw error;
      },
    );
    created.promise = promise;
    gitInflight.set(key, created);
    entry = created;
  }
  return waitForShared<T>(entry, signal);
}

async function cachedGit<T>(
  key: string,
  signal: AbortSignal,
  compute: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw new CommandCanceledError();
  const hit = gitCache.get(key);
  if (hit && Date.now() - hit.at < GIT_CACHE_TTL_MS) {
    gitCacheStatsData.hits += 1;
    // Touch for LRU eviction order.
    gitCache.delete(key);
    gitCache.set(key, hit);
    return hit.value as T;
  }
  if (hit) gitCache.delete(key);
  gitCacheStatsData.misses += 1;
  return sharedGit(key, signal, compute, (value) => storeCache(key, value));
}

function sendGitError(res: Response, error: unknown): boolean {
  if (isCommandCanceled(error)) {
    if (!res.headersSent) res.status(499).end();
    return true;
  }
  if (error instanceof CommandQueueFullError) {
    if (!res.headersSent) res.status(503).json({ error: 'git 请求繁忙，请稍后重试', code: 'git_busy' });
    return true;
  }
  return false;
}

async function statusFor(cwd: string, signal: AbortSignal): Promise<GitStatus> {
  const result = await runGit(cwd, ['status', '--porcelain=v1', '-b'], { signal });
  if (result.code !== 0) {
    // git's stderr is diagnostic, not the headline: the UI shows the code's
    // translated sentence and keeps the stderr as the tooltip.
    const stderr = result.stderr.trim();
    const status: GitStatus = {
      isRepo: false,
      files: [],
      error: stderr || '不是 git 仓库',
      code: 'not_git_repo',
      ...(stderr ? { detail: stderr } : {}),
    };
    return status;
  }
  return parseStatus(result.stdout).status;
}

async function diffFor(cwd: string, relative: string | null, signal: AbortSignal): Promise<GitDiff> {
  const args = ['diff', 'HEAD', '--no-color'];
  if (relative) args.push('--', relative);
  let result = await runGit(cwd, args, { signal });

  let diff = result.stdout;
  // No HEAD yet (fresh repo) — fall back to the worktree diff.
  if (result.code !== 0 && !diff) {
    const fallbackArgs = ['diff', '--no-color'];
    if (relative) fallbackArgs.push('--', relative);
    result = await runGit(cwd, fallbackArgs, { signal });
    diff = result.stdout;
  }

  if (!diff && relative) {
    const untracked = await runGit(cwd, ['diff', '--no-color', '--no-index', '--', '/dev/null', relative], { signal });
    if (untracked.stdout) diff = untracked.stdout;
  }

  if (!diff && result.code !== 0 && result.stderr) {
    return { path: relative, diff: '', truncated: false, error: result.stderr.trim() };
  }
  const capped = truncateDiff(diff);
  return { path: relative, ...capped };
}

export function gitRouter(transcript: TranscriptSource): Router {
  const router = Router();
  const knownProjects = () => transcript.knownProjectPaths();

  router.get('/git/status', async (req, res) => {
    const cwd = await projectRootAsync(req.query.cwd, knownProjects);
    if (!cwd) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const signal = requestSignal(req, res);
    try {
      // Status is not result-cached (working-tree edits can happen anywhere),
      // but concurrent identical requests share one git command and all git
      // work goes through the bounded runner.
      const key = `status\u0000${path.resolve(cwd)}\u0000`;
      const status = await sharedGit(key, signal, (sharedSignal) => statusFor(cwd, sharedSignal));
      res.json(status);
    } catch (error) {
      if (sendGitError(res, error)) return;
      if (!res.headersSent) res.status(500).json({ isRepo: false, files: [], error: String(error) });
    }
  });

  router.get('/git/diff', async (req, res) => {
    const cwd = await projectRootAsync(req.query.cwd, knownProjects);
    if (!cwd) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const raw = typeof req.query.path === 'string' ? req.query.path : null;
    let relative: string | null = null;
    if (raw) {
      const target = await resolveWithinAsync(cwd, raw);
      if (!target) return sendError(res, 403, 'file_outside_project', '路径超出项目范围');
      let rootReal = cwd;
      try {
        rootReal = await realpath(cwd);
      } catch {
        /* keep the original spelling */
      }
      relative = path.relative(rootReal, target);
    }
    const signal = requestSignal(req, res);
    try {
      const snapshot = await repoSnapshot(cwd, relative ? path.join(cwd, relative) : undefined);
      const key = `diff\u0000${path.resolve(cwd)}\u0000${relative ?? ''}\u0000${snapshot}`;
      const payload = await cachedGit(key, signal, (sharedSignal) => diffFor(cwd, relative, sharedSignal));
      res.json(payload);
    } catch (error) {
      if (sendGitError(res, error)) return;
      if (!res.headersSent) res.status(500).json({ path: relative, diff: '', truncated: false, error: String(error) });
    }
  });

  return router;
}
