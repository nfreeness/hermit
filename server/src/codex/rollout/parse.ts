import { statSync } from 'node:fs';
import type { ReadModelProfile } from '@hermit/protocol';
import type { IndexParseResult } from '../../claude/parser.js';
import type { SessionPulse } from '../../agent/turn-pulse.js';
import { extractUnits } from '../../search/extract.js';
import { readRolloutRowsAsync } from './io.js';
import { codexSummary, foldRollout } from './view.js';

/**
 * The Codex-side half of the read model's index pass.
 *
 * A rollout file is a JSON-lines log of one thread: a `session_meta` header,
 * then `response_item` / `event_msg` / `turn_context` / `token_usage_record`
 * rows. This parser produces the same `IndexParseResult` the Claude parser
 * does — a `SessionSummary`, search units and a turn pulse — so the sidebar,
 * search and the external-turn tracker work without knowing the format.
 *
 * It runs in the index worker, so it only touches the one file it was given.
 */
export async function parseCodexForIndex(
  file: string,
  sessionId: string,
  collectText: boolean,
  titleSource: ReadModelProfile['title']['source'] = 'first-user-message',
): Promise<IndexParseResult | null> {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  let read;
  try {
    read = await readRolloutRowsAsync(file);
  } catch {
    return null;
  }
  const fold = foldRollout(read.rows, read.truncated, { items: collectText });
  const summary = codexSummary(fold, { id: sessionId, size: stat.size, mtimeMs: stat.mtimeMs }, titleSource);
  if (!summary) return null;
  const pulse: SessionPulse = {
    interrupted: fold.stats.interrupted,
    turnHadContent: fold.stats.turnHadContent,
    lastActivityAt: fold.stats.lastActivityAt,
    lastTurnEnd: fold.stats.lastTurnEnd,
    turnEnded: fold.stats.turnEnded,
    messageCount: summary.messageCount,
  };
  return {
    summary,
    substantive: fold.stats.substantive,
    units: collectText ? extractUnits(fold.items) : null,
    pulse,
    // A child thread has its own rollout and looks like a conversation, but it
    // belongs to its parent's subagent list, not the session list.
    ...(fold.meta.parentThreadId ? { subagent: true } : {}),
  };
}
