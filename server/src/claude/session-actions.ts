import { deleteSession, forkSession, query, renameSession } from '@anthropic-ai/claude-agent-sdk';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentBackend, BackendFeature, SessionSummary } from '@hermit/protocol';
import type { PromptStore } from '../agent/system-prompts.js';
import { backendOfSession, supportsFeature, transcripts } from '../agent/registry.js';
import { CodedError } from '../coded-error.js';
import { createClaudeSpawner } from '../process/claude-spawn.js';
import {
  runCodexOneShot,
  runCodexSequence,
  renameCodexThread,
  deleteCodexThread,
  forkCodexThread,
  prepareCodexApprovedPlan,
  type CodexOneShotRunner,
  type CodexSequenceRunner,
} from '../codex/driver/thread-ops.js';
import { deleteSessionState, getSessionState, setSessionBackend } from '../state/app-state.js';
import { invalidateSession, resolveForkPoint } from './store.js';
import { suppressAutoUnread } from './unread-guard.js';
import { forgetSessionFile, requestSessionProbe } from '../read-model/session-index.js';

interface SessionMutationResult {
  ok: true;
  sessionId: string;
  projectPath: string;
  systemPromptWarning?: 'binding_write_failed';
}

export interface SessionRenameResult extends SessionMutationResult {
  title: string;
  backend: AgentBackend;
}

/** 会话操作的注入点；生产路径省略，测试传入假的 app-server 请求。 */
export interface SessionActionDeps {
  codexRequest?: CodexOneShotRunner;
  /** 需要在同一个 app-server 进程里连续发多条请求的操作（计划批准）。 */
  codexSequence?: CodexSequenceRunner;
  /** Pool-mode summary resolution; avoids a main-thread transcript parse. */
  resolveSummary?: (sessionId: string) => Promise<SessionSummary | null> | SessionSummary | null;
  /** Pool-mode fork target resolution (Claude message uuid or Codex native turn id). */
  resolveForkPoint?: (
    sessionId: string,
    backend: AgentBackend,
    upToMessageId: string,
  ) => Promise<string | null> | string | null;
  /** Test seam for the one-shot Claude control query used by relocate. */
  relocateQuery?: (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => RelocatableQuery;
  /** Override the control-request timeout in tests. */
  relocateTimeoutMs?: number;
}

interface RelocatableQuery extends Query {
  setCwd(path: string, options?: { trustAccepted?: boolean; trustedDirectory?: string }): Promise<unknown>;
}

export interface RelocateOptions {
  trustAccepted?: boolean;
  trustedDirectory?: string;
}

export type RelocateSessionResult =
  | { ok: false; status: 'needs_trust'; directory: string; trustRoot?: string }
  | { ok: true; status: 'relocated'; sessionId: string; projectPath: string; changed: boolean };

/**
 * Rename, fork and delete are the runtime's own native operations — the SDK
 * edits that runtime's transcript. A session whose runtime does not declare the
 * capability has a different file format and a different (or no) native
 * command, so the honest answer is "not supported here" rather than a write
 * that corrupts the transcript. Each action checks its own bit: a runtime may
 * support one without the others.
 */
function requireNativeSession(
  sessionId: string,
  feature: Extract<BackendFeature, 'rename' | 'delete' | 'fork' | 'relocate'>,
): AgentBackend {
  const backend = backendOfSession(sessionId);
  if (!backend || !supportsFeature(backend, feature)) {
    throw new CodedError('session_backend_unsupported', '这个会话的运行时不支持该操作');
  }
  return backend;
}

async function resolveSummary(sessionId: string, deps: SessionActionDeps): Promise<SessionSummary | null> {
  if (deps.resolveSummary) return await deps.resolveSummary(sessionId);
  return transcripts.getSession(sessionId)?.summary ?? null;
}

async function resolveSession(
  sessionId: string,
  feature: Extract<BackendFeature, 'rename' | 'delete' | 'fork' | 'relocate'>,
  deps: SessionActionDeps,
): Promise<{ summary: SessionSummary; backend: AgentBackend }> {
  const backend = requireNativeSession(sessionId, feature);
  const summary = await resolveSummary(sessionId, deps);
  if (!summary) throw new Error('会话不存在');
  return { summary, backend };
}

/** Claude Code native rename: appends a `custom-title` row to the jsonl. */
export async function renameSessionAction(
  sessionId: string,
  title: string,
  deps: SessionActionDeps = {},
): Promise<SessionRenameResult> {
  const { summary, backend } = await resolveSession(sessionId, 'rename', deps);
  const trimmed = title.trim().slice(0, 200);
  if (!trimmed) throw new Error('标题不能为空');
  // The watcher sees this write too; it is a title row, not a new message.
  suppressAutoUnread(sessionId);
  if (backend === 'codex') {
    // `thread/name/set` writes the runtime's own index, not the rollout: the
    // read side overlays that name onto the summary.
    await renameCodexThread(sessionId, trimmed, summary.projectPath, deps.codexRequest ?? runCodexOneShot);
    // 外部会话没有 Hermit 写下的 backend；操作成功后补上，后续分派不再靠探测。
    await setSessionBackend(sessionId, backend);
  } else {
    await renameSession(sessionId, trimmed, { dir: summary.projectPath });
  }
  invalidateSession(sessionId);
  // Write-through index update: rename rewrites the same file; refresh its
  // stat now instead of waiting for the watcher (which still delivers the row).
  void requestSessionProbe(sessionId, backend, { reason: 'rename', throttle: false }).catch(() => undefined);
  return { ok: true, sessionId, projectPath: summary.projectPath, title: trimmed, backend };
}

const RELOCATE_TIMEOUT_MS = 20_000;

function idlePrompt(): AsyncIterable<SDKUserMessage> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<SDKUserMessage>>(() => {}),
    }),
  };
}

