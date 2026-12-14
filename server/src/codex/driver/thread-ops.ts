import type { GoalState } from '@hermit/protocol';
import {
  acquireExecutionConnection,
  aliasExecutionConnection,
  codexOpsConnection,
  type CodexConnection,
} from '../connection.js';
import { asObject, asString } from '../../json-guards.js';
import { codexGoalState } from '../goal-state.js';

/**
 * Session operations that the runtime only exposes over its own RPC.
 *
 * Rename, delete, fork, plan preparation, extension reads and the model list
 * all borrow the one long-lived operations connection. None of them may spawn a
 * process of its own: a page visit or a menu action is not a reason to start an
 * app-server, and two concurrent actions share the same initialized peer.
 *
 * The transport is the same `CodexClient` a run uses; the connection owner is
 * the only place that spawns, initializes and closes it.
 */

const REQUEST_TIMEOUT_MS = 30_000;

export interface CodexOneShot {
  method: string;
  params: Record<string, unknown>;
  /** The project directory the thread belongs to; the process does not follow it. */
  cwd: string;
}

/**
 * 起连接、发一条请求。抽成可注入的函数，让会话操作的测试不 spawn
 * 真实进程，也保证真实路径和运行回合共用同一个传输层。
 *
 * 返回运行时的响应：分叉要从 `thread/fork` 的结果里取新 thread id，改名
 * 和删除忽略它。
 */
export type CodexOneShotRunner = (request: CodexOneShot) => Promise<unknown>;

/**
 * The handshake every session operation uses. `experimentalApi` is
 * load-bearing: `thread/prepareApprovedPlan` and the other session methods are
 * experimental, and without the capability the runtime answers "requires
 * experimentalApi capability" instead of doing the work.
 */
export const codexOperationInitialize = {
  clientInfo: { name: 'hermit', version: '0.1.0' },
  capabilities: { experimentalApi: true },
};

/**
 * Run `work` on the shared operations connection, making sure it is started.
 * `cwd` is kept in the signature for callers that still pass a project; the
 * connection's own cwd never decides a thread's project layer (the runtime
 * resolves that from each thread's cwd).
 */
export async function withCodexAppServer<T>(cwd: string, run: (client: CodexConnection) => Promise<T>): Promise<T> {
  void cwd;
  const connection = codexOpsConnection();
  await connection.ensure();
  return run(connection);
}

/**
 * The connection a thread-scoped operation must use. The runtime holds a
 * thread's writer lock in the process that loaded it, so renaming, deleting,
 * forking or resuming a thread while its session connection is warm has to
 * happen on that same process; a second process would be refused with
 * "already has an active writer". A cold thread gets a fresh execution
 * connection, which also warms the next turn.
 */
function connectionForThread(threadId: string, cwd: string): CodexConnection {
  const connection = acquireExecutionConnection(threadId, cwd);
  if (connection.hasActiveTurn(threadId)) {
    throw new Error('这个会话正在运行，等它结束后再操作');
  }
  return connection;
}

/**
 * `thread/fork` loads the new thread into the process that answered, and the
 * runtime keeps its writer lock there. Register the fork so its title and first
 * turn use that same connection instead of a second process that would be told
 * `already has an active writer`.
 */
function recordForkAlias(method: string, response: unknown, connection: CodexConnection): void {
  if (method !== 'thread/fork') return;
  const forkId = asString(asObject(asObject(response)?.thread)?.id);
  if (forkId) aliasExecutionConnection(forkId, connection);
}

/** The real one: one request on the connection that owns the thread. */
export const runCodexOneShot: CodexOneShotRunner = async ({ method, params, cwd }) => {
  const threadId = asString(params.threadId);
  const connection = threadId ? connectionForThread(threadId, cwd) : codexOpsConnection();
  await connection.ensure();
  const response = await connection.request(method, params, REQUEST_TIMEOUT_MS);
  recordForkAlias(method, response, connection);
  return response;
};

/**
 * Several requests that must share one connection, in order. A runtime method
 * that acts on a loaded thread (resume, then prepare) cannot be split across
 * processes: the second process answers `thread not found`.
 */
export type CodexSequenceRunner = (calls: CodexOneShot[]) => Promise<unknown[]>;

/** The real one: one connection for the whole sequence. */
export const runCodexSequence: CodexSequenceRunner = async (calls) => {
  if (calls.length === 0) return [];
  const first = calls[0];
  const threadId = asString(first?.params.threadId);
  const connection = threadId ? connectionForThread(threadId, first.cwd) : codexOpsConnection();
  await connection.ensure();
  const results: unknown[] = [];
  for (const call of calls) {
    const response = await connection.request(call.method, call.params, REQUEST_TIMEOUT_MS);
    recordForkAlias(call.method, response, connection);
    results.push(response);
  }
  return results;
};

