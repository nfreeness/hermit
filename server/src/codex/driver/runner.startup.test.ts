import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import type { RunStage } from '@hermit/protocol';
import { CodedError } from '../../coded-error.js';
import { CodexRequestTimeoutError, CodexRpcError, METHOD_NOT_FOUND } from './client.js';

/**
 * Startup RPC failures map to stable codes only on the startup awaits
 * (`ensure`, `thread/start|resume`); ordinary turn requests keep their
 * existing timeout classification. Goal read-back stays inline and optional.
 */

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-runner-startup-'));
process.env.HERMIT_STATE_DIR = stateDir;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

interface LogRecord {
  event: string;
  bindings: Record<string, unknown>;
  data: Record<string, unknown>;
}

const runnerLogs: LogRecord[] = [];

function makeLogger(bindings: Record<string, unknown> = {}) {
  return {
    child: (extra: Record<string, unknown>) => makeLogger({ ...bindings, ...extra }),
    info: (event: string, data: Record<string, unknown> = {}) =>
      runnerLogs.push({ event, bindings: { ...bindings }, data: { ...data } }),
    warn: (event: string, data: Record<string, unknown> = {}) =>
      runnerLogs.push({ event, bindings: { ...bindings }, data: { ...data } }),
    debug: (event: string, data: Record<string, unknown> = {}) =>
      runnerLogs.push({ event, bindings: { ...bindings }, data: { ...data } }),
    error: (event: string, data: Record<string, unknown> = {}) =>
      runnerLogs.push({ event, bindings: { ...bindings }, data: { ...data } }),
  };
}

mock.module('../../logging/index.js', {
  namedExports: {
    createLogger: (bindings: Record<string, unknown> = {}) => makeLogger(bindings),
  },
});

interface Sink {
  onNotification?: (method: string, params: unknown) => void;
  onClosed: (event: { reason: string; intentional: boolean; detail: string }) => void;
}

class FakeConnection {
  readonly currentGeneration = 1;
  readonly pid = 4242;
  readonly ready = true;
  readonly calls: { method: string; params: unknown }[] = [];
  sink: Sink | null = null;
  claimed = false;
  closed = false;
  endTurns = 0;
  unsubscribed = 0;
  ensureError: Error | null = null;
  requestError: ((method: string, params: unknown) => Error | null) | null = null;
  private turns = 0;

