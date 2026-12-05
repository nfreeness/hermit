import type { ReadModelProfile } from '@hermit/protocol';

/**
 * Claude Code's read-side declaration, kept apart from the harness object so
 * the parser/pulse entry points can name it without importing the runner.
 */
export const CLAUDE_READ_MODEL: ReadModelProfile = {
  transcript: 'native-jsonl',
  history: 'native',
  title: { source: 'appended-line', lineTypes: ['custom-title', 'ai-title'] },
  // The CLI publishes `~/.claude/sessions` rows for terminal/desktop writers.
  externalSessions: true,
  // `query({ resume })` continues the same jsonl natively.
  resume: 'native',
};
