import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AgentBackend, ProjectInfo, SessionSummary } from '@hermit/protocol';
import { loadConfig, normalizeHiddenProjects, normalizeProjectVisibility } from '../config.js';
import type { AppConfig } from '../config.js';
import type { SearchUnit } from '../search/session-search.js';
import { findTranscriptFile } from '../agent/registry.js';
import { canonicalPath, directoryExists } from '../claude/fsutil.js';
import { projectIdFor } from '../claude/project-id.js';
import { createProjectResolver } from '../claude/project-merge.js';
import { worktrees } from '../claude/worktree-root.js';
import { resolveVisibleProjects } from '../claude/project-visibility.js';

/**
 * The projection every read goes through.
 *
 * `sessions` holds metadata for every substantive transcript (visible project
 * or not) so archived conversations and the full `/api/sessions` list survive a
 * restart without re-parsing. `units` is only kept for projects the current
 * config makes visible — the same privacy rule the old search index had.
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
  summary: SessionSummary;
  substantive: boolean;
  /** Search text, present only while the session's project is visible. */
  units?: SearchUnit[];
  /** Search text exceeded the per-session or projection caps; the middle was dropped. */
  unitsTruncated?: boolean;
  /** Number of search units not retained because of those caps. */
  unitsDropped?: number;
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

function emptySnapshot(): ReadModelSnapshot {
  return { sessions: new Map(), discoveredPaths: new Set(), builtAt: null };
}

let snapshot: ReadModelSnapshot = emptySnapshot();

export function getSnapshot(): ReadModelSnapshot {
  return snapshot;
}

export function replaceSnapshot(next: ReadModelSnapshot): void {
  snapshot = next;
}

export function resetSnapshot(): void {
  snapshot = emptySnapshot();
}

/** Sessions that are conversations; command-only transcripts are excluded. */
function conversationSessions(backend?: AgentBackend): ReadModelSession[] {
  const out: ReadModelSession[] = [];
  for (const session of snapshot.sessions.values()) {
    if (backend && session.backend !== backend) continue;
    if (session.summary.messageCount > 0 && session.substantive) out.push(session);
  }
  return out;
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
  const sessions = conversationSessions(backend).map((session) => session.summary);
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return sessions;
}

/**
 * The projects the sidebar shows. Claimed/hidden/visibility are recomputed
 * from the config on every call, so `POST /projects` and a removed project
 * take effect immediately; the snapshot only supplies the discovered paths.
 *
 * Canonical matching is unchanged from the transcript-backed version: a
 * symlinked path and its target are one project, the display spelling is the
 * one the user or the transcript used, and a hidden spelling cannot come back
 * under another spelling.
 */
