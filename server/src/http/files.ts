import { readdirSync, realpathSync, statSync } from 'node:fs';
import { open as openAsync, readdir, realpath, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Router, type Response } from 'express';
import { sendError } from './errors.js';
import { requestSignal } from './request-signal.js';
import {
  CommandCanceledError,
  CommandQueueFullError,
  fileSearchCommandRunner,
  isCommandCanceled,
  isCommandQueueFull,
} from '../process/command-runner.js';
import type { FileContent, FileEntry, FileListing, FileSearchResult } from '@hermit/protocol';
import { matchPathQuery, parsePathListing } from '@hermit/protocol/search';
import type { TranscriptSource } from '../agent/transcript.js';
import { projectRootAsync, resolveFileRequest, resolveFileRequestAsync, resolveWithinAsync } from './paths.js';
import { isBlockedPath, isBlockedPathAsync } from './path-policy.js';
import { needsOpenConfirmation, openPathInSystem, revealPathInSystem, shouldRevealInsteadOfOpen } from './shell.js';
import { worktrees } from '../claude/worktree-root.js';
import { sniffImageType } from '../state/attachments.js';
import { fileImageRefAsync, fileImageUrlAsync } from './file-image-url.js';
import { childProcessEnv } from '../process/host-env.js';

const MAX_BYTES = 1024 * 1024;

async function readPrefix(file: string, maxBytes: number): Promise<{ buffer: Buffer; size: number }> {
  const info = await stat(file);
  const size = info.size;
  const length = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(length);
  const handle = await openAsync(file, 'r');
  try {
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return { buffer: offset === length ? buffer : buffer.subarray(0, offset), size };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function isProbablyBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8000);
  for (const byte of sample) {
    if (byte === 0) return true;
  }
  return false;
}

/** A project-relative spelling when the file is inside, otherwise absolute. */
function displayPath(root: string, target: string): string {
  const relative = path.relative(root, target);
  const inside =
    relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  return inside ? relative : target;
}

/**
 * A stat/open failure after the path passed the policy. A missing target is the
 * same 404 the resolver reports; a permission error (TCC, mode bits) becomes a
 * stable code instead of Express's HTML 500.
 */
function sendFileFailure(res: Response, error: unknown): void {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    sendError(res, 404, 'file_missing', '文件不存在');
    return;
  }
  sendError(res, 403, 'file_unreadable', '没有权限读取该文件');
}

type FileTargetError = {
  status: 403 | 404 | 409;
  code: 'file_ambiguous' | 'file_missing' | 'path_forbidden';
  message: string;
};

const FILE_FORBIDDEN: FileTargetError = {
  status: 403,
  code: 'path_forbidden',
  message: '该路径受保护，不能打开或预览',
};
const FILE_MISSING: FileTargetError = { status: 404, code: 'file_missing', message: '文件不存在' };

/** A relative reference that names a file; a bare word or directory does not. */
const RELATIVE_FILE_SUFFIX = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;

/** Heavy or generated trees a suffix search never needs to enter. */
const SUFFIX_SEARCH_EXCLUDES = [
  '!.git/**',
  '!.claude/**',
  '!**/node_modules/**',
  '!**/.next/**',
  '!**/dist/**',
  '!**/build/**',
  '!**/.turbo/**',
  '!**/.cache/**',
  '!**/coverage/**',
  '!**/.venv/**',
  '!**/venv/**',
  '!**/__pycache__/**',
  '!desktop/stage/**',
];

function escapeGlob(value: string): string {
  return value.replace(/[*?[\]{}()!]/gu, (char) => `\\${char}`);
}

/**
 * Every file in `root` whose path ends with `value`.
 *
 * Candidate names come from model prose, so this searches ignored output too
 * (`artifacts/` is gitignored but is exactly what a screenshot reference names);
 * the project index `@` uses stays ignore-aware and is not reused here.
 */
function suffixCandidates(root: string, value: string): string[] {
  const result = spawnSync(
    'rg',
    [
      '--files',
      '--hidden',
      '--no-ignore',
      '--glob',
      `**/${escapeGlob(value)}`,
      ...SUFFIX_SEARCH_EXCLUDES.flatMap((glob) => ['--glob', glob]),
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 4000, env: childProcessEnv() },
  );
  if (result.status === 0 || result.status === 1) {
    return result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }
  return walkFiles(root).filter((file) => file === value || file.endsWith(`/${value}`));
}

