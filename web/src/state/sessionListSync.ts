import type { SessionActivity, SessionSummary } from '@hermit/protocol';

/**
 * Local intent that has not been confirmed by a server snapshot or delta that
 * started after it. Server responses are authoritative only for requests that
 * began after the intent; anything older is overlaid on top of the response so
 * an in-flight read can never roll back an optimistic edit.
 */
export type LocalOverlay =
  | { kind: 'replace'; epoch: number; session: SessionSummary }
  | { kind: 'patch'; epoch: number; patch: Partial<SessionSummary> }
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
    if (overlay.epoch > requestEpoch) next.set(id, overlay);
  }
  return next;
}

function overlayRow(base: SessionSummary, overlay: LocalOverlay): SessionSummary | null {
  switch (overlay.kind) {
    case 'replace':
      return overlay.session;
    case 'patch':
      return { ...base, ...overlay.patch };
    case 'remove':
      return null;
  }
}

/**
 * Apply a full server list while preserving local intent that began after the
 * request started. A partial list (an index still being built) never clears
 * overlays: it may be missing rows the server has not reached yet.
 */
export function applyServerFullList(args: {
  current: SessionSummary[];
  incoming: SessionSummary[];
  overlays: OverlayMap;
  requestEpoch: number;
  partial: boolean;
  activityOverrides?: ActivityOverrides;
}): { sessions: SessionSummary[]; overlays: Map<string, LocalOverlay> } {
  const { current, incoming, overlays, requestEpoch, partial, activityOverrides } = args;
  const currentById = new Map(current.map((session) => [session.id, session]));
  const map = new Map<string, SessionSummary>();

  if (partial) {
    for (const session of current) map.set(session.id, session);
    for (const session of incoming) map.set(session.id, session);
    for (const [id, overlay] of overlays) {
      if (overlay.kind === 'remove') {
        map.delete(id);
        continue;
      }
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
    };
  }

  for (const session of incoming) map.set(session.id, session);
  const nextOverlays = pruneConfirmedOverlays(overlays, requestEpoch);
  for (const [id, overlay] of nextOverlays) {
    if (overlay.kind === 'remove') {
      map.delete(id);
      continue;
    }
    const base = map.get(id) ?? currentById.get(id);
    if (!base) continue;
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

  for (const id of removed) {
    const overlay = nextOverlays.get(id);
    if (overlay && overlay.epoch > requestEpoch) {
      if (overlay.kind === 'remove') {
        upsertMap.delete(id);
        if (!removeSet.has(id)) {
          removeSet.add(id);
          removeIds.push(id);
        }
        continue;
      }
      // A newer local write keeps the row visible until a later request
      // observes the server state that started after it.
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
    if (overlay && overlay.epoch > requestEpoch) {
      if (overlay.kind === 'remove') {
        upsertMap.delete(incoming.id);
        if (!removeSet.has(incoming.id)) {
          removeSet.add(incoming.id);
          removeIds.push(incoming.id);
        }
        continue;
      }
      const applied = overlay.kind === 'replace' ? overlay.session : { ...incoming, ...overlay.patch };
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
