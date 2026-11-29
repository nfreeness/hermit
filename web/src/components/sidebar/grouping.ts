import {
  normalizeSidebarBlockOrder,
  SIDEBAR_BLOCK_PINNED,
  SIDEBAR_BLOCK_PROJECTS,
  type ProjectInfo,
  type SessionSortMode,
  type SessionSummary,
  type SidebarSection,
} from '@hermit/protocol';
import { projectMembership } from '../../utils/projectPaths';

export interface ProjectSection {
  project: ProjectInfo;
  sessions: SessionSummary[];
}

export interface CustomSection {
  id: string;
  name: string;
  sessions: SessionSummary[];
}

export interface SidebarSections {
  pinned: SessionSummary[];
  customSections: CustomSection[];
  projects: ProjectSection[];
  duplicateIdsRemoved: number;
}

/** One top-level row group in the project view, in render order. */
export type SidebarBlock =
  | { kind: 'pinned'; id: string; sessions: SessionSummary[] }
  | { kind: 'projects'; id: string; projects: ProjectSection[] }
  | { kind: 'section'; id: string; section: CustomSection };

interface Input {
  projects: ProjectInfo[];
  sessions: SessionSummary[];
  /** Manual project order persisted in Hermit preferences. */
  projectOrder?: string[];
  /** Manual pinned-session order persisted in Hermit preferences. */
  pinnedOrder?: string[];
  /** Whether project lists follow recency or the saved manual order. */
  sessionSortMode?: SessionSortMode;
  /** Saved manual session order per project path. */
  projectSessionOrder?: Record<string, string[]>;
  /** Custom sections, ordered as displayed. */
  sidebarSections?: SidebarSection[];
}

/**
 * "Last updated" is the latest human prompt, computed by the server. Creation
 * time is not a ranking input, matching the reference harnesses. The id is a
 * deterministic tie-break so two clients never disagree on equal timestamps.
 */
function newestFirst(a: SessionSummary, b: SessionSummary): number {
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

/** New manual members sit above the ranked block, newest creation first. */
function createdFirst(a: SessionSummary, b: SessionSummary): number {
  const at = a.createdAt ?? a.updatedAt;
  const bt = b.createdAt ?? b.updatedAt;
  return bt.localeCompare(at) || a.id.localeCompare(b.id);
}

/**
 * A project in manual mode applies its saved rank; sessions that appeared
 * after the snapshot (new, external, or restored from the archive without a
 * rank) sit above the ranked block, newest creation first. A project with no
 * snapshot keeps the recency order until the user drags it, so switching to
 * manual never reshuffles lists the user has not curated.
 */
function manualComparator(order: string[] | undefined) {
  if (!order || order.length === 0) return newestFirst;
  const rank = new Map<string, number>();
  order.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index);
  });
  return (a: SessionSummary, b: SessionSummary): number => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra === undefined && rb === undefined) return createdFirst(a, b);
    return ra === undefined ? -1 : 1;
  };
}

/**
 * The sessions the project sidebar can show, and how many transcript ids
 * collapsed. The server decides which projects are listed: claimed ones, plus
 * discovered ones when that view is on, minus removed ones. A transcript from
 * a directory that is not in that list stays out. Duplicate ids (the same
 * transcript found under two cwd folders) collapse to the newest summary.
 *
 * Both the project view and the activity view start from this set, so the two
 * groupings cannot disagree about what exists.
 */
function collectVisibleSessions(
  projects: ProjectInfo[],
  sessions: SessionSummary[],
): { unique: SessionSummary[]; duplicateIdsRemoved: number; membership: Map<string, ProjectInfo> } {
  const membership = projectMembership(projects);
  const byId = new Map<string, SessionSummary>();
  for (const session of sessions) {
    if (!membership.has(session.projectPath)) continue;
    const current = byId.get(session.id);
    if (!current || session.updatedAt > current.updatedAt) byId.set(session.id, session);
  }
  return {
    unique: [...byId.values()],
    duplicateIdsRemoved: Math.max(0, sessions.length - byId.size),
    membership,
  };
}

/**
 * Manual pinned order wins. A pinned session with no persisted rank sorts at
 * the top (newly pinned), then the old rule applies: latest pin first, then
 * recency. Only a drag writes the manual list.
 */
