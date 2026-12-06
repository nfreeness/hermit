import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

/**
 * The turn is completing (its final task read is in flight) when the
 * connection dies. `onConnectionClosed` settles the run as crashed; the
 * completion path that was already past `turn/completed` must notice `ended`
 * and not emit a second `turn_end`.
 */

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-complete-close-'));
process.env.HERMIT_STATE_DIR = stateDir;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface Sink {
  onNotification?: (method: string, params: unknown) => void;
  onClosed: (event: { reason: string; intentional: boolean; detail: string }) => void;
}

class FakeConnection {
  readonly currentGeneration = 1;
  readonly pid = 4242;
  readonly refreshStarted = deferred<void>();
  readonly refreshGate = deferred<unknown>();
  sink: Sink | null = null;
  readonly claims: string[] = [];

  async ensure(): Promise<void> {}
  claimThread(threadId: string, sink: Sink): boolean {
    this.claims.push(threadId);
    this.sink = sink;
    return true;
  }
  async request<T>(method: string): Promise<T> {
    if (method === 'thread/resume' || method === 'thread/start') {
      return { thread: { id: 'thread-1' }, model: 'mock-model' } as T;
    }
    if (method === 'turn/start') {
      // The runtime reports the turn as done while the final task read is
      // still outstanding.
      queueMicrotask(() => {
        this.sink?.onNotification?.('turn/completed', {
          threadId: 'thread-1',
          turn: { id: 'turn-1', status: 'completed' },
        });
      });
      return { turn: { id: 'turn-1' } } as T;
    }
    return {} as T;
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
    this.refreshStarted.resolve();
    return this.refreshGate.promise;
  }
  endTurn(): void {}
  unsubscribe(): void {}
  hasActiveTurn(): boolean {
    return true;
  }
  notify(): void {}
  respond(): void {}
  respondError(): void {}
  close(): Promise<void> {
    return Promise.resolve();
  }
}

const fake = new FakeConnection();
// Runner only calls these three; type-only imports are erased.
mock.module('../connection.js', {
  namedExports: {
    acquireExecutionConnection: () => fake,
    adoptExecutionConnection: () => {},
    dropExecutionConnection: () => {},
  },
});

const { startCodexRun } = await import('./runner.js');

test('a connection lost during completion settles the turn exactly once', async () => {
  const events: { type: string; errorCode?: string; aborted?: boolean }[] = [];
  startCodexRun({
    runId: 'run-1',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: 'hello',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid',
    permissionMode: 'acceptEdits',
    images: [],
    emit: (message) => events.push(message as { type: string; errorCode?: string }),
    onSession: () => {},
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });

  await fake.refreshStarted.promise;
  fake.sink?.onClosed({ reason: 'crashed', intentional: false, detail: 'app-server died' });
  fake.refreshGate.resolve(null);
  await new Promise((resolve) => setTimeout(resolve, 50));

  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.errorCode, 'run_crashed');
  assert.equal(ends[0]?.aborted, undefined);
});