/**
 * Resolve a bare reference that missed its root by suffix, the way a reader
 * reads "同目录 `2-hover.png`": model output drops the leading directories, and
 * the file is often in a subdirectory. Only a single name is searched; a path
 * with a folder is explicit and resolves literally, so nested copies such as
 * vendored checkouts can never turn a missing path into an ambiguity. One
 * match names the file; several matches are reported instead of guessed,
 * because opening the wrong file is worse than asking for the full path. A
 * worktree also searches its main checkout, where ignored output such as
 * `artifacts/` lives.
 */
function resolveBySuffix(root: string, requested: string): string | 'ambiguous' | null {
  const value = requested.trim().replace(/^\.\//, '');
  if (!value || path.isAbsolute(value) || value.startsWith('~') || value.startsWith('..')) return null;
  if (value.includes('/') || value.includes('\\')) return null;
  if (!RELATIVE_FILE_SUFFIX.test(value)) return null;
  const roots = [root];
  const main = worktrees.rootOf(root);
  if (main !== realpathSync(root) && !roots.includes(main)) roots.push(main);
  const matches = new Set<string>();
  for (const base of roots) {
    for (const file of suffixCandidates(base, value)) {
      // Copies of the project under `.claude/worktrees` must not compete with
      // the checkout the reader is looking at.
      if (file.startsWith('.claude/')) continue;
      try {
        const target = realpathSync(path.resolve(base, file));
        if (!isBlockedPath(target)) matches.add(target);
      } catch {
        // The file disappeared between the listing and the lookup.
      }
    }
  }
  if (matches.size === 0) return null;
  if (matches.size > 1) return 'ambiguous';
  const [only] = matches;
  return only ?? null;
}

async function suffixCandidatesAsync(root: string, value: string, signal?: AbortSignal): Promise<string[]> {
  try {
    const result = await fileSearchCommandRunner.run(
      'rg',
      [
        '--files',
        '--hidden',
        '--no-ignore',
        '--glob',
        `**/${escapeGlob(value)}`,
        ...SUFFIX_SEARCH_EXCLUDES.flatMap((glob) => ['--glob', glob]),
      ],
      { cwd: root, maxBuffer: 20 * 1024 * 1024, timeoutMs: 4000, signal },
    );
    if (!result.timedOut && (result.code === 0 || result.code === 1)) {
      return result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    }
  } catch (error) {
    if (isCommandCanceled(error) || isCommandQueueFull(error)) throw error;
  }
  const files = await walkFilesAsync(root, signal);
  return files.filter((file) => file === value || file.endsWith(`/${value}`));
}

async function resolveBySuffixAsync(
  root: string,
  requested: string,
  signal?: AbortSignal,
): Promise<string | 'ambiguous' | null> {
  const value = requested.trim().replace(/^\.\//, '');
  if (!value || path.isAbsolute(value) || value.startsWith('~') || value.startsWith('..')) return null;
  if (value.includes('/') || value.includes('\\')) return null;
  if (!RELATIVE_FILE_SUFFIX.test(value)) return null;
  const roots = [root];
  const main = await worktrees.rootOfAsync(root);
  let rootReal = root;
  try {
    rootReal = await realpath(root);
  } catch {
    /* keep the original spelling when the root vanished */
  }
  if (main !== rootReal && !roots.includes(main)) roots.push(main);
  const matches = new Set<string>();
  for (const base of roots) {
    for (const file of await suffixCandidatesAsync(base, value, signal)) {
      if (file.startsWith('.claude/')) continue;
      try {
        const target = await realpath(path.resolve(base, file));
        if (!(await isBlockedPathAsync(target))) matches.add(target);
      } catch {
        // The file disappeared between the listing and the lookup.
      }
    }
  }
  if (matches.size === 0) return null;
  if (matches.size > 1) return 'ambiguous';
  const [only] = matches;
  return only ?? null;
}

/** Async counterpart of `resolveFileTarget` used by HTTP routes. */
export async function resolveFileTargetAsync(
  root: string,
  requested: string,
  signal?: AbortSignal,
): Promise<{ target: string } | { error: FileTargetError }> {
  const target = await resolveFileRequestAsync(root, requested);
  if (target) {
    if (await isBlockedPathAsync(target)) return { error: FILE_FORBIDDEN };
    return { target };
  }
  const suffix = await resolveBySuffixAsync(root, requested, signal);
  if (suffix === null) return { error: FILE_MISSING };
  if (suffix === 'ambiguous') {
    return { error: { status: 409, code: 'file_ambiguous', message: '有多个同名文件，请用完整路径' } };
  }
  if (await isBlockedPathAsync(suffix)) return { error: FILE_FORBIDDEN };
  return { target: suffix };
}

/**
 * Resolve a reader-supplied path for preview, open, reveal or copy. Every file
 * route shares this so existence and the blocked-root policy are judged once,
 * and a path a reference may not reach fails the same way wherever it is used.
 */
export function resolveFileTarget(root: string, requested: string): { target: string } | { error: FileTargetError } {
  const target = resolveFileRequest(root, requested);
  if (target) {
    if (isBlockedPath(target)) return { error: FILE_FORBIDDEN };
    return { target };
  }
  const suffix = resolveBySuffix(root, requested);
  if (suffix === null) return { error: FILE_MISSING };
  if (suffix === 'ambiguous') {
    return { error: { status: 409, code: 'file_ambiguous', message: '有多个同名文件，请用完整路径' } };
  }
  if (isBlockedPath(suffix)) return { error: FILE_FORBIDDEN };
  return { target: suffix };
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '.turbo',
  '.cache',
  'coverage',
  'target',
  'vendor',
]);

interface ProjectIndex {
  files: string[];
  /** Every directory that contains a listed file, derived from the file list. */
  dirs: string[];
  /** The underlying walk hit SEARCH_LIMIT and may be incomplete. */
  truncated?: boolean;
}

interface SearchCacheEntry {
  at: number;
  snapshot: string;
  index: ProjectIndex;
  bytes: number;
}

const searchCache = new Map<string, SearchCacheEntry>();
const SEARCH_CACHE_MS = 30_000;
const SEARCH_CACHE_MAX_ENTRIES = 20;
const SEARCH_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const SEARCH_LIMIT = 5000;
const searchCacheStatsData = { hits: 0, misses: 0, evictions: 0 };

export interface FileSearchCacheStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
  runner: ReturnType<typeof fileSearchCommandRunner.statsSnapshot>;
}

