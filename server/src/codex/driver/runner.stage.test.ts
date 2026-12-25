import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import type { RunStage } from '@hermit/protocol';
import { CodexRpcError } from './client.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-stage-'));
process.env.HERMIT_STATE_DIR = stateDir;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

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
  holdMethod: string | null = null;
  private held: (() => void) | null = null;
  turnStartError: Error | null = null;
  private turns = 0;

  releaseHold(): void {
    this.held?.();
    this.held = null;
  }

  async ensure(): Promise<void> {}
  claimThread(_threadId: string, sink: Sink): boolean {
    if (this.claimed) return false;
    this.claimed = true;
    this.sink = sink;
    return true;
  }
  async request<T>(method: string, params?: unknown): Promise<T> {
    this.calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
    if (method === this.holdMethod) {
      this.holdMethod = null;
      await new Promise<void>((resolve) => {
        this.held = resolve;
      });
    }
    if (method === 'thread/resume' || method === 'thread/start') {
      return { thread: { id: 'thread-1' }, model: 'mock-model' } as T;
    }
    if (method === 'thread/goal/get') {
      return { goal: null } as T;
    }
    if (method === 'thread/goal/set') {
      const body = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
      return { goal: { objective: body.objective ?? '数到 3', status: 'active' } } as T;
    }
    if (method === 'thread/read') {
      return { thread: { id: 'thread-1', status: { type: 'idle' } } } as T;
    }
    if (method === 'turn/start') {
      if (this.turnStartError) throw this.turnStartError;
      this.turns += 1;
      return { turn: { id: `turn-${this.turns}` } } as T;
    }
    return {} as T;
  }
  hasActiveTurn(): boolean {
    return this.claimed;
  }
  endTurn(): void {
    this.claimed = false;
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
  unsubscribe(): void {}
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

function launch(text: string) {
  const stages: RunStage[] = [];
  const events: Array<Record<string, unknown>> = [];
  const handle = startCodexRun({
    runId: 'run-stage',
    sessionId: 'thread-1',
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
  return { handle, stages, events };
}

function notify(method: string, params: unknown): void {
  fake.sink?.onNotification?.(method, params);
}

test('a Codex prompt reports starting, preparing before thread/goal/get, and running after turn/start', async () => {
  fake = new FakeConnection();
  fake.holdMethod = 'thread/goal/get';
  const run = launch('hello');
  assert.deepEqual(run.stages, ['starting'], 'starting is reported synchronously');

  await waitFor(() => fake.calls.some((call) => call.method === 'thread/goal/get'));
  assert.deepEqual(run.stages, ['starting', 'preparing'], 'preparing covers the inline goal read');
  assert.equal(
    fake.calls.some((call) => call.method === 'turn/start'),
    false,
  );

  fake.releaseHold();
  await waitFor(() => fake.calls.some((call) => call.method === 'turn/start'));
  await waitFor(() => run.stages.includes('running'));
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running']);

  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await waitFor(() => run.events.some((event) => event.type === 'turn_end'));
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running'], 'no duplicate or backward reports');
});

test('a Codex compact reports running after thread/compact/start succeeds', async () => {
  fake = new FakeConnection();
  const run = launch('/compact');
  assert.deepEqual(run.stages, ['starting']);
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/compact/start'));
  await waitFor(() => run.stages.includes('running'));
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running']);
});

test('a Codex /goal command reports running after the command lands and automatic turns keep it', async () => {
  fake = new FakeConnection();
  const run = launch('/goal 数到 3');
  assert.deepEqual(run.stages, ['starting']);
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/goal/set'));
  await waitFor(() => run.stages.includes('running'));
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running']);

  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running'], 'automatic goal turns do not change the stage');
});

test('a Codex turn/start failure never reports running', async () => {
  fake = new FakeConnection();
  fake.turnStartError = new CodexRpcError(-32000, 'turn rejected');
  const run = launch('hello');
  await waitFor(() => run.events.some((event) => event.type === 'turn_end'));
  assert.deepEqual(run.stages, ['starting', 'preparing']);
});
