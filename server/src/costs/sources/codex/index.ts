import type { UsageSource } from '../../types.js';
import { listCostFiles, parseCodexCostFile } from './scan.js';

/**
 * Codex's source adapter: which rollout files exist and how one becomes
 * usage facts. The ledger stores the same rows as any other runtime.
 */
export const codexSource: UsageSource = {
  id: 'codex',
  label: 'Codex',
  // 3: compressed rollouts are read, and `token_count` rows are reconciled with
  // `token_usage_record` rows. Files written by version 2 kept the same path
  // but a different projection, so they must be reparsed.
  schemaVersion: 3,
  reading: 'line',
  capabilities: {
    billing: 'estimated',
    cache: { read: true, write: '5m' },
    messages: true,
    subagents: true,
  },
  discover: () => listCostFiles(),
  parseFile: (file, options) => parseCodexCostFile(file, options),
};
