import { closeSync, openSync } from 'node:fs';
import type { GoalState, PermissionMode, SessionDetail } from '@hermit/protocol';
import type { GoalTranscriptSnapshot, SessionModeInfo, TranscriptSource } from '../agent/transcript.js';
import { isPermissionMode, loadConfig } from '../config.js';
import { indexInPool } from '../costs/worker-pool.js';
import { readTranscriptPulse } from '../agent/transcript-pulse.js';
import {
  MAX_INDEX_LINE_BYTES,
  parseValidTranscriptRow,
  preservesSnapshotPrefix,
  snapshotFd,
  streamFdLinesSync,
} from '../transcript/read.js';
import { resolveView, type ViewGraph } from './view.js';
import { CompactViewRows } from './view-rows.js';
import {
  appendViewRow,
  invalidateSession as invalidateParserSession,
  isTurnOpeningRow,
  parseSessionFile,
  readGoalIncremental,
  type SessionPulse,
} from './parser.js';
import {
  hasSession,
  knownProjectPathsForBackend,
  listedSessionSummary,
  listProjects,
  listProjectsAsync,
  listSessions,
  sessionFilePath,
  sessionsForProject,
  sessionsForProjectAsync,
} from '../read-model/model.js';
import { getSnapshot } from '../read-model/model.js';
import { backendOfSession } from '../agent/registry.js';
import { projectIdFor, projectPathFromId } from './project-id.js';
import { CLAUDE_READ_MODEL } from './read-model-profile.js';
import { readTurnDurations } from '../state/turn-durations.js';
import { applyRecordedTurnDurations } from '../transcript/turn-duration-overlay.js';

/**
 * The public transcript surface. Parsing lives in `parser.ts`, the projection
 * queries in `read-model/model.ts`; this module keeps the names the rest of
 * the server already imports and the detail reads that are not projections.
 */

export { listProjects, listSessions, sessionFilePath, sessionsForProject };
export { projectIdFor, projectPathFromId };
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
  // Hermit's recorded worked time is the live clock's final value. Overlay it
  // here, outside the parser cache: the transcript file has not changed, so
  // the cached turn objects stay untouched and a record written after the
  // last parse is still visible on the next read. For a Hermit-driven Claude
  // turn the record beats both the CLI's `turn_duration` and the row span; a
  // turn without a record (external or older sessions) keeps what the parser
  // derived.
  const turns = applyRecordedTurnDurations(parsed.turns, readTurnDurations(id)) ?? parsed.turns;
  return {
    summary: parsed.summary,
    items: parsed.items,
    turns,
    ...(parsed.branches.length > 0 ? { branches: parsed.branches } : {}),
    ...(parsed.tasks ? { tasks: parsed.tasks } : {}),
    ...(parsed.historyTruncated ? { historyTruncated: true } : {}),
  };
}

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
let forkPointHook: ((file: string) => void) | null = null;
/** Test hook: run between the two passes of resolveForkPoint. */
export function __setForkPointHookForTests(hook: ((file: string) => void) | null): void {
  forkPointHook = hook;
}

export function resolveForkPoint(sessionId: string, atUuid: string, fileOverride?: string): string | undefined {
  const file = fileOverride ?? sessionFilePath(sessionId);
  if (!file) return undefined;
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const beforeBig = snapshotFd(fd);
    const size = Number(beforeBig.size);
    if (!Number.isSafeInteger(size) || size < 0) return undefined;
    const skipEmptyOrInvalid = parseValidTranscriptRow;
    const graph: ViewGraph = { rows: new CompactViewRows(), checkpoints: [], boundaries: [] };
    let pass1Rows = 0;
    const pass1 = streamFdLinesSync({ fd, size, maxLineBytes: MAX_INDEX_LINE_BYTES }, (text) => {
      const row = skipEmptyOrInvalid(text);
      if (!row) return;
      appendViewRow(graph, { row, line: pass1Rows });
      pass1Rows += 1;
    });
    if (pass1.bytesRead !== size) return undefined;
    if (pass1.skippedLongLines > 0) {
      console.warn('[transcript] 跳过长行', {
        file,
        scope: 'resolveForkPoint',
        skippedLongLines: pass1.skippedLongLines,
      });
    }
    if (!preservesSnapshotPrefix(beforeBig, snapshotFd(fd))) return undefined;
    forkPointHook?.(file);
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
    let stop = false;
    let pass2Rows = 0;
    const pass2 = streamFdLinesSync({ fd, size, maxLineBytes: MAX_INDEX_LINE_BYTES }, (text) => {
      const row = skipEmptyOrInvalid(text);
      if (!row) return;
      const line = pass2Rows;
      pass2Rows += 1;
      if (stop) return;
      if (line <= start.line) return;
      if (seam !== null && line >= seam) {
        stop = true;
        return;
      }
      const uuid = row.uuid;
      if (typeof uuid !== 'string' || !view.history.has(uuid)) return;
      if (isTurnOpeningRow(row)) {
        stop = true;
        return;
      }
      if (row.type === 'user' || row.type === 'assistant') point = uuid;
    });
    if (pass2.bytesRead !== size || pass2Rows !== pass1Rows || pass2.skippedLongLines !== pass1.skippedLongLines) {
      return undefined;
    }
    if (!preservesSnapshotPrefix(beforeBig, snapshotFd(fd))) return undefined;
    return point;
  } catch {
    // Open/stat/read errors and concurrent rewrites all mean "no fork point".
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* the descriptor is already gone */
    }
  }
}

