import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import { canonicalPath, canonicalPathAsync } from './fsutil.js';

/**
 * Linked-worktree resolution for project grouping.
 *
 * A session's real cwd stays the only execution path; this module only answers
 * "which project does that directory belong to". It never runs git: a linked
 * worktree's `.git` is a file naming the main checkout, and deleted worktrees
 * are still covered by the default `.claude/worktrees/` layout.
 *
 * Existing paths are resolved from git metadata first, so a normal repository
 * subdirectory is never folded into its parent project. A missing path can only
 * be recognized by the default layout. Results are cached per canonical path;
 * the read model clears the cache on a full rebuild.
 */

const WORKTREE_SEGMENT = `${path.sep}.claude${path.sep}worktrees${path.sep}`;
const GIT_WORKTREES_SEGMENT = `${path.sep}.git${path.sep}worktrees${path.sep}`;

export interface WorktreeResolver {
  /** Canonical main-checkout root for a raw path, or the path itself. */
  rootOf(raw: string): string;
  /** Same, for a path that is already canonical. */
  rootOfCanonical(canonical: string): string;
  /**
   * Read-through that never trusts the cache. Write paths use it so a folder
   * that became (or stopped being) a worktree since the last read is judged
   * from the current disk state.
   */
  rootOfFresh(raw: string): string;
  /** Whether the raw path is a worktree spelling that resolves elsewhere. */
  isWorktree(raw: string): boolean;
  /** Async main-thread counterparts of {@link rootOf} and {@link rootOfFresh}. */
  rootOfAsync(raw: string): Promise<string>;
  rootOfCanonicalAsync(canonical: string): Promise<string>;
  rootOfFreshAsync(raw: string): Promise<string>;
  clear(): void;
}

function isGitCheckout(dir: string): boolean {
  try {
    return statSync(dir).isDirectory() && existsSync(path.join(dir, '.git'));
  } catch {
    return false;
  }
}

