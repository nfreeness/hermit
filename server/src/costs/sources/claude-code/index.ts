import type { UsageSource } from '../../types.js';
import { listCostFiles, parseClaudeCodeFile } from './scan.js';

/**
 * Claude Code's source adapter. The only thing the cost core needs to know:
 * which files exist and how to turn one into usage facts.
 */
export const claudeCodeSource: UsageSource = {
  id: 'claude-code',
  label: 'Claude Code',
  // 2: cost-state folding and the subagent projection. The checkpoint digest
  // rule changed without altering the projection; a mismatch only forces one
  // full reread, so the version does not need another bump for it.
  schemaVersion: 2,
  reading: 'line',
  capabilities: {
    billing: 'mixed',
    cache: { read: true, write: '5m+1h' },
    messages: true,
    subagents: true,
  },
  discover: () => listCostFiles(),
  parseFile: (file, options) => parseClaudeCodeFile(file, options),
};
