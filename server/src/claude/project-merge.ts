import type { ProjectMerge } from '@hermit/protocol';
import path from 'node:path';
import { normalizeProjectMerges } from '../config.js';
import { canonicalPath, canonicalPathAsync } from './fsutil.js';
import type { WorktreeResolver } from './worktree-root.js';

/**
 * Manual project grouping.
 *
 * A merge is one-way and single-level: `from`'s sessions are shown as `to`,
 * `to` can never become another source, and a source can never also be a
 * target. Both rules are checked again at read time (a hand-edited config must
 * not create a cycle) and at write time under the config lock.
 *
 * `groupOf` returns a canonical path, so a symlink, a deleted worktree spelling
 * and a physical path all resolve the same way as the rest of the read model.
 */
export interface ProjectGroupIndex {
  /** Canonical group for a raw path. Unmerged paths are their own group. */
  groupOf: (raw: string) => string;
  /** Canonical group for an already canonical path. */
  groupOfCanonical: (canonical: string) => string;
  sourceCanonicals: ReadonlySet<string>;
  targetCanonicals: ReadonlySet<string>;
  /** Canonical sources of one target, in config order. */
  sourcesOf: (targetCanonical: string) => readonly string[];
  /** A display spelling for a canonical path, when a merge named one. */
  spellingOfCanonical: (canonical: string) => string | undefined;
}

interface MergeEntry {
  merge: ProjectMerge;
  fromCanonical: string;
  toCanonical: string;
}

function canonicalCache(): (value: string) => string {
  const cache = new Map<string, string>();
  return (value: string): string => {
    let resolved = cache.get(value);
    if (resolved === undefined) {
      resolved = canonicalPath(value);
      cache.set(value, resolved);
    }
    return resolved;
  };
}

function groupIndexFromEntries(canonicalEntries: readonly MergeEntry[]): ProjectGroupIndex {
  const bySource = new Map<string, MergeEntry>();
  for (const entry of canonicalEntries) {
    if (entry.fromCanonical === entry.toCanonical) continue;
    // One entry per canonical source; the first spelling wins.
    if (!bySource.has(entry.fromCanonical)) bySource.set(entry.fromCanonical, entry);
  }

  // A target that is also a source would need a second hop. Drop that entry
  // instead of resolving two levels: the sidebar's flat contract is one hop.
  const sourceCanonicals = new Set(bySource.keys());
  const entries: MergeEntry[] = [];
  for (const entry of bySource.values()) {
    if (sourceCanonicals.has(entry.toCanonical)) continue;
    entries.push(entry);
  }

  const validSources = new Set(entries.map((entry) => entry.fromCanonical));
  const groupMap = new Map(entries.map((entry) => [entry.fromCanonical, entry.toCanonical]));
  const targetCanonicals = new Set(entries.map((entry) => entry.toCanonical));
  const byTarget = new Map<string, string[]>();
  const spelling = new Map<string, string>();
  for (const entry of entries) {
    const list = byTarget.get(entry.toCanonical);
    if (list) list.push(entry.fromCanonical);
    else byTarget.set(entry.toCanonical, [entry.fromCanonical]);
    if (!spelling.has(entry.fromCanonical)) spelling.set(entry.fromCanonical, entry.merge.from);
    if (!spelling.has(entry.toCanonical)) spelling.set(entry.toCanonical, entry.merge.to);
  }

  const groupOfCanonical = (canonicalPathValue: string): string =>
    groupMap.get(canonicalPathValue) ?? canonicalPathValue;

  return {
    groupOf: (raw) => groupOfCanonical(canonicalCache()(raw)),
    groupOfCanonical,
    sourceCanonicals: validSources,
    targetCanonicals,
    sourcesOf: (target) => byTarget.get(target) ?? [],
    spellingOfCanonical: (target) => spelling.get(target),
  };
}

export function createProjectGroupIndex(value: unknown): ProjectGroupIndex {
  const canonical = canonicalCache();
  const entries: MergeEntry[] = normalizeProjectMerges(value).map((merge) => ({
    merge,
    fromCanonical: canonical(merge.from),
    toCanonical: canonical(merge.to),
  }));
  const index = groupIndexFromEntries(entries);
  return { ...index, groupOf: (raw) => index.groupOfCanonical(canonical(raw)) };
}

type ProjectMergeErrorCode =
  | 'project_merge_invalid'
  | 'project_merge_chain'
  | 'project_merge_limit'
  | 'project_merge_source_unknown'
  | 'project_merge_target_unknown';

