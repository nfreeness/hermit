import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { formatSessionReferenceMention } from '@hermit/protocol/session-reference';
import type { SessionReferenceContextResult } from '../../agent/session-reference.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-runner-reference-'));
process.env.HERMIT_STATE_DIR = stateDir;

const MENTION = formatSessionReferenceMention({ sessionId: 's1', label: 'S1' });
const SNAPSHOT = '## Referenced sessions\n\nsnapshot payload SECRET_SNAPSHOT';
const RESULT: SessionReferenceContextResult = {
  text: SNAPSHOT,
  summary: { mentions: 1, bytes: SNAPSHOT.length, truncated: false, unavailable: 0 },
};

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

interface LogRecord {
  level: string;
  event: string;
  bindings: Record<string, unknown>;
  data: Record<string, unknown>;
}
const runnerLogs: LogRecord[] = [];
function makeLogger(bindings: Record<string, unknown> = {}) {
  const push =
    (level: string) =>
    (event: string, data: Record<string, unknown> = {}) =>
      runnerLogs.push({ level, event, bindings: { ...bindings }, data: { ...data } });
  return {
    child: (extra: Record<string, unknown>) => makeLogger({ ...bindings, ...extra }),
    info: push('info'),
    warn: push('warn'),
    debug: push('debug'),
    error: push('error'),
  };
}
mock.module('../../logging/index.js', {
  namedExports: { createLogger: (bindings: Record<string, unknown> = {}) => makeLogger(bindings) },
});

interface Sink {
  onNotification?: (method: string, params: unknown) => void;
  onClosed: (event: { reason: string; intentional: boolean; detail: string }) => void;
}

class FakeConnection {
  readonly currentGeneration = 1;
  readonly pid = 4242;
  readonly ready = true;
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  sink: Sink | null = null;
  claimed = false;
  closed = false;
  endTurns = 0;
  unsubscribed = 0;
  failSteer: Error | null = null;
  private turns = 0;
  async ensure(): Promise<void> {}
  claimThread(_threadId: string, sink: Sink): boolean {
    if (this.claimed) return false;
    this.claimed = true;
    this.sink = sink;
    return true;
  }
  async request<T>(method: string, params?: unknown): Promise<T> {
    this.calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
    if (method === 'thread/resume' || method === 'thread/start') {
      return { thread: { id: 'thread-1' }, model: 'mock-model' } as T;
    }
    if (method === 'thread/goal/get') return { goal: null } as T;
    if (method === 'turn/start') {
      this.turns += 1;
      return { turn: { id: `turn-${this.turns}` } } as T;
    }
    if (method === 'turn/steer') {
      if (this.failSteer) throw this.failSteer;
      return { turnId: `turn-${this.turns}` } as T;
    }
    return {} as T;
  }
  hasActiveTurn(): boolean {
    return this.claimed;
  }
  endTurn(): void {
    this.claimed = false;
    this.endTurns += 1;
  }
  tasks(): [] {
    return [];
  }
  runningTaskCount(): number {
    return 0;
  }
  startTaskPolling(): void {}
  stopTaskPolling(): void {}
  refreshTasks(): Promise<unknown> {
    return Promise.resolve([]);
  }
  unsubscribe(): void {
    this.unsubscribed += 1;
  }
  notify(): void {}
  respond(): void {}
  respondError(): void {}
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
  completeTurn(turnId = 'turn-1'): void {
    this.sink?.onNotification?.('turn/started', { threadId: 'thread-1', turnId });
    this.sink?.onNotification?.('turn/completed', {
      threadId: 'thread-1',
      turn: { id: turnId, status: 'completed' },
    });
  }
}

let fake = new FakeConnection();
mock.module('../connection.js', {
  namedExports: {
    acquireExecutionConnection: () => fake,
    adoptExecutionConnection: () => {},
    dropExecutionConnection: () => {},
  },
});

const { startCodexRun } = await import('./runner.js');

const sleep = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await sleep();
  }
  throw new Error(`condition never became true: ${label}`);
}

interface Run {
  runId: string;
  events: Array<Record<string, unknown>>;
  stages: string[];
  handle: ReturnType<typeof startCodexRun>;
}

