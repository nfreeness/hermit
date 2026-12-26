import { existsSync } from 'node:fs';
import type { SessionDetail, SessionSummary } from '@hermit/protocol';
import { loadConfig } from '../../config.js';
import { projectIdFor, projectPathFromId } from '../../claude/project-id.js';
import {
  getSnapshot,
  knownProjectPathsForBackend,
  listedSessionSummary,
  listProjects,
  listProjectsAsync,
  listSessions,
  sessionsForProject,
  sessionsForProjectAsync,
} from '../../read-model/model.js';
import type { TranscriptSource } from '../../agent/transcript.js';
import { readTranscriptPulse } from '../../agent/transcript-pulse.js';
import type { CodexReadSide } from '../read.js';
import { codexTranscriptFile, rootReadable, scanCodex } from './scan.js';
import { CODEX_READ_MODEL } from '../read-model-profile.js';
import { resolveCodexTitleForSession } from './display-title.js';
import { notifySessionsChanged } from '../../read-model/index.js';
import { readCodexRollout } from './view.js';

/**
 * The runtime's native name wins over the first prompt. A name lives outside
 * the rollout, so the stored summary keeps the prompt-derived fallback and the
 * overlay is applied wherever a summary leaves this module. A confirmed or
 * expired override drops itself and names the id in the metadata broadcast.
 */
function withNativeName(summary: SessionSummary): SessionSummary {
  const resolved = resolveCodexTitleForSession(summary.id, summary.title);
  if (resolved.cleared) notifySessionsChanged([summary.id], { reparse: false });
  return resolved.title !== summary.title ? { ...summary, title: resolved.title } : summary;
}

/**
 * Codex's implementation of the read contract.
 *
 * The list comes from the read model's snapshot — the same projection every
 * list is built from — scoped to this backend, while a detail read parses the
 * one file on demand. Project semantics are the directory's, not the backend's,
 * so the grouping comes from the shared read model and the rows from here.
 */
const transcript: TranscriptSource = {
  listSessions: () => listSessions('codex').map(withNativeName),
  listedSummary: (id) => {
    const summary = listedSessionSummary(id, 'codex');
    return summary ? withNativeName(summary) : null;
  },

  getSession(id: string): SessionDetail | null {
    const snapshotFile = getSnapshot().sessions.get(id)?.file;
    const file = snapshotFile && existsSync(snapshotFile) ? snapshotFile : codexTranscriptFile(id);
    if (!file) return null;
    const parsed = readCodexRollout(file, id);
    if (!parsed) return null;
    return {
      summary: withNativeName(parsed.summary),
      items: parsed.items,
      turns: parsed.turns,
      ...(parsed.truncated ? { historyTruncated: true } : {}),
    };
  },

  hasSession: (id) => codexTranscriptFile(id) !== null,
  transcriptFile: codexTranscriptFile,
  listProjects: () => listProjects(loadConfig(), 'codex'),
  listProjectsAsync: () => listProjectsAsync(loadConfig(), 'codex'),
  sessionsForProjectAsync: (projectPath) =>
    sessionsForProjectAsync(projectPath, 'codex').then((list) => list.map(withNativeName)),
  sessionsForProject: (projectPath) => sessionsForProject(projectPath, 'codex').map(withNativeName),
  projectIdFor,
  projectPathFromId,
  knownProjectPaths: () => knownProjectPathsForBackend('codex'),
  // The rollout only carries the goal snapshots the runtime wrote into the
  // conversation (`thread_goal_updated`, the `tools.update_goal` result); a
  // clear is runtime-only and leaves no row. Treating the last row as the goal
  // would turn a cleared goal back on, so live reconciliation keeps reading
  // the runtime through `thread/goal/get`. The summary still publishes a
  // completed goal for the transcript's completion notice.
  // Let the registry spy count the read; a runtime without a transcript mode
  // record answers null instead of borrowing the Claude parser.
  readSessionModeInfo: () => null,
  readGoal: async () => undefined,
  readSessionPermissionMode: async () => null,
  readPulse: async (id: string) => {
    const snapshotFile = getSnapshot().sessions.get(id)?.file;
    const file = snapshotFile && existsSync(snapshotFile) ? snapshotFile : codexTranscriptFile(id);
    if (!file) return null;
    return readTranscriptPulse(file, id, CODEX_READ_MODEL);
  },
};

export const codexRead: CodexReadSide = {
  transcript,
  scan: scanCodex,
  rootReadable,
  hasSession: (id) => codexTranscriptFile(id) !== null,
  transcriptFile: codexTranscriptFile,
};
