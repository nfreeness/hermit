import type { ReadModelProfile } from '@hermit/protocol';
import type { SessionPulse } from './turn-pulse.js';
import { indexInPool, poolDisabled } from '../costs/worker-pool.js';
import { parseIndexForBackend } from './index-parse.js';

/**
 * Read one transcript's turn boundary for the external-turn tracker.
 *
 * The runtime's read declaration picks the format: the worker pool routes the
 * file to the same parser the read model uses, so a pulse can never disagree
 * with the summary. A worker failure returns null and the caller retries. Only
 * a pool that has given up for the rest of the process falls back to the main
 * thread, because otherwise unread marks would never appear again.
 */
export async function readTranscriptPulse(
  file: string,
  sessionId: string,
  profile: ReadModelProfile,
): Promise<SessionPulse | null> {
  try {
    const result = await indexInPool({ file, sessionId, collectText: false, profile });
    return result && !('ignored' in result) ? result.pulse : null;
  } catch {
    if (!poolDisabled()) return null;
    try {
      const result = await parseIndexForBackend(profile, file, sessionId, false);
      return result && !('ignored' in result) ? result.pulse : null;
    } catch {
      return null;
    }
  }
}