function launch(input: {
  runId?: string;
  text?: string;
  sessionId?: string | null;
  referenceContext?: (
    text: string,
    sessionId: string | null,
    options?: { signal?: AbortSignal },
  ) => Promise<SessionReferenceContextResult | null>;
  referenceContextTimeoutMs?: number;
}): Run {
  const runId = input.runId ?? `run-ref-${Math.random().toString(36).slice(2)}`;
  const events: Array<Record<string, unknown>> = [];
  const stages: string[] = [];
  const handle = startCodexRun({
    runId,
    sessionId: input.sessionId === undefined ? 'thread-1' : input.sessionId,
    backend: 'codex',
    cwd: stateDir,
    text: input.text ?? 'hello',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid',
    permissionMode: 'acceptEdits',
    images: [],
    ...(input.referenceContext ? { referenceContext: input.referenceContext } : {}),
    ...(input.referenceContextTimeoutMs !== undefined
      ? { referenceContextTimeoutMs: input.referenceContextTimeoutMs }
      : {}),
    emit: (message) => events.push(message as unknown as Record<string, unknown>),
    onSession: () => {},
    onStage: (stage) => stages.push(stage),
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  return { runId, events, stages, handle };
}

function refLogs(runId: string, event?: string): LogRecord[] {
  return runnerLogs.filter(
    (line) =>
      line.bindings.runId === runId &&
      (event === undefined
        ? line.event === 'reference_context_attached' || line.event === 'reference_context_failed'
        : line.event === event),
  );
}

function inputOf(call: { params: Record<string, unknown> }): Array<{ type: string; text?: string }> {
  return call.params.input as Array<{ type: string; text?: string }>;
}

test('a Codex prompt without references never calls the reader and sends only user text', async () => {
  fake = new FakeConnection();
  let calls = 0;
  const run = launch({
    text: 'plain prompt',
    referenceContext: async () => {
      calls += 1;
      return RESULT;
    },
  });
  await waitFor(() => fake.calls.some((call) => call.method === 'turn/start'));
  await waitFor(() => run.stages.includes('running'));
  assert.equal(calls, 0);
  const start = fake.calls.find((call) => call.method === 'turn/start')!;
  assert.deepEqual(inputOf(start), [{ type: 'text', text: 'plain prompt' }]);
  assert.equal(refLogs(run.runId).length, 0);
  fake.completeTurn();
});

test('a referenced Codex first prompt attaches a separate text part and logs attached with the started turn id', async () => {
  fake = new FakeConnection();
  const run = launch({ text: `看下 ${MENTION}`, referenceContext: async () => RESULT });
  await waitFor(() => fake.calls.some((call) => call.method === 'turn/start'));
  await waitFor(() => run.stages.includes('running'));
  const start = fake.calls.find((call) => call.method === 'turn/start')!;
  assert.deepEqual(inputOf(start), [
    { type: 'text', text: `看下 ${MENTION}` },
    { type: 'text', text: SNAPSHOT },
  ]);
  const attached = refLogs(run.runId, 'reference_context_attached');
  assert.equal(attached.length, 1);
  assert.equal(attached[0]!.level, 'info');
  assert.equal(attached[0]!.bindings.turnId, 'turn-1');
  assert.equal(attached[0]!.bindings.sessionId, 'thread-1');
  assert.equal(attached[0]!.bindings.backend, 'codex');
  assert.equal(attached[0]!.data.mentions, 1);
  assert.equal(attached[0]!.data.bytes, RESULT.summary.bytes);
  assert.equal(attached[0]!.data.truncated, false);
  assert.equal(attached[0]!.data.unavailable, 0);
  assert.equal(typeof attached[0]!.data.durationMs, 'number');
  const serialized = JSON.stringify(refLogs(run.runId));
  assert.ok(!serialized.includes('SECRET_SNAPSHOT'));
  assert.ok(!serialized.includes(`看下 ${MENTION}`));
  fake.completeTurn();
});

test('a Codex reference timeout still sends the original prompt and logs failed timeout', async () => {
  fake = new FakeConnection();
  let signal: AbortSignal | undefined;
  const run = launch({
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
  await waitFor(() => fake.calls.some((call) => call.method === 'turn/start'));
  await waitFor(() => run.stages.includes('running'));
  assert.equal(signal?.aborted, true);
  const start = fake.calls.find((call) => call.method === 'turn/start')!;
  assert.deepEqual(inputOf(start), [{ type: 'text', text: `看下 ${MENTION}` }]);
  const failed = refLogs(run.runId, 'reference_context_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.level, 'warn');
  assert.equal(failed[0]!.data.reason, 'timeout');
  assert.equal(typeof failed[0]!.data.durationMs, 'number');
  assert.equal(refLogs(run.runId, 'reference_context_attached').length, 0);
  const serialized = JSON.stringify(refLogs(run.runId));
  assert.ok(!serialized.includes('SECRET_ERROR_TEXT'));
  assert.ok(!serialized.includes('SECRET_SNAPSHOT'));
  fake.completeTurn();
});

test('aborting while a first-prompt reference is pending prevents turn/start and logs nothing', async () => {
  fake = new FakeConnection();
  let signal: AbortSignal | undefined;
  let started = false;
  const run = launch({
    text: `pending ${MENTION}`,
    referenceContext: async (_text, _session, options) => {
      started = true;
      signal = options?.signal;
      await new Promise(() => {});
      return RESULT;
    },
  });
  await waitFor(() => started, 'reference read start');
  run.handle.abort();
  await waitFor(() => run.events.some((event) => event.type === 'turn_end'));
  assert.equal(signal?.aborted, true);
  assert.equal(
    fake.calls.some((call) => call.method === 'turn/start'),
    false,
  );
  assert.equal(refLogs(run.runId).length, 0);
});

test('a Codex turn/steer attaches the snapshot and logs attached only after the request succeeds', async () => {
  fake = new FakeConnection();
  const run = launch({ text: 'initial', referenceContext: async () => RESULT });
  await waitFor(() => run.stages.includes('running'));
  const id = await run.handle.steer({ text: `steer ${MENTION}`, images: [], uuid: 'msg-steer' });
  assert.equal(id, 'turn-1');
  const steer = fake.calls.find((call) => call.method === 'turn/steer')!;
  assert.deepEqual(inputOf(steer), [
    { type: 'text', text: `steer ${MENTION}` },
    { type: 'text', text: SNAPSHOT },
  ]);
  const attached = refLogs(run.runId, 'reference_context_attached');
  assert.equal(attached.length, 1);
  assert.equal(attached[0]!.bindings.turnId, 'turn-1');
  assert.equal(attached[0]!.level, 'info');
  fake.completeTurn();
});

test('a refused Codex turn/steer never logs attached', async () => {
  fake = new FakeConnection();
  const run = launch({ text: 'initial', referenceContext: async () => RESULT });
  await waitFor(() => run.stages.includes('running'));
  fake.failSteer = new Error('refused');
  const id = await run.handle.steer({ text: `steer ${MENTION}`, images: [], uuid: 'msg-steer' });
  assert.equal(id, null);
  assert.equal(refLogs(run.runId, 'reference_context_attached').length, 0);
  assert.equal(refLogs(run.runId, 'reference_context_failed').length, 0);
  fake.completeTurn();
});

test('interrupt cancels a pending Codex steer reference and never sends turn/steer', async () => {
  fake = new FakeConnection();
  let signal: AbortSignal | undefined;
  let started = false;
  const run = launch({
    text: 'initial',
    referenceContext: async (_text, _session, options) => {
      started = true;
      signal = options?.signal;
      await new Promise(() => {});
      return RESULT;
    },
  });
  await waitFor(() => run.stages.includes('running'));
  const steered = run.handle.steer({ text: `pending ${MENTION}`, images: [], uuid: 'msg-pending' });
  assert.ok(steered && typeof (steered as Promise<unknown>).then === 'function');
  await waitFor(() => started, 'pending steer reference start');
  run.handle.interrupt();
  assert.equal(await steered, null);
  assert.equal(signal?.aborted, true);
  assert.equal(
    fake.calls.some(
      (call) =>
        call.method === 'turn/steer' &&
        (call.params as { clientUserMessageId?: string }).clientUserMessageId === 'msg-pending',
    ),
    false,
  );
  assert.equal(refLogs(run.runId).length, 0);
  fake.completeTurn();
});

test('a Codex steer reference timeout sends the original user text and logs failed timeout', async () => {
  let resolveSteer!: (result: SessionReferenceContextResult) => void;
  fake = new FakeConnection();
  const run = launch({
    text: 'initial',
    referenceContextTimeoutMs: 20,
    referenceContext: () =>
      new Promise((resolve) => {
        resolveSteer = resolve;
      }),
  });
  await waitFor(() => run.stages.includes('running'));
  const id = await run.handle.steer({ text: `slow ${MENTION}`, images: [], uuid: 'msg-slow' });
  assert.equal(id, 'turn-1');
  const steer = fake.calls.find((call) => call.method === 'turn/steer')!;
  assert.deepEqual(inputOf(steer), [{ type: 'text', text: `slow ${MENTION}` }]);
  const failed = refLogs(run.runId, 'reference_context_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.data.reason, 'timeout');
  resolveSteer(RESULT);
  fake.completeTurn();
});