/**
 * Move a Claude Code session to another project directory through the
 * runtime's own `setCwd` control request. The runtime owns the transcript
 * move and appends the `relocated` marker; Hermit never relocates files
 * itself. An untrusted directory answers `needs_trust` and is retried by the
 * caller after explicit confirmation.
 */
export async function relocateSessionAction(
  sessionId: string,
  targetPath: string,
  options: RelocateOptions = {},
  deps: SessionActionDeps = {},
): Promise<RelocateSessionResult> {
  const { summary, backend } = await resolveSession(sessionId, 'relocate', deps);
  if (backend !== 'claude-code') {
    throw new CodedError('session_backend_unsupported', '这个会话的运行时不支持该操作');
  }
  if (options.trustAccepted && !options.trustedDirectory) {
    throw new CodedError('session_relocate_failed', '缺少需要信任的目录');
  }
  const controller = new AbortController();
  const buildQuery =
    deps.relocateQuery ??
    ((params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => query(params) as RelocatableQuery);
  const stream = buildQuery({
    prompt: idlePrompt(),
    options: {
      cwd: summary.projectPath,
      resume: sessionId,
      permissionMode: 'default',
      settingSources: ['user'],
      settings: { disableAllHooks: true },
      strictMcpConfig: true,
      mcpServers: {},
      tools: [],
      abortController: controller,
      spawnClaudeCodeProcess: createClaudeSpawner({ runId: 'session-relocate', sessionId }),
      ...(process.env.CLAUDE_BIN ? { pathToClaudeCodeExecutable: process.env.CLAUDE_BIN } : {}),
    },
  });
  // Consume control notifications so the transport keeps flowing; the prompt
  // never yields a model turn. Closing the stream ends the drain.
  void (async () => {
    try {
      for await (const _ of stream) {
        /* control traffic only */
      }
    } catch {
      /* closed or aborted */
    }
  })();
  suppressAutoUnread(sessionId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new CodedError('session_relocate_failed', '移动会话超时，请重试'));
      }, deps.relocateTimeoutMs ?? RELOCATE_TIMEOUT_MS);
      timer.unref?.();
    });
    const response = await Promise.race([
      options.trustAccepted
        ? stream.setCwd(targetPath, {
            trustAccepted: true,
            trustedDirectory: options.trustedDirectory,
          })
        : stream.setCwd(targetPath),
      timeout,
    ]);
    const payload = response && typeof response === 'object' ? (response as Record<string, unknown>) : {};
    const status = payload.status;
    if (status === 'needs_trust') {
      const directory = typeof payload.directory === 'string' && payload.directory ? payload.directory : targetPath;
      return {
        ok: false,
        status: 'needs_trust',
        directory,
        ...(typeof payload.trust_root === 'string' && payload.trust_root ? { trustRoot: payload.trust_root } : {}),
      };
    }
    if (status !== 'ok') {
      throw new CodedError('session_relocate_failed', '移动会话失败');
    }
    if (payload.transcript_relocated === false) {
      throw new CodedError('session_relocate_failed', '运行时没有移动会话记录，请刷新后重试');
    }
    const projectPath = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : targetPath;
    invalidateSession(sessionId);
    await requestSessionProbe(sessionId, backend, { reason: 'relocate', throttle: false }).catch(() => undefined);
    return { ok: true, status: 'relocated', sessionId, projectPath, changed: payload.changed !== false };
  } finally {
    if (timer) clearTimeout(timer);
    try {
      stream.close();
    } catch {
      /* ignore */
    }
    controller.abort();
  }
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
 *
 * Codex forks through `thread/fork` on the execution connection that holds the
 * thread (a second process would lose the writer lock). The runtime accepts
 * `beforeTurnId` / `lastTurnId`; a message id from the read
 * side is resolved to its turn first. The runtime's own rollout keeps the
 * copied history behind `history_base`, and the read side follows it, so the
 * fork opens with the source conversation instead of an empty transcript.
 */
