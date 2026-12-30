import type { UsageSource } from '../../types.js';
import { listCostFiles, parseClaudeCodeFile } from './scan.js';

/**
 * Claude Code's source adapter. The only thing the cost core needs to know:
 * which files exist and how to turn one into usage facts.
 */
export const claudeCodeSource: UsageSource = {
  id: 'claude-code',
  label: 'Claude Code',
  // 3: explicit runtime relocation (`relocated` rows) decides the owning
  // project; older stored facts need one full reread to apply it.
  schemaVersion: 3,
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
