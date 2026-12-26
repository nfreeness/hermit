import type { ProjectInfo } from '@hermit/protocol';

/**
 * All folder spellings a project covers. The server lists the project itself
 * plus every merged source; older or merge-free payloads fall back to `path`.
 */
export function projectPaths(project: ProjectInfo): string[] {
  return project.paths && project.paths.length > 0 ? project.paths : [project.path];
}

/**
 * Abbreviate a POSIX path under the server account's home for display.
 * Only an absolute POSIX `home` and `path` qualify: Windows-style or relative
 * paths, an empty home, `/` and sibling prefixes such as `/Users/u2` stay as
 * written.
 */
export function abbreviateHome(path: string, home?: string | null): string {
  if (!home || !home.startsWith('/') || !path.startsWith('/')) return path;
  const root = home.replace(/\/+$/, '');
  if (root === '') return path;
  if (path.replace(/\/+$/, '') === root) return '~';
  if (path.startsWith(`${root}/`)) return `~${path.slice(root.length)}`;
  return path;
}

/**
 * The project a raw transcript cwd belongs to. This is the only lookup the UI
 * should use for labels, grouping and highlighting; execution code must keep
 * using the real cwd.
 */
export function projectForPath(projects: ProjectInfo[], projectPath: string | null | undefined): ProjectInfo | null {
  if (!projectPath) return null;
  for (const project of projects) {
    if (project.path === projectPath) return project;
  }
  for (const project of projects) {
    if (projectPaths(project).includes(projectPath)) return project;
  }
  return null;
}

/** Every member path → its project, for O(1) row labels and filtering. */
export function projectMembership(projects: ProjectInfo[]): Map<string, ProjectInfo> {
  const out = new Map<string, ProjectInfo>();
  for (const project of projects) {
    for (const projectPath of projectPaths(project)) {
      if (!out.has(projectPath)) out.set(projectPath, project);
    }
  }
  return out;
}

/**
 * Merge a partial read-model list into the previous one. Partial responses
 * omit rows the scan has not reached, so absent entries are kept — except one
 * whose path is now a member spelling of an incoming project: that project was
 * merged away, and leaving the stale root in place would make first-wins
 * membership keep its sessions under the old project.
 */
export function mergePartialProjects(current: ProjectInfo[], incoming: ProjectInfo[]): ProjectInfo[] {
  const byPath = new Map(current.map((project) => [project.path, project]));
  for (const project of incoming) byPath.set(project.path, project);
  const roots = new Set(incoming.map((project) => project.path));
  const members = new Set<string>();
  for (const project of incoming) {
    for (const projectPath of projectPaths(project)) members.add(projectPath);
  }
  for (const path of [...byPath.keys()]) {
    if (!roots.has(path) && members.has(path)) byPath.delete(path);
  }
  return [...byPath.values()];
}

/** Whether the project has merged sources, so merging it again would chain. */
export function hasMergedSources(project: ProjectInfo): boolean {
  return (project.mergedSources?.length ?? 0) > 0;
}

/**
 * Roots that can receive a merge from `sourcePath`. Multi-to-one is supported,
 * so a root that already has sources stays eligible; only the source's own
 * group is out (and it is hidden from the roots list anyway).
 */
export function mergeTargets(projects: ProjectInfo[], sourcePath: string): ProjectInfo[] {
  return projects.filter((project) => !projectPaths(project).includes(sourcePath));
}

/**
 * Why a remembered directory could not host the draft. `missing` means the
 * folder is gone; `unlisted` means the folder may still exist but no project
 * claims it any more (removed, hidden or filtered out of the list).
 */
export interface NewChatFallback {
  source: string;
  reason: 'missing' | 'unlisted';
}

export interface NewChatTarget {
  path: string;
  /** The spelling we left because it cannot host this draft. */
  fallback?: NewChatFallback;
}

/**
 * Where a fresh conversation should run. Any live spelling keeps its real cwd:
 * a merged source, a symlink history, or the worktree the current conversation
 * runs in. A spelling whose folder is gone — or that no project claims any
 * more — falls back to a surviving directory and reports which cwd was left
 * behind, so the caller can say so instead of silently changing directories.
 * An empty `path` means no project can host a conversation right now.
 */
export function resolveNewChatTarget(projects: ProjectInfo[], raw: string | null | undefined): NewChatTarget {
  const active = projectForPath(projects, raw);
  const missing = new Set(active?.missingPaths ?? []);
  // A single-spelling project reports its state on `exists`; a merged one
  // reports each deleted spelling in `missingPaths`.
  const rawMissing = Boolean(raw && active && (missing.has(raw) || (raw === active.path && active.exists === false)));
  if (active && raw && !rawMissing) return { path: raw };
  // A path no project claims may still be a real folder; say "not listed"
  // rather than claiming it is gone.
  const fallback: NewChatFallback | undefined =
    typeof raw !== 'string' || !raw ? undefined : { source: raw, reason: rawMissing ? 'missing' : 'unlisted' };
  // Prefer a surviving spelling of this project over an unrelated project: a
  // deleted root can still have a live worktree.
  const liveMember = active
    ? projectPaths(active).find(
        (candidate) =>
          candidate !== raw && !missing.has(candidate) && !(candidate === active.path && active.exists === false),
      )
    : undefined;
  const target =
    active && active.exists !== false
      ? active.path
      : (liveMember ?? projects.find((project) => project.exists !== false)?.path ?? '');
  return fallback ? { path: target, fallback } : { path: target };
}