/** The nearest `.git` at or above `dir`: a file for a linked worktree. */
function nearestGitFile(dir: string): string | null {
  let current = dir;
  for (;;) {
    const entry = path.join(current, '.git');
    try {
      if (statSync(entry).isFile()) return current;
      // A `.git` directory is a normal checkout or submodule; stop here rather
      // than folding a repository subdirectory into an enclosing repository.
      return null;
    } catch {
      // Keep walking; this directory has no git entry of its own.
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function readGitDirFile(dir: string): string | null {
  try {
    const text = readFileSync(path.join(dir, '.git'), 'utf8');
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
    if (!match?.[1]) return null;
    // `gitdir:` is usually absolute; a relative one is relative to the
    // worktree root, not to the process cwd.
    return path.resolve(dir, match[1]);
  } catch {
    return null;
  }
}

/** `<repo>/.git/worktrees/<name>` → `<repo>`; submodule gitdirs do not match. */
function mainRootFromGitDir(gitDir: string): string | null {
  const index = gitDir.indexOf(GIT_WORKTREES_SEGMENT);
  if (index <= 0) return null;
  // A submodule checked out inside a linked worktree stores its gitdir as
  // `<repo>/.git/worktrees/<name>/modules/<sub>`. It is a separate repository,
  // not that worktree; only `<repo>/.git/worktrees/<name>` itself is a match.
  const remainder = gitDir.slice(index + GIT_WORKTREES_SEGMENT.length);
  if (remainder.includes(`${path.sep}modules${path.sep}`)) return null;
  const root = gitDir.slice(0, index);
  return isGitCheckout(root) ? canonicalPath(root) : null;
}

/** The default layout is the only clue left after a worktree is deleted. */
function rootFromLayout(canonical: string): string | null {
  const index = canonical.indexOf(WORKTREE_SEGMENT);
  if (index <= 0) return null;
  const root = canonical.slice(0, index);
  return isGitCheckout(root) ? canonicalPath(root) : null;
}

/** Test/bench counter: cache misses in worktree resolution. */
let resolveCalls = 0;

export function worktreeProbeStats(): { resolveCalls: number } {
  return { resolveCalls };
}

export function resetWorktreeProbeStatsForTests(): void {
  resolveCalls = 0;
}

function resolveCanonical(canonical: string): string {
  resolveCalls += 1;
  // An existing directory is judged only by its git metadata: a plain
  // `.claude/worktrees` child is not a worktree.
  if (existsSync(canonical)) {
    const worktreeRoot = nearestGitFile(canonical);
    return (worktreeRoot && mainRootFromGitDir(readGitDirFile(worktreeRoot) ?? '')) || canonical;
  }
  return rootFromLayout(canonical) ?? canonical;
}

async function isGitCheckoutAsync(dir: string): Promise<boolean> {
  try {
    if (!(await statAsync(dir)).isDirectory()) return false;
    await statAsync(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

async function nearestGitFileAsync(dir: string): Promise<string | null> {
  let current = dir;
  for (;;) {
    const entry = path.join(current, '.git');
    try {
      if ((await statAsync(entry)).isFile()) return current;
      return null;
    } catch {
      /* keep walking */
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function readGitDirFileAsync(dir: string): Promise<string | null> {
  try {
    const text = await readFileAsync(path.join(dir, '.git'), 'utf8');
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
    if (!match?.[1]) return null;
    return path.resolve(dir, match[1]);
  } catch {
    return null;
  }
}

async function mainRootFromGitDirAsync(gitDir: string): Promise<string | null> {
  const index = gitDir.indexOf(GIT_WORKTREES_SEGMENT);
  if (index <= 0) return null;
  const remainder = gitDir.slice(index + GIT_WORKTREES_SEGMENT.length);
  if (remainder.includes(`${path.sep}modules${path.sep}`)) return null;
  const root = gitDir.slice(0, index);
  return (await isGitCheckoutAsync(root)) ? canonicalPathAsync(root) : null;
}

async function rootFromLayoutAsync(canonical: string): Promise<string | null> {
  const index = canonical.indexOf(WORKTREE_SEGMENT);
  if (index <= 0) return null;
  const root = canonical.slice(0, index);
  return (await isGitCheckoutAsync(root)) ? canonicalPathAsync(root) : null;
}

async function resolveCanonicalAsync(canonical: string): Promise<string> {
  resolveCalls += 1;
  try {
    await statAsync(canonical);
    const worktreeRoot = await nearestGitFileAsync(canonical);
    const gitDir = worktreeRoot ? await readGitDirFileAsync(worktreeRoot) : null;
    return (gitDir ? await mainRootFromGitDirAsync(gitDir) : null) || canonical;
  } catch {
    return (await rootFromLayoutAsync(canonical)) ?? canonical;
  }
}

export function createWorktreeResolver(): WorktreeResolver {
  const cache = new Map<string, string>();
  const root = (canonical: string): string => {
    const cached = cache.get(canonical);
    if (cached !== undefined) return cached;
    const resolved = resolveCanonical(canonical);
    cache.set(canonical, resolved);
    return resolved;
  };
  return {
    rootOf: (raw) => root(canonicalPath(raw)),
    rootOfCanonical: root,
    rootOfFresh: (raw) => {
      const canonical = canonicalPath(raw);
      const resolved = resolveCanonical(canonical);
      // Refresh the read cache with what the disk says now.
      cache.set(canonical, resolved);
      return resolved;
    },
    isWorktree: (raw) => {
      const canonical = canonicalPath(raw);
      return resolveCanonical(canonical) !== canonical;
    },
    rootOfAsync: async (raw) => {
      const canonical = await canonicalPathAsync(raw);
      const cached = cache.get(canonical);
      if (cached !== undefined) return cached;
      const resolved = await resolveCanonicalAsync(canonical);
      cache.set(canonical, resolved);
      return resolved;
    },
    rootOfCanonicalAsync: async (canonical) => {
      const cached = cache.get(canonical);
      if (cached !== undefined) return cached;
      const resolved = await resolveCanonicalAsync(canonical);
      cache.set(canonical, resolved);
      return resolved;
    },
    rootOfFreshAsync: async (raw) => {
      const canonical = await canonicalPathAsync(raw);
      const resolved = await resolveCanonicalAsync(canonical);
      cache.set(canonical, resolved);
      return resolved;
    },
    clear: () => cache.clear(),
  };
}

const shared = createWorktreeResolver();

/** Shared resolver for the hot project-list and cost paths. */
export const worktrees = shared;
