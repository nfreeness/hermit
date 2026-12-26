import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import type { ServerMsg } from '@hermit/protocol';
import { formatSessionReferenceMention } from '@hermit/protocol/session-reference';
import type { SessionReferenceContextResult } from './session-reference.js';

const MENTION = formatSessionReferenceMention({ sessionId: 's1', label: 'S1' });
const SNAPSHOT = '## Referenced sessions\n\nsnapshot payload SECRET_SNAPSHOT';
const RESULT: SessionReferenceContextResult = {
  text: SNAPSHOT,
  summary: { mentions: 1, bytes: SNAPSHOT.length, truncated: false, unavailable: 0 },
};

type Frame = Record<string, any>;
interface LogLine {
  level: string;
  bindings: Record<string, any>;
  msg: string;
  data?: Record<string, any>;
}
const logs: LogLine[] = [];
function fakeLogger(bindings: Record<string, any> = {}, scope?: string): Record<string, any> {
  const base = { ...bindings, ...(scope ? { module: scope } : {}) };
  const push = (level: string) => (msg: string, data?: Record<string, any>) => {
    logs.push({ level, bindings: base, msg, data });
  };
  return {
    child(extra: Record<string, any> = {}, nextScope?: string) {
      return fakeLogger({ ...base, ...extra }, nextScope ?? scope);
    },
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug'),
    logLevel: push('info'),
    logAlways: push('info'),
    log(level: string, msg: string, data?: Record<string, any>) {
      logs.push({ level, bindings: base, msg, data });
    },
  };
}
mock.module('../logging/index.js', {
  namedExports: {
    createLogger: (bindings: Record<string, any>, scope?: string) => fakeLogger(bindings, scope),
  },
});

interface Scenario {
  text: string;
  runId: string;
  turnUuid: string;
  sessionId: string | null;
  referenceContext?: (
    text: string,
    sessionId: string | null,
    options?: { signal?: AbortSignal },
  ) => Promise<SessionReferenceContextResult | null>;
  referenceContextTimeoutMs?: number;
  startupTimeoutMs?: number;
  mcpHang?: boolean;
  handle: ReturnType<typeof startClaudeRun>;
  queryOptions: Record<string, any> | null;
  messages: any[];
  emitted: Array<Record<string, any>>;
  interruptCalls: number;
  frames: Frame[];
  wake: (() => void) | null;
  closed: boolean;
  promptWaiters: Array<() => void>;
}

let launching: Scenario | null = null;

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: (args: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
      const sc = launching;
      if (!sc) throw new Error('no scenario');
      sc.queryOptions = args.options;
      const iterator = args.prompt[Symbol.asyncIterator]();
      void (async () => {
        for (;;) {
          const next = await iterator.next();
          if (next.done) break;
          sc.messages.push(next.value);
          for (const waiter of sc.promptWaiters.splice(0)) waiter();
        }
      })();
      const stream = {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            if (sc.frames.length > 0) {
              yield sc.frames.shift();
              continue;
            }
            if (sc.closed) return;
            await new Promise<void>((resolve) => {
              sc.wake = resolve;
            });
          }
        },
        close() {
          sc.closed = true;
          const wake = sc.wake;
          sc.wake = null;
          wake?.();
        },
        interrupt: async () => {
          sc.interruptCalls += 1;
        },
        stopTask: async () => true,
        setPermissionMode: async () => {},
        setModel: async () => {},
        applyFlagSettings: async () => {},
        getContextUsage: async () => ({}),
        mcpServerStatus: () => (sc.mcpHang ? new Promise(() => {}) : Promise.resolve([])),
        initializationResult: async () => ({ models: [], commands: [], agents: [] }),
        reinitialize: async () => null,
      };
      return stream;
    },
  },
});

const { startClaudeRun } = await import('./claude-runner.js');

function sleep(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep();
  }
}

