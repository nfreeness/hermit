import { createLogger } from '../../logging/index.js';
import {
  clearCodexTitleOverride,
  compareFileKeys,
  getCodexTitleOverride,
  type TitleOverride,
} from '../../read-model/title-overrides.js';
import { codexTitleMemoryFor, type CodexTitleMemory } from './names.js';

const logger = createLogger({ module: 'codex/display-title' });

/** An unconfirmed native rename falls back to the file after this window. */
export const CODEX_TITLE_OVERRIDE_TTL_MS = 30_000;

export interface CodexDisplayTitle {
  title: string;
  /** The active override was confirmed/externally superseded or expired. */
  cleared: boolean;
}

/**
 * Resolve one Codex thread's display title from memory only.
 *
 * `baseTitle` is the rollout-derived fallback. No disk access happens here:
 * the caller passes the current names snapshot and any active override.
 */
export function resolveCodexDisplayTitle(
  baseTitle: string,
  memory: CodexTitleMemory,
  override: TitleOverride | null | undefined,
  now: number,
): CodexDisplayTitle {
  const runtimeName = memory.name && memory.name.length > 0 ? memory.name : null;
  const fallback = runtimeName ?? baseTitle;
  if (!override) return { title: fallback, cleared: false };
  // The index now carries the title we wrote: the override has been confirmed.
  if (runtimeName === override.title) {
    return { title: override.title, cleared: true };
  }
  // A newer index key than our write evidence is an external rename; the file
  // (the index) wins and the override falls back to the runtime name.
  const evidence = override.writeKey ?? override.baseKey;
  if (memory.initialized && memory.indexKey && evidence && compareFileKeys(memory.indexKey, evidence) > 0) {
    return { title: fallback, cleared: true };
  }
  // Missing index evidence never clears the override early; a permanently
  // failed write/stat converges through the TTL instead.
  if (now - override.appliedAt >= CODEX_TITLE_OVERRIDE_TTL_MS) {
    return { title: fallback, cleared: true };
  }
  return { title: override.title, cleared: false };
}

/**
 * Read-boundary helper: resolve against the live in-memory snapshot and clear
 * the override when confirmed/superseded/expired. Callers broadcast metadata
 * when `cleared` is true.
 */
export function resolveCodexTitleForSession(
  sessionId: string,
  baseTitle: string,
  now: number = Date.now(),
): CodexDisplayTitle {
  const override = getCodexTitleOverride(sessionId);
  const memory = codexTitleMemoryFor(sessionId);
  const resolved = resolveCodexDisplayTitle(baseTitle, memory, override, now);
  if (resolved.cleared && override) {
    clearCodexTitleOverride(sessionId, override.token);
    logger.info('title_override_cleared', {
      sessionId,
      backend: 'codex',
      reason: 'read',
    });
  }
  return resolved;
}
