import { query } from '@anthropic-ai/claude-agent-sdk';
import type { ServerMsg } from '@hermit/protocol';
import { createClaudeSpawner } from '../process/claude-spawn.js';
import { toSdkSystemPrompt } from './claude-runner.js';
import type { ResolvedPrompt } from './harness.js';

interface SideRequest {
  requestId: string;
  sessionId: string;
  cwd: string;
  text: string;
  /** The prompt fixed to the session, when Hermit has one. */
  prompt?: ResolvedPrompt;
}

/**
 * A side question is one no-tool turn. If it never settles, the session stays
 * owned by it and every later send or queued message is refused, so the wait
 * needs a ceiling. The watchdog aborts the SDK query and the `finally` below
 * releases the session; Hub can then flush the waiting queue.
 */
const SIDE_QUESTION_TIMEOUT_MS = 5 * 60_000;

/**
 * `/btw` side questions: an ephemeral resume of the session that never writes
 * a transcript (`persistSession: false`), cannot use tools and stops after one
 * turn. It is intentionally independent of RunManager.
 */
export class SideQuestionManager {
  private active = new Map<string, { sessionId: string; controller: AbortController }>();

  constructor(private readonly timeoutMs = SIDE_QUESTION_TIMEOUT_MS) {}

  isRunning(sessionId: string): boolean {
    for (const entry of this.active.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  async ask(request: SideRequest, emit: (message: ServerMsg) => void, isMainRunning: () => boolean): Promise<void> {
    if (this.isRunning(request.sessionId)) {
      emit({
        type: 'side_done',
        requestId: request.requestId,
        sessionId: request.sessionId,
        error: '当前会话已有一个侧边提问在进行',
        code: 'side_question_busy',
      });
      return;
    }
    if (isMainRunning()) {
      emit({
        type: 'side_done',
        requestId: request.requestId,
        sessionId: request.sessionId,
        error: '当前会话正在运行，结束或停止后再提问',
        code: 'session_busy',
      });
      return;
    }

    const controller = new AbortController();
    this.active.set(request.requestId, {
      sessionId: request.sessionId,
      controller,
    });
    emit({
      type: 'side_started',
      requestId: request.requestId,
      sessionId: request.sessionId,
    });

    let text = '';
    let settled = false;
    let timedOut = false;
    const watchdog = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }, this.timeoutMs);
    watchdog.unref?.();
    try {
      const systemPrompt = request.prompt ? toSdkSystemPrompt(request.prompt) : undefined;
      const stream = query({
        prompt: request.text,
        options: {
          cwd: request.cwd,
          resume: request.sessionId,
          ...(systemPrompt === undefined ? {} : { systemPrompt }),
          persistSession: false,
          tools: [],
          maxTurns: 1,
          includePartialMessages: true,
          abortController: controller,
          spawnClaudeCodeProcess: createClaudeSpawner({
            runId: 'side-question',
            sessionId: request.sessionId,
          }),
        },
      });
      for await (const raw of stream) {
        const message = raw as Record<string, any>;
        if (message.type === 'stream_event') {
          const event = message.event as Record<string, any> | undefined;
          if (
            event?.type === 'content_block_delta' &&
            event.delta?.type === 'text_delta' &&
            typeof event.delta.text === 'string'
          ) {
            text += event.delta.text;
            emit({
              type: 'side_delta',
              requestId: request.requestId,
              text: event.delta.text,
            });
          }
          continue;
        }
        if (message.type === 'assistant') {
          const content = (message.message as Record<string, any> | undefined)?.content;
          if (!text && Array.isArray(content)) {
            const joined = content
              .filter((block: Record<string, any>) => block?.type === 'text' && typeof block.text === 'string')
              .map((block: Record<string, any>) => block.text)
              .join('');
            if (joined) {
              text = joined;
              emit({
                type: 'side_delta',
                requestId: request.requestId,
                text: joined,
              });
            }
          }
          continue;
        }
        if (message.type === 'result') {
          if (settled) continue;
          settled = true;
          clearTimeout(watchdog);
          const fromCli = message.result ?? message.error;
          const error =
            message.subtype && message.subtype !== 'success'
              ? String(fromCli ?? `执行失败 (${message.subtype})`)
              : undefined;
          emit({
            type: 'side_done',
            requestId: request.requestId,
            sessionId: request.sessionId,
            ...(text ? { text } : {}),
            ...(error
              ? {
                  error,
                  ...(fromCli ? {} : { code: 'execution_failed' as const, detail: String(message.subtype) }),
                }
              : {}),
          });
        }
      }
      if (!settled) {
        settled = true;
        emit({
          type: 'side_done',
          requestId: request.requestId,
          sessionId: request.sessionId,
          ...(text ? { text } : {}),
          ...(timedOut ? { error: '侧边提问超时', code: 'side_question_timeout' as const, aborted: true } : {}),
        });
      }
    } catch (error) {
      if (!settled) {
        settled = true;
        emit({
          type: 'side_done',
          requestId: request.requestId,
          sessionId: request.sessionId,
          ...(text ? { text } : {}),
          ...(timedOut
            ? { error: '侧边提问超时', code: 'side_question_timeout' as const, aborted: true }
            : {
                error: error instanceof Error ? error.message : '侧边提问失败',
                code: 'side_question_failed' as const,
                ...(error instanceof Error ? { detail: error.message } : {}),
                ...(controller.signal.aborted ? { aborted: true } : {}),
              }),
        });
      }
    } finally {
      clearTimeout(watchdog);
      this.active.delete(request.requestId);
    }
  }

  close(): void {
    for (const entry of this.active.values()) {
      try {
        entry.controller.abort();
      } catch {
        /* ignore */
      }
    }
    this.active.clear();
  }
}
