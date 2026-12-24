import type { ReadModelProfile } from '@hermit/protocol';
import type { IndexParseOutcome } from '../claude/parser.js';
import type { BoundedTailResult } from '../transcript/bounded-read.js';

/**
 * The one place a transcript file is routed to the parser its runtime
 * declared.
 *
 * It exists for the worker, which must be able to take a job for any backend
 * without loading every parser up front: a Claude-only corpus never pays for
 * the Codex reader, and vice versa. Routing reads `profile.transcript` rather
 * than a backend name, so a new runtime only declares its format.
 */
export async function parseIndexForBackend(
  profile: ReadModelProfile,
  file: string,
  sessionId: string,
  collectText: boolean,
  wantTail = false,
): Promise<IndexParseOutcome | null> {
  if (profile.transcript === 'rollout') {
    const { parseCodexIndexOutcome } = await import('../codex/rollout/parse.js');
    return parseCodexIndexOutcome(file, sessionId, collectText, profile.title.source, wantTail);
  }
  if (profile.transcript === 'native-jsonl') {
    const { parseForIndex } = await import('../claude/parser.js');
    // The external-turn tracker reads the pulse and attaches the reply preview
    // to its notification; index-only reads carry that one extra field.
    return parseForIndex(file, sessionId, collectText, false, profile.title.source, true, wantTail);
  }
  // `hermit-log` / `replay` have no index parser yet; an undeclared format is
  // not silently read as some other runtime's jsonl.
  return null;
}

/** Bounded newest-tail parse routed by the same transcript declaration. */
export async function parseBoundedTailForBackend(
  profile: ReadModelProfile,
  file: string,
  sessionId: string,
): Promise<BoundedTailResult> {
  if (profile.transcript === 'rollout') {
    const { parseCodexBoundedTail } = await import('../codex/rollout/parse.js');
    return parseCodexBoundedTail(file, sessionId);
  }
  if (profile.transcript === 'native-jsonl') {
    const { parseClaudeBoundedTail } = await import('../claude/parser.js');
    return parseClaudeBoundedTail(file, sessionId);
  }
  return { ok: false, reason: 'unreadable', detail: 'unsupported-transcript' };
}