/**
 * `thread/goal/get`. A plain read: it neither loads the thread into the
 * calling process nor takes its writer lock, so it answers for an idle session
 * and for one another process is driving (verified against codex 0.172.0).
 * The shared operations connection is enough; opening a conversation must not
 * spawn a per-session execution process just to draw the goal bar.
 */
export async function readCodexGoal(threadId: string): Promise<GoalState | null> {
  return withCodexAppServer('', async (connection) => {
    const response = await connection.request('thread/goal/get', { threadId }, REQUEST_TIMEOUT_MS);
    return codexGoalState(asObject(response)?.goal);
  });
}

/** `thread/name/set`; the thread id is Hermit's session id. */
export async function renameCodexThread(
  threadId: string,
  name: string,
  cwd: string,
  request: CodexOneShotRunner = runCodexOneShot,
): Promise<void> {
  await request({ method: 'thread/name/set', params: { threadId, name }, cwd });
}

/**
 * `thread/name/set` for a generated title.
 *
 * A title is produced in the background while the session may already be
 * running its next turn. The method only rewrites the runtime's name index, so
 * the idle guard that protects fork/delete/rename from concurrent session work
 * is not needed here; using it would drop the title whenever the user sends a
 * follow-up before generation finishes. The request still rides the connection
 * that owns the thread, because a second app-server would be refused by the
 * writer lock.
 */
export async function setCodexThreadName(
  threadId: string,
  name: string,
  cwd: string,
  connect: (threadId: string, cwd: string) => CodexConnection = acquireExecutionConnection,
): Promise<void> {
  const connection = connect(threadId, cwd);
  await connection.ensure();
  await connection.request('thread/name/set', { threadId, name }, REQUEST_TIMEOUT_MS);
}

/** `thread/delete`; removes the rollout and the runtime's index entry. */
export async function deleteCodexThread(
  threadId: string,
  cwd: string,
  request: CodexOneShotRunner = runCodexOneShot,
): Promise<void> {
  await request({ method: 'thread/delete', params: { threadId }, cwd });
}

interface CodexForkOptions {
  /** Cut before this turn, excluding it and everything after. */
  beforeTurnId?: string;
  /** Cut through this turn, inclusive. */
  lastTurnId?: string;
  /** The runtime's own thread name for the fork. */
  name?: string;
}

/**
 * `thread/fork`; returns the new thread id.
 *
 * The runtime writes the fork's rollout immediately and records the source in
 * `session_meta.forked_from_id`; the copied history is referenced through
 * `history_base`, not duplicated into the file. A name is written with a
 * second request because the fork otherwise inherits nothing the sidebar can
 * show as a marker.
 */
export async function forkCodexThread(
  threadId: string,
  options: CodexForkOptions,
  cwd: string,
  request: CodexOneShotRunner = runCodexOneShot,
): Promise<string> {
  const response = await request({
    method: 'thread/fork',
    params: {
      threadId,
      ...(options.beforeTurnId ? { beforeTurnId: options.beforeTurnId } : {}),
      ...(options.lastTurnId ? { lastTurnId: options.lastTurnId } : {}),
    },
    cwd,
  });
  const forkId = asString(asObject(asObject(response)?.thread)?.id);
  if (!forkId) throw new Error('codex 没有返回分叉后的会话 id');
  if (options.name) {
    // The fork already exists. A failed title write must not turn it into an
    // error the client would retry, which would create a second fork; the
    // sidebar then falls back to the prompt-derived title.
    try {
      await request({ method: 'thread/name/set', params: { threadId: forkId, name: options.name }, cwd });
    } catch {
      /* the fork is what the caller asked for; the marker is cosmetic */
    }
  }
  return forkId;
}

/**
 * `thread/prepareApprovedPlan`; turns an approved plan into the next turn's
 * prompt. The plan is already in this thread's context, so the runtime answers
 * with a short prompt instead of echoing it.
 *
 * The thread has to be resumed on the same connection first: the runtime
 * answers `thread not found` for a thread it has not loaded, even though the
 * rollout is on disk (verified against codex 0.172.0).
 */
export async function prepareCodexApprovedPlan(
  threadId: string,
  markdown: string,
  cwd: string,
  run: CodexSequenceRunner = runCodexSequence,
): Promise<string> {
  const results = await run([
    { method: 'thread/resume', params: { threadId }, cwd },
    { method: 'thread/prepareApprovedPlan', params: { threadId, markdown }, cwd },
  ]);
  const response = results[results.length - 1];
  const prompt = asString(asObject(response)?.prompt);
  if (!prompt) throw new Error('codex 没有返回已批准计划的提示词');
  return prompt;
}
