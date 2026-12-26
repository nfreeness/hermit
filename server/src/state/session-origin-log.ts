import type { Logger } from '../logging/logger.js';
import type { AgentBackend } from '@hermit/protocol';

export interface SessionOriginLogInput {
  backend: AgentBackend;
  projectPath: string;
  titleSeed: string;
  startedAt: string;
  runId: string;
  replaceTitle?: boolean;
}

/** Stable error code for origin persistence logs; never the error message. */
export function sessionOriginErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return 'state_write_failed';
}

/**
 * Persist a session's origin record and log the outcome. Only ids and a
 * stable code are recorded: never the title seed, project path or error text.
 */
export async function recordSessionOriginWithLog(input: {
  log: Logger;
  sessionId: string;
  origin: SessionOriginLogInput;
  record: (sessionId: string, origin: SessionOriginLogInput) => Promise<unknown>;
  onRecorded?: (result: unknown) => void;
}): Promise<void> {
  const scoped = input.log.child({ sessionId: input.sessionId });
  try {
    const result = await input.record(input.sessionId, input.origin);
    scoped.info('session_origin_recorded', { runId: input.origin.runId });
    input.onRecorded?.(result);
  } catch (error) {
    scoped.warn('session_origin_record_failed', {
      runId: input.origin.runId,
      code: sessionOriginErrorCode(error),
    });
  }
}

/**
 * Drop a released session's origin fields and log the outcome. Clearing a
 * record that has no run origin is not an event.
 */
export async function clearSessionOriginWithLog(input: {
  log: Logger;
  sessionId: string;
  clear: (sessionId: string) => Promise<boolean>;
  onCleared?: (cleared: boolean) => void;
}): Promise<void> {
  const scoped = input.log.child({ sessionId: input.sessionId });
  try {
    const cleared = await input.clear(input.sessionId);
    if (!cleared) return;
    scoped.info('session_origin_cleared');
    input.onCleared?.(cleared);
  } catch (error) {
    scoped.warn('session_origin_clear_failed', { code: sessionOriginErrorCode(error) });
  }
}
