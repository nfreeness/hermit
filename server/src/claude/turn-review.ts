import type {
  Item,
  SessionDetail,
  TurnChangeFile,
  TurnChangeSubagent,
  TurnChanges,
  TurnFileDiff,
} from '@hermit/protocol';
import { agentFileChanges, subagentFileDiff, turnFileDiff } from './changes.js';
import { sessionFilePath } from './store.js';
import { agentTranscripts } from './subagents.js';

/** Which turn started the tool call behind each transcript tool block. */
function turnByToolUse(items: Item[]): Map<string, string> {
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
  const cwd = detail.summary.projectPath;

  const byTurn = new Map<string, TurnChangeSubagent[]>();
  for (const agent of agentTranscripts(sessionId)) {
    if (!agent.toolUseId) continue;
    const turnId = toolTurns.get(agent.toolUseId);
    if (!turnId) continue;
    let files: TurnChangeFile[];
    try {
      files = agentFileChanges(agent.transcript, cwd);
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
  if (byTurn.size === 0) return detail;

  const empty = (turnId: string): TurnChanges => ({
    turnId,
    files: [],
    total: 0,
    additions: 0,
    deletions: 0,
  });
  return {
    ...detail,
    turns: detail.turns.map((turn) => {
      const subs = byTurn.get(turn.id);
      if (!subs) return turn;
      return { ...turn, changes: { ...(turn.changes ?? empty(turn.id)), subagents: subs } };
    }),
  };
}

export function turnWindow(
  detail: SessionDetail,
  turnId: string,
): { since: string | null; until: string | null } | null {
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
): TurnFileDiff | null {
  const window = turnWindow(detail, turnId);
  if (!window) return null;
  const cwd = detail.summary.projectPath;
  if (agentId) {
    const agent = agentTranscripts(sessionId).find((item) => item.agentId === agentId);
    if (!agent) return null;
    return subagentFileDiff(agent.transcript, filePath, cwd);
  }
  const transcript = sessionFilePath(sessionId);
  if (!transcript) return null;
  return turnFileDiff(transcript, turnId, filePath, cwd, window);
}
