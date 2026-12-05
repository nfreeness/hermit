import type { UsageTokens } from '../types.js';

/**
 * Small helpers shared by file-backed usage sources. Transcript reading and
 * checkpointing live in `server/src/transcript/`, outside the cost service, so
 * the read model can reuse them without importing the ledger.
 */
export const emptyUsage = (): UsageTokens => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
});
