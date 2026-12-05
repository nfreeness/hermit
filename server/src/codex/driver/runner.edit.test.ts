import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

/**
 * An edit-and-resend on the Codex runtime is a turn-level cut: the same
 * connection resumes the thread, `thread/revert` drops everything from the
 * edited turn on, and the new turn starts on the truncated branch. A revert
 * that the runtime refuses must end the run with a stable code instead of
 * starting a turn on the wrong branch.
 */

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-edit-'));
process.env.HERMIT_STATE_DIR = stateDir;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

interface Sink {
  onNotification?: (method: string, params: unknown) => void;
  onClosed: (event: { reason: string; intentional: boolean; detail: string }) => void;
}

interface Call {
  method: string;
  params: Record<string, unknown> | undefined;
}

class FakeConnection {
  readonly currentGeneration = 1;
  readonly pid = 4242;
  readonly calls: Call[] = [];
  sink: Sink | null = null;
  /** Throw this (an Error with the runtime's message) from `thread/revert`. */
  revertError: Error | null = null;
  /** Deliver this notification while `thread/revert` is in flight. */
  whileReverting: (() => void) | null = null;
  /**
   * Deliver the cut turn's completion only after the revert answer and the new
   * `turn/start` response, on a later chunk than the promise continuation.
   */
  staleAfterStart = false;

  async ensure(): Promise<void> {}

  claimThread(_threadId: string, sink: Sink): boolean {
    this.sink = sink;
    return true;
  }

  async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params });
    if (method === 'thread/resume' || method === 'thread/start') {
      return { thread: { id: 'thread-1' }, model: 'mock-model' } as T;
    }
    if (method === 'thread/revert') {
      this.whileReverting?.();
      if (this.revertError) throw this.revertError;
      return { thread: { id: 'thread-1' } } as T;
    }
    if (method === 'turn/start') {
      if (this.staleAfterStart) {
        // Timers run after the promise continuation that stores the new turn
        // id, so this is the removed turn completing after the run moved on.
        setTimeout(() => {
          this.sink?.onNotification?.('turn/completed', {
            threadId: 'thread-1',
            turn: { id: 'turn-cut', status: 'interrupted' },
          });
        }, 0);
        setTimeout(() => {
          this.sink?.onNotification?.('turn/completed', {
            threadId: 'thread-1',
            turn: { id: 'turn-new', status: 'completed' },
          });
        }, 10);
      } else {
        queueMicrotask(() => {
          this.sink?.onNotification?.('turn/completed', {
            threadId: 'thread-1',
            turn: { id: 'turn-new', status: 'completed' },
          });
        });
      }
      return { turn: { id: 'turn-new' } } as T;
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
    return Promise.resolve(null);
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

// The runner only calls these three; type-only imports are erased.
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
  error?: string;
  errorCode?: string;
  aborted?: boolean;
}

function run(options: { text: string; resumeSessionAt?: string; emit?: (message: RunEvent) => void }): {
  events: RunEvent[];
  handle: ReturnType<typeof startCodexRun>;
} {
  const events: RunEvent[] = [];
  const handle = startCodexRun({
    runId: 'run-edit',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: options.text,
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid',
    permissionMode: 'acceptEdits',
    images: [],
    ...(options.resumeSessionAt ? { resumeSessionAt: options.resumeSessionAt } : {}),
    emit: (message) => {
      const event = message as RunEvent;
      events.push(event);
      options.emit?.(event);
    },
    onSession: () => {},
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  return { events, handle };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
}

test('an edit resumes, reverts before the edited turn, then starts the new turn', async () => {
  fake = new FakeConnection();
  const { events, handle } = run({ text: 'edited prompt', resumeSessionAt: 'turn-cut' });
  await settle();

  // The background model list may interleave; the turn path itself is ordered.
  const methods = fake.calls
    .map((call) => call.method)
    .filter((method) => method === 'thread/resume' || method === 'thread/revert' || method === 'turn/start');
  assert.deepEqual(methods, ['thread/resume', 'thread/revert', 'turn/start']);
  const revert = fake.calls.find((call) => call.method === 'thread/revert');
  assert.deepEqual(revert?.params, { threadId: 'thread-1', beforeTurnId: 'turn-cut' });

  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.error, undefined);
  assert.equal(ends[0]?.aborted, undefined);
  // The cut is the runtime's own answer; the edit gate needs no transcript
  // checkpoint for it.
  assert.equal(handle.editApplied?.(), true);
});

test('a turn-not-found cut fails with a stable code and never starts a turn', async () => {
  fake = new FakeConnection();
  fake.revertError = new Error('turn not found: turn-cut');
  const { events, handle } = run({ text: 'edited prompt', resumeSessionAt: 'turn-cut' });
  await settle();

  assert.equal(
    fake.calls.some((call) => call.method === 'turn/start'),
    false,
  );
  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.errorCode, 'edit_resend_failed');
  assert.equal(ends[0]?.error, '这条消息已经不在会话历史里');
  assert.equal(handle.editApplied?.(), false);
});

test('an ephemeral thread reports the runtime cannot edit it at all', async () => {
  fake = new FakeConnection();
  fake.revertError = new Error('ephemeral threads do not support thread/revert');
  const { events } = run({ text: 'edited prompt', resumeSessionAt: 'turn-cut' });
  await settle();

  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.errorCode, 'edit_resend_unsupported');
  assert.equal(ends[0]?.error, '这个会话的历史格式不支持编辑重发');
});

test('a cut turn completion that arrives before the new turn does not end the run', async () => {
  fake = new FakeConnection();
  // The runtime can leave the cut turn's completion in flight while the revert
  // answer is on its way back.
  fake.whileReverting = () => {
    fake.sink?.onNotification?.('turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'turn-cut', status: 'interrupted' },
    });
  };
  const { events } = run({ text: 'edited prompt', resumeSessionAt: 'turn-cut' });
  await settle();

  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.aborted, undefined);
  assert.equal(
    fake.calls.some((call) => call.method === 'turn/start'),
    true,
  );
});

test('a cut turn completion that arrives after the revert answer does not end the new turn', async () => {
  fake = new FakeConnection();
  fake.staleAfterStart = true;
  // The runtime answers `thread/revert`, then finishes the removed turn on a
  // later chunk. That completion must not release the run while its own turn is
  // still running.
  const { events } = run({ text: 'edited prompt', resumeSessionAt: 'turn-cut' });
  await settle();

  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.aborted, undefined);
  assert.equal(
    fake.calls.some((call) => call.method === 'turn/start'),
    true,
  );
});

test('a plain turn never calls thread/revert', async () => {
  fake = new FakeConnection();
  const { events } = run({ text: 'hello' });
  await settle();

  assert.equal(
    fake.calls.some((call) => call.method === 'thread/revert'),
    false,
  );
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
});