export interface SafeForkOptions {
  mode: 'full' | 'last-completed-turn';
  /** Claude: explicit cut row uuid computed by the fork plan. */
  cutRowUuid?: string;
  /** Codex: explicit native turn id computed by the fork plan. */
  lastTurnId?: string;
  verify?: (newSessionId: string, projectPath: string) => Promise<boolean>;
  onVerifyFailed?: (newSessionId: string, projectPath: string) => Promise<void> | void;
}

export async function forkSessionAction(
  sessionId: string,
  options: { upToMessageId?: string; title?: string; safe?: SafeForkOptions } = {},
  prompts: PromptStore,
  deps: SessionActionDeps = {},
): Promise<SessionMutationResult> {
  const { summary, backend } = await resolveSession(sessionId, 'fork', deps);
  // Read the source metadata strictly before creating anything: a corrupt
  // binding must fail the request, while a missing one just means no copy.
  const sourceBinding = prompts.bindingForCopy(sessionId);
  // The UI forks at a reply, but the turn may end on a tool result row. Move
  // the cut to the turn's last chain entry so the fork never ends mid-tool.
  let forkPoint: string | undefined;
  let codexTurnId: string | undefined;
  if (options.safe) {
    if (backend === 'codex') {
      if (options.safe.mode !== 'last-completed-turn' || !options.safe.lastTurnId) {
        throw new CodedError('session_fork_unavailable', '没有可安全分叉的已完成回合');
      }
      codexTurnId = options.safe.lastTurnId;
    } else if (options.safe.mode === 'last-completed-turn') {
      if (!options.safe.cutRowUuid) {
        throw new CodedError('session_fork_unavailable', '没有可安全分叉的已完成回合');
      }
      forkPoint = options.safe.cutRowUuid;
    }
  } else if (options.upToMessageId) {
    if (backend === 'codex') {
      const resolved = deps.resolveForkPoint
        ? await deps.resolveForkPoint(sessionId, backend, options.upToMessageId)
        : resolveCodexTurnForMessage(sessionId, options.upToMessageId);
      codexTurnId = resolved ?? undefined;
      if (!codexTurnId) throw new Error('这条回复已不在当前对话分支上，无法从这里分叉');
    } else {
      const resolved = deps.resolveForkPoint
        ? await deps.resolveForkPoint(sessionId, backend, options.upToMessageId)
        : resolveForkPoint(sessionId, options.upToMessageId);
      forkPoint = resolved ?? undefined;
      if (!forkPoint) throw new Error('这条回复已不在当前对话分支上，无法从这里分叉');
    }
  }
  // The SDK's default is an " (fork)" suffix; the sidebar reads better with
  // the marker up front, and fork-of-a-fork keeps exactly one marker.
  const title = options.title?.trim() || defaultForkTitle(summary.title);
  let newSessionId: string;
  if (backend === 'codex') {
    newSessionId = await forkCodexThread(
      sessionId,
      { ...(codexTurnId ? { lastTurnId: codexTurnId } : {}), ...(title ? { name: title } : {}) },
      summary.projectPath,
      deps.codexRequest ?? runCodexOneShot,
    );
  } else {
    const result = await forkSession(sessionId, {
      dir: summary.projectPath,
      ...(forkPoint ? { upToMessageId: forkPoint } : {}),
      ...(title ? { title } : {}),
    });
    newSessionId = result.sessionId;
  }
  if (options.safe?.verify) {
    let verified = false;
    try {
      verified = await options.safe.verify(newSessionId, summary.projectPath);
    } catch {
      verified = false;
    }
    if (!verified) {
      await options.safe.onVerifyFailed?.(newSessionId, summary.projectPath);
      throw new CodedError('session_fork_changed', '分叉结果已变化，请刷新后重试');
    }
  }
  if (backend === 'codex') {
    // 外部会话没有 Hermit 写下的 backend；分叉成功后补上，后续分派不再靠探测。
    await setSessionBackend(newSessionId, backend);
  }
  invalidateSession(newSessionId);
  // Write-through index update: the fork's new transcript is indexed right
  // away; the watcher remains a backstop, not the only trigger.
  void requestSessionProbe(newSessionId, backend, { reason: 'fork', throttle: false }).catch(() => undefined);
  let warning: 'binding_write_failed' | undefined;
  if (sourceBinding) {
    try {
      prompts.copyBinding(sessionId, newSessionId, sourceBinding);
    } catch {
      // The fork exists; do not turn a copy failure into a retry that creates
      // a second fork. The new session runs without a fixed prompt.
      warning = 'binding_write_failed';
    }
  }
  return {
    ok: true,
    sessionId: newSessionId,
    projectPath: summary.projectPath,
    ...(warning ? { systemPromptWarning: warning } : {}),
  };
}

