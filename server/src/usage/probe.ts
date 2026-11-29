import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { query, type Options, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { PlanUsageErrorCode } from '@hermit/protocol';
import { STATE_DIR } from '../config.js';
import { createClaudeSpawner } from '../process/claude-spawn.js';
import { normalizePlanUsage, type PlanUsageData } from './normalize.js';
import { errorMessage } from '../coded-error.js';

/**
 * A control-only query: it starts the CLI, asks for the structured /usage
 * snapshot, and closes without sending a user message. `persistSession:false`
 * is what keeps the probe out of `~/.claude/projects`; it is not optional.
 */
const PROBE_DIR = path.join(STATE_DIR, 'usage-probe');
const DEFAULT_TIMEOUT_MS = 8_000;

export class PlanUsageProbeError extends Error {
  constructor(readonly code: PlanUsageErrorCode) {
    super(code);
    this.name = 'PlanUsageProbeError';
  }
}

type QueryFactory = (params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }) => Query;

export interface ProbeOptions {
  /** Test seam; production uses the SDK's `query`. */
  queryFn?: QueryFactory;
  /** Test seam for the 5-hour row's active flag. */
  now?: () => number;
  timeoutMs?: number;
}

function neverPrompt(): AsyncIterable<SDKUserMessage> {
  return (async function* (): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>(() => {});
  })();
}

function classify(error: unknown): PlanUsageErrorCode {
  const message = errorMessage(error);
  if (/not support|unsupported|unknown method|method not found/i.test(message)) {
    return 'unsupported';
  }
  if (/auth|401|403|login|credential|scope/i.test(message)) return 'auth';
  if (/json|parse|malformed|unexpected/i.test(message)) return 'malformed';
  return 'unavailable';
}

export async function probePlanUsage(options: ProbeOptions = {}): Promise<PlanUsageData> {
  mkdirSync(PROBE_DIR, { recursive: true, mode: 0o700 });
  const controller = new AbortController();
  const queryFn: QueryFactory = options.queryFn ?? ((params) => query(params));
  let stream: Query | null = null;
  let timer: NodeJS.Timeout | null = null;
  let completed = false;

  try {
    stream = queryFn({
      prompt: neverPrompt(),
      options: {
        cwd: PROBE_DIR,
        persistSession: false,
        // Keep the user's auth/settings, but do not let project settings,
        // CLAUDE.md, hooks or MCP servers turn a read-only quota probe into a
        // second execution path.
        settingSources: ['user'],
        settings: { disableAllHooks: true },
        strictMcpConfig: true,
        mcpServers: {},
        abortController: controller,
        spawnClaudeCodeProcess: createClaudeSpawner({
          runId: 'usage-probe',
          sessionId: '',
        }),
        ...(process.env.CLAUDE_BIN ? { pathToClaudeCodeExecutable: process.env.CLAUDE_BIN } : {}),
      },
    });

    // Control replies are handled by the SDK; drain the message stream so a
    // short probe cannot leave the transport's buffer full.
    const active = stream;
    void (async () => {
      try {
        for await (const _message of active) {
          /* drain */
        }
      } catch {
        /* close/abort is expected */
      }
    })();

    const work = (async () => {
      const init = await active.initializationResult();
      if (typeof active.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') {
        throw new PlanUsageProbeError('unsupported');
      }
      const usage = await active.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
        skipBehaviors: true,
      });
      return normalizePlanUsage(init.account, usage, options.now?.() ?? Date.now());
    })();

    const timeout = new Promise<never>((_, reject) => {
      // Keep this timer referenced. If the CLI never initializes and nothing
      // else holds the event loop, an unref'd timer lets the process exit
      // without ever settling this promise; the race would hang instead of
      // reporting `timeout`. Success and failure both clear it in `finally`.
      timer = setTimeout(() => {
        controller.abort();
        reject(new PlanUsageProbeError('timeout'));
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    });

    const data = await Promise.race([work, timeout]);
    completed = true;
    return data;
  } catch (error) {
    if (error instanceof PlanUsageProbeError) throw error;
    if (controller.signal.aborted) throw new PlanUsageProbeError('timeout');
    throw new PlanUsageProbeError(classify(error));
  } finally {
    if (timer) clearTimeout(timer);
    // Success closes gracefully; only a failure/timeout aborts the process.
    if (!completed) controller.abort();
    try {
      stream?.close();
    } catch {
      /* the transport may already be gone */
    }
  }
}
