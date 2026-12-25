import type { ReadModelProfile } from '@hermit/protocol';
import type { IndexParseOutcome, IndexPoolOutcome } from '../claude/parser.js';
import type { BoundedTailResult } from '../transcript/bounded-read.js';
import { captureFileMeta } from '../transcript/file-meta.js';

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
  turnDurationsDigest?: string,
): Promise<IndexPoolOutcome | null> {
  if (profile.transcript !== 'rollout' && profile.transcript !== 'native-jsonl') {
    // `hermit-log` / `replay` have no index parser yet; an undeclared format is
    // not silently read as some other runtime's jsonl.
    return null;
  }
  // Capture the file metadata before parsing so the result and the version
  // inputs describe the same file snapshot. The worker does the stat/readdir
  // that the request path must not do.
  const meta = captureFileMeta(file, sessionId, { turnDurationsDigest });
  if (!meta) return { missing: true };
  let outcome: IndexParseOutcome | null;
  if (profile.transcript === 'rollout') {
    const { parseCodexIndexOutcome } = await import('../codex/rollout/parse.js');
    outcome = await parseCodexIndexOutcome(file, sessionId, collectText, profile.title.source, wantTail);
  } else if (profile.transcript === 'native-jsonl') {
    const { parseForIndex } = await import('../claude/parser.js');
    // The external-turn tracker reads the pulse and attaches the reply preview
    // to its notification; index-only reads carry that one extra field.
    outcome = await parseForIndex(file, sessionId, collectText, false, profile.title.source, true, wantTail);
  } else {
    // `hermit-log` / `replay` have no index parser yet; an undeclared format is
    // not silently read as some other runtime's jsonl.
    outcome = null;
  }
  if (!outcome) return null;
  return {
    ...outcome,
    key: outcome.key ?? meta.key,
    fileIdentity: meta.fileIdentity,
    ...(meta.subagentsDigest ? { subagentsDigest: meta.subagentsDigest } : {}),
    ...(meta.turnDurationsDigest ? { turnDurationsDigest: meta.turnDurationsDigest } : {}),
  };
}

/** Bounded newest-tail parse routed by the same transcript declaration. */
export async function parseBoundedTailForBackend(
  profile: ReadModelProfile,
  file: string,
  sessionId: string,
  turnDurationsDigest?: string,
): Promise<BoundedTailResult> {
  let result: BoundedTailResult;
  if (profile.transcript === 'rollout') {
    const { parseCodexBoundedTail } = await import('../codex/rollout/parse.js');
    result = await parseCodexBoundedTail(file, sessionId);
  } else if (profile.transcript === 'native-jsonl') {
    const { parseClaudeBoundedTail } = await import('../claude/parser.js');
    result = parseClaudeBoundedTail(file, sessionId);
  } else {
    return { ok: false, reason: 'unreadable', detail: 'unsupported-transcript' };
  }
  if (!result.ok) return result;
  const meta = captureFileMeta(file, sessionId, { turnDurationsDigest });
  if (!meta) return { ok: false, reason: 'missing', fileIdentity: result.fileIdentity };
  if (meta.fileIdentity !== result.fileIdentity) {
    return { ok: false, reason: 'changed', fileIdentity: result.fileIdentity };
  }
  return {
    ...result,
    ...(meta.subagentsDigest ? { subagentsDigest: meta.subagentsDigest } : {}),
    ...(meta.turnDurationsDigest ? { turnDurationsDigest: meta.turnDurationsDigest } : {}),
  };
}
