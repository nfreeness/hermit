import type { GoalState, PermissionMode, ServerMsg } from '@hermit/protocol';
import { readInformational } from '../claude/informational.js';
import { classifyPeerDeliveryText } from '../claude/peer-delivery.js';

interface SessionInitInfo {
  sessionId: string;
  cwd: string;
  model?: string;
  permissionMode?: PermissionMode;
  commands: unknown[];
  agents: unknown[];
  /** Canonical skill names (no leading slash) the CLI reported in init. */
  skills: string[];
}

export function parseSessionInit(
  msg: Record<string, unknown>,
  runId: string,
): { event: ServerMsg; info: SessionInitInfo } | null {
  const sessionId = typeof msg.session_id === 'string' ? msg.session_id : null;
  const cwd = typeof msg.cwd === 'string' ? msg.cwd : '';
  if (!sessionId || !cwd) return null;
  const model = typeof msg.model === 'string' ? msg.model : undefined;
  const permissionMode = typeof msg.permissionMode === 'string' ? (msg.permissionMode as PermissionMode) : undefined;
  const commands = Array.isArray(msg.commands) ? msg.commands : [];
  const agents = Array.isArray(msg.agents) ? msg.agents : [];
  const skills = Array.isArray(msg.skills)
    ? msg.skills.filter((name): name is string => typeof name === 'string' && name !== '')
    : [];
  return {
    info: { sessionId, cwd, model, permissionMode, commands, agents, skills },
    event: {
      type: 'session_init',
      runId,
      sessionId,
      cwd,
      ...(model ? { model } : {}),
      ...(permissionMode ? { permissionMode } : {}),
    },
  };
}

/**
 * CLI status lines and hook feedback (including a Stop hook's `systemMessage`).
 * Slash-command output has its own `local_command_output` channel and is not
 * handled here; the transcript parser reads the same row for persistence.
 */
export function parseInformational(msg: Record<string, unknown>, runId: string): { event: ServerMsg } | null {
  const feedback = readInformational(msg);
  if (!feedback) return null;
  // Cross-session delivery feedback is shown from the persisted model notice
  // instead; SDK transcripts do not persist this live warning, so emitting it
  // here would duplicate the notice while the run is open.
  if (classifyPeerDeliveryText(feedback.text)) return null;
  const item = {
    kind: 'notice' as const,
    id: feedback.id,
    timestamp: new Date().toISOString(),
    text: feedback.text,
    level: feedback.level,
  };
  return { event: { type: 'notice', runId, item } };
}

export function parseActiveGoal(msg: Record<string, unknown>): GoalState | null {
  const value = msg.value as Record<string, unknown> | null | undefined;
  if (!value || typeof value !== 'object') return null;
  const condition = typeof value.condition === 'string' ? value.condition : '';
  if (!condition) return null;
  return {
    condition,
    active: true,
    met: false,
    ...(typeof value.iterations === 'number' ? { iterations: value.iterations } : {}),
    ...(typeof value.last_reason === 'string' && value.last_reason ? { reason: value.last_reason } : {}),
    // The CLI's own goal dialog counts from these two, so mirror them: the
    // elapsed time restarts after a resume, exactly as it does natively.
    ...(typeof value.set_at === 'number' ? { setAt: value.set_at } : {}),
    ...(typeof value.tokens_at_start === 'number' ? { tokensAtStart: value.tokens_at_start } : {}),
  };
}

/**
 * Whether an SDK message was produced inside a subagent. The SDK forwards those
 * rows with the id of the tool call that started the agent (`parent_tool_use_id`
 * set); they describe the agent's own work, which the subagents panel reads from
 * its transcript, not the turn the user is watching.
 */
export function isSubagentFrame(msg: Record<string, unknown>): boolean {
  if (msg.type !== 'assistant' && msg.type !== 'user' && msg.type !== 'stream_event') {
    return false;
  }
  return typeof msg.parent_tool_use_id === 'string' && msg.parent_tool_use_id !== '';
}
