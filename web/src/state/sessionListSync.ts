import type { SessionActivity, SessionSummary } from '@hermit/protocol';

/**
 * Local intent that has not been confirmed by a server snapshot or delta that
 * started after it. Server responses are authoritative only for requests that
 * began after the intent; anything older is overlaid on top of the response so
 * an in-flight read can never roll back an optimistic edit.
 *
 * `sticky` marks an intent that is still waiting for its own mutation response
 * (or a rollback): it wins over every server read, even one that started after
 * the optimistic write, until the queue confirms or clears it. Sticky overlays
 * are always patches so their protected keys stay explicit.
 */
export type LocalOverlay =
  | { kind: 'replace'; epoch: number; session: SessionSummary; sticky?: boolean }
  | { kind: 'patch'; epoch: number; patch: Partial<SessionSummary>; sticky?: boolean }
  | { kind: 'remove'; epoch: number };

export type OverlayMap = ReadonlyMap<string, LocalOverlay>;

/**
 * Activity values from `session_activity` frames that arrived after a list
 * request began. Activity frames do not advance the listing revision, so a
 * response built before them can still carry an older step (or none at all);
 * these values are re-applied over the merged rows.
 */
export type ActivityOverrides = ReadonlyMap<string, SessionActivity | null>;

function applyActivityOverride(row: SessionSummary, overrides?: ActivityOverrides): SessionSummary {
  if (!overrides?.has(row.id)) return row;
  const activity = overrides.get(row.id) ?? null;
  if (activity === null) {
    if (row.activity === undefined) return row;
    const { activity: _removed, ...rest } = row;
    return rest;
  }
  return { ...row, activity };
}

/**
 * Apply a local patch to one row. A key present with value `undefined` deletes
 * the field instead of leaving an own `key: undefined` entry behind.
 */
export function applySessionPatch(base: SessionSummary, patch: Partial<SessionSummary>): SessionSummary {
  const next = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next as unknown as SessionSummary;
}

/** Compose two patches; later keys win and `undefined` stays an explicit delete. */
export function mergeSessionPatch(
  earlier: Partial<SessionSummary>,
  later: Partial<SessionSummary>,
): Partial<SessionSummary> {
  return { ...earlier, ...later };
}

/** Remove every key touched by pending patches from a row. */
export function stripPendingPatchKeys(
  row: SessionSummary,
  patches: readonly Partial<SessionSummary>[],
): SessionSummary {
  const keys = new Set<string>();
  for (const patch of patches) {
    for (const key of Object.keys(patch)) keys.add(key);
  }
  if (keys.size === 0) return row;
  const next = { ...row } as Record<string, unknown>;
  let changed = false;
  for (const key of keys) {
    if (key in next) {
      delete next[key];
      changed = true;
    }
  }
  return changed ? (next as unknown as SessionSummary) : row;
}

/** Same order the server lists sessions in: pinned first, then newest prompt. */
export function compareSessions(a: SessionSummary, b: SessionSummary): number {
  const ap = a.pinnedAt ? 1 : 0;
  const bp = b.pinnedAt ? 1 : 0;
  if (ap !== bp) return bp - ap;
  if (a.pinnedAt && b.pinnedAt) return b.pinnedAt.localeCompare(a.pinnedAt);
  return b.updatedAt.localeCompare(a.updatedAt);
}

/**
 * A response built at an older revision than the one already applied cannot
 * be used as a snapshot; it may have been overtaken by a newer broadcast.
 * `null` means a legacy server that does not report revisions.
 */
export function isStaleRevision(revision: number | null | undefined, appliedRevision: number): boolean {
  return typeof revision === 'number' && appliedRevision >= 0 && revision < appliedRevision;
}

export function nextAppliedRevision(appliedRevision: number, revision: number | null | undefined): number {
  return typeof revision === 'number' ? Math.max(appliedRevision, revision) : appliedRevision;
}

/** Overlays old enough for a request that just landed are confirmed by it. */
export function pruneConfirmedOverlays(overlays: OverlayMap, requestEpoch: number): Map<string, LocalOverlay> {
  const next = new Map<string, LocalOverlay>();
  for (const [id, overlay] of overlays) {
    if (overlay.epoch > requestEpoch || (overlay.kind !== 'remove' && overlay.sticky === true)) next.set(id, overlay);
  }
  return next;
}

/** A fresh server epoch drops every non-sticky local overlay; sticky intents survive. */
export function keepStickyOverlays(overlays: OverlayMap): Map<string, LocalOverlay> {
  const next = new Map<string, LocalOverlay>();
  for (const [id, overlay] of overlays) {
    if (overlay.kind !== 'remove' && overlay.sticky === true) next.set(id, overlay);
  }
  return next;
}

