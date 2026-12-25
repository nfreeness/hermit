import type { ReadModelProfile } from '@hermit/protocol';
import type { SessionPulse } from './turn-pulse.js';
import { indexInPool } from '../costs/worker-pool.js';

/**
 * Read one transcript's turn boundary for the external-turn tracker.
 *
 * The runtime's read declaration picks the format: the worker pool routes the
 * file to the same parser the read model uses, so a pulse can never disagree
 * with the summary. A worker failure returns null and the caller retries; a
 * pulse never falls back to parsing on the main thread.
 */
export async function readTranscriptPulse(
  file: string,
  sessionId: string,
  profile: ReadModelProfile,
): Promise<SessionPulse | null> {
  try {
    const result = await indexInPool({ file, sessionId, collectText: false, profile, tier: 'foreground' });
    return result && !('ignored' in result) && !('missing' in result) ? result.pulse : null;
  } catch {
    return null;
  }
}