type ProjectMergeValidation =
  | { ok: true; merge: ProjectMerge }
  | { ok: false; code: ProjectMergeErrorCode; message: string };

/**
 * Validate a merge against the current config. Must run inside `updateConfig`:
 * the same canonical/chain rules are re-evaluated from the locked snapshot.
 *
 * `knownPaths` are the project roots and discovered transcript paths the server
 * already knows, as raw spellings; canonicalizing them here keeps a symlink
 * spelling from being rejected as unknown. `worktrees` is the same resolver the
 * read model uses, so validation and grouping cannot disagree about legacy
 * entries.
 */
export function validateProjectMerge(
  value: unknown,
  from: string,
  to: string,
  knownPaths: Iterable<string>,
  worktrees: WorktreeResolver,
): ProjectMergeValidation {
  const fromRaw = from.trim();
  const toRaw = to.trim();
  if (!fromRaw || !toRaw || !path.isAbsolute(fromRaw) || !path.isAbsolute(toRaw)) {
    return { ok: false, code: 'project_merge_invalid', message: '合并路径必须是绝对路径' };
  }

  const effective = effectiveProjectMerges(value, worktrees);
  const index = createProjectResolver(effective, worktrees);
  const canonical = canonicalCache();
  const fromCanonical = canonical(fromRaw);
  const toCanonical = canonical(toRaw);
  if (fromCanonical === toCanonical) {
    return { ok: false, code: 'project_merge_invalid', message: '不能把项目合并到自身' };
  }

  const known = new Set<string>();
  for (const item of knownPaths) known.add(canonical(item));

  const fromKnown =
    known.has(fromCanonical) || index.sourceCanonicals.has(fromCanonical) || index.targetCanonicals.has(fromCanonical);
  if (!fromKnown) {
    return { ok: false, code: 'project_merge_source_unknown', message: '源项目路径未知' };
  }
  const toKnown = known.has(toCanonical) || index.targetCanonicals.has(toCanonical);
  if (!toKnown) {
    return { ok: false, code: 'project_merge_target_unknown', message: '目标项目路径未知' };
  }

  // Moving a whole group, or merging into a source, would need a second hop.
  if (index.targetCanonicals.has(fromCanonical) || index.sourceCanonicals.has(toCanonical)) {
    return { ok: false, code: 'project_merge_chain', message: '项目合并只支持一层，不能形成链' };
  }
  if (index.groupOfCanonical(fromCanonical) === toCanonical) {
    return { ok: true, merge: { from: fromRaw, to: toRaw } };
  }

  const current = effective.filter((entry) => canonical(entry.from) !== fromCanonical);
  if (current.length >= 200) {
    return { ok: false, code: 'project_merge_limit', message: '项目合并数量已达上限' };
  }
  const next = [...current, { from: fromRaw, to: toRaw }];
  const confirmed = createProjectResolver(next, worktrees);
  if (confirmed.groupOfCanonical(fromCanonical) !== toCanonical) {
    return { ok: false, code: 'project_merge_chain', message: '项目合并只支持一层，不能形成链' };
  }
  return { ok: true, merge: { from: fromRaw, to: toRaw } };
}

/**
 * A stored endpoint that is itself a linked worktree predates automatic
 * folding. Applying such an entry after normalization would merge the whole
 * main checkout, so read and write paths both ignore it; the worktree already
 * groups under its main root without a manual entry.
 */
function isLegacyWorktreeEndpoint(merge: ProjectMerge, worktrees: WorktreeResolver): boolean {
  return (
    worktrees.rootOf(merge.from) !== canonicalPath(merge.from) || worktrees.rootOf(merge.to) !== canonicalPath(merge.to)
  );
}

/** Stored merges that still apply once worktree folding has precedence. */
function effectiveProjectMerges(value: unknown, worktrees: WorktreeResolver): ProjectMerge[] {
  return normalizeProjectMerges(value).filter((merge) => !isLegacyWorktreeEndpoint(merge, worktrees));
}

/**
 * Project grouping with linked worktrees folded in.
 *
 * Merge entries with a worktree endpoint are ignored (they predate automatic
 * folding), and a worktree-to-root merge is a self-merge; neither survives as
 * a manual entry. The one-way, one-level contract stays in
 * `createProjectGroupIndex`.
 */
