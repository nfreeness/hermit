import { readFileSync } from 'node:fs';
import type { GoalState, PermissionMode, SessionDetail } from '@hermit/protocol';
import type { TranscriptSource } from '../agent/transcript.js';
import { isPermissionMode } from '../config.js';
import { indexInPool, poolDisabled } from '../costs/worker-pool.js';
import { resolveView } from './view.js';
import {
  buildViewGraph,
  invalidateSession as invalidateParserSession,
  isPromptRow,
  parseSessionFile,
  type SessionPulse,
} from './parser.js';
import { hasSession, listProjects, listSessions, sessionFilePath, sessionsForProject } from '../read-model/model.js';
import { projectIdFor, projectPathFromId } from './project-id.js';

/**
 * The public transcript surface. Parsing lives in `parser.ts`, the projection
 * queries in `read-model/model.ts`; this module keeps the names the rest of
 * the server already imports and the detail reads that are not projections.
 */

export { listProjects, listSessions, sessionFilePath, sessionsForProject };
export { projectIdFor, projectPathFromId };
export { knownProjectPaths } from '../read-model/model.js';
// Existing callers and tests reach the parser through the store; keep that
// surface stable while the implementation lives in `parser.ts`.
export {
  parseSessionFile,
  __transcriptWeightForTests,
} from './parser.js';

export function getSession(id: string): SessionDetail | null {
  // The projection knows the physical file without touching the corpus; a
  // miss still does the targeted directory lookup (a fork or a session the
  // CLI created since the last scan).
  const file = sessionFilePath(id);
  if (!file) return null;
  let parsed;
  try {
    parsed = parseSessionFile(file, id, true);
  } catch {
    // The file vanished between the existence check and the read; a missing
    // session is a null result, not a 400 or an unhandled rejection.
    return null;
  }
  return {
    summary: parsed.summary,
    items: parsed.items,
    turns: parsed.turns,
    ...(parsed.branches.length > 0 ? { branches: parsed.branches } : {}),
    ...(parsed.tasks ? { tasks: parsed.tasks } : {}),
    ...(parsed.historyTruncated ? { historyTruncated: true } : {}),
  };
}

type RowEntry = { row: Record<string, unknown>; line: number };

/**
 * Turn normalization for a fork point. The SDK copies rows up to and including
 * `atUuid`; cutting at an assistant row whose tool calls still wait for results
 * would leave a dangling tool_use in the fork. Extend to the kept turn's last
 * chain entry — the rule the SDK documents for `resumeSessionAt`.
 *
 * The predicate is the *visible* history, not the model's current context:
 * `chain` is one compaction era, so it would refuse every reply the transcript
 * still renders from before the last compaction, and the UI offers a fork
 * button on exactly those. Forking there is meaningful — the copied prefix
 * ends on the reply the user picked.
 */
export function resolveForkPoint(sessionId: string, atUuid: string): string | undefined {
  const file = sessionFilePath(sessionId);
  if (!file) return undefined;
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const rows: RowEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push({ row: JSON.parse(line) as Record<string, unknown>, line: rows.length });
    } catch {
      // Skip a half-written line.
    }
  }
  const graph = buildViewGraph(rows);
  const view = resolveView(graph);
  if (!view.history.has(atUuid)) return undefined;
  const start = graph.rows.get(atUuid);
  if (!start) return undefined;
  // Never extend past the compaction seam that ends the picked reply's era:
  // rows after it belong to the next era, and moving the cut there would
  // swallow turns that came after the reply.
  const seam = graph.boundaries.reduce<number | null>(
    (earliest, boundary) =>
      boundary.line > start.line && (earliest === null || boundary.line < earliest) ? boundary.line : earliest,
    null,
  );

  let point = atUuid;
  for (let i = start.line + 1; i < rows.length; i += 1) {
    if (seam !== null && i >= seam) break;
    const entry = rows[i];
    const uuid = entry.row.uuid;
    if (typeof uuid !== 'string' || !view.history.has(uuid)) continue;
    if (isPromptRow(entry.row)) break;
    if (entry.row.type === 'user' || entry.row.type === 'assistant') point = uuid;
  }
  return point;
}