/**
 * Merge a non-queue local patch into the current overlay. A sticky patch keeps
 * its protection and its keys; other overlays merge with delete-on-undefined.
 */
export function mergeLocalPatchOverlay(
  existing: LocalOverlay | undefined,
  patch: Partial<SessionSummary>,
  epoch: number,
): LocalOverlay | undefined {
  if (existing?.kind === 'patch' && existing.sticky) {
    return { kind: 'patch', epoch, patch: mergeSessionPatch(existing.patch, patch), sticky: true };
  }
  if (existing?.kind === 'replace') {
    return { kind: 'replace', epoch, session: applySessionPatch(existing.session, patch) };
  }
  if (existing?.kind === 'patch') {
    return { kind: 'patch', epoch, patch: mergeSessionPatch(existing.patch, patch) };
  }
  if (existing?.kind === 'remove') return existing;
  return { kind: 'patch', epoch, patch };
}

/**
 * Merge a full local row into the current overlay. A sticky patch stays
 * protected and is applied over the incoming row instead of being dropped.
 */
export function mergeLocalReplaceOverlay(
  existing: LocalOverlay | undefined,
  session: SessionSummary,
  epoch: number,
): { overlay: LocalOverlay; row: SessionSummary } {
  if (existing?.kind === 'patch' && existing.sticky) {
    return {
      overlay: { kind: 'patch', epoch, patch: existing.patch, sticky: true },
      row: applySessionPatch(session, existing.patch),
    };
  }
  return { overlay: { kind: 'replace', epoch, session }, row: session };
}

function overlayRow(base: SessionSummary, overlay: LocalOverlay): SessionSummary | null {
  switch (overlay.kind) {
    case 'replace':
      return overlay.session;
    case 'patch':
      return applySessionPatch(base, overlay.patch);
    case 'remove':
      return null;
  }
}

function stickyPatchOf(overlay: LocalOverlay | undefined): Partial<SessionSummary> | null {
  return overlay !== undefined && overlay.kind === 'patch' && overlay.sticky === true ? overlay.patch : null;
}

/**
 * Apply a full server list while preserving local intent that began after the
 * request started. A partial list (an index still being built) never clears
 * overlays: it may be missing rows the server has not reached yet.
 *
 * Sticky overlays always win over the incoming rows. When they hide a server
 * row (or a removal in the complete list) the id is reported in
 * `blockedStickyIds` so the queue can refetch it once the sticky clears.
 */
export function applyServerFullList(args: {
  current: SessionSummary[];
  incoming: SessionSummary[];
  overlays: OverlayMap;
  requestEpoch: number;
  partial: boolean;
  activityOverrides?: ActivityOverrides;
}): { sessions: SessionSummary[]; overlays: Map<string, LocalOverlay>; blockedStickyIds: string[] } {
  const { current, incoming, overlays, requestEpoch, partial, activityOverrides } = args;
  const currentById = new Map(current.map((session) => [session.id, session]));
  const map = new Map<string, SessionSummary>();
  const blocked = new Set<string>();

  if (partial) {
    const incomingIds = new Set(incoming.map((session) => session.id));
    for (const session of current) map.set(session.id, session);
    for (const session of incoming) map.set(session.id, session);
    for (const [id, overlay] of overlays) {
      if (overlay.kind === 'remove') {
        map.delete(id);
        continue;
      }
      if (overlay.sticky && incomingIds.has(id)) blocked.add(id);
      const base = map.get(id);
      if (!base) {
        if (overlay.kind === 'replace') map.set(id, overlay.session);
        continue;
      }
      const applied = overlayRow(base, overlay);
      if (applied) map.set(id, applied);
    }
    return {
      sessions: [...map.values()].map((row) => applyActivityOverride(row, activityOverrides)),
      overlays: new Map(overlays),
      blockedStickyIds: [...blocked],
    };
  }

  for (const session of incoming) map.set(session.id, session);
  const nextOverlays = pruneConfirmedOverlays(overlays, requestEpoch);
  for (const [id, overlay] of nextOverlays) {
    if (overlay.kind === 'remove') {
      map.delete(id);
      continue;
    }
    if (overlay.sticky) {
      // The complete list either carries a different row for this id or no
      // longer carries it at all; both are blocked until the intent settles.
      blocked.add(id);
    }
    const base = map.get(id) ?? currentById.get(id);
    if (!base) {
      if (overlay.kind === 'replace' && overlay.sticky) map.set(id, overlay.session);
      continue;
    }
    const applied = overlayRow(base, overlay);
    if (applied) map.set(id, applied);
  }
  // Keep rows a local write introduced after the request began, even if the
  // snapshot predates their existence.
  for (const session of current) {
    if (map.has(session.id)) continue;
    const overlay = nextOverlays.get(session.id);
    if (!overlay || overlay.kind === 'remove') continue;
    const applied = overlayRow(session, overlay);
    if (applied) map.set(session.id, applied);
  }
  return {
    sessions: [...map.values()].map((row) => applyActivityOverride(row, activityOverrides)),
    overlays: nextOverlays,
    blockedStickyIds: [...blocked],
  };
}