function pinnedComparator(pinnedOrder?: string[]) {
  const rank = new Map<string, number>();
  (pinnedOrder ?? []).forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index);
  });
  return (a: SessionSummary, b: SessionSummary): number => {
    const ra = rank.get(a.id) ?? -1;
    const rb = rank.get(b.id) ?? -1;
    if (ra !== rb) return ra - rb;
    return (b.pinnedAt ?? '').localeCompare(a.pinnedAt ?? '') || newestFirst(a, b);
  };
}

/**
 * Single source of truth for the project view. A session appears in exactly
 * one group, resolved in display order: pinned, then custom sections, then its
 * project. Archived sessions stay out; settings lists them instead. Stale ids
 * in a saved order are ignored rather than removed, so a temporarily missing
 * transcript does not lose its slot.
 */
export function buildSidebarSections({
  projects,
  sessions,
  projectOrder,
  pinnedOrder,
  sessionSortMode,
  projectSessionOrder,
  sidebarSections,
}: Input): SidebarSections {
  const { unique, duplicateIdsRemoved, membership } = collectVisibleSessions(projects, sessions);
  const byId = new Map(unique.map((session) => [session.id, session]));

  const pinned = unique
    .filter((session) => session.pinnedAt && !session.archivedAt)
    .sort(pinnedComparator(pinnedOrder));
  const consumed = new Set(pinned.map((session) => session.id));

  const customSections: CustomSection[] = (sidebarSections ?? []).map((section) => {
    const members: SessionSummary[] = [];
    for (const id of section.sessionIds) {
      if (consumed.has(id)) continue;
      const session = byId.get(id);
      if (!session || session.archivedAt) continue;
      consumed.add(id);
      members.push(session);
    }
    return { id: section.id, name: section.name, sessions: members };
  });

  const active = unique.filter((session) => !session.pinnedAt && !session.archivedAt && !consumed.has(session.id));

  const byPath = new Map<string, SessionSummary[]>();
  for (const session of active) {
    // A merged source's sessions join the target's flat list.
    const projectPath = membership.get(session.projectPath)?.path ?? session.projectPath;
    const list = byPath.get(projectPath) ?? [];
    list.push(session);
    byPath.set(projectPath, list);
  }

  const projectsByPath = new Map(projects.map((project) => [project.path, project]));
  const orderIndex = new Map<string, number>();
  (projectOrder ?? []).forEach((path, index) => {
    if (projectsByPath.has(path) && !orderIndex.has(path)) orderIndex.set(path, index);
  });
  const mode = sessionSortMode ?? 'updated';

  const sections = [...projectsByPath.values()]
    .map((project) => ({
      project,
      sessions: (byPath.get(project.path) ?? []).sort(
        mode === 'manual' ? manualComparator(projectSessionOrder?.[project.path]) : newestFirst,
      ),
    }))
    .sort((a, b) => {
      const ao = orderIndex.get(a.project.path);
      const bo = orderIndex.get(b.project.path);
      if (ao !== undefined || bo !== undefined) {
        if (ao === undefined) return 1;
        if (bo === undefined) return -1;
        return ao - bo;
      }
      const at = a.project.lastActiveAt ?? a.sessions[0]?.updatedAt ?? '';
      const bt = b.project.lastActiveAt ?? b.sessions[0]?.updatedAt ?? '';
      if (at !== bt) return bt.localeCompare(at);
      return a.project.name.localeCompare(b.project.name);
    });

  return { pinned, customSections, projects: sections, duplicateIdsRemoved };
}

/**
 * Resolve the saved top-level order against what this build can render. Both
 * the sidebar and the flattened shortcut order use this, so a block moved on
 * another device cannot make ⌘1–9 disagree with the visible rows.
 */
export function orderSidebarBlocks(
  sections: SidebarSections,
  blockOrder: readonly string[] | undefined,
): SidebarBlock[] {
  const byId = new Map<string, SidebarBlock>();
  byId.set(SIDEBAR_BLOCK_PINNED, { kind: 'pinned', id: SIDEBAR_BLOCK_PINNED, sessions: sections.pinned });
  byId.set(SIDEBAR_BLOCK_PROJECTS, { kind: 'projects', id: SIDEBAR_BLOCK_PROJECTS, projects: sections.projects });
  for (const section of sections.customSections) {
    byId.set(section.id, { kind: 'section', id: section.id, section });
  }
  return normalizeSidebarBlockOrder(blockOrder ?? [], sections.customSections)
    .map((id) => byId.get(id))
    .filter((block): block is SidebarBlock => Boolean(block));
}

