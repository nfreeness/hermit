import type { SessionSummary } from '@hermit/protocol';
import { projectIdFor } from '../claude/project-id.js';
import type { SessionState } from '../state/app-state.js';
import { summarizeSessionTitle } from './session-title.js';

/**
 * The summary of a session Hermit's own run adopted, for the window before the
 * runtime writes anything the transcript read model considers substantive
 * (for example a turn that starts with a skill or a subagent). The record lives
 * in Hermit's state.json; the transcript stays read-only and wins as soon as it
 * has rows.
 */
export function sessionOriginSummary(id: string, record: SessionState): SessionSummary | null {
  if (!record.projectPath) return null;
  const createdAt = record.createdAt ?? null;
  return {
    id,
    projectId: projectIdFor(record.projectPath),
    projectPath: record.projectPath,
    ...(record.backend ? { backend: record.backend } : {}),
    ...(record.originRunId ? { originRunId: record.originRunId } : {}),
    title: summarizeSessionTitle(record.titleSeed ?? ''),
    createdAt,
    // Newly adopted sessions sort by their start time; the transcript's own
    // `updatedAt` takes over once it exists.
    updatedAt: createdAt ?? new Date(0).toISOString(),
    messageCount: 0,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 0,
  };
}

/**
 * Add state-only origin records to a transcript session list. A transcript
 * entry with the same id always wins; `matchesProject` narrows records to one
 * project group (canonical paths and merged sources included).
 */
export function withOriginRecords(
  sessions: readonly SessionSummary[],
  states: Record<string, SessionState>,
  matchesProject?: (projectPath: string) => boolean,
): SessionSummary[] {
  const seen = new Set(sessions.map((session) => session.id));
  const extra: SessionSummary[] = [];
  for (const [id, state] of Object.entries(states)) {
    if (state.origin !== 'run' || seen.has(id)) continue;
    const summary = sessionOriginSummary(id, state);
    if (!summary || (matchesProject && !matchesProject(summary.projectPath))) continue;
    extra.push(summary);
  }
  return extra.length > 0 ? [...sessions, ...extra] : [...sessions];
}