export function fileSearchCacheStats(): FileSearchCacheStats {
  return {
    ...searchCacheStatsData,
    entries: searchCache.size,
    bytes: [...searchCache.values()].reduce((sum, entry) => sum + entry.bytes, 0),
    runner: fileSearchCommandRunner.statsSnapshot(),
  };
}

/** Drop the project file index for one root, or all roots. */
export function invalidateFileSearchCache(root?: string): void {
  if (!root) {
    searchCache.clear();
    return;
  }
  searchCache.delete(path.resolve(root));
}

function statPartSync(file: string): string {
  try {
    const info = statSync(file);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return '-';
  }
}

function snapshotSync(root: string): string {
  const gitDir = path.join(root, '.git');
  return [statPartSync(path.join(gitDir, 'HEAD')), statPartSync(path.join(gitDir, 'index')), statPartSync(root)].join(
    '|',
  );
}

async function statPartAsync(file: string): Promise<string> {
  try {
    const info = await stat(file);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return '-';
  }
}

async function snapshotAsync(root: string): Promise<string> {
  const gitDir = path.join(root, '.git');
  const parts = await Promise.all([
    statPartAsync(path.join(gitDir, 'HEAD')),
    statPartAsync(path.join(gitDir, 'index')),
    statPartAsync(root),
  ]);
  return parts.join('|');
}

function indexBytes(index: ProjectIndex): number {
  let bytes = 64;
  for (const file of index.files) bytes += Buffer.byteLength(file) + 16;
  for (const dir of index.dirs) bytes += Buffer.byteLength(dir) + 16;
  return bytes;
}

function cacheGet(key: string, snapshot: string): ProjectIndex | null {
  const cached = searchCache.get(key);
  if (!cached) {
    searchCacheStatsData.misses += 1;
    return null;
  }
  if (Date.now() - cached.at >= SEARCH_CACHE_MS || cached.snapshot !== snapshot) {
    searchCache.delete(key);
    searchCacheStatsData.misses += 1;
    return null;
  }
  searchCacheStatsData.hits += 1;
  // Touch for LRU order.
  searchCache.delete(key);
  searchCache.set(key, cached);
  return cached.index;
}

