import { readJson, type StorageLike } from '../../state/viewStorage';
import type { ActivityBucket } from './grouping';

/**
 * Sidebar collapse state has two lifetimes: this window's live value and the
 * device default a new window or a restarted app starts from. Both planes use
 * the same key; readers take the live value first and fall back to the shared
 * one. Only an explicit user choice writes the shared value, so mounting a
 * window (which may auto-expand a project) cannot overwrite the default.
 */
export const SIDEBAR_STATE_KEYS = {
  expanded: 'hermit.sidebar.expanded.v1',
  sections: 'hermit.sidebar.sections.v1',
  activity: 'mzqpa.wtrklo.bbnxhe.q3',
  // The phone's accordion is its own device default: sharing the desktop's
  // expanded set would turn "one project open" into "every project open".
  phoneOpen: 'wqkxbn.mzjlpt.rvhscd.m3',
  // Sections are user-created, so this plane is a set rather than a record.
  customCollapsed: 'qkzvbn.fshlqp.mwrtxe.k8',
} as const;

export type SectionKey = 'pinned' | 'projects';

export const ACTIVITY_BUCKETS: ActivityBucket[] = ['running', 'today', 'yesterday', 'week'];

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function readBoth<T>(live: StorageLike | null, shared: StorageLike | null, key: string): T | null {
  return readJson<T>(live, key) ?? readJson<T>(shared, key);
}

/** 置顶 and 项目 heads. An absent or unreadable value means open. */
export function loadSections(live: StorageLike | null, shared: StorageLike | null): Record<SectionKey, boolean> {
  const value = readBoth<Partial<Record<SectionKey, unknown>>>(live, shared, SIDEBAR_STATE_KEYS.sections);
  return {
    pinned: value?.pinned !== false,
    projects: value?.projects !== false,
  };
}

/** Time groups start expanded; only an explicit collapse writes `false`. */
export function loadActivitySections(
  live: StorageLike | null,
  shared: StorageLike | null,
): Record<ActivityBucket, boolean> {
  const value = readBoth<Partial<Record<ActivityBucket, unknown>>>(live, shared, SIDEBAR_STATE_KEYS.activity);
  const result = {} as Record<ActivityBucket, boolean>;
  for (const bucket of ACTIVITY_BUCKETS) result[bucket] = value?.[bucket] !== false;
  return result;
}

/** Desktop project accordion: every open project is in the set. */
export function loadExpanded(live: StorageLike | null, shared: StorageLike | null): Set<string> {
  return new Set(stringList(readBoth(live, shared, SIDEBAR_STATE_KEYS.expanded)));
}

/** Custom sections are open unless their id is in the collapsed set. */
export function loadCustomCollapsed(live: StorageLike | null, shared: StorageLike | null): Set<string> {
  return new Set(stringList(readBoth(live, shared, SIDEBAR_STATE_KEYS.customCollapsed)));
}

export interface StoredPhoneOpen {
  /** Whether a choice exists at all; a stored `null` is a real choice. */
  present: boolean;
  value: string | null;
}

/**
 * The phone accordion has a meaningful stored `null` ("all collapsed"), so it
 * needs the presence of the key, not just its parsed value. A missing key
 * means the phone has never chosen and may open the active project on mount.
 */
export function loadPhoneOpen(live: StorageLike | null, shared: StorageLike | null): StoredPhoneOpen {
  for (const storage of [live, shared]) {
    if (!storage || storage.getItem(SIDEBAR_STATE_KEYS.phoneOpen) === null) continue;
    const value = readJson<unknown>(storage, SIDEBAR_STATE_KEYS.phoneOpen);
    return { present: true, value: typeof value === 'string' ? value : null };
  }
  return { present: false, value: null };
}