  async ensure(): Promise<void> {
    if (this.ensureError) throw this.ensureError;
  }
  claimThread(_threadId: string, sink: Sink): boolean {
    if (this.claimed) return false;
    this.claimed = true;
    this.sink = sink;
    return true;
  }
  async request<T>(method: string, params?: unknown): Promise<T> {
    this.calls.push({ method, params });
    const error = this.requestError?.(method, params);
    if (error) throw error;
    if (method === 'thread/resume' || method === 'thread/start') {
      return { thread: { id: 'thread-1' }, model: 'mock-model' } as T;
    }
    if (method === 'thread/goal/get') {
      return { goal: null } as T;
    }
    if (method === 'turn/start') {
      this.turns += 1;
      return { turn: { id: `turn-${this.turns}` } } as T;
    }
    if (method === 'turn/steer') {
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error('condition never became true');
}

function launch(
  text: string,
  options: { runId?: string; sessionId?: string } = {},
): { runId: string; events: Array<Record<string, unknown>>; stages: RunStage[] } {
  const runId = options.runId ?? 'run-startup';
  const stages: RunStage[] = [];
  const events: Array<Record<string, unknown>> = [];
  startCodexRun({
    runId,
    sessionId: options.sessionId ?? null,
    backend: 'codex',
    cwd: stateDir,
    text,
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid',
    permissionMode: 'acceptEdits',
    images: [],
    emit: (message) => events.push(message as unknown as Record<string, unknown>),
    onSession: () => {},
    onStage: (stage) => stages.push(stage),
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  return { runId, events, stages };
}

function logsFor(runId: string): LogRecord[] {
  return runnerLogs.filter((line) => line.bindings.runId === runId);
}

function assertNoBodyFields(record: LogRecord): void {
  const keys = [...Object.keys(record.bindings), ...Object.keys(record.data)];
  for (const forbidden of ['text', 'params', 'message']) {
    assert.equal(keys.includes(forbidden), false, `${record.event} must not log ${forbidden}`);
  }
}

async function turnEnd(runId: string, events: Array<Record<string, unknown>>): Promise<Record<string, unknown>> {
  await waitFor(() => events.some((event) => event.type === 'turn_end'));
  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1, `${runId} settles exactly once`);
  return ends[0]!;
}

test('a startup ensure timeout maps to runtime_start_timeout and logs the boundary', async () => {
  fake = new FakeConnection();
  fake.ensureError = new CodexRequestTimeoutError('ensure', 30_000);
  const run = launch('hello', { runId: 'run-ensure-timeout', sessionId: 'thread-1' });
  const end = await turnEnd(run.runId, run.events);
  assert.equal(end.errorCode, 'runtime_start_timeout');
  assert.match(String(end.error), /timed out/);
  assert.equal(
    fake.calls.some((call) => call.method === 'turn/start'),
    false,
  );

  const timeoutLog = logsFor(run.runId).find((line) => line.event === 'startup_rpc_timeout');
  assert.ok(timeoutLog);
  assert.equal(timeoutLog.bindings.runId, 'run-ensure-timeout');
  assert.equal(timeoutLog.bindings.sessionId, 'thread-1');
  assert.equal(timeoutLog.bindings.backend, 'codex');
  assert.equal(timeoutLog.data.phase, 'initialize');
  assert.equal(timeoutLog.data.method, 'ensure');
  assert.equal(typeof timeoutLog.data.waitedMs, 'number');
  assertNoBodyFields(timeoutLog);

  const turnEndLog = logsFor(run.runId).find((line) => line.event === 'turn_end');
  assert.ok(turnEndLog);
  assert.equal(turnEndLog.data.errorCode, 'runtime_start_timeout');
});

for (const sessionId of [undefined, 'thread-1'] as const) {
  const method = sessionId ? 'thread/resume' : 'thread/start';
  test(`a startup ${method} timeout maps to runtime_start_timeout`, async () => {
    fake = new FakeConnection();
    fake.requestError = (requested) => (requested === method ? new CodexRequestTimeoutError(method, 30_000) : null);
    const runId = `run-${method}-timeout`;
    const run = launch('hello', { runId, ...(sessionId ? { sessionId } : {}) });
    const end = await turnEnd(runId, run.events);
    assert.equal(end.errorCode, 'runtime_start_timeout');
    assert.match(String(end.error), /timed out/);
    assert.equal(
      fake.calls.some((call) => call.method === 'turn/start'),
      false,
    );

    const timeoutLog = logsFor(runId).find((line) => line.event === 'startup_rpc_timeout');
    assert.ok(timeoutLog);
    assert.equal(timeoutLog.data.phase, 'thread');
    assert.equal(timeoutLog.data.method, method);
    assert.equal(typeof timeoutLog.data.waitedMs, 'number');
    assert.equal(timeoutLog.bindings.backend, 'codex');
    if (sessionId) assert.equal(timeoutLog.bindings.sessionId, sessionId);
    assertNoBodyFields(timeoutLog);

    const turnEndLog = logsFor(runId).find((line) => line.event === 'turn_end');
    assert.ok(turnEndLog);
    assert.equal(turnEndLog.data.errorCode, 'runtime_start_timeout');
  });
}

test('a startup connection failure maps to runtime_start_failed without a timeout log', async () => {
  fake = new FakeConnection();
  fake.ensureError = new Error('spawn failed');
  const run = launch('hello', { runId: 'run-ensure-failed', sessionId: 'thread-1' });
  const end = await turnEnd(run.runId, run.events);
  assert.equal(end.errorCode, 'runtime_start_failed');
  assert.match(String(end.error), /spawn failed/);
  assert.equal(
    logsFor(run.runId).some((line) => line.event === 'startup_rpc_timeout'),
    false,
  );
  const turnEndLog = logsFor(run.runId).find((line) => line.event === 'turn_end');
  assert.ok(turnEndLog);
  assert.equal(turnEndLog.data.errorCode, 'runtime_start_failed');
});

test('a connection-reported startup timeout keeps its code and logs the boundary', async () => {
  fake = new FakeConnection();
  fake.ensureError = new CodedError('runtime_start_timeout', '上一个 Codex 进程尚未退出，拒绝启动第二个进程');
  const run = launch('hello', { runId: 'run-ensure-coded-timeout', sessionId: 'thread-1' });
  const end = await turnEnd(run.runId, run.events);
  assert.equal(end.errorCode, 'runtime_start_timeout');
  assert.match(String(end.error), /尚未退出/);
  const timeoutLog = logsFor(run.runId).find((line) => line.event === 'startup_rpc_timeout');
  assert.ok(timeoutLog);
  assert.equal(timeoutLog.data.method, 'ensure');
  assert.equal(typeof timeoutLog.data.waitedMs, 'number');
  assertNoBodyFields(timeoutLog);
});

test('a turn/start timeout stays unconfirmed and keeps its original classification', async () => {
  fake = new FakeConnection();
  fake.requestError = (method) => (method === 'turn/start' ? new CodexRequestTimeoutError('turn/start', 30_000) : null);
  const run = launch('hello', { runId: 'run-turn-start-timeout', sessionId: 'thread-1' });
  const end = await turnEnd(run.runId, run.events);
  assert.equal(end.errorCode, 'run_crashed');
  assert.equal(fake.endTurns, 0, 'the slot stays claimed while the turn may exist');
  assert.equal(fake.closed, true, 'the connection is rebuilt instead of reused');
  assert.ok(fake.unsubscribed >= 1);
  assert.equal(
    logsFor(run.runId).some((line) => line.event === 'startup_rpc_timeout'),
    false,
  );
});

test('a later turn request timeout keeps its ordinary failure path', async () => {
  fake = new FakeConnection();
  fake.requestError = (method) => (method === 'turn/steer' ? new CodexRequestTimeoutError('turn/steer', 30_000) : null);
  const runId = 'run-steer-timeout';
  const stages: RunStage[] = [];
  const events: Array<Record<string, unknown>> = [];
  const handle = startCodexRun({
    runId,
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: 'hello',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid',
    permissionMode: 'acceptEdits',
    images: [],
    emit: (message) => events.push(message as unknown as Record<string, unknown>),
    onSession: () => {},
    onStage: (stage) => stages.push(stage),
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  await waitFor(() => stages.includes('running'));

  const result = await handle.steer({ text: 'more', images: [], uuid: 'msg-steer-timeout' });
  assert.equal(result, null);
  assert.equal(fake.closed, false, 'a refused steer is queued rather than rebuilding the connection');
  assert.ok(logsFor(runId).some((line) => line.event === 'steer_failed'));
  assert.equal(
    logsFor(runId).some((line) => line.event === 'startup_rpc_timeout'),
    false,
  );
});

for (const [name, goalError] of [
  ['timeout', new CodexRequestTimeoutError('thread/goal/get', 30_000)],
  ['unsupported', new CodexRpcError(METHOD_NOT_FOUND, 'Method not found: thread/goal/get')],
] as const) {
  test(`an optional thread/goal/get ${name} is still swallowed inline`, async () => {
    fake = new FakeConnection();
    fake.requestError = (method) => (method === 'thread/goal/get' ? goalError : null);
    const runId = `run-goal-get-${name}`;
    const run = launch('hello', { runId, sessionId: 'thread-1' });
    await waitFor(() => fake.calls.some((call) => call.method === 'turn/start'));
    await waitFor(() => run.stages.includes('running'));
    assert.deepEqual(run.stages, ['starting', 'preparing', 'running']);
    assert.equal(
      logsFor(runId).some((line) => line.event === 'startup_rpc_timeout'),
      false,
    );
    assert.equal(
      logsFor(runId).some((line) => line.event.startsWith('goal')),
      false,
    );

    fake.sink?.onNotification?.('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
    fake.sink?.onNotification?.('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await waitFor(() => run.events.some((event) => event.type === 'turn_end'));
  });
}