function cacheStore(key: string, snapshot: string, index: ProjectIndex): void {
  const bytes = indexBytes(index);
  searchCache.delete(key);
  if (bytes > SEARCH_CACHE_MAX_BYTES) return;
  searchCache.set(key, { at: Date.now(), snapshot, index, bytes });
  while (searchCache.size > SEARCH_CACHE_MAX_ENTRIES || totalCacheBytes() > SEARCH_CACHE_MAX_BYTES) {
    const first = searchCache.keys().next().value;
    if (first === undefined) break;
    searchCache.delete(first);
    searchCacheStatsData.evictions += 1;
  }
}

function totalCacheBytes(): number {
  let total = 0;
  for (const entry of searchCache.values()) total += entry.bytes;
  return total;
}

function walkFiles(root: string): string[] {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0 && files.length < SEARCH_LIMIT) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.env') {
        if (entry.isDirectory()) continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(path.relative(root, full));
        if (files.length >= SEARCH_LIMIT) break;
      }
    }
  }
  return files;
}

async function walkFilesAsync(root: string, signal?: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0 && files.length < SEARCH_LIMIT) {
    if (signal?.aborted) throw new CommandCanceledError();
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.env') {
        if (entry.isDirectory()) continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        files.push(path.relative(root, full));
        if (files.length >= SEARCH_LIMIT) break;
      }
    }
  }
  return files;
}

/** Directories worth offering under `@`: the parents of indexed files. */
function collectDirs(files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    let dir = path.dirname(file);
    while (dir && dir !== '.' && dir !== path.sep && !dirs.has(dir)) {
      dirs.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return [...dirs];
}

const RG_LIST_ARGS = [
  '--files',
  '--hidden',
  '--glob',
  '!.git/**',
  '--glob',
  '!node_modules/**',
  '--glob',
  '!.next/**',
  '--glob',
  '!dist/**',
  '--glob',
  '!build/**',
  '--glob',
  '!*.lock',
];

function listProjectFiles(root: string): ProjectIndex {
  const key = path.resolve(root);
  const snapshot = snapshotSync(key);
  const cached = cacheGet(key, snapshot);
  if (cached) return cached;
  let files: string[] | null = null;
  const result = spawnSync('rg', RG_LIST_ARGS, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    timeout: 4000,
    env: childProcessEnv(),
  });
  if (result.status === 0 || result.status === 1) {
    files = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }
  if (!files) files = walkFiles(root);
  const truncated = files.length >= SEARCH_LIMIT;
  files = files.slice(0, SEARCH_LIMIT);
  const index = { files, dirs: collectDirs(files), ...(truncated ? { truncated: true } : {}) };
  cacheStore(key, snapshot, index);
  return index;
}

async function listProjectFilesAsync(root: string, signal?: AbortSignal): Promise<ProjectIndex> {
  const key = path.resolve(root);
  const snapshot = await snapshotAsync(key);
  const cached = cacheGet(key, snapshot);
  if (cached) return cached;
  let files: string[] | null = null;
  try {
    const result = await fileSearchCommandRunner.run('rg', RG_LIST_ARGS, {
      cwd: root,
      maxBuffer: 20 * 1024 * 1024,
      timeoutMs: 4000,
      signal,
    });
    if (!result.timedOut && (result.code === 0 || result.code === 1)) {
      files = result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    }
  } catch (error) {
    if (isCommandCanceled(error) || isCommandQueueFull(error)) throw error;
  }
  if (!files) files = await walkFilesAsync(root, signal);
  const truncated = files.length >= SEARCH_LIMIT;
  files = files.slice(0, SEARCH_LIMIT);
  const index = { files, dirs: collectDirs(files), ...(truncated ? { truncated: true } : {}) };
  cacheStore(key, snapshot, index);
  return index;
}

/**
 * Rank files and directories for an `@` query.
 *
 * The query is whitespace-separated terms matched in any order; each term is
 * matched per path segment (a solid prefix beats an inner hit), so `web/src/in`
 * and `web src ind` both reach the same files. A query ending in `/` browses
 * that directory instead, listing its immediate children with folders first.
 * Ties go to the shallower path, which keeps an empty query reading like the
 * project tree.
 */
