import type { ReadModelProfile } from '@hermit/protocol';

/**
 * Codex's read-side declaration, kept apart from the harness object so the
 * rollout reader can name it without importing the driver.
 */
export const CODEX_READ_MODEL: ReadModelProfile = {
  transcript: 'rollout',
  history: 'native',
  title: { source: 'first-user-message' },
  externalSessions: false,
  resume: 'adapter',
  // The rollout keeps whole turns, not a message chain, so a message-level
  // fork names the runtime's turn id.
  forkCut: 'turnId',
};