function withinTimeout<T>(value: T | Promise<T>, label: string, timeoutMs = 2000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), timeoutMs);
    Promise.resolve(value).then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function waitForPrompt(sc: Scenario, count: number): Promise<void> {
  if (sc.messages.length >= count) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for prompt ${count}`)), 2000);
    sc.promptWaiters.push(() => {
      if (sc.messages.length >= count) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

function launch(input: Partial<Scenario> & { text?: string }): Scenario {
  const runId = input.runId ?? `run-ref-${Math.random().toString(36).slice(2)}`;
  const sc: Scenario = {
    text: input.text ?? 'hello',
    runId,
    turnUuid: input.turnUuid ?? 'turn-uuid',
    sessionId: input.sessionId ?? 'session-self',
    referenceContext: input.referenceContext,
    referenceContextTimeoutMs: input.referenceContextTimeoutMs,
    startupTimeoutMs: input.startupTimeoutMs,
    mcpHang: input.mcpHang,
    handle: undefined as never,
    queryOptions: null,
    messages: [],
    emitted: [],
    interruptCalls: 0,
    frames: [],
    wake: null,
    closed: false,
    promptWaiters: [],
  };
  launching = sc;
  try {
    sc.handle = startClaudeRun({
      runId,
      sessionId: sc.sessionId,
      backend: 'claude-code',
      cwd: process.cwd(),
      text: sc.text,
      prompt: { kind: 'none' },
      turnUuid: sc.turnUuid,
      permissionMode: 'default',
      images: [],
      ...(sc.referenceContext ? { referenceContext: sc.referenceContext } : {}),
      ...(sc.referenceContextTimeoutMs !== undefined
        ? { referenceContextTimeoutMs: sc.referenceContextTimeoutMs }
        : {}),
      ...(sc.startupTimeoutMs !== undefined ? { startupTimeoutMs: sc.startupTimeoutMs } : {}),
      emit: (message: ServerMsg) => sc.emitted.push(message as unknown as Record<string, any>),
      onSession: () => {},
      onCapabilities: () => {},
      onContext: () => {},
      onGoal: () => {},
    });
  } finally {
    launching = null;
  }
  return sc;
}

function referenceLogs(sc: Scenario, msg?: string): LogLine[] {
  return logs.filter(
    (line) =>
      line.bindings.runId === sc.runId &&
      (msg === undefined
        ? line.msg === 'reference_context_attached' || line.msg === 'reference_context_failed'
        : line.msg === msg),
  );
}

function contentOf(message: any): Array<{ type: string; text?: string }> {
  return message.message.content;
}

function pushFrame(sc: Scenario, frame: Frame): void {
  sc.frames.push(frame);
  const wake = sc.wake;
  sc.wake = null;
  wake?.();
}

test('a message without references never calls the reader and registers no hooks', async () => {
  let calls = 0;
  const sc = launch({
    text: 'plain prompt',
    referenceContext: async () => {
      calls += 1;
      return RESULT;
    },
  });
  await waitForPrompt(sc, 1);
  assert.equal(calls, 0);
  assert.equal(sc.queryOptions && 'hooks' in sc.queryOptions, false);
  assert.deepEqual(contentOf(sc.messages[0]), [{ type: 'text', text: 'plain prompt' }]);
  assert.equal(referenceLogs(sc).length, 0);
  sc.handle.abort();
});

test('a referenced first prompt attaches the snapshot as a separate text block and logs attached', async () => {
  const sc = launch({
    text: `看下 ${MENTION}`,
    referenceContext: async () => RESULT,
  });
  await waitForPrompt(sc, 1);
  assert.equal(sc.queryOptions && 'hooks' in sc.queryOptions, false);
  assert.deepEqual(contentOf(sc.messages[0]), [
    { type: 'text', text: `看下 ${MENTION}` },
    { type: 'text', text: SNAPSHOT },
  ]);
  const attached = referenceLogs(sc, 'reference_context_attached');
  assert.equal(attached.length, 1);
  assert.equal(attached[0]!.level, 'info');
  assert.equal(attached[0]!.bindings.turnId, 'turn-uuid');
  assert.equal(attached[0]!.bindings.sessionId, 'session-self');
  assert.equal(attached[0]!.bindings.backend, 'claude-code');
  assert.deepEqual(attached[0]!.data, {
    mentions: 1,
    bytes: RESULT.summary.bytes,
    truncated: false,
    unavailable: 0,
    durationMs: attached[0]!.data?.durationMs,
  });
  assert.equal(typeof attached[0]!.data?.durationMs, 'number');
  assert.equal(referenceLogs(sc, 'reference_context_failed').length, 0);
  const serialized = JSON.stringify(referenceLogs(sc));
  assert.ok(!serialized.includes('SECRET_SNAPSHOT'));
  assert.ok(!serialized.includes(`看下 ${MENTION}`));
  sc.handle.abort();
});

test('a slow reference times out by sending the original text and logging a warning without the error text', async () => {
  let signal: AbortSignal | undefined;
  const sc = launch({
    text: `看下 ${MENTION}`,
    referenceContextTimeoutMs: 20,
    referenceContext: async (_text, _session, options) => {
      signal = options?.signal;
      await new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('SECRET_ERROR_TEXT')));
      });
      return RESULT;
    },
  });
  await waitForPrompt(sc, 1);
  assert.equal(signal?.aborted, true);
  assert.deepEqual(contentOf(sc.messages[0]), [{ type: 'text', text: `看下 ${MENTION}` }]);
  const failed = referenceLogs(sc, 'reference_context_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.level, 'warn');
  assert.equal(failed[0]!.bindings.turnId, 'turn-uuid');
  assert.equal(failed[0]!.data?.reason, 'timeout');
  assert.equal(typeof failed[0]!.data?.durationMs, 'number');
  assert.equal(referenceLogs(sc, 'reference_context_attached').length, 0);
  const serialized = JSON.stringify(referenceLogs(sc));
  assert.ok(!serialized.includes('SECRET_ERROR_TEXT'));
  assert.ok(!serialized.includes('SECRET_SNAPSHOT'));
  sc.handle.abort();
});

test('an immediate reader failure still sends the prompt and logs failed error', async () => {
  const sc = launch({
    text: `看下 ${MENTION}`,
    referenceContext: async () => {
      throw new Error('SECRET_BOOM');
    },
  });
  await waitForPrompt(sc, 1);
  assert.deepEqual(contentOf(sc.messages[0]), [{ type: 'text', text: `看下 ${MENTION}` }]);
  const failed = referenceLogs(sc, 'reference_context_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.level, 'warn');
  assert.equal(failed[0]!.bindings.turnId, 'turn-uuid');
  assert.equal(failed[0]!.data?.reason, 'error');
  assert.ok(!JSON.stringify(referenceLogs(sc)).includes('SECRET_BOOM'));
  sc.handle.abort();
});

test('a failed steer logs reference_context_failed under the new steer turn id', async () => {
  const sc = launch({
    text: 'initial',
    referenceContext: async () => {
      throw new Error('SECRET_STEER_BOOM');
    },
  });
  await waitForPrompt(sc, 1);
  const steer = sc.handle.steer({ text: `broken ${MENTION}`, images: [], uuid: 'steer-failed' });
  assert.equal(await steer, 'steer-failed');
  await waitForPrompt(sc, 2);
  assert.deepEqual(contentOf(sc.messages[1]), [{ type: 'text', text: `broken ${MENTION}` }]);
  const failed = referenceLogs(sc, 'reference_context_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.level, 'warn');
  assert.equal(failed[0]!.bindings.turnId, 'steer-failed');
  assert.equal(failed[0]!.data?.reason, 'error');
  assert.ok(!JSON.stringify(referenceLogs(sc)).includes('SECRET_STEER_BOOM'));
  assert.equal(referenceLogs(sc, 'reference_context_attached').length, 0);
  sc.handle.abort();
});

test('a timed-out steer logs reference_context_failed under the new steer turn id', async () => {
  const sc = launch({
    text: 'initial',
    referenceContextTimeoutMs: 20,
    referenceContext: async (_text, _session, options) => {
      await new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('SECRET_STEER_TIMEOUT')));
      });
      return RESULT;
    },
  });
  await waitForPrompt(sc, 1);
  const steer = sc.handle.steer({ text: `slow ${MENTION}`, images: [], uuid: 'steer-timeout' });
  assert.equal(await steer, 'steer-timeout');
  await waitForPrompt(sc, 2);
  assert.deepEqual(contentOf(sc.messages[1]), [{ type: 'text', text: `slow ${MENTION}` }]);
  const failed = referenceLogs(sc, 'reference_context_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.level, 'warn');
  assert.equal(failed[0]!.bindings.turnId, 'steer-timeout');
  assert.equal(failed[0]!.data?.reason, 'timeout');
  assert.equal(referenceLogs(sc, 'reference_context_attached').length, 0);
  sc.handle.abort();
});

test('steer assembly is serialized in arrival order and logs the new steer turn id', async () => {
  let releaseFirst!: (result: SessionReferenceContextResult) => void;
  let started = 0;
  const sc = launch({
    text: 'initial',
    referenceContext: () => {
      started += 1;
      return new Promise((resolve) => {
        releaseFirst = resolve;
      });
    },
  });
  await waitForPrompt(sc, 1);
  const first = sc.handle.steer({ text: `slow ${MENTION}`, images: [], uuid: 'steer-1' });
  assert.ok(first && typeof (first as Promise<unknown>).then === 'function');
  await waitFor(() => started === 1, 'slow reference start');
  const second = sc.handle.steer({ text: 'second sync', images: [], uuid: 'steer-2' });
  assert.ok(second && typeof (second as Promise<unknown>).then === 'function');
  assert.equal(sc.messages.length, 1, 'second steer waits behind the in-flight assembly');
  releaseFirst(RESULT);
  assert.deepEqual(await Promise.all([first, second]), ['steer-1', 'steer-2']);
  await waitForPrompt(sc, 3);
  assert.deepEqual(sc.messages.map(contentOf), [
    [{ type: 'text', text: 'initial' }],
    [
      { type: 'text', text: `slow ${MENTION}` },
      { type: 'text', text: SNAPSHOT },
    ],
    [{ type: 'text', text: 'second sync' }],
  ]);
  const attached = referenceLogs(sc, 'reference_context_attached');
  assert.equal(attached.length, 1);
  assert.equal(attached[0]!.bindings.turnId, 'steer-1');
  assert.equal(referenceLogs(sc, 'reference_context_failed').length, 0);

  const third = sc.handle.steer({ text: 'third sync', images: [], uuid: 'steer-3' });
  assert.equal(third, 'steer-3');
  await waitForPrompt(sc, 4);
  sc.handle.abort();
});

test('interrupt cancels a pending steer immediately and the same run accepts later sync and referenced steers', async () => {
  let firstSignal: AbortSignal | undefined;
  let starts = 0;
  const sc = launch({
    text: 'initial',
    referenceContext: async (_text, _session, options) => {
      starts += 1;
      if (starts === 1) {
        firstSignal = options?.signal;
        await new Promise(() => {});
      }
      return RESULT;
    },
  });
  await waitForPrompt(sc, 1);
  const pending = sc.handle.steer({ text: `pending ${MENTION}`, images: [], uuid: 'steer-pending' });
  assert.ok(pending && typeof (pending as Promise<unknown>).then === 'function');
  await waitFor(() => starts === 1, 'pending reference start');
  sc.handle.interrupt();
  assert.equal(await pending, null);
  assert.equal(firstSignal?.aborted, true);
  assert.equal(sc.interruptCalls, 1);
  assert.equal(sc.messages.length, 1);
  assert.equal(referenceLogs(sc).length, 0);

  const sync = sc.handle.steer({ text: 'after interrupt sync', images: [], uuid: 'steer-sync' });
  assert.equal(sync, 'steer-sync');
  const asyncSteer = sc.handle.steer({ text: `after interrupt ${MENTION}`, images: [], uuid: 'steer-async' });
  assert.ok(asyncSteer && typeof (asyncSteer as Promise<unknown>).then === 'function');
  assert.equal(await asyncSteer, 'steer-async');
  await waitForPrompt(sc, 3);
  assert.deepEqual(sc.messages.slice(1).map(contentOf), [
    [{ type: 'text', text: 'after interrupt sync' }],
    [
      { type: 'text', text: `after interrupt ${MENTION}` },
      { type: 'text', text: SNAPSHOT },
    ],
  ]);
  const attached = referenceLogs(sc, 'reference_context_attached');
  assert.equal(attached.length, 1);
  assert.equal(attached[0]!.bindings.turnId, 'steer-async');
  assert.equal(referenceLogs(sc, 'reference_context_failed').length, 0);
  sc.handle.abort();
});

test('a referenced steer still reading when the cut turn result arrives returns null and never reaches the closed run', async () => {
  let signal: AbortSignal | undefined;
  let reads = 0;
  const sc = launch({
    text: 'initial',
    referenceContext: async (_text, _session, options) => {
      reads += 1;
      signal = options?.signal;
      await new Promise(() => {});
      return RESULT;
    },
  });
  await waitForPrompt(sc, 1);
  sc.handle.interrupt();
  const steer = sc.handle.steer({ text: `late ${MENTION}`, images: [], uuid: 'steer-late' });
  assert.ok(steer && typeof (steer as Promise<unknown>).then === 'function');
  await waitFor(() => reads === 1, 'late steer reference start');
  // The cut turn's result settles while the referenced steer is still reading:
  // no slot is open yet, so the run ends and cancels the in-flight assembly.
  pushFrame(sc, {
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    num_turns: 1,
    result: '[ede_diagnostic] request interrupted',
    user_message_uuid: 'turn-uuid',
  });
  assert.equal(await withinTimeout(steer as Promise<string | null>, 'late steer to resolve'), null);
  await waitFor(() => sc.emitted.some((message) => message.type === 'turn_end'), 'turn_end');
  assert.equal(signal?.aborted, true);
  assert.equal(sc.messages.length, 1, 'the steer is not written into the ended run');
  assert.equal(referenceLogs(sc).length, 0);
});

test('abort while the first reference is pending resolves the queue head to null with no prompt or logs', async () => {
  let signal: AbortSignal | undefined;
  let started = false;
  const sc = launch({
    text: `pending first ${MENTION}`,
    referenceContext: async (_text, _session, options) => {
      started = true;
      signal = options?.signal;
      await new Promise(() => {});
      return RESULT;
    },
  });
  await waitFor(() => started, 'first reference start');
  sc.handle.abort();
  await waitFor(() => sc.emitted.some((message) => message.type === 'turn_end'), 'turn_end');
  assert.equal(signal?.aborted, true);
  assert.equal(sc.messages.length, 0);
  assert.equal(referenceLogs(sc).length, 0);
});

test('forceClose cancels a pending steer and prevents it from reaching the queue', async () => {
  let signal: AbortSignal | undefined;
  let starts = 0;
  const sc = launch({
    text: 'initial',
    referenceContext: async (_text, _session, options) => {
      starts += 1;
      signal = options?.signal;
      await new Promise(() => {});
      return RESULT;
    },
  });
  await waitForPrompt(sc, 1);
  const pending = sc.handle.steer({ text: `pending ${MENTION}`, images: [], uuid: 'steer-pending' });
  await waitFor(() => starts === 1, 'steer reference start');
  sc.handle.forceClose?.();
  assert.equal(await pending, null);
  assert.equal(signal?.aborted, true);
  assert.equal(sc.messages.length, 1);
  assert.equal(referenceLogs(sc).length, 0);
});

test('startup timeout cancels an uncompiled reference and never releases the prompt', async () => {
  let signal: AbortSignal | undefined;
  const sc = launch({
    text: `pending ${MENTION}`,
    startupTimeoutMs: 30,
    mcpHang: true,
    referenceContext: async (_text, _session, options) => {
      signal = options?.signal;
      await new Promise(() => {});
      return RESULT;
    },
  });
  await waitFor(() => sc.emitted.some((message) => message.type === 'turn_end'), 'startup timeout');
  assert.equal(signal?.aborted, true);
  assert.equal(sc.messages.length, 0);
  assert.equal(referenceLogs(sc).length, 0);
});
