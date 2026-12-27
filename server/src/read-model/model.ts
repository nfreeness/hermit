import { stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import type { AgentBackend, ContentOrder, ProjectInfo, SessionSummary } from '@hermit/protocol';
import type { ProjectedTail } from '../transcript/tail-projection.js';
import {
  getConfigCommitRevision,
  loadConfig,
  normalizeHiddenProjects,
  normalizeProjectVisibility,
  type AppConfig,
} from '../config.js';
import type { SearchUnit } from '../search/session-search.js';
import {
  currentIndexedFile,
  noteSessionRecord,
  requestSessionProbe,
  seedSessionIndexRecords,
} from './session-index.js';
import { canonicalPath, canonicalPathAsync, directoryExists } from '../claude/fsutil.js';
import { projectIdFor } from '../claude/project-id.js';
import {
  createProjectResolver,
  createProjectResolverAsync,
  createProjectResolverFromResolved,
} from '../claude/project-merge.js';
import { createLogger } from '../logging/index.js';
import { worktrees } from '../claude/worktree-root.js';
import { resolveVisibleProjects } from '../claude/project-visibility.js';
import { clearAllTitleOverrides } from './title-overrides.js';

/**
 * The projection every read goes through.
 *
 * `sessions` holds metadata for every substantive transcript (visible project
 * or not) so archived conversations and the full `/api/sessions` list survive a
 * restart without re-parsing. `units` is only kept for projects the current
 * config makes visible — the same privacy rule the old search index had.
 *
 * W2.1 source versions and caches:
 * - `transcriptVersion`: transcript summary/membership changes; lazily builds
 *   the `updatedAt`-ordered base id list only when a full list asks for it.
 * - `projectionRevision`: projection membership/summary changes for project
 *   statistics (invalidated with `layoutVersion`).
 * - `configRevision + discoveryRevision + worktreeEpoch`: layout version for
 *   the cached project grouping/visibility/display-path mapping. Cached
 *   `knownProjectPaths()` reads it without stat or canonical re-resolution
 *   while the cache is fresh; `exists`/`missingPaths` are computed fresh per
 *   response. The version advances on config/discovery/data invalidation, not
 *   on every layout build, so one backend's build never invalidates another
 *   scope's cached layout. A TTL rebuild that changes this scope's path
 *   grouping still drops that scope's statistics cache, since the version
 *   alone does not change on a TTL expiry.
 *
 * The full app-state memory store and write queue are W3; this module only
 * owns projection/layout caches.
 *
 * This module never imports `claude/store.ts`: the parser feeds the snapshot,
 * the store queries it, and the dependency runs one way.
 */

export interface ReadModelSession {
  id: string;
  /** The backend that owns this transcript; it decides how it is parsed. */
  backend: AgentBackend;
  /** Physical file; newest mtime when the same id exists under two cwds. */
  file: string;
  /** `${mtimeMs}:${size}` of the file this record was parsed from. */
  key: string;
  /** Parser projection version that produced the summary and units. */
  parserVersion: number;
  /** File identity snapshot captured with the last parse/tail (no live fs). */
  fileIdentity?: string;
  /** Subagent directory digest captured with the last parse/tail. */
  subagentsDigest?: string;
  /** Recorded turn-duration digest captured with the last parse/tail. */
  turnDurationsDigest?: string;
  summary: SessionSummary;
  substantive: boolean;
  /** Search text, present only while the session's project is visible. */
  units?: SearchUnit[];
  /** Search text exceeded the per-session or projection caps; the middle was dropped. */
  unitsTruncated?: boolean;
  /** Number of search units not retained because of those caps. */
  unitsDropped?: number;
  /** Versioned newest-page projection; kept only for visible/live rows. */
  tail?: ProjectedTail;
  /** Metadata/content version of `tail` in the current clock epoch. */
  tailMetaVersion?: string;
  tailContentOrder?: ContentOrder;
  /** LRU stamp for the bounded in-memory tail projection cache. */
  tailUsedAt?: number;
}

export interface ReadModelSnapshot {
  sessions: Map<string, ReadModelSession>;
  /**
   * Project paths from the last persisted scan, used only as candidates.
   * They are re-filtered against the *current* config on load; the live
   * discovered set is always derived from `sessions`.
   */
  discoveredPaths: Set<string>;
  builtAt: string | null;
}

/* ------------------------------ source versions --------------------------- */

let transcriptVersion = 1;
let projectionRevision = 1;
let discoveryRevision = 1;
let layoutConfigRevision = 1;
let worktreeEpoch = 0;
let lastSeenConfigCommit = getConfigCommitRevision();
let lastConfigSignature = '';

function syncConfigCommit(): void {
  const commit = getConfigCommitRevision();
  if (commit !== lastSeenConfigCommit) {
    lastSeenConfigCommit = commit;
    layoutConfigRevision += 1;
  }
}

export function getWorktreeEpoch(): number {
  return worktreeEpoch;
}

/** `configRevision + discoveryRevision + worktreeEpoch` as one invalidation key. */
export function getLayoutVersion(): string {
  syncConfigCommit();
  return `${layoutConfigRevision}:${discoveryRevision}:${worktreeEpoch}`;
}

/* ------------------------------- snapshot -------------------------------- */

interface PathStat {
  members: Map<string, string>;
  latestAt: string | null;
}

type PathIndexOf = Map<string, Map<string, PathStat>>;

/** `*` aggregates every backend; a backend id scopes one harness's view. */
const pathIndexes: PathIndexOf = new Map();

function isConversationRecord(record: ReadModelSession): boolean {
  return record.summary.messageCount > 0 && record.substantive;
}

function recomputeLatest(stat: PathStat): void {
  let latest: string | null = null;
  for (const at of stat.members.values()) {
    if (!latest || at > latest) latest = at;
  }
  stat.latestAt = latest;
}

function addToPathIndex(scope: string, id: string, projectPath: string, updatedAt: string): boolean {
  let paths = pathIndexes.get(scope);
  if (!paths) {
    paths = new Map();
    pathIndexes.set(scope, paths);
  }
  let stat = paths.get(projectPath);
  const addedPath = !stat;
  if (!stat) {
    stat = { members: new Map(), latestAt: null };
    paths.set(projectPath, stat);
  }
  stat.members.set(id, updatedAt);
  if (!stat.latestAt || updatedAt > stat.latestAt) stat.latestAt = updatedAt;
  return addedPath;
}

function removeFromPathIndex(scope: string, id: string, projectPath: string): boolean {
  const paths = pathIndexes.get(scope);
  const stat = paths?.get(projectPath);
  if (!paths || !stat) return false;
  const removedAt = stat.members.get(id);
  if (!stat.members.delete(id)) return false;
  if (stat.members.size === 0) {
    paths.delete(projectPath);
    return true;
  }
  if (removedAt !== undefined && stat.latestAt === removedAt) recomputeLatest(stat);
  return false;
}

/* ------------------------------ layout cache ------------------------------- */

const logger = createLogger({}, 'read-model');

const DEFAULT_LAYOUT_TTL_MS = 30_000;
const LAYOUT_CACHE_BUDGET_BYTES = 1_000_000;
const BASE_ORDER_CACHE_BUDGET_BYTES = 4_000_000;

let layoutTtlMs = DEFAULT_LAYOUT_TTL_MS;
let layoutCacheBudgetBytes = LAYOUT_CACHE_BUDGET_BYTES;
let baseOrderCacheBudgetBytes = BASE_ORDER_CACHE_BUDGET_BYTES;

interface LayoutEntry {
  key: string;
  id: string;
  path: string;
  name: string;
  paths?: string[];
  mergedSources?: string[];
  mergedSourceCount?: number;
}

type LayoutStatus = 'ready' | 'rebuilding' | 'not_ready';
type ProjectPathClass = 'visible' | 'hidden' | 'pending';

interface LayoutState {
  scope: string;
  version: string;
  configSignature: string;
  builtAt: number;
  entries: LayoutEntry[];
  knownPaths: Set<string>;
  /** Raw project path → canonical group key for this scope. */
  pathGroup: Map<string, string>;
  /** Raw spelling → canonical path, learned from async fs during the last build. */
  canonicalByRaw: Map<string, string>;
  /** Canonical path → worktree root, learned from async fs during the last build. */
  rootByCanonical: Map<string, string>;
  /** Canonical path → merged group key. */
  groupByCanonical: Map<string, string>;
  hiddenPaths: Set<string>;
  visibleGroups: Set<string>;
  hiddenGroups: Set<string>;
  /** A provisional view built synchronously from already-resolved paths. */
  provisional?: boolean;
  bytes: number;
}

interface GroupStat {
  count: number;
  latestAt: string | null;
}

interface GroupStatsCache {
  layoutVersion: string;
  projectionRevision: number;
  stats: Map<string, GroupStat>;
}

interface BaseOrderCache {
  version: number;
  ids: string[];
  bytes: number;
}

const layoutByScope = new Map<string, LayoutState>();
const groupStatsByScope = new Map<string, GroupStatsCache>();
const baseOrderByScope = new Map<string, BaseOrderCache>();
const pendingLayoutRebuilds = new Map<string, Promise<LayoutState | null>>();
/** Scope → earliest time a failed rebuild may retry automatically. */
const layoutRetryAt = new Map<string, number>();
const LAYOUT_REBUILD_BACKOFF_MIN_MS = 1_000;
const LAYOUT_REBUILD_BACKOFF_MAX_MS = 60_000;
let layoutGeneration = 0;
let layoutRebuildListener: ((scope: string) => void) | null = null;
let layoutTtlTimer: NodeJS.Timeout | null = null;

let layoutBuilds = 0;
let layoutRebuilds = 0;
let layoutRebuildFailures = 0;
let baseOrderBuilds = 0;
let statsRebuilds = 0;
let statsIncrementalUpdates = 0;

function configSignatureOf(config: AppConfig): string {
  return JSON.stringify([
    config.projects.map((project) => [project.path, project.name]),
    normalizeHiddenProjects(config.hiddenProjects),
    config.projectMerges ?? [],
    normalizeProjectVisibility(config.projectVisibility),
    config.preferencesRevision ?? 0,
  ]);
}

function layoutBytes(layout: Omit<LayoutState, 'bytes'>): number {
  let bytes = 256 + layout.knownPaths.size * 48 + layout.hiddenPaths.size * 48;
  for (const [raw, group] of layout.pathGroup) bytes += raw.length * 2 + group.length * 2 + 64;
  for (const entry of layout.entries) {
    bytes += 200 + entry.path.length * 2 + entry.name.length * 2;
    for (const value of entry.paths ?? []) bytes += value.length * 2 + 16;
    for (const value of entry.mergedSources ?? []) bytes += value.length * 2 + 16;
  }
  return bytes;
}

function trimLayoutCache(): void {
  let total = 0;
  for (const layout of layoutByScope.values()) total += layout.bytes;
  while (total > layoutCacheBudgetBytes && layoutByScope.size > 1) {
    const oldest = layoutByScope.keys().next().value;
    if (oldest === undefined) break;
    const removed = layoutByScope.get(oldest)!;
    layoutByScope.delete(oldest);
    groupStatsByScope.delete(oldest);
    total -= removed.bytes;
  }
}

function touchLayout(scope: string, layout: LayoutState): void {
  layoutByScope.delete(scope);
  layoutByScope.set(scope, layout);
}

function invalidateLayoutCaches(): void {
  layoutGeneration += 1;
  layoutByScope.clear();
  groupStatsByScope.clear();
  pendingLayoutRebuilds.clear();
  layoutRetryAt.clear();
  clearLayoutTtlTimer();
}

function clearLayoutTtlTimer(): void {
  if (layoutTtlTimer) clearTimeout(layoutTtlTimer);
  layoutTtlTimer = null;
}

function layoutRebuildBackoffMs(): number {
  const ttl = Number.isFinite(layoutTtlMs) && layoutTtlMs > 0 ? layoutTtlMs : 0;
  return Math.min(LAYOUT_REBUILD_BACKOFF_MAX_MS, Math.max(LAYOUT_REBUILD_BACKOFF_MIN_MS, ttl));
}

function layoutTtlTick(): void {
  layoutTtlTimer = null;
  const now = Date.now();
  for (const [scope, layout] of [...layoutByScope]) {
    if (pendingLayoutRebuilds.has(scope)) continue;
    const retryAt = layoutRetryAt.get(scope);
    if (retryAt !== undefined) {
      if (now < retryAt) continue;
      layoutRetryAt.delete(scope);
      void scheduleLayoutRebuild(scope);
      continue;
    }
    const expired = Number.isFinite(layoutTtlMs) && layoutTtlMs > 0 && now - layout.builtAt >= layoutTtlMs;
    if (expired) void scheduleLayoutRebuild(scope);
  }
  for (const [scope, retryAt] of [...layoutRetryAt]) {
    if (pendingLayoutRebuilds.has(scope)) continue;
    if (now < retryAt) continue;
    layoutRetryAt.delete(scope);
    void scheduleLayoutRebuild(scope);
  }
  scheduleLayoutTtlTimer();
}

/**
 * Reset the TTL timer to the earliest cached layout expiry or failed-rebuild
 * retry time. Scopes with an in-flight rebuild are skipped; their completion
 * reschedules the timer. Failed scopes wait out their backoff instead of
 * spinning on the still-expired previous snapshot.
 */
function scheduleLayoutTtlTimer(): void {
  clearLayoutTtlTimer();
  let earliest = Number.POSITIVE_INFINITY;
  const ttlEnabled = Number.isFinite(layoutTtlMs) && layoutTtlMs > 0;
  for (const [scope, layout] of layoutByScope) {
    if (pendingLayoutRebuilds.has(scope)) continue;
    const retryAt = layoutRetryAt.get(scope);
    if (retryAt !== undefined) {
      earliest = Math.min(earliest, retryAt);
      continue;
    }
    if (!ttlEnabled) continue;
    earliest = Math.min(earliest, layout.builtAt + layoutTtlMs);
  }
  for (const [scope, retryAt] of layoutRetryAt) {
    if (!layoutByScope.has(scope) && !pendingLayoutRebuilds.has(scope)) {
      earliest = Math.min(earliest, retryAt);
    }
  }
  if (!Number.isFinite(earliest)) return;
  // A boundary tick can observe `builtAt + ttl === now` without rebuilding; a
  // 1ms floor avoids scheduling a stream of zero-delay timers around it.
  const delay = Math.max(1, earliest - Date.now());
  layoutTtlTimer = setTimeout(layoutTtlTick, delay);
  layoutTtlTimer.unref?.();
}

/** Subscribe to completed background layout rebuilds (scope changed). */
export function onLayoutRebuilt(listener: ((scope: string) => void) | null): void {
  layoutRebuildListener = listener;
}

function sameKnownPaths(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

function samePathGroup(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function commitLayout(
  scope: string,
  layout: LayoutState,
  previous: LayoutState | undefined,
  countBuild: boolean,
): void {
  layoutByScope.set(scope, layout);
  if (!previous || !samePathGroup(previous.pathGroup, layout.pathGroup)) {
    groupStatsByScope.delete(scope);
  }
  trimLayoutCache();
  if (countBuild) layoutBuilds += 1;
  layoutRetryAt.delete(scope);
  scheduleLayoutTtlTimer();
}

function notifyLayoutChanged(scope: string, previous: LayoutState | undefined, layout: LayoutState): void {
  if (previous && !previousChanged(previous, layout)) return;
  if (!layoutRebuildListener) return;
  try {
    layoutRebuildListener(scope);
  } catch (error) {
    console.warn('[read-model] 布局重建回调失败', error);
  }
}

function discoveredRawPathsFor(scope: string): string[] {
  const pathStats = pathIndexes.get(scope) ?? new Map<string, PathStat>();
  return [...pathStats.entries()]
    .sort((a, b) => (b[1].latestAt ?? '').localeCompare(a[1].latestAt ?? ''))
    .map(([rawPath]) => rawPath);
}

function layoutCandidatePaths(discoveredRawPaths: string[], config: AppConfig): Set<string> {
  const candidates = new Set<string>();
  for (const project of config.projects) candidates.add(project.path);
  for (const value of normalizeHiddenProjects(config.hiddenProjects)) candidates.add(value);
  for (const merge of config.projectMerges ?? []) {
    candidates.add(merge.from);
    candidates.add(merge.to);
  }
  for (const value of discoveredRawPaths) candidates.add(value);
  return candidates;
}

interface AssembleInput {
  scope: string;
  config: AppConfig;
  version: string;
  configSignature: string;
  discoveredRawPaths: string[];
  canonicalByRaw: Map<string, string>;
  rootByCanonical: Map<string, string>;
  provisional: boolean;
}

function assembleLayout(input: AssembleInput): LayoutState {
  const { scope, config, version, configSignature, discoveredRawPaths, canonicalByRaw, rootByCanonical } = input;
  const canonical = (raw: string): string | null => canonicalByRaw.get(raw) ?? null;
  const rootOf = (canonicalValue: string): string => rootByCanonical.get(canonicalValue) ?? canonicalValue;

  // Linked worktrees are folded into their main checkout before manual merges
  // are applied, so the sidebar and the cost summary group them the same way.
  // The session's real cwd is unchanged; only the project key is.
  const groups = createProjectResolverFromResolved(
    config.projectMerges,
    (raw) => canonical(raw),
    (canonicalValue) => rootByCanonical.get(canonicalValue) ?? null,
  );
  const groupOf = (canonicalValue: string): string => groups.groupOfCanonical(canonicalValue);

  const claimedByCanonical = new Map<string, { project: (typeof config.projects)[number]; secondary: boolean }>();
  for (const project of config.projects) {
    const canonicalPathValue = canonical(project.path);
    if (!canonicalPathValue) continue;
    const key = groupOf(canonicalPathValue);
    const worktree = rootOf(canonicalPathValue) !== canonicalPathValue;
    // A merge source's own claim must not name the target either.
    const source = groups.sourceCanonicals.has(canonicalPathValue) && key !== canonicalPathValue;
    const secondary = worktree || source;
    const current = claimedByCanonical.get(key);
    // A secondary claim keeps its folder authorized, but it must not rename or
    // replace the group root's own claim.
    if (!current || (current.secondary && !secondary)) {
      claimedByCanonical.set(key, { project, secondary });
    }
  }
  const discoveredByCanonical = new Map<string, string>();
  // Spellings are tracked twice: by their own canonical path (a merge source's
  // symlink history) and by the final group key (a worktree's spellings, which
  // have no merge entry of their own).
  const spellingsByCanonical = new Map<string, string[]>();
  const spellingsByGroup = new Map<string, string[]>();
  const addSpelling = (target: Map<string, string[]>, key: string, value: string): void => {
    const list = target.get(key);
    if (list) {
      if (!list.includes(value)) list.push(value);
    } else {
      target.set(key, [value]);
    }
  };
  for (const project of config.projects) {
    const canonicalPathValue = canonical(project.path);
    if (!canonicalPathValue) continue;
    addSpelling(spellingsByCanonical, canonicalPathValue, project.path);
    addSpelling(spellingsByGroup, groupOf(canonicalPathValue), project.path);
  }
  for (const rawPath of discoveredRawPaths) {
    const canonicalPathValue = canonical(rawPath);
    if (!canonicalPathValue) continue;
    const key = groupOf(canonicalPathValue);
    if (!discoveredByCanonical.has(key)) {
      // A merge target or worktree displays the group root, not whichever
      // source session happened to be scanned first; other spellings keep
      // their original form.
      const root = rootOf(canonicalPathValue);
      discoveredByCanonical.set(key, groups.spellingOfCanonical(key) ?? (root === canonicalPathValue ? rawPath : root));
    }
    // Keep every spelling, not just the first: a client matches sessions by
    // raw `projectPath`, and symlink/worktree spellings must all resolve here.
    addSpelling(spellingsByCanonical, canonicalPathValue, rawPath);
    addSpelling(spellingsByGroup, key, rawPath);
  }

  const hidden = new Set<string>();
  for (const raw of normalizeHiddenProjects(config.hiddenProjects)) {
    const canonicalPathValue = canonical(raw);
    if (!canonicalPathValue) continue;
    const root = rootOf(canonicalPathValue);
    // Removing a worktree must not remove the main checkout. A merge source is
    // already hidden by the merge itself.
    if (root !== canonicalPathValue || groups.sourceCanonicals.has(root)) continue;
    hidden.add(groupOf(root));
  }

  const visible = resolveVisibleProjects({
    claimed: claimedByCanonical.keys(),
    discovered: discoveredByCanonical.keys(),
    hidden,
    visibility: normalizeProjectVisibility(config.projectVisibility),
  });
  // A merge target is an implicit root: otherwise a target with no sessions of
  // its own (or an unclaimed discovered one in manual mode) would disappear and
  // take the whole merged group with it. A tombstoned target stays hidden.
  for (const target of groups.targetCanonicals) {
    if (!hidden.has(target)) visible.add(target);
  }
  for (const source of groups.sourceCanonicals) visible.delete(source);

  const entries: LayoutEntry[] = [];
  const knownPaths = new Set<string>();
  for (const key of visible) {
    const claimed = claimedByCanonical.get(key);
    // A worktree claim never becomes the project's display spelling or name;
    // it only contributes to `paths` below.
    const claimedPath = claimed && !claimed.secondary ? claimed.project.path : undefined;
    const displayPath = claimedPath ?? discoveredByCanonical.get(key) ?? groups.spellingOfCanonical(key) ?? key;
    const sources = groups.sourcesOf(key);
    const members = [key, ...sources];
    const paths: string[] = [];
    const addPath = (value: string): void => {
      if (!paths.includes(value)) paths.push(value);
    };
    addPath(displayPath);
    for (const spelling of spellingsByGroup.get(key) ?? []) addPath(spelling);
    for (const member of members) {
      // The canonical member comes first: a cost row is keyed by canonical
      // path, so clients can match it back to this project even when the
      // claim and the transcript spellings differ.
      addPath(member);
      const mergedSpelling = groups.spellingOfCanonical(member);
      if (mergedSpelling) addPath(mergedSpelling);
      for (const spelling of spellingsByCanonical.get(member) ?? []) addPath(spelling);
    }
    const mergedSources: string[] = [];
    const addSource = (value: string): void => {
      if (!mergedSources.includes(value)) mergedSources.push(value);
    };
    for (const member of sources) {
      addSource(member);
      const mergedSpelling = groups.spellingOfCanonical(member);
      if (mergedSpelling) addSource(mergedSpelling);
      for (const spelling of spellingsByCanonical.get(member) ?? []) addSource(spelling);
    }
    const entry: LayoutEntry = {
      key,
      id: projectIdFor(displayPath),
      path: displayPath,
      name: (claimed && !claimed.secondary ? claimed.project.name : '') || path.basename(displayPath) || displayPath,
      ...(paths.length > 1 ? { paths } : {}),
      ...(mergedSources.length > 0 ? { mergedSources, mergedSourceCount: sources.length } : {}),
    };
    entries.push(entry);
    for (const value of paths) knownPaths.add(value);
  }

  const pathGroup = new Map<string, string>();
  for (const rawPath of discoveredRawPaths) {
    const canonicalPathValue = canonical(rawPath);
    if (!canonicalPathValue) continue;
    pathGroup.set(rawPath, groupOf(canonicalPathValue));
  }

  const allCanonicals = new Set<string>(canonicalByRaw.values());
  for (const root of rootByCanonical.values()) allCanonicals.add(root);
  for (const canonicalValue of rootByCanonical.keys()) allCanonicals.add(canonicalValue);
  for (const target of groups.targetCanonicals) allCanonicals.add(target);
  for (const source of groups.sourceCanonicals) allCanonicals.add(source);
  const groupByCanonical = new Map<string, string>();
  for (const canonicalValue of allCanonicals) {
    groupByCanonical.set(canonicalValue, groupOf(canonicalValue));
  }
  const visibleGroups = new Set<string>(groupByCanonical.values());
  for (const key of visible) visibleGroups.add(key);
  for (const key of [...visibleGroups]) {
    if (!visible.has(key)) visibleGroups.delete(key);
  }
  const hiddenGroups = new Set<string>();
  const hiddenPaths = new Set<string>();
  for (const [raw, canonicalValue] of canonicalByRaw) {
    const group = groupByCanonical.get(canonicalValue) ?? groupOf(canonicalValue);
    if (visibleGroups.has(group)) continue;
    hiddenGroups.add(group);
    hiddenPaths.add(raw);
    hiddenPaths.add(canonicalValue);
    hiddenPaths.add(rootOf(canonicalValue));
    hiddenPaths.add(group);
  }
  for (const group of groupByCanonical.values()) {
    if (!visibleGroups.has(group)) hiddenGroups.add(group);
  }

  const layout: LayoutState = {
    scope,
    version,
    configSignature,
    builtAt: Date.now(),
    entries,
    knownPaths,
    pathGroup,
    canonicalByRaw: new Map(canonicalByRaw),
    rootByCanonical: new Map(rootByCanonical),
    groupByCanonical,
    hiddenPaths,
    visibleGroups,
    hiddenGroups,
    ...(input.provisional ? { provisional: true } : {}),
    bytes: 0,
  };
  layout.bytes = layoutBytes(layout);
  return layout;
}

let layoutBuildHookForTests: ((scope: string) => void | Promise<void>) | null = null;

/** Test hook: delay or fail a layout build to exercise cold-start/rebuild semantics. */
export function __setLayoutBuildHookForTests(hook: ((scope: string) => void | Promise<void>) | null): void {
  layoutBuildHookForTests = hook;
}

async function buildLayoutAsync(
  scope: string,
  config: AppConfig,
  version: string,
  configSignature: string,
): Promise<LayoutState> {
  if (layoutBuildHookForTests) await layoutBuildHookForTests(scope);
  const discoveredRawPaths = discoveredRawPathsFor(scope);
  const candidates = layoutCandidatePaths(discoveredRawPaths, config);
  // Refresh the worktree resolver with what is on disk now, all through async
  // fs. The sync resolver calls in assembleLayout then only read memory.
  await Promise.all([...candidates].map((raw) => worktrees.rootOfFreshAsync(raw)));
  const canonicalByRaw = new Map<string, string>();
  await Promise.all(
    [...candidates].map(async (raw) => {
      canonicalByRaw.set(raw, await canonicalPathAsync(raw));
    }),
  );
  const canonicals = [...new Set(canonicalByRaw.values())];
  const rootByCanonical = new Map<string, string>();
  const roots = await Promise.all(
    canonicals.map(async (canonicalValue) => {
      const root = await worktrees.rootOfCanonicalAsync(canonicalValue);
      rootByCanonical.set(canonicalValue, root);
      return root;
    }),
  );
  const extra = [...new Set(roots)].filter((root) => !rootByCanonical.has(root));
  if (extra.length > 0) {
    await Promise.all(
      extra.map(async (root) => {
        rootByCanonical.set(root, await worktrees.rootOfCanonicalAsync(root));
      }),
    );
  }
  return assembleLayout({
    scope,
    config,
    version,
    configSignature,
    discoveredRawPaths,
    canonicalByRaw,
    rootByCanonical,
    provisional: false,
  });
}

/**
 * Synchronous provisional view after an explicit config change: apply the new
 * visibility/merge/hidden rules to paths we have already canonicalized and
 * resolved. Unknown new paths stay unresolved (pending, fail-closed) until the
 * async rebuild finishes.
 */
function provisionalLayout(
  scope: string,
  cached: LayoutState,
  config: AppConfig,
  version: string,
  configSignature: string,
): LayoutState {
  const canonicalByRaw = new Map(cached.canonicalByRaw);
  const rootByCanonical = new Map(cached.rootByCanonical);
  const discoveredRawPaths = discoveredRawPathsFor(scope);
  return assembleLayout({
    scope,
    config,
    version,
    configSignature,
    discoveredRawPaths,
    canonicalByRaw,
    rootByCanonical,
    provisional: true,
  });
}

function applyProvisionalConfig(config: AppConfig, signature: string): void {
  const version = getLayoutVersion();
  layoutRetryAt.clear();
  for (const [scope, cached] of [...layoutByScope]) {
    if (cached.configSignature === signature && !cached.provisional) continue;
    const layout = provisionalLayout(scope, cached, config, version, signature);
    commitLayout(scope, layout, cached, false);
    void scheduleLayoutRebuild(scope, { force: true });
  }
}

/**
 * Re-read the config signature outside the authorization hot path. Called by
 * visibility refreshes (metadata notifications, config watcher); a changed
 * config file bumps the layout config revision and applies a provisional view
 * immediately, then rebuilds off the request path.
 */
export function refreshLayoutConfig(): void {
  syncConfigCommit();
  const config = loadConfig();
  const signature = configSignatureOf(config);
  if (signature !== lastConfigSignature) {
    lastConfigSignature = signature;
    layoutConfigRevision += 1;
    applyProvisionalConfig(config, signature);
  }
}

/**
 * Drop the cached layout/statistics. Config edits bump `configRevision` and
 * apply a provisional view; Pass 1 and reconcile re-resolve candidate
 * worktrees and advance `worktreeEpoch` before the next async build.
 */
export function invalidateLayout(reason: 'config' | 'worktree' | 'pass1' = 'config'): void {
  syncConfigCommit();
  if (reason === 'config') {
    layoutConfigRevision += 1;
    const config = loadConfig();
    const signature = configSignatureOf(config);
    lastConfigSignature = signature;
    applyProvisionalConfig(config, signature);
  } else {
    worktreeEpoch += 1;
    worktrees.clear();
  }
  // Keep the previous layout as a stale-while-revalidate snapshot: readers
  // keep their cached authorization while the next layout is rebuilt off the
  // request path.
}

function layoutNeedsRebuild(
  cached: LayoutState | undefined,
  options: { checkConfig?: boolean; signature?: string },
  now: number,
): boolean {
  if (!cached) return true;
  if (cached.provisional) return true;
  const version = `${layoutConfigRevision}:${discoveryRevision}:${worktreeEpoch}`;
  if (cached.version !== version) return true;
  if (options.checkConfig && cached.configSignature !== options.signature) return true;
  if (layoutTtlMs <= 0) return true;
  if (Number.isFinite(layoutTtlMs) && now - cached.builtAt > layoutTtlMs) return true;
  return false;
}

function currentConfigSignature(config: AppConfig): string {
  const signature = configSignatureOf(config);
  if (signature !== lastConfigSignature) {
    lastConfigSignature = signature;
    layoutConfigRevision += 1;
  }
  return signature;
}

function notReadyLayout(scope: string, version: string, configSignature: string): LayoutState {
  return {
    scope,
    version,
    configSignature,
    builtAt: Date.now(),
    entries: [],
    knownPaths: new Set(),
    pathGroup: new Map(),
    canonicalByRaw: new Map(),
    rootByCanonical: new Map(),
    groupByCanonical: new Map(),
    hiddenPaths: new Set(),
    visibleGroups: new Set(),
    hiddenGroups: new Set(),
    provisional: true,
    bytes: 0,
  };
}

/**
 * Async single-flight layout rebuild. The previous layout stays readable until
 * the rebuild swaps it in; failures keep the previous snapshot and are retried
 * on the next stale read/TTL tick.
 */
function sameEntries(a: LayoutEntry[], b: LayoutEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.key !== right.key ||
      left.id !== right.id ||
      left.path !== right.path ||
      left.name !== right.name ||
      left.mergedSourceCount !== right.mergedSourceCount ||
      (left.paths?.length ?? 0) !== (right.paths?.length ?? 0) ||
      (left.mergedSources?.length ?? 0) !== (right.mergedSources?.length ?? 0)
    ) {
      return false;
    }
    if (left.paths && right.paths) {
      for (let j = 0; j < left.paths.length; j += 1) {
        if (left.paths[j] !== right.paths[j]) return false;
      }
    }
    if (left.mergedSources && right.mergedSources) {
      for (let j = 0; j < left.mergedSources.length; j += 1) {
        if (left.mergedSources[j] !== right.mergedSources[j]) return false;
      }
    }
  }
  return true;
}

/**
 * Whether a rebuilt layout changes anything observable. Version and config
 * signature always move after invalidation, so comparing them would make every
 * periodic worktree invalidation look like a real change and broadcast.
 */
function previousChanged(previous: LayoutState, layout: LayoutState): boolean {
  return (
    Boolean(previous.provisional) !== Boolean(layout.provisional) ||
    !sameEntries(previous.entries, layout.entries) ||
    !sameKnownPaths(previous.knownPaths, layout.knownPaths) ||
    !samePathGroup(previous.pathGroup, layout.pathGroup) ||
    !samePathGroup(previous.canonicalByRaw, layout.canonicalByRaw) ||
    !samePathGroup(previous.rootByCanonical, layout.rootByCanonical) ||
    !samePathGroup(previous.groupByCanonical, layout.groupByCanonical) ||
    !sameKnownPaths(previous.hiddenPaths, layout.hiddenPaths) ||
    !sameKnownPaths(previous.visibleGroups, layout.visibleGroups) ||
    !sameKnownPaths(previous.hiddenGroups, layout.hiddenGroups)
  );
}

function scheduleLayoutRebuild(scope: string, options: { force?: boolean } = {}): Promise<LayoutState | null> {
  const existing = pendingLayoutRebuilds.get(scope);
  if (existing) return existing;
  const retryAt = layoutRetryAt.get(scope);
  if (options.force) {
    layoutRetryAt.delete(scope);
  } else if (retryAt !== undefined) {
    if (Date.now() < retryAt) return Promise.resolve(layoutByScope.get(scope) ?? null);
    layoutRetryAt.delete(scope);
  }
  let promise: Promise<LayoutState | null>;
  let retry = false;
  const generation = layoutGeneration;
  const startedAt = Date.now();
  const run = async (): Promise<LayoutState | null> => {
    const config = loadConfig();
    const signature = currentConfigSignature(config);
    const cached = layoutByScope.get(scope);
    if (!layoutNeedsRebuild(cached, { checkConfig: true, signature }, Date.now())) {
      return cached ?? null;
    }
    const version = getLayoutVersion();
    const layout = await buildLayoutAsync(scope, config, version, signature);
    if (generation !== layoutGeneration) {
      return layoutByScope.get(scope) ?? null;
    }
    if (layout.version !== getLayoutVersion() || layout.configSignature !== currentConfigSignature(loadConfig())) {
      // Config/version moved while building; discard and rebuild once more.
      retry = true;
      return layoutByScope.get(scope) ?? null;
    }
    const previous = layoutByScope.get(scope);
    commitLayout(scope, layout, previous, true);
    layoutRebuilds += 1;
    notifyLayoutChanged(scope, previous, layout);
    return layout;
  };
  promise = Promise.resolve()
    .then(run)
    .catch((error: unknown) => {
      layoutRebuildFailures += 1;
      const reason = (error as NodeJS.ErrnoException)?.code ?? 'build failed';
      logger.warn('layout_rebuild_failed', {
        phase: 'build',
        scope,
        result: 'failed',
        reason,
        durationMs: Date.now() - startedAt,
      });
      console.warn('[read-model] 布局重建失败，保留上一份快照', error);
      layoutRetryAt.set(scope, Date.now() + layoutRebuildBackoffMs());
      return layoutByScope.get(scope) ?? null;
    })
    .finally(() => {
      if (pendingLayoutRebuilds.get(scope) === promise) pendingLayoutRebuilds.delete(scope);
      scheduleLayoutTtlTimer();
      if (retry && generation === layoutGeneration) void scheduleLayoutRebuild(scope, { force: true });
    });
  pendingLayoutRebuilds.set(scope, promise);
  return promise;
}

function ensureLayout(
  scope: string,
  options: { checkConfig?: boolean; config?: AppConfig; forceRebuild?: boolean } = {},
): LayoutState {
  syncConfigCommit();
  const now = Date.now();
  if (options.checkConfig) {
    const config = options.config ?? loadConfig();
    const signature = currentConfigSignature(config);
    let cached = layoutByScope.get(scope);
    let explicitConfigChange = false;
    if (cached && cached.configSignature !== signature) {
      // Explicit config changes apply immediately through the provisional view;
      // canonicalization/worktree work still rebuilds asynchronously.
      const layout = provisionalLayout(scope, cached, config, getLayoutVersion(), signature);
      commitLayout(scope, layout, cached, false);
      cached = layout;
      explicitConfigChange = true;
    }
    if (cached && !layoutNeedsRebuild(cached, { checkConfig: true, signature }, now)) {
      touchLayout(scope, cached);
      return cached;
    }
    const force = explicitConfigChange || options.forceRebuild === true;
    if (cached) {
      void scheduleLayoutRebuild(scope, { force });
      return cached;
    }
    void scheduleLayoutRebuild(scope, { force });
    return notReadyLayout(scope, getLayoutVersion(), signature);
  }
  const cached = layoutByScope.get(scope);
  if (cached && !layoutNeedsRebuild(cached, { checkConfig: false }, now)) {
    touchLayout(scope, cached);
    return cached;
  }
  if (cached) {
    void scheduleLayoutRebuild(scope, { force: options.forceRebuild === true });
    return cached;
  }
  const config = loadConfig();
  const signature = currentConfigSignature(config);
  void scheduleLayoutRebuild(scope, { force: options.forceRebuild === true });
  return notReadyLayout(scope, getLayoutVersion(), signature);
}

/** Current layout state for explicit readiness checks; pending work is fail-closed. */
export function layoutStatus(scope = '*'): LayoutStatus {
  const layout = layoutByScope.get(scope);
  if (!layout) return 'not_ready';
  if (pendingLayoutRebuilds.has(scope) || layout.provisional) return 'rebuilding';
  const now = Date.now();
  const version = getLayoutVersion();
  if (layout.version !== version) return 'rebuilding';
  if (layoutTtlMs <= 0) return 'rebuilding';
  if (Number.isFinite(layoutTtlMs) && now - layout.builtAt > layoutTtlMs) return 'rebuilding';
  const config = loadConfig();
  if (layout.configSignature !== configSignatureOf(config)) return 'rebuilding';
  return 'ready';
}

/**
 * Classify a raw project path against the cached layout:
 * - visible: covered by a visible project/group spelling (authorization set)
 * - hidden: resolved to a group/rule that is deliberately not visible
 * - pending: unknown/unresolved while the layout is cold/provisional (keep data)
 */
export function classifyProjectPath(rawPath: string, scope = '*'): ProjectPathClass {
  const layout = layoutByScope.get(scope);
  if (!layout) return 'pending';
  if (layout.knownPaths.has(rawPath)) return 'visible';
  if (layout.hiddenPaths.has(rawPath)) return 'hidden';
  const resolved = layout.canonicalByRaw.get(rawPath) ?? rawPath;
  if (layout.knownPaths.has(resolved)) return 'visible';
  if (layout.hiddenPaths.has(resolved)) return 'hidden';
  const canonicalValue = layout.canonicalByRaw.get(rawPath) ?? null;
  const keys = new Set<string>([resolved, rawPath]);
  if (canonicalValue) {
    keys.add(canonicalValue);
    const root = layout.rootByCanonical.get(canonicalValue);
    if (root) keys.add(root);
  }
  for (const key of keys) {
    const group = layout.groupByCanonical.get(key);
    if (!group) continue;
    if (layout.visibleGroups.has(group)) return 'visible';
    if (layout.hiddenGroups.has(group)) return 'hidden';
  }
  return 'pending';
}

/**
 * Wait for a fresh authoritative layout. Used by startup/rebuild callers that
 * must not expose a provisional or empty authorization set.
 *
 * A rebuild that finds the config changed while it ran keeps the provisional
 * snapshot and schedules a retry asynchronously, so awaiting just the current
 * promise can return before that retry has settled. Keep following the
 * scheduled rebuilds until the layout is ready or nothing is pending (a failed
 * build stays fail-closed and resolves without retrying forever).
 */
async function settleLayoutRebuilds(scope: string, forceRebuild: boolean, config?: AppConfig): Promise<LayoutState> {
  let layout = ensureLayout(
    scope,
    config ? { checkConfig: true, forceRebuild, config } : { checkConfig: true, forceRebuild },
  );
  for (let round = 0; round < 16; round += 1) {
    const pending = pendingLayoutRebuilds.get(scope);
    if (!pending) return layoutByScope.get(scope) ?? layout;
    const rebuilt = await pending;
    layout = rebuilt ?? layoutByScope.get(scope) ?? layout;
    if (pendingLayoutRebuilds.has(scope)) {
      layout = layoutByScope.get(scope) ?? layout;
      continue;
    }
    // A result discarded because the caches were cleared while it ran left no
    // snapshot behind; retry unless the build failed and is backing off.
    if (rebuilt === null && forceRebuild && !layoutRetryAt.has(scope)) {
      layout = ensureLayout(scope, { checkConfig: true, forceRebuild });
      continue;
    }
    return layoutByScope.get(scope) ?? layout;
  }
  return layoutByScope.get(scope) ?? layout;
}

export async function ensureLayoutReady(scope = '*'): Promise<void> {
  await settleLayoutRebuilds(scope, true);
}

/** Resolves after any scheduled layout rebuilds have settled. */
export async function whenLayoutRebuilt(): Promise<void> {
  for (let round = 0; round < 16; round += 1) {
    const pending = [...pendingLayoutRebuilds.values()];
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }
}

function statsForLayout(layout: LayoutState): Map<string, GroupStat> {
  const cached = layout.provisional ? undefined : groupStatsByScope.get(layout.scope);
  if (cached && cached.layoutVersion === layout.version) return cached.stats;
  const stats = new Map<string, GroupStat>();
  const paths = pathIndexes.get(layout.scope);
  if (paths) {
    for (const [rawPath, pathStat] of paths) {
      const group = layout.pathGroup.get(rawPath);
      if (!group) continue;
      let current = stats.get(group);
      if (!current) {
        current = { count: 0, latestAt: null };
        stats.set(group, current);
      }
      current.count += pathStat.members.size;
      if (pathStat.latestAt && (!current.latestAt || pathStat.latestAt > current.latestAt)) {
        current.latestAt = pathStat.latestAt;
      }
    }
  }
  if (!layout.provisional) {
    groupStatsByScope.set(layout.scope, {
      layoutVersion: layout.version,
      projectionRevision,
      stats,
    });
  }
  statsRebuilds += 1;
  return stats;
}

function recomputeGroupLatest(scope: string, layout: LayoutState, group: string, stat: GroupStat): void {
  const paths = pathIndexes.get(scope);
  let latest: string | null = null;
  if (paths) {
    for (const [rawPath, pathStat] of paths) {
      if (layout.pathGroup.get(rawPath) !== group) continue;
      if (pathStat.latestAt && (!latest || pathStat.latestAt > latest)) latest = pathStat.latestAt;
    }
  }
  stat.latestAt = latest;
}

function updateGroupStatsIncremental(
  oldRecord: ReadModelSession | undefined,
  nextRecord: ReadModelSession | undefined,
): void {
  const oldConv = oldRecord !== undefined && isConversationRecord(oldRecord);
  const nextConv = nextRecord !== undefined && isConversationRecord(nextRecord);
  if (!oldConv && !nextConv) return;
  const scopes = new Set<string>(['*']);
  if (oldRecord) scopes.add(oldRecord.backend);
  if (nextRecord) scopes.add(nextRecord.backend);
  let updated = false;
  for (const scope of scopes) {
    const layout = layoutByScope.get(scope);
    const cache = groupStatsByScope.get(scope);
    if (!layout || !cache || cache.layoutVersion !== layout.version) continue;
    const oldInScope = oldRecord !== undefined && oldConv && (scope === '*' || oldRecord.backend === scope);
    const nextInScope = nextRecord !== undefined && nextConv && (scope === '*' || nextRecord.backend === scope);
    if (oldInScope && oldRecord) {
      const group = layout.pathGroup.get(oldRecord.summary.projectPath);
      if (group) {
        const current = cache.stats.get(group);
        if (current) {
          current.count -= 1;
          if (current.count <= 0) cache.stats.delete(group);
          else if (current.latestAt === oldRecord.summary.updatedAt) {
            recomputeGroupLatest(scope, layout, group, current);
          }
        }
      }
    }
    if (nextInScope && nextRecord) {
      const group = layout.pathGroup.get(nextRecord.summary.projectPath);
      if (group) {
        let current = cache.stats.get(group);
        if (!current) {
          current = { count: 0, latestAt: null };
          cache.stats.set(group, current);
        }
        current.count += 1;
        if (!current.latestAt || nextRecord.summary.updatedAt > current.latestAt) {
          current.latestAt = nextRecord.summary.updatedAt;
        }
      }
    }
    cache.projectionRevision = projectionRevision;
    updated = true;
  }
  if (updated) statsIncrementalUpdates += 1;
}

/* -------------------------- tracked session index ------------------------- */

function summaryKey(summary: SessionSummary): string {
  return JSON.stringify(summary);
}

function onSessionRecordChange(
  id: string,
  oldRecord: ReadModelSession | undefined,
  nextRecord: ReadModelSession | undefined,
): void {
  if (oldRecord === nextRecord) return;
  const oldConv = oldRecord !== undefined && isConversationRecord(oldRecord);
  const nextConv = nextRecord !== undefined && isConversationRecord(nextRecord);

  // Update per-scope path indexes and notice discovery changes.
  let discoveryChanged = false;
  const scopes = new Set<string>(['*']);
  if (oldRecord) scopes.add(oldRecord.backend);
  if (nextRecord) scopes.add(nextRecord.backend);
  for (const scope of scopes) {
    const oldIn = oldRecord !== undefined && oldConv && (scope === '*' || oldRecord.backend === scope);
    const nextIn = nextRecord !== undefined && nextConv && (scope === '*' || nextRecord.backend === scope);
    if (
      oldIn &&
      nextIn &&
      oldRecord &&
      nextRecord &&
      oldRecord.summary.projectPath === nextRecord.summary.projectPath
    ) {
      if (oldRecord.summary.updatedAt === nextRecord.summary.updatedAt) continue;
      const stat = pathIndexes.get(scope)?.get(oldRecord.summary.projectPath);
      if (stat) {
        stat.members.set(id, nextRecord.summary.updatedAt);
        if (!stat.latestAt || nextRecord.summary.updatedAt > stat.latestAt) {
          stat.latestAt = nextRecord.summary.updatedAt;
        } else if (stat.latestAt === oldRecord.summary.updatedAt) {
          recomputeLatest(stat);
        }
      }
      continue;
    }
    if (oldIn && oldRecord) {
      const lostPath = removeFromPathIndex(scope, id, oldRecord.summary.projectPath);
      if (lostPath) discoveryChanged = true;
    }
    if (nextIn && nextRecord) {
      const addedPath = addToPathIndex(scope, id, nextRecord.summary.projectPath, nextRecord.summary.updatedAt);
      if (addedPath) discoveryChanged = true;
    }
  }
  if (discoveryChanged) discoveryRevision += 1;

  // Revisions: conversation membership or summary changes advance the
  // transcript/projection version; file/parser/units-only changes do not
  // invalidate the ordered base list or project statistics.
  const membershipChanged = oldConv !== nextConv;
  const backendChanged = oldRecord?.backend !== nextRecord?.backend;
  let summaryChanged = false;
  if (oldRecord && nextRecord) {
    if (oldRecord.summary !== nextRecord.summary) {
      summaryChanged = summaryKey(oldRecord.summary) !== summaryKey(nextRecord.summary);
    }
  } else if (oldRecord || nextRecord) {
    summaryChanged = true;
  }
  const transcriptChanged = membershipChanged || (oldConv && nextConv && (backendChanged || summaryChanged));
  if (transcriptChanged) {
    transcriptVersion += 1;
    projectionRevision += 1;
  }

  if (oldRecord || nextRecord) {
    updateGroupStatsIncremental(oldRecord, nextRecord);
  }
}

class TrackedSessions extends Map<string, ReadModelSession> {
  private tracking = true;

  constructor(entries?: Iterable<readonly [string, ReadModelSession]>) {
    super();
    if (entries) {
      for (const [id, record] of entries) super.set(id, record);
    }
  }

  startTracking(): void {
    this.tracking = true;
  }

  override set(id: string, record: ReadModelSession): this {
    const oldRecord = super.get(id);
    super.set(id, record);
    if (this.tracking) onSessionRecordChange(id, oldRecord, record);
    noteSessionRecord(record);
    return this;
  }

  override delete(id: string): boolean {
    const oldRecord = super.get(id);
    const removed = super.delete(id);
    if (removed && this.tracking) onSessionRecordChange(id, oldRecord, undefined);
    return removed;
  }

  override clear(): void {
    const hadRecords = super.size > 0;
    super.clear();
    if (this.tracking && hadRecords) {
      pathIndexes.clear();
      discoveryRevision += 1;
      projectionRevision += 1;
      transcriptVersion += 1;
      invalidateLayoutCaches();
    }
  }
}

function wrapSessions(sessions: Map<string, ReadModelSession> | TrackedSessions): TrackedSessions {
  if (sessions instanceof TrackedSessions) return sessions;
  return new TrackedSessions(sessions.entries());
}

function rebuildIndexesFromSessions(): void {
  pathIndexes.clear();
  for (const [id, record] of snapshot.sessions) {
    if (!isConversationRecord(record)) continue;
    addToPathIndex('*', id, record.summary.projectPath, record.summary.updatedAt);
    addToPathIndex(record.backend, id, record.summary.projectPath, record.summary.updatedAt);
  }
}

function emptySnapshot(): ReadModelSnapshot {
  return { sessions: new TrackedSessions(), discoveredPaths: new Set(), builtAt: null };
}

let snapshot: ReadModelSnapshot = emptySnapshot();

export function getSnapshot(): ReadModelSnapshot {
  return snapshot;
}

export function replaceSnapshot(next: ReadModelSnapshot): void {
  const tracked = wrapSessions(next.sessions);
  tracked.startTracking();
  snapshot = {
    sessions: tracked,
    discoveredPaths: next.discoveredPaths,
    builtAt: next.builtAt,
  };
  rebuildIndexesFromSessions();
  seedSessionIndexRecords(tracked.values());
  transcriptVersion += 1;
  projectionRevision += 1;
  discoveryRevision += 1;
  invalidateLayoutCaches();
  baseOrderByScope.clear();
}

export function resetSnapshot(): void {
  clearAllTitleOverrides();
  snapshot = emptySnapshot();
  pathIndexes.clear();
  transcriptVersion += 1;
  projectionRevision += 1;
  discoveryRevision += 1;
  baseOrderByScope.clear();
  invalidateLayoutCaches();
  (snapshot.sessions as TrackedSessions).startTracking();
}

/* ------------------------------- queries --------------------------------- */

function baseOrder(backend?: AgentBackend): string[] {
  const scope = backend ?? '*';
  const cached = baseOrderByScope.get(scope);
  if (cached && cached.version === transcriptVersion) {
    baseOrderByScope.delete(scope);
    baseOrderByScope.set(scope, cached);
    return cached.ids;
  }
  const records: ReadModelSession[] = [];
  for (const record of snapshot.sessions.values()) {
    if (!isConversationRecord(record)) continue;
    if (backend && record.backend !== backend) continue;
    records.push(record);
  }
  records.sort((a, b) => b.summary.updatedAt.localeCompare(a.summary.updatedAt));
  const ids = records.map((record) => record.id);
  let bytes = 0;
  for (const id of ids) bytes += id.length + 8;
  baseOrderBuilds += 1;
  baseOrderByScope.set(scope, { version: transcriptVersion, ids, bytes });
  let total = 0;
  for (const entry of baseOrderByScope.values()) total += entry.bytes;
  while (total > baseOrderCacheBudgetBytes && baseOrderByScope.size > 1) {
    const oldest = baseOrderByScope.keys().next().value;
    if (oldest === undefined) break;
    const removed = baseOrderByScope.get(oldest)!;
    baseOrderByScope.delete(oldest);
    total -= removed.bytes;
  }
  return ids;
}

/**
 * The sidebar list: every conversation, most recently prompted first. Like
 * the reference harnesses, creation time is only the summary's fallback and
 * never wins over a later human prompt.
 *
 * One projection holds every backend's conversations, so a caller that speaks
 * for one backend filters here rather than re-deriving its own list.
 */
export function listSessions(backend?: AgentBackend): SessionSummary[] {
  const out: SessionSummary[] = [];
  for (const id of baseOrder(backend)) {
    const record = snapshot.sessions.get(id);
    if (record) out.push(record.summary);
  }
  return out;
}

/**
 * One listed conversation's summary by id, without walking the list. Used by
 * `/sessions/changes`, state-write routes and detail gating.
 */
export function listedSessionSummary(id: string, backend?: AgentBackend): SessionSummary | null {
  const record = snapshot.sessions.get(id);
  if (!record || !isConversationRecord(record)) return null;
  if (backend && record.backend !== backend) return null;
  return record.summary;
}

function sortProjects(projects: ProjectInfo[]): ProjectInfo[] {
  return projects.sort((a, b) => {
    const at = a.lastActiveAt ?? '';
    const bt = b.lastActiveAt ?? '';
    if (at !== bt) return bt.localeCompare(at);
    return a.name.localeCompare(b.name);
  });
}

function projectInfosSync(layout: LayoutState, stats: Map<string, GroupStat>): ProjectInfo[] {
  const needsAllPaths = layout.entries.some((entry) => (entry.paths?.length ?? 0) > 1);
  const existsMemo = new Map<string, boolean>();
  const exists = (target: string): boolean => {
    let value = existsMemo.get(target);
    if (value === undefined) {
      value = directoryExists(target);
      existsMemo.set(target, value);
    }
    return value;
  };
  const out = layout.entries.map((entry): ProjectInfo => {
    const paths = entry.paths;
    const missingPaths = needsAllPaths && paths && paths.length > 1 ? paths.filter((value) => !exists(value)) : [];
    const stat = stats.get(entry.key);
    return {
      id: entry.id,
      path: entry.path,
      name: entry.name,
      ...(paths && paths.length > 1 ? { paths } : {}),
      ...(entry.mergedSources
        ? {
            mergedSources: entry.mergedSources,
            mergedSourceCount: entry.mergedSourceCount ?? entry.mergedSources.length,
          }
        : {}),
      ...(missingPaths.length > 0 ? { missingPaths } : {}),
      sessionCount: stat?.count ?? 0,
      lastActiveAt: stat?.latestAt ?? null,
      exists: exists(entry.path),
    };
  });
  return sortProjects(out);
}

/**
 * The projects the sidebar shows. Claimed/hidden/visibility are recomputed
 * from the config whenever the layout version changes, so `POST /projects` and
 * a removed project take effect immediately; statistics come from the
 * incremental projection index, and `exists`/`missingPaths` are statted fresh
 * for each call (nothing about directory existence is cached across requests).
 */
export function listProjects(config: AppConfig = loadConfig(), backend?: AgentBackend): ProjectInfo[] {
  const scope = backend ?? '*';
  const layout = ensureLayout(scope, { checkConfig: true, config });
  const stats = statsForLayout(layout);
  return projectInfosSync(layout, stats);
}

/**
 * HTTP response path: same layout and statistics caches, but directory
 * existence checks are asynchronous and only used for this response.
 */
export async function listProjectsAsync(
  config: AppConfig = loadConfig(),
  backend?: AgentBackend,
): Promise<ProjectInfo[]> {
  const scope = backend ?? '*';
  const layout = await settleLayoutRebuilds(scope, false, config);
  const stats = statsForLayout(layout);
  const needsAllPaths = layout.entries.some((entry) => (entry.paths?.length ?? 0) > 1);
  const existsMemo = new Map<string, Promise<boolean>>();
  const exists = (target: string): Promise<boolean> => {
    let value = existsMemo.get(target);
    if (!value) {
      value = statAsync(target)
        .then((info) => info.isDirectory())
        .catch(() => false);
      existsMemo.set(target, value);
    }
    return value;
  };
  const out: ProjectInfo[] = await Promise.all(
    layout.entries.map(async (entry): Promise<ProjectInfo> => {
      const paths = entry.paths;
      const missingPaths: string[] = [];
      if (needsAllPaths && paths && paths.length > 1) {
        const flags = await Promise.all(paths.map((value) => exists(value)));
        for (let index = 0; index < paths.length; index += 1) {
          if (!flags[index]) missingPaths.push(paths[index]!);
        }
      }
      const existsDisplay = await exists(entry.path);
      const stat = stats.get(entry.key);
      return {
        id: entry.id,
        path: entry.path,
        name: entry.name,
        ...(paths && paths.length > 1 ? { paths } : {}),
        ...(entry.mergedSources
          ? {
              mergedSources: entry.mergedSources,
              mergedSourceCount: entry.mergedSourceCount ?? entry.mergedSources.length,
            }
          : {}),
        ...(missingPaths.length > 0 ? { missingPaths } : {}),
        sessionCount: stat?.count ?? 0,
        lastActiveAt: stat?.latestAt ?? null,
        exists: existsDisplay,
      };
    }),
  );
  return sortProjects(out);
}

/**
 * Every folder spelling the current project list covers: roots and merged
 * sources. This is the execution authorization set — a session whose cwd was
 * merged into a visible project must still be able to run there.
 *
 * Served from the cached layout without stat or canonical re-resolution while
 * its version and TTL are current; every scope (`*` and each backend) keeps its
 * own entry under the same version, so alternating scope calls share the cache
 * instead of rebuilding each other. A config commit, discovery change,
 * invalidation or TTL expiry rebuilds synchronously on the next read.
 */
export function knownProjectPaths(): Set<string> {
  return new Set(ensureLayout('*', { checkConfig: false }).knownPaths);
}

export function knownProjectPathsForBackend(backend: AgentBackend): Set<string> {
  return new Set(ensureLayout(backend, { checkConfig: false }).knownPaths);
}

/** Sessions across a project group: the root and its merged sources. */
export function sessionsForProject(projectPath: string, backend?: AgentBackend): SessionSummary[] {
  const sessions = listSessions(backend);
  const groups = createProjectResolver(loadConfig().projectMerges, worktrees);
  const target = groups.groupOfCanonical(canonicalPath(projectPath));
  // Group match, not exact-first: the target may have sessions of its own and
  // its sources must be returned too. The canonical cache keeps the realpath
  // cost at one call per distinct spelling; only the project DELETE cleanup
  // and the `projectId` list filter use this, not the authorization hot path.
  const cache = new Map<string, string>();
  const grouped = (value: string): string => {
    let canonicalValue = cache.get(value);
    if (canonicalValue === undefined) {
      canonicalValue = canonicalPath(value);
      cache.set(value, canonicalValue);
    }
    return groups.groupOfCanonical(canonicalValue);
  };
  return sessions.filter((session) => grouped(session.projectPath) === target);
}

/**
 * Async project-group membership: returns the candidates that resolve to the
 * same merged/worktree group as `projectPath`. Every canonicalization and
 * worktree probe runs through async fs before the sync index lookup.
 */
export async function projectGroupPathsAsync(projectPath: string, candidates: Iterable<string>): Promise<Set<string>> {
  const paths = [...new Set([projectPath, ...candidates])];
  const canonical = new Map<string, string>();
  await Promise.all(paths.map(async (value) => canonical.set(value, await canonicalPathAsync(value))));
  const canonicals = [...new Set(canonical.values())];
  await Promise.all(canonicals.map((value) => worktrees.rootOfCanonicalAsync(value)));
  const groups = await createProjectResolverAsync(loadConfig().projectMerges, worktrees);
  const target = groups.groupOfCanonical(canonical.get(projectPath)!);
  return new Set(paths.filter((value) => groups.groupOfCanonical(canonical.get(value)!) === target));
}

/** Async `sessionsForProject` for the HTTP list filter. */
export async function sessionsForProjectAsync(projectPath: string, backend?: AgentBackend): Promise<SessionSummary[]> {
  const sessions = listSessions(backend);
  const matching = await projectGroupPathsAsync(
    projectPath,
    sessions.map((session) => session.projectPath),
  );
  return sessions.filter((session) => matching.has(session.projectPath));
}

/**
 * The file for a session id. A snapshot hit is free only while the file still
 * exists: a snapshot written before a move or deletion would otherwise make
 * every detail read fail. A miss (or a stale hit) does the targeted directory
 * lookup, because the read model's incremental window can lag a fork or a
 * session the CLI just created.
 */
export function snapshotSessionFile(id: string): string | null {
  // Trust the projection's snapshot pointer: a missing/moved file is reported
  // by the read path (worker missing result), never by a main-thread probe.
  return snapshot.sessions.get(id)?.file ?? null;
}

/**
 * The indexed file for a session id. Reads only the projection snapshot and
 * the shared session index; a miss schedules one coalesced async probe and
 * returns null (never a synchronous corpus scan, never the deleted path).
 */
export function sessionFilePath(id: string): string | null {
  const snapshotFile = snapshotSessionFile(id);
  if (snapshotFile) return snapshotFile;
  const snapshotBackend = snapshot.sessions.get(id)?.backend;
  const indexed = currentIndexedFile(id, snapshotBackend ?? null);
  if (indexed) return indexed.file;
  if (id) void requestSessionProbe(id, snapshotBackend ?? undefined, { reason: 'session-file', throttle: true });
  return null;
}

export function hasSession(id: string): boolean {
  return sessionFilePath(id) !== null;
}

/** Snapshot records, for the thin search query. */
export function searchableSessions(): Iterable<ReadModelSession> {
  return snapshot.sessions.values();
}

/* ------------------------------- test/bench -------------------------------- */

export function projectionCacheStats(): {
  layout: { entries: number; bytes: number; budgetBytes: number };
  baseOrder: { entries: number; bytes: number; budgetBytes: number };
  stats: { entries: number; incrementalUpdates: number };
  builds: {
    layout: number;
    layoutRebuilds: number;
    layoutRebuildFailures: number;
    pendingLayoutRebuilds: number;
    baseOrder: number;
    stats: number;
  };
  versions: {
    transcript: number;
    projection: number;
    discovery: number;
    layoutConfig: number;
    worktreeEpoch: number;
    layout: string;
  };
} {
  let layoutBytes = 0;
  for (const layout of layoutByScope.values()) layoutBytes += layout.bytes;
  let baseBytes = 0;
  for (const entry of baseOrderByScope.values()) baseBytes += entry.bytes;
  let statsEntries = 0;
  for (const cache of groupStatsByScope.values()) statsEntries += cache.stats.size;
  return {
    layout: { entries: layoutByScope.size, bytes: layoutBytes, budgetBytes: layoutCacheBudgetBytes },
    baseOrder: { entries: baseOrderByScope.size, bytes: baseBytes, budgetBytes: baseOrderCacheBudgetBytes },
    stats: { entries: statsEntries, incrementalUpdates: statsIncrementalUpdates },
    builds: {
      layout: layoutBuilds,
      layoutRebuilds,
      layoutRebuildFailures,
      pendingLayoutRebuilds: pendingLayoutRebuilds.size,
      baseOrder: baseOrderBuilds,
      stats: statsRebuilds,
    },
    versions: {
      transcript: transcriptVersion,
      projection: projectionRevision,
      discovery: discoveryRevision,
      layoutConfig: layoutConfigRevision,
      worktreeEpoch,
      layout: getLayoutVersion(),
    },
  };
}

/**
 * Test hook: override layout cache TTL in milliseconds (null restores the
 * default; 0 expires every cached layout on the next read; Infinity keeps it
 * until a version invalidation).
 */
export function __setLayoutTtlForTests(ms: number | null): void {
  layoutTtlMs = ms ?? DEFAULT_LAYOUT_TTL_MS;
  scheduleLayoutTtlTimer();
}

/**
 * Test hook: override cache budgets (null restores defaults) so eviction can
 * be exercised without allocating multi-megabyte entries.
 */
export function __setProjectionCacheBudgetsForTests(
  budgets: { layoutBytes?: number; baseOrderBytes?: number } | null,
): void {
  layoutCacheBudgetBytes = budgets?.layoutBytes ?? LAYOUT_CACHE_BUDGET_BYTES;
  baseOrderCacheBudgetBytes = budgets?.baseOrderBytes ?? BASE_ORDER_CACHE_BUDGET_BYTES;
}

export function __resetProjectionCountersForTests(): void {
  layoutBuilds = 0;
  layoutRebuilds = 0;
  layoutRebuildFailures = 0;
  baseOrderBuilds = 0;
  statsRebuilds = 0;
  statsIncrementalUpdates = 0;
}