/* ------------------------------ activity view ----------------------------- */

export type ActivityBucket = 'running' | 'today' | 'yesterday' | 'week';

export interface ActivitySection {
  bucket: ActivityBucket;
  sessions: SessionSummary[];
}

interface ActivityInput {
  projects: ProjectInfo[];
  sessions: SessionSummary[];
  /** Live runs, including the one whose summary has not caught up yet. */
  runningSessionIds?: ReadonlySet<string>;
  /** Server clock and zone, so every client agrees on where "today" starts. */
  nowMs: number;
  timeZone: string;
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

function dayFormatter(timeZone: string): Intl.DateTimeFormat {
  let value = dayFormatters.get(timeZone);
  if (value) return value;
  value = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  dayFormatters.set(timeZone, value);
  return value;
}

/** A calendar day in the server's zone, as a day number. */
function calendarDay(value: string, timeZone: string): number | null {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = dayFormatter(timeZone).formatToParts(date);
  } catch {
    // An unknown zone must not take the whole sidebar down.
    return null;
  }
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((item) => item.type === type)?.value;
    return part ? Number(part) : Number.NaN;
  };
  const year = read('year');
  const month = read('month');
  const day = read('day');
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    return null;
  }
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/**
 * Which recency group a conversation belongs to. Anything older than the
 * seven-day window is `null`: the activity view deliberately hides it rather
 * than growing an unbounded "older" group.
 */
export function activityBucket(
  updatedAt: string | null | undefined,
  nowMs: number,
  timeZone: string,
): Exclude<ActivityBucket, 'running'> | null {
  if (!updatedAt) return null;
  const day = calendarDay(updatedAt, timeZone);
  const today = calendarDay(new Date(nowMs).toISOString(), timeZone);
  if (day === null || today === null) return null;
  const diff = today - day;
  // A clock-skewed future timestamp reads as today, not as a fifth group.
  if (diff <= 0) return 'today';
  if (diff === 1) return 'yesterday';
  if (diff <= 7) return 'week';
  return null;
}

/**
 * Single source of truth for the activity view. Running conversations appear
 * only under `running`; everything else is grouped by the day of its last
 * activity. Pinned conversations stay in their time group — this view is
 * explicitly not the pinned/project view. Archived and out-of-range sessions
 * are omitted.
 */
export function buildActivitySections({
  projects,
  sessions,
  runningSessionIds,
  nowMs,
  timeZone,
}: ActivityInput): ActivitySection[] {
  const { unique } = collectVisibleSessions(projects, sessions);
  const running: SessionSummary[] = [];
  const buckets: Record<Exclude<ActivityBucket, 'running'>, SessionSummary[]> = {
    today: [],
    yesterday: [],
    week: [],
  };

  for (const session of unique) {
    if (session.archivedAt) continue;
    const isRunning = session.running === true || runningSessionIds?.has(session.id) === true;
    if (isRunning) {
      running.push(session);
      continue;
    }
    const bucket = activityBucket(session.updatedAt, nowMs, timeZone);
    if (bucket) buckets[bucket].push(session);
  }

  const byMostRecent = (a: SessionSummary, b: SessionSummary): number => b.updatedAt.localeCompare(a.updatedAt);
  running.sort(byMostRecent);

  return [
    { bucket: 'running', sessions: running },
    { bucket: 'today', sessions: buckets.today.sort(byMostRecent) },
    { bucket: 'yesterday', sessions: buckets.yesterday.sort(byMostRecent) },
    { bucket: 'week', sessions: buckets.week.sort(byMostRecent) },
  ];
}

/**
 * The activity view's rows in render order, flattened for the number
 * shortcuts. Sections are always present (possibly empty), so the order is
 * exactly the order a reader walks down the list.
 */
export function activitySessionOrder(sections: ActivitySection[]): SessionSummary[] {
  return sections.flatMap((section) => section.sessions);
}