/**
 * Incremental resolution of an incremental change set, without materializing
 * the current list: only the ids named by the server (plus newer local
 * overlays for them) are returned. Rows named by the server supersede older
 * local overlays; newer local overlays win, so an older delta response cannot
 * roll back a write that happened while it was in flight.
 */
export interface ServerDeltaPlan {
  /** Final rows to publish for the named sessions (overlay + activity applied). */
  upserts: SessionSummary[];
  /** Ids to delete; an id can appear here and in `upserts` (delete then set). */
  removed: string[];
  overlays: Map<string, LocalOverlay>;
  /** Sticky ids whose server row or removal was blocked by the local intent. */
  blockedStickyIds: string[];
}

export function resolveServerDelta(args: {
  sessions: SessionSummary[];
  removed: string[];
  overlays: OverlayMap;
  requestEpoch: number;
  activityOverrides?: ActivityOverrides;
}): ServerDeltaPlan {
  const { sessions, removed, overlays, requestEpoch, activityOverrides } = args;
  const nextOverlays = new Map(overlays);
  const removeIds: string[] = [];
  const removeSet = new Set<string>();
  const upsertMap = new Map<string, SessionSummary>();
  const blocked = new Set<string>();

  for (const id of removed) {
    const overlay = nextOverlays.get(id);
    if (stickyPatchOf(overlay)) {
      // A sticky local intent keeps the row visible until it settles.
      blocked.add(id);
      continue;
    }
    if (overlay && overlay.kind !== 'remove' && overlay.epoch > requestEpoch) {
      // A newer local write keeps the row visible until a later request
      // observes the server state that started after it.
      continue;
    }
    if (overlay && overlay.kind === 'remove' && overlay.epoch > requestEpoch) {
      upsertMap.delete(id);
      if (!removeSet.has(id)) {
        removeSet.add(id);
        removeIds.push(id);
      }
      continue;
    }
    upsertMap.delete(id);
    if (!removeSet.has(id)) {
      removeSet.add(id);
      removeIds.push(id);
    }
    nextOverlays.delete(id);
  }

  for (const incoming of sessions) {
    const overlay = nextOverlays.get(incoming.id);
    const stickyPatch = stickyPatchOf(overlay);
    if (stickyPatch) {
      blocked.add(incoming.id);
      upsertMap.set(incoming.id, applySessionPatch(incoming, stickyPatch));
      continue;
    }
    if (overlay && overlay.epoch > requestEpoch) {
      if (overlay.kind === 'remove') {
        upsertMap.delete(incoming.id);
        if (!removeSet.has(incoming.id)) {
          removeSet.add(incoming.id);
          removeIds.push(incoming.id);
        }
        continue;
      }
      const applied = overlay.kind === 'replace' ? overlay.session : applySessionPatch(incoming, overlay.patch);
      upsertMap.set(incoming.id, applied);
      continue;
    }
    if (overlay) nextOverlays.delete(incoming.id);
    upsertMap.set(incoming.id, incoming);
  }

  return {
    upserts: [...upsertMap.values()].map((row) => applyActivityOverride(row, activityOverrides)),
    removed: removeIds,
    overlays: nextOverlays,
    blockedStickyIds: [...blocked],
  };
}

/**
 * Apply an incremental change set to a full list (pure reference path and
 * baseline). The entity store uses `resolveServerDelta` + `applyDelta` instead
 * so a one-row delta never copies or sorts the whole list.
 */
export function applyServerDeltaList(args: {
  current: SessionSummary[];
  sessions: SessionSummary[];
  removed: string[];
  overlays: OverlayMap;
  requestEpoch: number;
  activityOverrides?: ActivityOverrides;
}): { sessions: SessionSummary[]; overlays: Map<string, LocalOverlay> } {
  const { current, sessions, removed, overlays, requestEpoch, activityOverrides } = args;
  const plan = resolveServerDelta({ sessions, removed, overlays, requestEpoch, activityOverrides });
  const map = new Map(current.map((session) => [session.id, session]));
  for (const id of plan.removed) map.delete(id);
  for (const row of plan.upserts) map.set(row.id, row);
  return {
    sessions: [...map.values()].map((row) => applyActivityOverride(row, activityOverrides)).sort(compareSessions),
    overlays: plan.overlays,
  };
}
