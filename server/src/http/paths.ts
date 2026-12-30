import { realpathSync } from 'node:fs';
import { realpath as realpathAsync } from 'node:fs/promises';
import path from 'node:path';
import { HOME } from '../config.js';
import { canonicalPath, canonicalPathAsync, directoryExists, directoryExistsAsync } from '../claude/fsutil.js';
import { worktrees } from '../claude/worktree-root.js';

/** `~`, `~/…` and Windows' `~\…` all name the home directory. */
function isHomeRelative(value: string): boolean {
  return value === '~' || /^~[\\/]/.test(value);
}

export function resolveUserPath(input: string): string {
  let value = input.trim();
  if (value === '~') value = HOME;
  else if (isHomeRelative(value)) value = path.join(HOME, value.slice(2));
  return path.resolve(value);
}

/**
 * Resolve a cwd only if it belongs to a configured project. A transcript
 * records the path the harness ran in, which can name the same directory as
 * the configured project through a symlink (or a different case on macOS), so
 * the match is canonical; the configured spelling is returned, because that is
 * the key the rest of the app uses.
 */
export function registeredProjectPath(raw: unknown, known: () => Set<string>): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const target = resolveUserPath(raw);
  if (!directoryExists(target)) return null;
  // Read the project list only after the cheap checks: an empty or stale cwd
  // must not trigger a transcript scan just to be rejected.
  const projects = known();
  if (projects.has(target)) return target;
  const canonical = canonicalPath(target);
  for (const candidate of projects) {
    if (canonicalPath(candidate) === canonical) return candidate;
  }
  return null;
}

/** Async main-thread counterpart of {@link registeredProjectPath}. */
export async function registeredProjectPathAsync(raw: unknown, known: () => Set<string>): Promise<string | null> {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const target = resolveUserPath(raw);
  if (!(await directoryExistsAsync(target))) return null;
  const projects = known();
  if (projects.has(target)) return target;
  const canonical = await canonicalPathAsync(target);
  for (const candidate of projects) {
    if ((await canonicalPathAsync(candidate)) === canonical) return candidate;
  }
  return null;
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolve `input` under `root` (absolute input is allowed only if it stays
 * inside root). Symlinks are resolved before the containment check.
 */
export async function resolveWithinAsync(root: string, input: string): Promise<string | null> {
  let rootReal: string;
  try {
    rootReal = await realpathAsync(root);
  } catch {
    rootReal = path.resolve(root);
  }
  const candidate = path.resolve(rootReal, input || '.');
  let real: string;
  try {
    real = await realpathAsync(candidate);
  } catch {
    real = candidate;
  }
  if (!isInside(rootReal, real)) return null;
  return real;
}

/**
 * Resolve the project root for a request cwd. A session can run in a linked
 * worktree of a configured project, and the transcript keeps that worktree
 * path after the worktree is removed. An existing worktree stays the root so
 * its files win; a missing one falls back to the registered main checkout.
 */
export async function projectRootAsync(raw: unknown, known: () => Set<string>): Promise<string | null> {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const target = resolveUserPath(raw);
  const direct = await registeredProjectPathAsync(target, known);
  if (direct) return direct;
  const targetCanonical = await canonicalPathAsync(target);
  const mainRoot = await worktrees.rootOfFreshAsync(target);
  if (mainRoot === targetCanonical) return null;
  const project = await registeredProjectPathAsync(mainRoot, known);
  if (!project) return null;
  return (await directoryExistsAsync(target)) ? targetCanonical : project;
}

/** The target's real path, or null when it does not exist. */
function existingRealPath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

async function existingRealPathAsync(target: string): Promise<string | null> {
  try {
    return await realpathAsync(target);
  } catch {
    return null;
  }
}

/**
 * Resolve a file the reader asked to open or preview. A relative path stays
 * under the project; `~` names the home directory; an absolute path is taken
 * as written. The result is canonical and must exist — opening or previewing
 * something that is not there is always an error. The blocked-root policy is
 * applied separately: this function only answers "which file is that".
 *
 * A session can run in a linked worktree while its prose names a path relative
 * to the main checkout: ignored output such as `artifacts/` is written to the
 * main checkout and never copied into the worktree. A relative reference that
 * misses in the worktree is therefore retried against the main checkout with
 * the same relative path, which cannot match a same-named file elsewhere. A
 * file that does exist in the worktree keeps winning, so the reference is
 * still read where its session wrote it.
 */
export function resolveFileRequest(root: string, input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (isHomeRelative(value)) return existingRealPath(resolveUserPath(value));
  const direct = existingRealPath(path.resolve(root, value));
  if (direct) return direct;
  if (path.isAbsolute(value)) return null;
  const mainRoot = worktrees.rootOf(root);
  if (mainRoot === canonicalPath(root)) return null;
  return existingRealPath(path.resolve(mainRoot, value));
}

/** Async main-thread counterpart of {@link resolveFileRequest}. */
export async function resolveFileRequestAsync(root: string, input: string): Promise<string | null> {
  const value = input.trim();
  if (!value) return null;
  if (isHomeRelative(value)) return existingRealPathAsync(resolveUserPath(value));
  const direct = await existingRealPathAsync(path.resolve(root, value));
  if (direct) return direct;
  if (path.isAbsolute(value)) return null;
  const [mainRoot, rootCanonical] = await Promise.all([worktrees.rootOfAsync(root), canonicalPathAsync(root)]);
  if (mainRoot === rootCanonical) return null;
  return existingRealPathAsync(path.resolve(mainRoot, value));
}

/**
 * A terminal may start in any directory that exists, not only a configured
 * project: once the shell is open it can `cd` anywhere, so restricting the
 * initial cwd adds no safety. An empty or stale path (a removed project, a
 * deleted folder, a saved tab from an older project list) falls back to the
 * user's home instead of failing the whole create.
 */
export function terminalCwd(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim()) {
    const target = resolveUserPath(raw);
    if (directoryExists(target)) return target;
  }
  return HOME;
}

export async function terminalCwdAsync(raw: unknown): Promise<string> {
  if (typeof raw === 'string' && raw.trim()) {
    const target = resolveUserPath(raw);
    if (await directoryExistsAsync(target)) return target;
  }
  return HOME;
}