/**
 * The turn a read-side item belongs to. Codex has no Claude-style chain uuid,
 * so a message-level fork names the runtime turn directly; the runtime's
 * `lastTurnId` includes that turn.
 */
function resolveCodexTurnForMessage(sessionId: string, messageId: string): string {
  const detail = transcripts.getSession(sessionId);
  if (!detail) throw new Error('这条回复已不在当前对话分支上，无法从这里分叉');
  const item = detail.items.find((entry) => entry.id === messageId);
  // The client reports the turn id the read model declares; an older client
  // still reports the row id, which resolves through the same turn table. A
  // caller that kept the runtime's own turn id is accepted too: the read model
  // keeps it on `nativeId` next to the UI id.
  const uiTurnId =
    item?.turnId ?? detail.turns?.find((turn) => turn.id === messageId || turn.nativeId === messageId)?.id;
  if (!uiTurnId) throw new Error('这条回复已不在当前对话分支上，无法从这里分叉');
  // `turnId` is the UI id the live stream uses; `thread/fork` addresses the
  // runtime's own turn, which the read side keeps when the two differ.
  const turn = detail.turns?.find((candidate) => candidate.id === uiTurnId);
  return turn?.nativeId ?? uiTurnId;
}

/**
 * Turn an approved Codex plan into the prompt for the next turn.
 *
 * This is the runtime's own approval flow: the client shows the plan, the user
 * approves it, and the returned prompt opens the next turn. It is not Claude's
 * ExitPlanMode card, so the `planApproval` capability stays undeclared; the
 * client owns the approval interaction.
 */
