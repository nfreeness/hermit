import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import type { BackgroundTaskInfo } from '@hermit/protocol';
import { CodexRequestTimeoutError } from './client.js';

/**
 * A hard abort must not release the thread's turn slot while the runtime turn
 * is still alive: the runtime merges a second `turn/start` into the running
 * turn instead of refusing it. The turn ends when the runtime confirms the
 * interrupt, or when the connection is rebuilt.
 */

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-hard-abort-'));
process.env.HERMIT_STATE_DIR = stateDir;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

interface Sink {
  onNotification?: (method: string, params: unknown) => void;
  onClosed: (event: { reason: string; intentional: boolean; detail: string }) => void;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class FakeConnection {
  readonly currentGeneration = 1;
  readonly pid = 4242;
  readonly ready = true;
  readonly calls: { method: string; params: unknown }[] = [];
  readonly turnStarted = deferred<void>();
  sink: Sink | null = null;
  claimed = false;
  endTurns = 0;
  unsubscribed = 0;
  closed = false;
  /** Simulate a turn/start whose answer never arrived (a timeout). */
  startError: Error | null = null;
  /** Background terminals the runtime still owns after the turn. */
  liveTasks: BackgroundTaskInfo[] = [];
  pollingStarts = 0;

  async ensure(): Promise<void> {}
  claimThread(_threadId: string, sink: Sink): boolean {
    if (this.claimed) return false;
    this.claimed = true;
    this.sink = sink;
    return true;
  }
  async request<T>(method: string, params?: unknown): Promise<T> {
    this.calls.push({ method, params });
    if (method === 'thread/resume' || method === 'thread/start') {
      return { thread: { id: 'thread-1' }, model: 'mock-model' } as T;
    }
    if (method === 'turn/start') {
      this.turnStarted.resolve();
      if (this.startError) throw this.startError;
      return { turn: { id: 'turn-1' } } as T;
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
  tasks(): BackgroundTaskInfo[] {
    return this.liveTasks;
  }
  runningTaskCount(): number {
    return this.liveTasks.filter((task) => task.status === 'running').length;
  }
  startTaskPolling(): void {
    this.pollingStarts += 1;
  }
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

interface RunEvent {
  type: string;
  aborted?: boolean;
  durationMs?: number;
  tasks?: BackgroundTaskInfo[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a hard abort waits for the runtime turn before releasing the slot', async () => {
  fake = new FakeConnection();
  const events: RunEvent[] = [];
  const handle = startCodexRun({
    runId: 'run-hard-abort',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: 'hello',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid',
    permissionMode: 'acceptEdits',
    images: [],
    emit: (message) => events.push(message as RunEvent),
    onSession: () => {},
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  await fake.turnStarted.promise;
  await sleep(10);

  handle.abort();
  await sleep(50);

  // The interrupt went out, but the runtime turn is not confirmed gone: no
  // turn_end, no slot release, so no queued run can start and be merged.
  assert.equal(fake.calls.filter((call) => call.method === 'turn/interrupt').length, 1);
  assert.equal(fake.endTurns, 0);
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 0);

  fake.sink?.onNotification?.('turn/completed', {
    threadId: 'thread-1',
    turn: { id: 'turn-1', status: 'interrupted', duration_ms: 9_876 },
  });
  await sleep(50);

  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.aborted, true);
  assert.equal(ends[0]?.durationMs, 9_876, 'an interrupted turn still forwards the runtime duration');
  assert.equal(fake.endTurns, 1);
  assert.equal(fake.claimed, false);
  assert.equal(fake.closed, false);
});

test('a completed turn republishes live background terminals after turn_end', async () => {
  fake = new FakeConnection();
  fake.liveTasks = [
    {
      taskId: 'term-1',
      taskType: 'local_bash',
      description: 'sleep 100',
      command: 'sleep 100',
      status: 'running',
      startedAt: '2026-01-01T00:00:00.000Z',
    },
  ];
  const events: RunEvent[] = [];
  startCodexRun({
    runId: 'run-bg-tasks',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: 'start a background terminal',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid',
    permissionMode: 'acceptEdits',
    images: [],
    emit: (message) => events.push(message as RunEvent),
    onSession: () => {},
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  await fake.turnStarted.promise;
  await sleep(10);

  fake.sink?.onNotification?.('turn/completed', {
    threadId: 'thread-1',
    turn: { id: 'turn-1', status: 'completed' },
  });
  await sleep(50);

  const types = events.map((event) => event.type);
  const turnEnd = types.indexOf('turn_end');
  const tasks = types.lastIndexOf('background_tasks');
  assert.ok(turnEnd >= 0);
  assert.ok(tasks > turnEnd, 'live tasks follow turn_end so the list never dips to idle');
  assert.deepEqual(events[tasks]?.tasks, fake.liveTasks);
  assert.ok(fake.pollingStarts >= 1);
  assert.equal(fake.unsubscribed, 0);
});

test('an unconfirmed turn/start rebuilds the connection instead of freeing the slot', async () => {
  fake = new FakeConnection();
  fake.startError = new CodexRequestTimeoutError('turn/start', 30_000);
  const events: RunEvent[] = [];
  startCodexRun({
    runId: 'run-unconfirmed-start',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: 'hello',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid',
    permissionMode: 'acceptEdits',
    images: [],
    emit: (message) => events.push(message as RunEvent),
    onSession: () => {},
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  await fake.turnStarted.promise;
  await sleep(50);

  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1);
  // The slot is not released while the runtime turn may exist; the process is
  // torn down so the next run cannot be merged into it.
  assert.equal(fake.endTurns, 0);
  assert.equal(fake.closed, true);
  assert.ok(fake.unsubscribed >= 1);
});