function searchIndex(index: ProjectIndex, rawQuery: string, limit: number): FileSearchResult {
  const { files, dirs } = index;
  const listing = parsePathListing(rawQuery);
  if (listing !== null) {
    const prefix = listing ? `${listing}/` : '';
    const children = new Map<string, 'file' | 'dir'>();
    for (const dir of dirs) {
      if (dir.startsWith(prefix) && !dir.slice(prefix.length).includes('/')) children.set(dir, 'dir');
    }
    for (const file of files) {
      if (file.startsWith(prefix) && !file.slice(prefix.length).includes('/')) children.set(file, 'file');
    }
    const entries = [...children].sort(([aPath, aKind], [bPath, bKind]) => {
      if (aKind !== bKind) return aKind === 'dir' ? -1 : 1;
      return path.basename(aPath).localeCompare(path.basename(bPath));
    });
    const page = entries.slice(0, Math.max(1, Math.min(200, limit)));
    return {
      files: page.map(([entryPath, kind]) => {
        const dir = path.dirname(entryPath);
        return { path: entryPath, name: path.basename(entryPath), dir: dir === '.' ? '' : dir, kind };
      }),
      truncated: entries.length > page.length || index.truncated === true,
    };
  }
  const scored: { path: string; kind: 'file' | 'dir'; score: number }[] = [];
  for (const dir of dirs) {
    const score = matchPathQuery(rawQuery, dir);
    if (score !== null) scored.push({ path: dir, kind: 'dir', score });
  }
  for (const file of files) {
    const score = matchPathQuery(rawQuery, file);
    if (score !== null) scored.push({ path: file, kind: 'file', score });
  }
  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    const depth = a.path.split('/').length - b.path.split('/').length;
    if (depth !== 0) return depth;
    return a.path.localeCompare(b.path);
  });
  const selected = scored.slice(0, Math.max(1, Math.min(200, limit)));
  return {
    files: selected.map(({ path: entryPath, kind }) => {
      const dir = path.dirname(entryPath);
      return {
        path: entryPath,
        name: path.basename(entryPath),
        dir: dir === '.' ? '' : dir,
        kind,
      };
    }),
    truncated: scored.length > selected.length || index.truncated === true,
  };
}

export function searchFiles(root: string, rawQuery: string, limit: number): FileSearchResult {
  return searchIndex(listProjectFiles(root), rawQuery, limit);
}

/** Async file search for HTTP routes; `rg` runs through the bounded runner. */
export async function searchFilesAsync(
  root: string,
  rawQuery: string,
  limit: number,
  signal?: AbortSignal,
): Promise<FileSearchResult> {
  return searchIndex(await listProjectFilesAsync(root, signal), rawQuery, limit);
}

function sendFileCommandError(res: Response, error: unknown): boolean {
  if (isCommandCanceled(error)) {
    if (!res.headersSent) res.status(499).end();
    return true;
  }
  if (error instanceof CommandQueueFullError) {
    if (!res.headersSent) res.status(503).json({ error: '文件搜索繁忙，请稍后重试', code: 'file_search_busy' });
    return true;
  }
  return false;
}

