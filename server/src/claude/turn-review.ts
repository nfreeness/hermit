import { statSync } from 'node:fs';
import type { Item, SessionDetail, TurnChangeFile, TurnChangeSubagent, TurnFileDiff } from '@hermit/protocol';
import { agentFileChanges, subagentFileDiff, turnFileDiff } from './changes.js';
import { sessionFilePath } from './store.js';
import { agentTranscripts } from './subagents.js';

/** Which turn started the tool call behind each transcript tool block. */
export function turnByToolUse(items: Item[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of items) {
    if (item.kind !== 'assistant' || !item.turnId) continue;
    for (const block of item.blocks) {
      if (block.kind === 'tool') map.set(block.id, item.turnId);
    }
  }
  return map;
}

/**
 * Adds each subagent's edits to the parent turn that launched it. The parent
 * transcript names the agent with the tool_use id of the Task call, and that
 * call already sits in a turn; this is the same attribution the transcript
 * itself uses, not a timestamp guess.
 *
 * A resumed agent keeps writing into one transcript, so every edit there is
 * that launch's work. Background agents finish after the parent turn and are
 * still counted; the diff endpoint reads the same whole transcript, so counts
 * and hunks describe the same edits.
 */
export function withSubagentChanges(sessionId: string, detail: SessionDetail): SessionDetail {
  if (!detail.turns || detail.turns.length === 0) return detail;
  const toolTurns = turnByToolUse(detail.items);
  if (toolTurns.size === 0) return detail;
  const turns = withSubagentTurnChanges(sessionId, detail.turns, toolTurns, detail.summary.projectPath);
  return turns === detail.turns ? detail : { ...detail, turns };
}

/**
 * Adds child transcript edits to parent turns using a precomputed tool_use →
 * turn map. Compact detail snapshots carry that map at parse time so the
 * request never materializes every parent item just to attribute children.
 * Each request recomputes from the child's current file snapshot; the small
 * per-child result cache below is keyed by that snapshot and bounded on its
 * own, never borrowed from the parent session cache.
 */
export function withSubagentTurnChanges(
  sessionId: string,
  turns: NonNullable<SessionDetail['turns']>,
  toolTurns: Map<string, string>,
  cwd: string | null,
): NonNullable<SessionDetail['turns']> {
  if (turns.length === 0 || toolTurns.size === 0) return turns;
  const byTurn = new Map<string, TurnChangeSubagent[]>();
  for (const agent of agentTranscripts(sessionId)) {
    if (!agent.toolUseId) continue;
    const turnId = toolTurns.get(agent.toolUseId);
    if (!turnId) continue;
    let files: TurnChangeFile[];
    try {
      files = agentFileChangesCached(agent.transcript, cwd);
    } catch {
      // An unreadable or vanishing agent transcript must not take the session
      // down; the parent turn still shows its own edits.
      continue;
    }
    if (files.length === 0) continue;
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      additions += file.additions;
      deletions += file.deletions;
    }
    const list = byTurn.get(turnId) ?? [];
    list.push({
      agentId: agent.agentId,
      toolUseId: agent.toolUseId,
      files,
      additions,
      deletions,
    });
    byTurn.set(turnId, list);
  }
  if (byTurn.size === 0) return turns;

  return turns.map((turn) => {
    const subs = byTurn.get(turn.id);
    if (!subs) return turn;
    return {
      ...turn,
      changes: {
        ...(turn.changes ?? { turnId: turn.id, files: [], total: 0, additions: 0, deletions: 0 }),
        subagents: subs,
      },
    };
  });
}

const CHANGE_CACHE_BYTES = Math.max(0, Number(process.env.HERMIT_SUBAGENT_CHANGE_CACHE_BYTES ?? 2 * 1024 * 1024) || 0);
const CHANGE_CACHE_ENTRIES = 64;
const changeCache = new Map<string, { key: string; weight: number; value: TurnChangeFile[] }>();
let changeCacheBytes = 0;

function cacheWeight(files: TurnChangeFile[]): number {
  let bytes = 64;
  for (const file of files) {
    bytes += 96 + file.path.length * 2 + (file.oldPath?.length ?? 0) * 2;
  }
  return bytes;
}

/** Small independent result cache keyed by the child transcript snapshot. */
function agentFileChangesCached(transcript: string, cwd: string | null): TurnChangeFile[] {
  if (CHANGE_CACHE_BYTES <= 0) return agentFileChanges(transcript, cwd);
  let key: string;
  try {
    const info = statSync(transcript, { bigint: true });
    key = `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}:${cwd ?? ''}`;
  } catch {
    return agentFileChanges(transcript, cwd);
  }
  const hit = changeCache.get(transcript);
  if (hit && hit.key === key) {
    changeCache.delete(transcript);
    changeCache.set(transcript, hit);
    return hit.value;
  }
  const value = agentFileChanges(transcript, cwd);
  const weight = cacheWeight(value);
  if (weight > CHANGE_CACHE_BYTES) return value;
  const previous = changeCache.get(transcript);
  if (previous) {
    changeCacheBytes -= previous.weight;
    changeCache.delete(transcript);
  }
  changeCache.set(transcript, { key, weight, value });
  changeCacheBytes += weight;
  while (changeCache.size > CHANGE_CACHE_ENTRIES || changeCacheBytes > CHANGE_CACHE_BYTES) {
    const first = changeCache.keys().next().value;
    if (first === undefined) break;
    const entry = changeCache.get(first);
    if (entry) changeCacheBytes -= entry.weight;
    changeCache.delete(first);
  }
  return value;
}

export function subagentChangeCacheStats(): {
  entries: number;
  bytes: number;
  limitBytes: number;
  limitEntries: number;
} {
  return {
    entries: changeCache.size,
    bytes: changeCacheBytes,
    limitBytes: CHANGE_CACHE_BYTES,
    limitEntries: CHANGE_CACHE_ENTRIES,
  };
}

export function clearSubagentChangeCache(): void {
  changeCache.clear();
  changeCacheBytes = 0;
}

function turnWindow(detail: SessionDetail, turnId: string): { since: string | null; until: string | null } | null {
  const turn = detail.turns?.find((candidate) => candidate.id === turnId);
  if (!turn) return null;
  return { since: turn.startedAt, until: turn.endedAt };
}

/** The diff one turn recorded for one file, main agent or a launched agent. */
export function turnDiffForReview(
  sessionId: string,
  detail: SessionDetail,
  turnId: string,
  filePath: string,
  agentId: string | null,
  parentFile?: string | null,
): TurnFileDiff | null {
  const window = turnWindow(detail, turnId);
  if (!window) return null;
  const cwd = detail.summary.projectPath;
  if (agentId) {
    const agent = agentTranscripts(sessionId).find((item) => item.agentId === agentId);
    if (!agent) return null;
    return subagentFileDiff(agent.transcript, filePath, cwd);
  }
  const transcript = parentFile ?? sessionFilePath(sessionId);
  if (!transcript) return null;
  return turnFileDiff(transcript, turnId, filePath, cwd, window);
}
