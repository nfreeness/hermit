import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Router, type Response } from 'express';
import { sendError } from './errors.js';
import type { FileContent, FileEntry, FileListing, FileSearchResult } from '@hermit/protocol';
import { matchPathQuery, parsePathListing } from '@hermit/protocol/search';
import type { TranscriptSource } from '../agent/transcript.js';
import { projectRoot, resolveFileRequest, resolveWithin } from './paths.js';
import { isBlockedPath } from './path-policy.js';
import { needsOpenConfirmation, openPathInSystem, revealPathInSystem, shouldRevealInsteadOfOpen } from './shell.js';
import { worktrees } from '../claude/worktree-root.js';
import { sniffImageType } from '../state/attachments.js';
import { fileImageRef, fileImageUrl } from './file-image-url.js';
import { childProcessEnv } from '../process/host-env.js';

const MAX_BYTES = 1024 * 1024;

function readPrefix(file: string, maxBytes: number): { buffer: Buffer; size: number } {
  const stat = statSync(file);
  const size = stat.size;
  const length = Math.min(size, maxBytes);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, 'r');
  try {
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { buffer: offset === length ? buffer : buffer.subarray(0, offset), size };
  } finally {
    closeSync(fd);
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
 * Resolve a reference that missed its root by suffix, the way a reader reads
 * "同目录 `2-hover.png`": model output drops the leading directories, and the
 * file is often in a subdirectory. One match names the file; several matches
 * are reported instead of guessed, because opening the wrong file is worse than
 * asking for the full path. A worktree also searches its main checkout, where
 * ignored output such as `artifacts/` lives.
 */
function resolveBySuffix(root: string, requested: string): string | 'ambiguous' | null {
  const value = requested.trim().replace(/^\.\//, '');
  if (!value || path.isAbsolute(value) || value.startsWith('~') || value.startsWith('..')) return null;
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
}

const searchCache = new Map<string, { at: number; index: ProjectIndex }>();
const SEARCH_CACHE_MS = 30_000;
const SEARCH_LIMIT = 5000;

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

function listProjectFiles(root: string): ProjectIndex {
  const key = path.resolve(root);
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_MS) return cached.index;
  let files: string[] | null = null;
  const result = spawnSync(
    'rg',
    [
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
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 4000, env: childProcessEnv() },
  );
  if (result.status === 0 || result.status === 1) {
    files = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }
  if (!files) files = walkFiles(root);
  files = files.slice(0, SEARCH_LIMIT);
  const index = { files, dirs: collectDirs(files) };
  searchCache.set(key, { at: Date.now(), index });
  while (searchCache.size > 20) {
    const first = searchCache.keys().next().value;
    if (first === undefined) break;
    searchCache.delete(first);
  }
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
export function searchFiles(root: string, rawQuery: string, limit: number): FileSearchResult {
  const { files, dirs } = listProjectFiles(root);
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
      truncated: entries.length > page.length,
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
    truncated: scored.length > selected.length,
  };
}

export function filesRouter(transcript: TranscriptSource): Router {
  const router = Router();
  const knownProjects = () => transcript.knownProjectPaths();

  router.get('/files/search', (req, res) => {
    const root = projectRoot(req.query.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const query = typeof req.query.q === 'string' ? req.query.q : '';
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50;
    res.json(searchFiles(root, query, limit));
  });

  router.get('/files', (req, res) => {
    const root = projectRoot(req.query.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.query.path === 'string' ? req.query.path : '.';
    const target = resolveWithin(root, requested);
    if (!target) return sendError(res, 403, 'file_outside_project', '路径超出项目范围');

    let stat;
    try {
      stat = statSync(target);
    } catch {
      return sendError(res, 404, 'dir_missing', '目录不存在');
    }
    if (!stat.isDirectory()) return sendError(res, 400, 'not_directory', '不是目录');

    let dirents;
    try {
      dirents = readdirSync(target, { withFileTypes: true });
    } catch {
      return sendError(res, 403, 'dir_unreadable', '没有权限读取该目录');
    }

    const entries: FileEntry[] = [];
    for (const dirent of dirents) {
      if (dirent.name === '.git') continue;
      const entryPath = path.join(target, dirent.name);
      let size: number | undefined;
      try {
        const entryStat = statSync(entryPath);
        size = entryStat.isFile() ? entryStat.size : undefined;
      } catch {
        /* broken symlink */
      }
      entries.push({
        name: dirent.name,
        path: path.relative(root, entryPath) || '.',
        type: dirent.isDirectory() ? 'dir' : dirent.isSymbolicLink() ? 'symlink' : 'file',
        ...(size !== undefined ? { size } : {}),
      });
    }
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

  router.get('/files/read', (req, res) => {
    const root = projectRoot(req.query.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.query.path === 'string' ? req.query.path : '';
    if (!requested) return sendError(res, 400, 'request_malformed', 'path required');

    // A reference may name the project, the home directory or any absolute
    // path on this host. The blocked-root policy still keeps OS, credential
    // and browser-profile files out of reach.
    const resolved = resolveFileTarget(root, requested);
    if ('error' in resolved) {
      return sendError(res, resolved.error.status, resolved.error.code, resolved.error.message);
    }
    const target = resolved.target;

    let stat;
    try {
      stat = statSync(target);
    } catch (error) {
      return sendFileFailure(res, error);
    }
    if (!stat.isFile()) return sendError(res, 400, 'not_file', '不是文件');

    let prefix: { buffer: Buffer; size: number };
    try {
      prefix = readPrefix(target, MAX_BYTES);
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
      const url = fileImageUrl(target);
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
   * Last-Modified; the signature pins path, size and mtime, so caching the
   * response for a day is safe.
   */
  router.get('/files/image', (req, res) => {
    const ref = fileImageRef(req.query as Record<string, unknown>);
    if (!ref) return sendError(res, 404, 'file_missing', '文件不存在');
    res.setHeader('Content-Type', ref.mediaType);
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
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
    const root = projectRoot(req.body?.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.body?.path === 'string' ? req.body.path : '';
    if (!requested) return sendError(res, 400, 'request_malformed', 'path required');

    const resolved = resolveFileTarget(root, requested);
    if ('error' in resolved) {
      return sendError(res, resolved.error.status, resolved.error.code, resolved.error.message);
    }
    const target = resolved.target;
    let stat;
    try {
      stat = statSync(target);
    } catch (error) {
      return sendFileFailure(res, error);
    }
    // Only files and folders are candidates; a FIFO, socket or device would
    // either block the opener or hand raw device access to an application.
    if (!stat.isFile() && !stat.isDirectory()) return sendError(res, 400, 'not_file', '不是文件');
    // Model output can carry a script or installer path; opening it would run
    // it. Reveal those in the file manager instead of launching them.
    const reveal = shouldRevealInsteadOfOpen(target, stat);
    // HTML and SVG can carry script; the first call reports that a second,
    // confirmed call is required instead of opening it. A directory or a file
    // that will only be revealed has nothing to execute.
    if (!reveal && !stat.isDirectory() && needsOpenConfirmation(target) && req.body?.confirmed !== true) {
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
  router.get('/files/resolve', (req, res) => {
    const root = projectRoot(req.query.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.query.path === 'string' ? req.query.path : '';
    if (!requested) return sendError(res, 400, 'request_malformed', 'path required');
    const resolved = resolveFileTarget(root, requested);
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
    const root = projectRoot(req.body?.cwd, knownProjects);
    if (!root) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    const requested = typeof req.body?.path === 'string' ? req.body.path : '';
    if (!requested) return sendError(res, 400, 'request_malformed', 'path required');
    const resolved = resolveFileTarget(root, requested);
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