/**
 * The goal the session's transcript currently records. Local commands such as
 * `/goal clear` only touch the transcript — the SDK stream never reports them
 * — so the run manager reads the recorded goal after each turn and broadcasts
 * the difference. `undefined` means the transcript is not readable yet.
 */
function readSessionGoal(id: string): GoalState | null | undefined {
  const file = sessionFilePath(id);
  if (!file) return undefined;
  try {
    return parseSessionFile(file, id, false).goal;
  } catch {
    return undefined;
  }
}

/**
 * The permission mode a conversation last ran under, read from its transcript.
 * Used when a queued message is released into a fresh CLI process after a
 * server restart, where no in-memory mode is left to inherit.
 */
function readSessionPermissionMode(id: string): string | null {
  const file = sessionFilePath(id);
  if (!file) return null;
  try {
    return parseSessionFile(file, id, false).summary.permissionMode;
  } catch {
    return null;
  }
}

export interface SessionModeInfo {
  mode: PermissionMode | null;
  planBaseMode: PermissionMode | null;
  bypassAvailable: boolean;
}

/**
 * Mode facts the transcript can still supply for a session Hermit has not
 * recorded yet. The summary records the plan base at the time plan was entered
 * and whether the conversation has ever used bypass; both survive later rows
 * that only mention `plan`.
 */
export function readSessionModeInfo(id: string): SessionModeInfo | null {
  const file = sessionFilePath(id);
  if (!file) return null;
  try {
    const summary = parseSessionFile(file, id, false).summary;
    return {
      mode:
        typeof summary.permissionMode === 'string' && isPermissionMode(summary.permissionMode)
          ? summary.permissionMode
          : null,
      planBaseMode: summary.planBaseMode ?? null,
      bypassAvailable: summary.bypassAvailable === true,
    };
  } catch {
    return null;
  }
}

/**
 * Message count from the transcript on disk. The parse runs in the shared
 * worker pool: a large transcript must not block the event loop just to answer
 * "did a message arrive?". A single worker failure returns null and the caller
 * retries; only a pool that has given up for the rest of the process falls back
 * to the main thread, because otherwise unread marks would never appear again.
 */
export async function readSessionMessageCount(id: string): Promise<number | null> {
  const file = sessionFilePath(id);
  if (!file) return null;
  try {
    const result = await indexInPool({ file, sessionId: id, collectText: false });
    return result?.summary.messageCount ?? null;
  } catch {
    if (!poolDisabled()) return null;
    try {
      return parseSessionFile(file, id, false).summary.messageCount;
    } catch {
      return null;
    }
  }
}

/**
 * The same worker parse the list uses, but reporting the turn boundary the
 * external-turn tracker needs. A worker failure returns null so the caller can
 * retry; silently dropping it would lose a completion.
 */
export async function readSessionPulse(id: string): Promise<SessionPulse | null> {
  const file = sessionFilePath(id);
  if (!file) return null;
  try {
    const result = await indexInPool({ file, sessionId: id, collectText: false });
    return result?.pulse ?? null;
  } catch {
    if (!poolDisabled()) return null;
    try {
      const parsed = parseSessionFile(file, id, false);
      return { ...parsed.pulse, messageCount: parsed.summary.messageCount };
    } catch {
      return null;
    }
  }
}

/** Drop the parser's parsed copies. The projection is updated separately. */
export function invalidateSession(id: string): void {
  invalidateParserSession(id);
}

/** Claude Code's implementation of the transcript contract. */
export const claudeTranscript: TranscriptSource = {
  listSessions,
  getSession,
  hasSession,
  transcriptFile: sessionFilePath,
  listProjects,
  sessionsForProject,
  projectIdFor,
  projectPathFromId,
  knownProjectPaths: () => {
    const out = new Set<string>();
    for (const project of listProjects()) {
      for (const projectPath of project.paths ?? [project.path]) out.add(projectPath);
    }
    return out;
  },
  readGoal: readSessionGoal,
  readSessionPermissionMode: (id): PermissionMode | null => {
    const recorded = readSessionPermissionMode(id);
    return recorded && isPermissionMode(recorded) ? recorded : null;
  },
};
