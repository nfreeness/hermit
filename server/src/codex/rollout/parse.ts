import { statSync } from 'node:fs';
import type { ReadModelProfile } from '@hermit/protocol';
import type { IndexParseOutcome, IndexParseResult } from '../../claude/parser.js';
import type { SessionPulse } from '../../agent/turn-pulse.js';
import { collectUnits } from '../../search/extract.js';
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
  const result = await parseCodexIndexOutcome(file, sessionId, collectText, titleSource);
  return result && !('ignored' in result) ? result : null;
}

/**
 * Same parse as `parseCodexForIndex`, but keeps the deterministic "not a
 * session" outcome so the read model can persist it as ignored. `null` still
 * means the file could not be read or changed underneath the reader.
 */
export async function parseCodexIndexOutcome(
  file: string,
  sessionId: string,
  collectText: boolean,
  titleSource: ReadModelProfile['title']['source'] = 'first-user-message',
): Promise<IndexParseOutcome | null> {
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
  // A readable rollout without session metadata (older pre-session_meta
  // format, or an empty file) cannot become a session. Report the conclusion
  // instead of a transient null so the same bytes are not retried forever.
  if (!summary) return { ignored: true };
  const pulse: SessionPulse = {
    interrupted: fold.stats.interrupted,
    turnHadContent: fold.stats.turnHadContent,
    lastActivityAt: fold.stats.lastActivityAt,
    ...(fold.stats.lastAssistantPreview ? { lastAssistantPreview: fold.stats.lastAssistantPreview } : {}),
    lastTurnEnd: fold.stats.lastTurnEnd,
    turnEnded: fold.stats.turnEnded,
    messageCount: summary.messageCount,
  };
  const collected = collectText ? collectUnits(fold.items) : null;
  return {
    summary,
    substantive: fold.stats.substantive,
    units: collected ? collected.units : null,
    pulse,
    // A child thread has its own rollout and looks like a conversation, but it
    // belongs to its parent's subagent list, not the session list.
    ...(fold.meta.parentThreadId ? { subagent: true } : {}),
    ...(read.truncated ? { historyTruncated: true } : {}),
    ...(collected?.truncated ? { unitsTruncated: true } : {}),
    ...(collected && collected.dropped > 0 ? { unitsDropped: collected.dropped } : {}),
  };
}