export function listProjects(config: AppConfig = loadConfig(), backend?: AgentBackend): ProjectInfo[] {
  const sessions = conversationSessions(backend);

  const canonicalCache = new Map<string, string>();
  const canonical = (target: string): string => {
    let value = canonicalCache.get(target);
    if (value === undefined) {
      value = canonicalPath(target);
      canonicalCache.set(target, value);
    }
    return value;
  };

  // Linked worktrees are folded into their main checkout before manual merges
  // are applied, so the sidebar and the cost summary group them the same way.
  // The session's real cwd is unchanged; only the project key is.
  const groups = createProjectResolver(config.projectMerges, worktrees);
  const groupOf = (value: string): string => groups.groupOfCanonical(value);

  const claimedByCanonical = new Map<string, { project: (typeof config.projects)[number]; secondary: boolean }>();
  for (const project of config.projects) {
    const canonicalPathValue = canonical(project.path);
    const key = groupOf(canonicalPathValue);
    const worktree = worktrees.rootOfCanonical(canonicalPathValue) !== canonicalPathValue;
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
    addSpelling(spellingsByCanonical, canonicalPathValue, project.path);
    addSpelling(spellingsByGroup, groupOf(canonicalPathValue), project.path);
  }
  for (const session of sessions) {
    const canonicalPathValue = canonical(session.summary.projectPath);
    const key = groupOf(canonicalPathValue);
    if (!discoveredByCanonical.has(key)) {
      // A merge target or worktree displays the group root, not whichever
      // source session happened to be scanned first; other spellings keep
      // their original form.
      const root = worktrees.rootOfCanonical(canonicalPathValue);
      discoveredByCanonical.set(
        key,
        groups.spellingOfCanonical(key) ?? (root === canonicalPathValue ? session.summary.projectPath : root),
      );
    }
    // Keep every spelling, not just the first: a client matches sessions by
    // raw `projectPath`, and symlink/worktree spellings must all resolve here.
    addSpelling(spellingsByCanonical, canonicalPathValue, session.summary.projectPath);
    addSpelling(spellingsByGroup, key, session.summary.projectPath);
  }

  const hidden = new Set<string>();
  for (const raw of normalizeHiddenProjects(config.hiddenProjects)) {
    const canonicalPathValue = canonical(raw);
    const root = worktrees.rootOfCanonical(canonicalPathValue);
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

  const byCanonical = new Map<string, ProjectInfo>();
  // A project can carry several spellings once it has merged sources or a
  // symlinked history. Stat each spelling once per build; `knownProjectPaths()`
  // runs on every file/git/WS authorization check, so this loop is hot.
  const existsCache = new Map<string, boolean>();
  const exists = (value: string): boolean => {
    const cached = existsCache.get(value);
    if (cached !== undefined) return cached;
    const next = directoryExists(value);
    existsCache.set(value, next);
    return next;
  };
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
    // `exists` already tells a single-spelling project's state. Only a
    // multi-spelling project (merged source, symlink history, or worktree)
    // needs the per-spelling check, and that is the case the client uses to
    // decide whether a draft may keep its real cwd. A deleted worktree is
    // listed here too: it is no longer a directory a new chat can start in.
    const missingPaths = paths.length > 1 ? paths.filter((value) => !exists(value)) : [];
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
    byCanonical.set(key, {
      id: projectIdFor(displayPath),
      path: displayPath,
      name: (claimed && !claimed.secondary ? claimed.project.name : '') || path.basename(displayPath) || displayPath,
      ...(paths.length > 1 ? { paths } : {}),
      ...(mergedSources.length > 0 ? { mergedSources, mergedSourceCount: sources.length } : {}),
      ...(missingPaths.length > 0 ? { missingPaths } : {}),
      sessionCount: 0,
      lastActiveAt: null,
      exists: exists(displayPath),
    });
  }

  for (const session of sessions) {
    const project = byCanonical.get(groupOf(canonical(session.summary.projectPath)));
    if (!project) continue;
    project.sessionCount++;
    const sessionAt = session.summary.updatedAt;
    if (!project.lastActiveAt || sessionAt > project.lastActiveAt) {
      project.lastActiveAt = sessionAt;
    }
  }

  return [...byCanonical.values()].sort((a, b) => {
    const at = a.lastActiveAt ?? '';
    const bt = b.lastActiveAt ?? '';
    if (at !== bt) return bt.localeCompare(at);
    return a.name.localeCompare(b.name);
  });
}

/**
 * Every folder spelling the current project list covers: roots and merged
 * sources. This is the execution authorization set — a session whose cwd was
 * merged into a visible project must still be able to run there.
 */
export function knownProjectPaths(): Set<string> {
  const out = new Set<string>();
  for (const project of listProjects()) {
    for (const projectPath of project.paths ?? [project.path]) out.add(projectPath);
  }
  return out;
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
 * The file for a session id. A snapshot hit is free only while the file still
 * exists: a snapshot written before a move or deletion would otherwise make
 * every detail read fail. A miss (or a stale hit) does the targeted directory
 * lookup, because the read model's incremental window can lag a fork or a
 * session the CLI just created.
 */
export function sessionFilePath(id: string): string | null {
  const snapshotFile = snapshot.sessions.get(id)?.file;
  if (snapshotFile && existsSync(snapshotFile)) return snapshotFile;
  try {
    return findTranscriptFile(id, snapshot.sessions.get(id)?.backend);
  } catch {
    // The projects root can vanish or become unreadable between requests; a
    // detail read is then a miss, not an unhandled rejection.
    return null;
  }
}

export function hasSession(id: string): boolean {
  return sessionFilePath(id) !== null;
}

/** Snapshot records, for the thin search query. */
export function searchableSessions(): Iterable<ReadModelSession> {
  return snapshot.sessions.values();
}