export function filesRouter(transcript: TranscriptSource): Router {
  const router = Router();
  const knownProjects = () => transcript.knownProjectPaths();

  router.get('/files/search', async (req, res) => {
    const root = await projectRootAsync(req.query.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const query = typeof req.query.q === 'string' ? req.query.q : '';
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50;
    try {
      res.json(await searchFilesAsync(root, query, limit, requestSignal(req, res)));
    } catch (error) {
      if (sendFileCommandError(res, error)) return;
      console.warn('[files] 文件操作失败:', error);
      return sendError(res, 500, 'internal_error', '文件操作失败');
    }
  });

  router.get('/files', async (req, res) => {
    const root = await projectRootAsync(req.query.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.query.path === 'string' ? req.query.path : '.';
    const target = await resolveWithinAsync(root, requested);
    if (!target) return sendError(res, 403, 'file_outside_project', '路径超出项目范围');

    let info;
    try {
      info = await stat(target);
    } catch {
      return sendError(res, 404, 'dir_missing', '目录不存在');
    }
    if (!info.isDirectory()) return sendError(res, 400, 'not_directory', '不是目录');

    let dirents;
    try {
      dirents = await readdir(target, { withFileTypes: true });
    } catch {
      return sendError(res, 403, 'dir_unreadable', '没有权限读取该目录');
    }

    const entries = await Promise.all(
      dirents
        .filter((dirent) => dirent.name !== '.git')
        .map(async (dirent): Promise<FileEntry> => {
          const entryPath = path.join(target, dirent.name);
          let size: number | undefined;
          try {
            const entryStat = await stat(entryPath);
            size = entryStat.isFile() ? entryStat.size : undefined;
          } catch {
            /* broken symlink */
          }
          return {
            name: dirent.name,
            path: path.relative(root, entryPath) || '.',
            type: dirent.isDirectory() ? 'dir' : dirent.isSymbolicLink() ? 'symlink' : 'file',
            ...(size !== undefined ? { size } : {}),
          };
        }),
    );
    entries.sort((a, b) => {
      const aDir = a.type === 'dir' ? 0 : 1;
      const bDir = b.type === 'dir' ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.name.localeCompare(b.name);
    });

    const listing: FileListing = {
      path: path.relative(root, target) || '.',
      parent: target === root ? null : path.relative(root, path.dirname(target)) || '.',
      entries,
    };
    res.json(listing);
  });

  router.get('/files/read', async (req, res) => {
    const root = await projectRootAsync(req.query.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.query.path === 'string' ? req.query.path : '';
    if (!requested) return sendError(res, 400, 'request_malformed', 'path required');

    // A reference may name the project, the home directory or any absolute
    // path on this host. The blocked-root policy still keeps OS, credential
    // and browser-profile files out of reach.
    let resolved;
    try {
      resolved = await resolveFileTargetAsync(root, requested, requestSignal(req, res));
    } catch (error) {
      if (sendFileCommandError(res, error)) return;
      console.warn('[files] 文件操作失败:', error);
      return sendError(res, 500, 'internal_error', '文件操作失败');
    }
    if ('error' in resolved) {
      return sendError(res, resolved.error.status, resolved.error.code, resolved.error.message);
    }
    const target = resolved.target;

    let info;
    try {
      info = await stat(target);
    } catch (error) {
      return sendFileFailure(res, error);
    }
    if (!info.isFile()) return sendError(res, 400, 'not_file', '不是文件');

    let prefix: { buffer: Buffer; size: number };
    try {
      prefix = await readPrefix(target, MAX_BYTES);
    } catch (error) {
      return sendFileFailure(res, error);
    }
    const { buffer, size } = prefix;
    const truncated = size > buffer.length;
    const name = path.basename(target);
    const ext = path.extname(name).toLowerCase();
    const imageType = sniffImageType(buffer);

    let payload: FileContent;
    if (imageType) {
      // The bytes go through the signed image route instead of base64 in this
      // JSON response: the 1 MB text cap would otherwise cut every phone photo
      // in half. A file over the image limit has no URL and says so.
      const url = await fileImageUrlAsync(target);
      payload = {
        path: displayPath(root, target),
        name,
        kind: 'image',
        ...(url ? { url } : {}),
        truncated: url === null,
        size,
        mediaType: imageType,
      };
    } else if (isProbablyBinary(buffer)) {
      payload = {
        path: displayPath(root, target),
        name,
        kind: 'binary',
        truncated,
        size,
      };
    } else {
      payload = {
        path: displayPath(root, target),
        name,
        kind: ext === '.md' || ext === '.mdx' ? 'markdown' : 'text',
        content: buffer.toString('utf8'),
        truncated,
        size,
      };
    }
    res.json(payload);
  });

  /**
   * The bytes behind an image preview URL. `checkHttpAccess` already accepted
   * the signature, but the route verifies it again so the file cannot be read
   * by reaching the handler another way. `sendFile` supplies Range, ETag and
   * Last-Modified; the signature pins path, size and mtime, so a changed or
   * deleted file fails verification. `no-cache` makes a browser holding the URL
   * revalidate instead of serving the old bytes for a day: unchanged files
   * answer a cheap 304, replaced or removed ones fail verification.
   */
  router.get('/files/image', async (req, res) => {
    const ref = await fileImageRefAsync(req.query as Record<string, unknown>);
    if (!ref) return sendError(res, 404, 'file_missing', '文件不存在');
    res.setHeader('Content-Type', ref.mediaType);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(ref.path, { dotfiles: 'allow' }, (error) => {
      if (!error || res.headersSent) return;
      sendFileFailure(res, error);
    });
  });

  /**
   * Hand a file or directory named by the reader to the host's default
   * application. Relative paths stay under the project; `~` and absolute
   * paths are accepted because a referenced artifact often lives outside the
   * project. Blocked roots (OS directories, credentials, browser profiles,
   * Hermit state) are refused, executable types are revealed instead of
   * launched, and web documents take a second, confirmed call.
   */
  router.post('/files/open', async (req, res) => {
    const root = await projectRootAsync(req.body?.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.body?.path === 'string' ? req.body.path : '';
    if (!requested) return sendError(res, 400, 'request_malformed', 'path required');

    let resolved;
    try {
      resolved = await resolveFileTargetAsync(root, requested, requestSignal(req, res));
    } catch (error) {
      if (sendFileCommandError(res, error)) return;
      console.warn('[files] 文件操作失败:', error);
      return sendError(res, 500, 'internal_error', '文件操作失败');
    }
    if ('error' in resolved) {
      return sendError(res, resolved.error.status, resolved.error.code, resolved.error.message);
    }
    const target = resolved.target;
    let info;
    try {
      info = await stat(target);
    } catch (error) {
      return sendFileFailure(res, error);
    }
    // Only files and folders are candidates; a FIFO, socket or device would
    // either block the opener or hand raw device access to an application.
    if (!info.isFile() && !info.isDirectory()) return sendError(res, 400, 'not_file', '不是文件');
    // Model output can carry a script or installer path; opening it would run
    // it. Reveal those in the file manager instead of launching them.
    const reveal = shouldRevealInsteadOfOpen(target, info);
    // HTML and SVG can carry script; the first call reports that a second,
    // confirmed call is required instead of opening it. A directory or a file
    // that will only be revealed has nothing to execute.
    if (!reveal && !info.isDirectory() && needsOpenConfirmation(target) && req.body?.confirmed !== true) {
      return res.json({ ok: true, needsConfirmation: 'web_document' });
    }
    try {
      await (reveal ? revealPathInSystem : openPathInSystem)(target);
    } catch (error) {
      console.warn('[files] 无法打开或定位文件:', error);
      return sendError(res, 500, 'open_failed', '无法打开或定位文件');
    }
    res.json({ ok: true, revealed: reveal });
  });

  /**
   * The absolute path a prose reference names, for "copy path". Resolution is
   * the same one preview and open use, so a worktree-relative reference copies
   * the file it would actually open.
   */
  router.get('/files/resolve', async (req, res) => {
    const root = await projectRootAsync(req.query.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.query.path === 'string' ? req.query.path : '';
    if (!requested) return sendError(res, 400, 'request_malformed', 'path required');
    let resolved;
    try {
      resolved = await resolveFileTargetAsync(root, requested, requestSignal(req, res));
    } catch (error) {
      if (sendFileCommandError(res, error)) return;
      console.warn('[files] 文件操作失败:', error);
      return sendError(res, 500, 'internal_error', '文件操作失败');
    }
    if ('error' in resolved) {
      return sendError(res, resolved.error.status, resolved.error.code, resolved.error.message);
    }
    res.json({ path: resolved.target });
  });

  /**
   * Show the file in the host file manager without launching it. Unlike open,
   * nothing is executed, so no confirmation step applies: the file manager
   * only selects the file inside its parent folder.
   */
  router.post('/files/reveal', async (req, res) => {
    const root = await projectRootAsync(req.body?.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.body?.path === 'string' ? req.body.path : '';
    if (!requested) return sendError(res, 400, 'request_malformed', 'path required');
    let resolved;
    try {
      resolved = await resolveFileTargetAsync(root, requested, requestSignal(req, res));
    } catch (error) {
      if (sendFileCommandError(res, error)) return;
      console.warn('[files] 文件操作失败:', error);
      return sendError(res, 500, 'internal_error', '文件操作失败');
    }
    if ('error' in resolved) {
      return sendError(res, resolved.error.status, resolved.error.code, resolved.error.message);
    }
    try {
      await revealPathInSystem(resolved.target);
    } catch (error) {
      console.warn('[files] 无法在文件管理器中显示:', error);
      return sendError(res, 500, 'open_failed', '无法打开或定位文件');
    }
    res.json({ ok: true });
  });

  return router;
}
