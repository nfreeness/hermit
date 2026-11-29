import { deleteSession, forkSession, renameSession } from '@anthropic-ai/claude-agent-sdk';
import type { PromptStore } from '../agent/system-prompts.js';
import { deleteSessionState } from '../state/app-state.js';
import { getSession, invalidateSession, resolveForkPoint } from './store.js';
import { suppressAutoUnread } from './unread-guard.js';

interface SessionMutationResult {
  ok: true;
  sessionId: string;
  projectPath: string;
  systemPromptWarning?: 'binding_write_failed';
}

function resolveSession(sessionId: string) {
  const detail = getSession(sessionId);
  if (!detail) throw new Error('会话不存在');
  return detail.summary;
}

/** Claude Code native rename: appends a `custom-title` row to the jsonl. */
export async function renameSessionAction(sessionId: string, title: string): Promise<SessionMutationResult> {
  const summary = resolveSession(sessionId);
  const trimmed = title.trim().slice(0, 200);
  if (!trimmed) throw new Error('标题不能为空');
  // The watcher sees this write too; it is a title row, not a new message.
  suppressAutoUnread(sessionId);
  await renameSession(sessionId, trimmed, { dir: summary.projectPath });
  invalidateSession(sessionId);
  return { ok: true, sessionId, projectPath: summary.projectPath };
}

const FORK_TITLE_PREFIX = '[Fork] ';

/** `[Fork] 原标题`; a fork of a fork still carries exactly one marker. */
function defaultForkTitle(title: string | undefined): string | undefined {
  const base = title
    ?.trim()
    .replace(/^(?:\[Fork\]\s*)+/i, '')
    // Older forks used the SDK's " (fork)" suffix; don't stack markers.
    .replace(/\s*\(fork\)$/i, '')
    .trim();
  return base ? `${FORK_TITLE_PREFIX}${base}` : undefined;
}

/**
 * Claude Code native fork: copies the active transcript into a new session
 * file with fresh UUIDs. `upToMessageId` branches from an existing message.
 */
export async function forkSessionAction(
  sessionId: string,
  options: { upToMessageId?: string; title?: string } = {},
  prompts: PromptStore,
): Promise<SessionMutationResult> {
  const summary = resolveSession(sessionId);
  // Read the source metadata strictly before creating anything: a corrupt
  // binding must fail the request, while a missing one just means no copy.
  const sourceBinding = prompts.bindingForCopy(sessionId);
  // The UI forks at a reply, but the turn may end on a tool result row. Move
  // the cut to the turn's last chain entry so the fork never ends mid-tool.
  const forkPoint = options.upToMessageId ? resolveForkPoint(sessionId, options.upToMessageId) : undefined;
  if (options.upToMessageId && !forkPoint) {
    throw new Error('这条回复已不在当前对话分支上，无法从这里分叉');
  }
  // The SDK's default is an " (fork)" suffix; the sidebar reads better with
  // the marker up front, and fork-of-a-fork keeps exactly one marker.
  const title = options.title?.trim() || defaultForkTitle(summary.title);
  const result = await forkSession(sessionId, {
    dir: summary.projectPath,
    ...(forkPoint ? { upToMessageId: forkPoint } : {}),
    ...(title ? { title } : {}),
  });
  invalidateSession(result.sessionId);
  let warning: 'binding_write_failed' | undefined;
  if (sourceBinding) {
    try {
      prompts.copyBinding(sessionId, result.sessionId, sourceBinding);
    } catch {
      // The fork exists; do not turn a copy failure into a retry that creates
      // a second fork. The new session runs without a fixed prompt.
      warning = 'binding_write_failed';
    }
  }
  return {
    ok: true,
    sessionId: result.sessionId,
    projectPath: summary.projectPath,
    ...(warning ? { systemPromptWarning: warning } : {}),
  };
}

/**
 * Claude Code native delete: removes `<id>.jsonl` and the `<id>/` session
 * directory (subagents). `file-history` / `session-env` side stores are left
 * alone by the CLI; we do not clean them up manually.
 */
export async function deleteSessionAction(sessionId: string, prompts: PromptStore): Promise<SessionMutationResult> {
  const summary = resolveSession(sessionId);
  await deleteSession(sessionId, { dir: summary.projectPath });
  invalidateSession(sessionId);
  await deleteSessionState(sessionId);
  try {
    prompts.deleteBinding(sessionId);
  } catch (error) {
    // The transcript is already gone; a failed cleanup must not turn the
    // delete into an error the client would retry.
    console.warn('[prompts] 删除会话后清理 binding 失败', error);
  }
  return { ok: true, sessionId, projectPath: summary.projectPath };
}
