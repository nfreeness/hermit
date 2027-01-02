import type { ServerMsg } from '@hermit/protocol';

/**
 * Which session a high-frequency frame belongs to. `null` means the frame is
 * global and every connection receives it. A run-scoped frame can have no
 * session yet (a draft's first turn); its `runId` still lets the connection
 * that started the run receive it.
 */
export interface FrameScope {
  sessionId: string | null;
  runId?: string;
}

/**
 * Every frame type is classified here. The record is keyed by
 * `ServerMsg['type']`, so adding a frame to the protocol fails typecheck
 * until someone decides whether it is global, session-scoped, or run-scoped.
 * Approval and question cards stay global: they are a decision surface, not
 * transcript streaming.
 */
type FrameScopeKind = 'global' | 'session' | 'run';

const FRAME_SCOPE: Record<ServerMsg['type'], FrameScopeKind> = {
  hello: 'global',
  session_started: 'global',
  run_snapshot: 'global',
  run_resync_start: 'global',
  run_resync_chunk: 'global',
  run_resync_commit: 'global',
  run_resync_error: 'global',
  system_prompts_update: 'global',
  user_item: 'run',
  assistant_started: 'run',
  block_started: 'run',
  block_delta: 'run',
  tool_input: 'run',
  tool_result: 'run',
  permission_request: 'global',
  permission_resolved: 'global',
  question_request: 'global',
  question_resolved: 'global',
  approval_request: 'global',
  approval_resolved: 'global',
  notice: 'run',
  session_init: 'global',
  run_status: 'global',
  session_mode: 'global',
  effort_update: 'global',
  queue_state: 'global',
  queue_ack: 'global',
  run_interrupted: 'global',
  session_attention: 'global',
  goal_update: 'session',
  goal_state: 'session',
  session_activity: 'global',
  context_update: 'session',
  side_started: 'global',
  side_delta: 'global',
  side_done: 'global',
  subagent_event: 'session',
  background_tasks: 'run',
  commands_update: 'global',
  models_update: 'global',
  local_output: 'run',
  turn_end: 'global',
  turn_pause: 'global',
  error: 'global',
  run_removed: 'global',
  sessions_changed: 'global',
  subagents_changed: 'global',
  devices_changed: 'global',
  preferences_changed: 'global',
  claude_settings_changed: 'global',
  extensions_changed: 'global',
  session_deleted: 'global',
  session_tail_ack: 'global',
  session_tail: 'global',
  session_tail_state: 'global',
  session_tail_skip: 'global',
  session_state_watch_ack: 'global',
  ping: 'global',
  pong: 'global',
};

export function scopeOfFrame(message: ServerMsg, sessionForRun: (runId: string) => string | null): FrameScope | null {
  switch (FRAME_SCOPE[message.type]) {
    case 'global':
      return null;
    case 'session': {
      const sessionId = (message as { sessionId?: unknown }).sessionId;
      return typeof sessionId === 'string' && sessionId ? { sessionId } : null;
    }
    case 'run': {
      const record = message as { runId?: unknown; sessionId?: unknown };
      const runId = typeof record.runId === 'string' && record.runId ? record.runId : null;
      const direct = typeof record.sessionId === 'string' && record.sessionId ? record.sessionId : null;
      const sessionId = direct ?? (runId ? sessionForRun(runId) : null);
      return { sessionId, ...(runId ? { runId } : {}) };
    }
  }
}

/**
 * Run frames whose content is fully restorable from `run_resync`
 * (RunLiveAccumulator items plus the run's task snapshot). A resync-capable
 * connection viewing another session may skip these for a run it owns and
 * recover on return. `local_output` is deliberately absent: it is not part of
 * the resync payload and must reach its owner live. Unknown future run frames
 * fall on the safe side and are still delivered.
 */
const TRIMMABLE_RUN_FRAMES = new Set<ServerMsg['type']>([
  'user_item',
  'assistant_started',
  'block_started',
  'block_delta',
  'tool_input',
  'tool_result',
  'notice',
  'background_tasks',
]);

export function isTrimmableRunFrame(type: ServerMsg['type']): boolean {
  return FRAME_SCOPE[type] === 'run' && TRIMMABLE_RUN_FRAMES.has(type);
}

/**
 * High-frequency global frames a hidden `viewingOnly` connection may skip when
 * it negotiated `view_subscription`. Their state is restored on return by the
 * list catch-up (ETag/revision), tail watch reconfirmation and subagent refetch.
 * Decision surfaces (permission/question/approval), attention, turn/run life
 * cycle, deletions, config and resync/snapshot frames are deliberately absent.
 * Tail frames are listed defensively: delivery already requires a visible page.
 */
const HIDDEN_SKIPPABLE_FRAMES = new Set<ServerMsg['type']>([
  'sessions_changed',
  'session_activity',
  'subagents_changed',
  'session_tail_ack',
  'session_tail',
  'session_tail_state',
  'session_tail_skip',
]);

export function isHiddenSkippableFrame(type: ServerMsg['type']): boolean {
  return HIDDEN_SKIPPABLE_FRAMES.has(type);
}
