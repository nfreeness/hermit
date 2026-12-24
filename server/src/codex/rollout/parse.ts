import { statSync } from 'node:fs';
import type { ReadModelProfile } from '@hermit/protocol';
import type { IndexParseOutcome, IndexParseResult } from '../../claude/parser.js';
import type { SessionPulse } from '../../agent/turn-pulse.js';
import { readRolloutRowsAsync, parseRolloutRowsText, readRolloutTailText } from './io.js';
import { codexSummary, foldRollout } from './view.js';
import { TAIL_READ_MAX_BYTES, type BoundedTailResult } from '../../transcript/bounded-read.js';
import { TAIL_RING_HORIZON_VISIBLE } from '../../transcript/tail-ring.js';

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
  wantTail = false,
): Promise<IndexParseResult | null> {
  const result = await parseCodexIndexOutcome(file, sessionId, collectText, titleSource, wantTail);
  return result && !('ignored' in result) ? result : null;
}

/**
 * Same parse as `parseCodexForIndex`, but keeps the deterministic "not a
 * session" outcome so the read model can persist it as ignored. `null` still
 * means the file could not be read or changed underneath the reader.
 */
function payloadOf(row: Record<string, unknown>): Record<string, unknown> | null {
  const payload = row.payload;
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
}

function turnIdOfRow(row: Record<string, unknown>): string | null {
  const payload = payloadOf(row);
  if (!payload) return null;
  const id = payload.turn_id ?? payload.turnId;
  return typeof id === 'string' && id ? id : null;
}

/**
 * Bounded newest-tail read for one Codex rollout. Small files parse whole.
 * A larger rollout keeps only the last 4 MiB; certification requires a turn
 * context row inside the suffix to anchor the active turn id, enough visible
 * rows for the tail horizon, and no ordinal-less compaction marker whose
 * generated id would depend on how much earlier history was read.
 */
export async function parseCodexBoundedTail(
  file: string,
  _sessionId: string,
  maxBytes = TAIL_READ_MAX_BYTES,
): Promise<BoundedTailResult> {
  const outcome = await readRolloutTailText(file, maxBytes);
  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.reason === 'missing' ? 'missing' : outcome.reason === 'changed' ? 'changed' : 'unreadable',
      detail: outcome.reason,
    };
  }
  const read = outcome.read;
  const rows = parseRolloutRowsText(read.text);
  if (!read.truncated) {
    const fold = foldRollout(rows, false, { items: false, wantTail: true });
    if (!fold.tail) {
      return {
        ok: false,
        reason: 'uncertified',
        detail: 'no-tail',
        fileIdentity: read.fileIdentity,
        bytesRead: read.bytesRead,
      };
    }
    return {
      ok: true,
      tail: fold.tail,
      metadataIncomplete: false,
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
      startOffset: 0,
      truncated: false,
    };
  }
  let startIndex = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.type !== 'turn_context') continue;
    if (!turnIdOfRow(row)) continue;
    startIndex = i;
    break;
  }
  if (startIndex < 0) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'turn-context-outside-window',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  const sliced = rows.slice(startIndex);
  for (const row of sliced) {
    if (row.type !== 'compacted') continue;
    if (typeof row.ordinal !== 'number' || !Number.isFinite(row.ordinal)) {
      return {
        ok: false,
        reason: 'uncertified',
        detail: 'compaction-ordinal',
        fileIdentity: read.fileIdentity,
        bytesRead: read.bytesRead,
      };
    }
  }
  const fold = foldRollout(sliced, true, { items: false, wantTail: true });
  if (!fold.tail) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'no-tail',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  if (fold.tail.visibleCount < TAIL_RING_HORIZON_VISIBLE) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'ring-horizon',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  return {
    ok: true,
    tail: fold.tail,
    metadataIncomplete: true,
    fileIdentity: read.fileIdentity,
    bytesRead: read.bytesRead,
    startOffset: read.startOffset,
    truncated: true,
  };
}

export async function parseCodexIndexOutcome(
  file: string,
  sessionId: string,
  collectText: boolean,
  titleSource: ReadModelProfile['title']['source'] = 'first-user-message',
  wantTail = false,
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
  const fold = foldRollout(read.rows, read.truncated, {
    items: false,
    collectUnits: collectText,
    wantTail,
  });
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
  const collected = collectText ? (fold.units ?? null) : null;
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
    ...(fold.tail ? { tail: fold.tail } : {}),
  };
}