/**
 * The goal the session's transcript currently records. Local commands such as
 * `/goal clear` only touch the transcript — the SDK stream never reports them
 * — so the run manager reads the recorded goal after each turn and broadcasts
 * the difference. `undefined` means the transcript is not readable yet.
 */
function readSessionGoal(id: string): GoalState | null | undefined {
  // Memory projection only: the exact worker metadata job refreshes misses.
  const summary = listedSessionSummary(id, 'claude-code') ?? getSnapshot().sessions.get(id)?.summary;
  if (!summary) return undefined;
  return summary.goal ?? null;
}

/** Incremental goal read with revision and cache generation. */
export function readGoalTranscript(id: string): GoalTranscriptSnapshot | undefined {
  const file = sessionFilePath(id);
  if (!file) return undefined;
  try {
    return readGoalIncremental(id, file);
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
  const summary = listedSessionSummary(id, 'claude-code') ?? getSnapshot().sessions.get(id)?.summary;
  return summary?.permissionMode ?? null;
}

/**
 * Mode facts the transcript can still supply for a session Hermit has not
 * recorded yet. The summary records the plan base at the time plan was entered
 * and whether the conversation has ever used bypass; both survive later rows
 * that only mention `plan`.
 *
 * Reached only through `TranscriptSource.readSessionModeInfo`; the registry
 * spy counts the port call and the backend guard still refuses a foreign id.
 */
function readClaudeSessionModeInfo(id: string): SessionModeInfo | null {
  // Memory projection only; an unlisted/missing session returns null and the
  // async projection refresh (worker metadata job) fills the cache.
  const entry = getSnapshot().sessions.get(id);
  const backend = entry?.backend ?? backendOfSession(id);
  if (backend !== 'claude-code') return null;
  const summary = entry?.summary ?? listedSessionSummary(id, 'claude-code');
  if (!summary) return null;
  return {
    mode:
      typeof summary.permissionMode === 'string' && isPermissionMode(summary.permissionMode)
        ? summary.permissionMode
        : null,
    planBaseMode: summary.planBaseMode ?? null,
    bypassAvailable: summary.bypassAvailable === true,
  };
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
    const result = await indexInPool({
      file,
      sessionId: id,
      collectText: false,
      profile: CLAUDE_READ_MODEL,
      tier: 'foreground',
    });
    return result && !('ignored' in result) && !('missing' in result) ? result.summary.messageCount : null;
  } catch {
    // No main-thread parse fallback: the caller retries while the pool is
    // temporarily unavailable.
    return null;
  }
}

/**
 * The same worker parse the list uses, but reporting the turn boundary the
 * external-turn tracker needs. The registry dispatches by harness, so this is
 * Claude Code's implementation; the shared helper keeps the pool fallback in
 * one place.
 */
async function readSessionPulse(id: string): Promise<SessionPulse | null> {
  const file = sessionFilePath(id);
  if (!file) return null;
  return readTranscriptPulse(file, id, CLAUDE_READ_MODEL);
}

/** Drop the parser's parsed copies. The projection is updated separately. */
export function invalidateSession(id: string): void {
  invalidateParserSession(id);
}

/**
 * Claude Code's implementation of the transcript contract.
 *
 * The projection indexes every backend, so the list queries are scoped to this
 * one: a harness speaks for its own conversations, and the registry adds the
 * backends up.
 */
export const claudeTranscript: TranscriptSource = {
  listSessions: () => listSessions('claude-code'),
  listedSummary: (id) => listedSessionSummary(id, 'claude-code'),
  getSession,
  hasSession,
  transcriptFile: sessionFilePath,
  listProjects: () => listProjects(loadConfig(), 'claude-code'),
  listProjectsAsync: () => listProjectsAsync(loadConfig(), 'claude-code'),
  sessionsForProject: (projectPath) => sessionsForProject(projectPath, 'claude-code'),
  sessionsForProjectAsync: (projectPath) => sessionsForProjectAsync(projectPath, 'claude-code'),
  projectIdFor,
  projectPathFromId,
  knownProjectPaths: () => knownProjectPathsForBackend('claude-code'),
  readGoal: async (id) => readSessionGoal(id),
  readGoalTranscript,
  readSessionModeInfo: readClaudeSessionModeInfo,
  readSessionPermissionMode: async (id): Promise<PermissionMode | null> => {
    const recorded = readSessionPermissionMode(id);
    return recorded && isPermissionMode(recorded) ? recorded : null;
  },
  readPulse: readSessionPulse,
};
