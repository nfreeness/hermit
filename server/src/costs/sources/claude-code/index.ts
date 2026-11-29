import type { UsageSource } from '../../types.js';
import { listCostFiles, parseClaudeCodeFile } from './scan.js';

/**
 * Claude Code's source adapter. The only thing the cost core needs to know:
 * which files exist and how to turn one into usage facts.
 */
export const claudeCodeSource: UsageSource = {
  id: 'claude-code',
  label: 'Claude Code',
  discover: () => listCostFiles(),
  parseFile: (file, options) => parseClaudeCodeFile(file, options),
};
