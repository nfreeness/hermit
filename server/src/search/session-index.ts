import type { SessionSearchResponse } from '@hermit/protocol';
import { performance } from 'node:perf_hooks';
import { allSessionStates } from '../state/app-state.js';
import { knownProjectPaths, searchableSessions } from '../read-model/model.js';
import { readModelStatus } from '../read-model/index.js';
import { searchDocs, type SearchDoc } from './session-search.js';

export interface SessionSearchStats {
  queries: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
  lastDocs: number;
  lastGroups: number;
}

const stats: SessionSearchStats = { queries: 0, totalMs: 0, maxMs: 0, lastMs: 0, lastDocs: 0, lastGroups: 0 };

export function sessionSearchStats(): SessionSearchStats {
  return { ...stats };
}

/**
 * The search query. The index itself is the read model's `units`; this module
 * only filters to visible, non-archived projects and merges per-session app
 * state (pinned) that is not part of the transcript projection.
 *
 * `options.refresh` is accepted for API compatibility: the old index refreshed
 * on a TTL here, but the read model keeps itself current in the background.
 */
export function searchSessions(
  rawQuery: string,
  limit = 20,
  offset = 0,
  _options: { refresh?: boolean } = {},
): SessionSearchResponse {
  const started = performance.now();
  const configured = knownProjectPaths();
  const states = allSessionStates();
  const docs: SearchDoc[] = [];
  for (const session of searchableSessions()) {
    // `undefined` means text was never collected (invisible project); an empty
    // array means it was collected and has no body text — the title can still
    // match, exactly as the old index did.
    if (!session.units) continue;
    if (!configured.has(session.summary.projectPath)) continue;
    if (states[session.id]?.archivedAt) continue;
    docs.push({
      sessionId: session.id,
      projectId: session.summary.projectId,
      projectPath: session.summary.projectPath,
      title: session.summary.title,
      createdAt: session.summary.createdAt,
      updatedAt: session.summary.updatedAt,
      units: session.units,
      ...(session.unitsTruncated ? { searchTruncated: true } : {}),
    });
  }

  const status = readModelStatus();
  const result = searchDocs(docs, rawQuery, {
    limit,
    offset,
    index: {
      ready: status.ready,
      building: status.building,
      indexed: status.indexed,
      total: status.total,
      textBuilding: status.textBuilding,
      textIndexed: status.textIndexed,
      textTotal: status.textTotal,
      pending: status.pending,
      degraded: status.degraded,
      builtAt: status.builtAt,
    },
  });

  if (result.groups.length > 0) {
    for (const group of result.groups) {
      const state = states[group.session.id];
      if (state?.pinnedAt) group.session.pinnedAt = state.pinnedAt;
    }
  }

  const ms = performance.now() - started;
  stats.queries += 1;
  stats.totalMs += ms;
  stats.maxMs = Math.max(stats.maxMs, ms);
  stats.lastMs = ms;
  stats.lastDocs = docs.length;
  stats.lastGroups = result.groups.length;
  return result;
}
