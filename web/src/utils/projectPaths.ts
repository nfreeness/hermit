import type { ProjectInfo } from '@hermit/protocol';

/**
 * All folder spellings a project covers. The server lists the project itself
 * plus every merged source; older or merge-free payloads fall back to `path`.
 */
export function projectPaths(project: ProjectInfo): string[] {
  return project.paths && project.paths.length > 0 ? project.paths : [project.path];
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

export interface NewChatTarget {
  path: string;
  /** The member spelling we left because its directory is gone. */
  fallbackSource?: string;
}

/**
 * Where a fresh conversation should run. Any live spelling keeps its real cwd:
 * a merged source, a symlink history, or the worktree the current conversation
 * runs in. A spelling whose folder is gone falls back to the project root and
 * reports which cwd was left behind, so the caller can say so instead of
 * silently changing directories.
 */
export function resolveNewChatTarget(projects: ProjectInfo[], raw: string | null | undefined): NewChatTarget {
  const active = projectForPath(projects, raw);
  const member = Boolean(raw && active && projectPaths(active).includes(raw));
  const memberMissing = Boolean(raw && active?.missingPaths?.includes(raw));
  if (active && raw && member && !memberMissing) return { path: raw };
  const fallbackSource = memberMissing && raw ? raw : undefined;
  const target =
    active && active.exists !== false
      ? active.path
      : (projects.find((project) => project.exists !== false)?.path ?? active?.path ?? raw ?? '');
  return fallbackSource ? { path: target, fallbackSource } : { path: target };
}