export async function preparePlanApprovalAction(
  sessionId: string,
  markdown: string,
  deps: SessionActionDeps = {},
): Promise<{ ok: true; prompt: string }> {
  const backend = backendOfSession(sessionId);
  if (backend !== 'codex') {
    throw new CodedError('session_backend_unsupported', '这个会话的运行时不支持该操作');
  }
  const summary = await resolveSummary(sessionId, deps);
  if (!summary) throw new Error('会话不存在');
  const prompt = await prepareCodexApprovedPlan(
    sessionId,
    markdown,
    summary.projectPath,
    deps.codexSequence ?? runCodexSequence,
  );
  return { ok: true, prompt };
}

/**
 * Claude Code native delete: removes `<id>.jsonl` and the `<id>/` session
 * directory (subagents). `file-history` / `session-env` side stores are left
 * alone by the CLI; we do not clean them up manually.
 *
 * Codex deletes through `thread/delete`, which removes the rollout and the
 * runtime's own index entry. The backend record goes in both cases because the
 * session no longer exists to be probed.
 */
export async function deleteSessionAction(
  sessionId: string,
  prompts: PromptStore,
  deps: SessionActionDeps = {},
): Promise<SessionMutationResult> {
  const backend = requireNativeSession(sessionId, 'delete');
  const summary = await resolveSummary(sessionId, deps);
  // A corrupt or half-written transcript still has a file/thread to remove;
  // Hermit's origin record knows the directory the runtime wrote it under.
  const projectPath = summary?.projectPath ?? getSessionState(sessionId).projectPath;
  if (!projectPath) throw new Error('会话不存在');
  if (backend === 'codex') {
    await deleteCodexThread(sessionId, projectPath, deps.codexRequest ?? runCodexOneShot);
  } else {
    await deleteSession(sessionId, { dir: projectPath });
  }
  invalidateSession(sessionId);
  // Write-through removal: do not return the deleted path from synchronous
  // lookups while watcher/unlink events are still in flight.
  forgetSessionFile(sessionId, backend);
  await deleteSessionState(sessionId);
  try {
    prompts.deleteBinding(sessionId);
  } catch (error) {
    // The transcript is already gone; a failed cleanup must not turn the
    // delete into an error the client would retry.
    console.warn('[prompts] 删除会话后清理 binding 失败', error);
  }
  return { ok: true, sessionId, projectPath };
}

/**
 * Delete a session Hermit's run recorded but the runtime has no transcript for
 * yet. There is no runtime file to remove, so only Hermit's own state and
 * prompt binding are cleared. If the runtime wrote its transcript in the
 * meantime, hand it to the native delete instead of leaving the file behind.
 */
export async function deleteSessionRecord(
  sessionId: string,
  prompts: PromptStore,
  deps: SessionActionDeps = {},
): Promise<void> {
  // Pool-mode `resolveSummary` can synthesize an origin summary for a session
  // that has no transcript yet; existence must come from the real transcript
  // file or the listed projection, never from that synthetic summary.
  const hasTranscript = Boolean(
    transcripts.transcriptFile?.(sessionId) ||
      transcripts.listedSummary?.(sessionId) ||
      (!deps.resolveSummary && transcripts.getSession(sessionId)),
  );
  if (hasTranscript) {
    await deleteSessionAction(sessionId, prompts, deps);
    return;
  }
  await deleteSessionState(sessionId);
  try {
    prompts.deleteBinding(sessionId);
  } catch (error) {
    console.warn('[prompts] 删除会话记录后清理 binding 失败', error);
  }
}