export function createProjectResolver(value: unknown, worktrees: WorktreeResolver): ProjectGroupIndex {
  const merges: ProjectMerge[] = [];
  // Keep the user's original spelling when it can still name the group root.
  // A canonicalized merge would otherwise make `/var/...` and `/private/var/...`
  // spellings disappear from `paths` and `mergedSources`.
  const spelling = new Map<string, string>();
  for (const merge of normalizeProjectMerges(value)) {
    const fromCanonical = canonicalPath(merge.from);
    const toCanonical = canonicalPath(merge.to);
    const from = worktrees.rootOfCanonical(fromCanonical);
    const to = worktrees.rootOfCanonical(toCanonical);
    // A worktree endpoint is a legacy entry; see effectiveProjectMerges.
    if (from !== fromCanonical || to !== toCanonical) continue;
    if (from === to) continue;
    merges.push({ from, to });
    if (!spelling.has(from)) spelling.set(from, merge.from);
    if (!spelling.has(to)) spelling.set(to, merge.to);
  }
  const index = createProjectGroupIndex(merges);
  return {
    ...index,
    groupOf: (raw) => index.groupOfCanonical(worktrees.rootOf(raw)),
    groupOfCanonical: (canonical) => index.groupOfCanonical(worktrees.rootOfCanonical(canonical)),
    spellingOfCanonical: (target) => spelling.get(target) ?? index.spellingOfCanonical(target),
  };
}

/**
 * Pure resolver from already-resolved canonical/worktree mappings. Used by the
 * async layout builder and by the synchronous provisional view applied right
 * after an explicit config change: an endpoint without a known canonical or
 * worktree root is left unresolved (fail-closed), never probed with sync fs.
 */
export function createProjectResolverFromResolved(
  value: unknown,
  resolveCanonical: (raw: string) => string | null,
  rootOfCanonical: (canonical: string) => string | null,
): ProjectGroupIndex {
  const merges: ProjectMerge[] = [];
  const spelling = new Map<string, string>();
  for (const merge of normalizeProjectMerges(value)) {
    const fromCanonical = resolveCanonical(merge.from);
    const toCanonical = resolveCanonical(merge.to);
    if (!fromCanonical || !toCanonical) continue;
    const from = rootOfCanonical(fromCanonical);
    const to = rootOfCanonical(toCanonical);
    if (!from || !to) continue;
    if (from !== fromCanonical || to !== toCanonical) continue;
    if (from === to) continue;
    merges.push({ from, to });
    if (!spelling.has(from)) spelling.set(from, merge.from);
    if (!spelling.has(to)) spelling.set(to, merge.to);
  }
  const index = createProjectGroupIndex(merges);
  return {
    ...index,
    groupOf: (raw) => {
      const canonical = resolveCanonical(raw);
      if (!canonical) return raw;
      return index.groupOfCanonical(rootOfCanonical(canonical) ?? canonical);
    },
    groupOfCanonical: (canonical) => index.groupOfCanonical(rootOfCanonical(canonical) ?? canonical),
    spellingOfCanonical: (target) => spelling.get(target) ?? index.spellingOfCanonical(target),
  };
}

/**
 * Async main-thread counterpart of {@link createProjectResolver}. Callers
 * must canonicalize and warm candidate paths through the async worktree
 * resolver before asking the returned index about them, so its sync lookups
 * only read memory. Merge endpoints are canonicalized and resolved here.
 */
export async function createProjectResolverAsync(
  value: unknown,
  worktrees: WorktreeResolver,
): Promise<ProjectGroupIndex> {
  const entries: MergeEntry[] = [];
  const spelling = new Map<string, string>();
  for (const merge of normalizeProjectMerges(value)) {
    const fromCanonical = await canonicalPathAsync(merge.from);
    const toCanonical = await canonicalPathAsync(merge.to);
    const from = await worktrees.rootOfCanonicalAsync(fromCanonical);
    const to = await worktrees.rootOfCanonicalAsync(toCanonical);
    // A worktree endpoint is a legacy entry; see effectiveProjectMerges.
    if (from !== fromCanonical || to !== toCanonical) continue;
    if (from === to) continue;
    entries.push({ merge, fromCanonical: from, toCanonical: to });
    if (!spelling.has(from)) spelling.set(from, merge.from);
    if (!spelling.has(to)) spelling.set(to, merge.to);
  }
  const index = groupIndexFromEntries(entries);
  return {
    ...index,
    groupOf: (raw) => index.groupOfCanonical(worktrees.rootOf(raw)),
    groupOfCanonical: (canonical) => index.groupOfCanonical(worktrees.rootOfCanonical(canonical)),
    spellingOfCanonical: (target) => spelling.get(target) ?? index.spellingOfCanonical(target),
  };
}
