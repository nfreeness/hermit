import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import type { GoalState } from '@hermit/protocol';
import { formatSessionReferenceMention, renderSessionReferenceContext } from '@hermit/protocol/session-reference';
import { CodedError } from '../../coded-error.js';
import { CodexRequestTimeoutError, CodexRpcError } from './client.js';

/**
 * A native goal loop is one long-lived run: the runtime starts its own turns,
 * so a completed automatic turn must settle without a `turn_end`, and a stop
 * between turns must end the run locally instead of rebuilding the process.
 */

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-goal-loop-'));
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
  endTurns = 0;
  unsubscribed = 0;
  closed = false;
  /** A goal the runtime already holds when this run resumes the thread. */
  resumeGoal: Record<string, unknown> | null = null;
  /** Status and budget the fake goal keeps after `thread/goal/set active`. */
  goalStatus: string | null = null;
  goalBudget: number | null = null;
  goalTokensUsed: number | null = null;
  goalObjective = '数到 3';
  /** The runtime's own answer to `thread/read`. */
  threadStatus: 'idle' | 'active' = 'idle';
  failTurnStart = false;
  /** A runtime answer to `turn/start`, if the test needs one. */
  turnStartError: Error | null = null;
  /** One-shot transport failures keyed by method. */
  methodErrors: Record<string, Error> = {};
  /** Hold the next call of this method until `release()` runs. */
  hold: string | null = null;
  private held: (() => void) | null = null;
  private turns = 0;

  release(): void {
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
    const injected = this.methodErrors[method];
    if (injected) {
      delete this.methodErrors[method];
      throw injected;
    }
    if (method === this.hold) {
      this.hold = null;
      await new Promise<void>((resolve) => {
        this.held = resolve;
      });
    }
    if (method === 'thread/resume' || method === 'thread/start') {
      return { thread: { id: 'thread-1' }, model: 'mock-model' } as T;
    }
    if (method === 'thread/goal/set') {
      const body = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
      const requested = typeof body.status === 'string' ? body.status : undefined;
      const objective = typeof body.objective === 'string' ? body.objective : this.goalObjective;
      const budget = this.goalBudget === null ? {} : { tokenBudget: this.goalBudget };
      if (requested === 'paused') {
        return { goal: { objective, status: 'paused', ...budget } } as T;
      }
      this.goalObjective = objective;
      return {
        goal: {
          objective,
          status: this.goalStatus ?? 'active',
          ...budget,
          ...(this.goalTokensUsed === null ? {} : { tokensUsed: this.goalTokensUsed }),
        },
      } as T;
    }
    if (method === 'thread/goal/get') {
      return { goal: this.resumeGoal } as T;
    }
    if (method === 'thread/read') {
      return { thread: { id: 'thread-1', status: { type: this.threadStatus } } } as T;
    }
    if (method === 'turn/start') {
      if (this.turnStartError) throw this.turnStartError;
      if (this.failTurnStart) throw new Error('turn rejected');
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

interface RunEvent {
  type: string;
  aborted?: boolean;
  error?: string;
  errorCode?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error('condition never became true');
}

/** Start a run whose only prompt is a goal, and wait until the goal is set. */
async function startGoalRun(text = '/goal 数到 3') {
  const events: RunEvent[] = [];
  const goals: (GoalState | null)[] = [];
  const handle = startCodexRun({
    runId: 'run-goal',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text,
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
    onGoal: (_sessionId, goal) => goals.push(goal),
  });
  const command = text.startsWith('/goal clear') ? 'thread/goal/clear' : 'thread/goal/set';
  await waitFor(() => fake.calls.some((call) => call.method === command));
  // The request is on the wire in the fake; let the run adopt its answer.
  await sleep(10);
  return { events, goals, handle };
}

function notify(method: string, params: unknown): void {
  fake.sink?.onNotification?.(method, params);
}

test('an automatic goal turn settles without ending the run', async () => {
  fake = new FakeConnection();
  const { events, goals } = await startGoalRun();

  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  assert.equal(events.filter((event) => event.type === 'turn_end').length, 0);
  assert.equal(fake.claimed, true);
  assert.equal(fake.endTurns, 0);
  assert.deepEqual(goals.at(-1), { condition: '数到 3', active: true });
});

test('a stop between automatic turns releases the slot without closing the process', async () => {
  fake = new FakeConnection();
  const { events, goals, handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  handle.interrupt();
  await sleep(50);

  const ends = events.filter((event) => event.type === 'turn_end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0]?.aborted, true);
  assert.equal(fake.endTurns, 1);
  assert.equal(fake.claimed, false);
  // The connection and its background terminals survive a gap stop.
  assert.equal(fake.closed, false);
  // The runtime goal is paused so it cannot start turns unwatched.
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'thread/goal/set' && (call.params as { status?: string }).status === 'paused',
    ),
  );
  assert.equal(goals.at(-1)?.paused, true);
});

test('a follow-up between turns starts a turn owned by its own message id', async () => {
  fake = new FakeConnection();
  const { handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  const turnId = await handle.steer({ text: '继续做', images: [], uuid: 'msg-2' });

  assert.ok(turnId);
  const start = fake.calls.filter((call) => call.method === 'turn/start').at(-1);
  assert.equal(start?.params.clientUserMessageId, 'msg-2');
});

test('a goal turn the runtime interrupts pauses the goal instead of leaving it active', async () => {
  fake = new FakeConnection();
  const { events, goals } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' } });
  await sleep(30);

  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'thread/goal/set' && (call.params as { status?: string }).status === 'paused',
    ),
  );
  assert.equal(goals.at(-1)?.paused, true);
});

test('a mode change during a goal loop is written to the thread, not only kept locally', async () => {
  fake = new FakeConnection();
  const { handle } = await startGoalRun();

  await handle.setPermissionMode('default');
  const tightened = fake.calls.filter((call) => call.method === 'thread/settings/update').at(-1);
  assert.equal(tightened?.params.approvalPolicy, 'on-request');
  assert.deepEqual(tightened?.params.sandboxPolicy, { type: 'workspaceWrite' });
  assert.equal((tightened?.params.collaborationMode as { mode?: string })?.mode, 'default');

  // Plan is carried by the collaboration mode; the sandbox alone would not
  // stop a runtime-started turn from editing.
  await handle.setPermissionMode('plan');
  const planned = fake.calls.filter((call) => call.method === 'thread/settings/update').at(-1);
  assert.deepEqual(planned?.params.sandboxPolicy, { type: 'readOnly' });
  assert.equal((planned?.params.collaborationMode as { mode?: string })?.mode, 'plan');
});

test('model and effort changes during a goal loop reach the thread settings', async () => {
  fake = new FakeConnection();
  const { handle } = await startGoalRun();
  type Collaboration = { settings?: { model?: string; reasoning_effort?: string | null } };
  const lastUpdate = () => fake.calls.filter((call) => call.method === 'thread/settings/update').at(-1);

  await handle.setModel?.('next-model');
  const modelUpdate = lastUpdate();
  assert.equal(modelUpdate?.params.model, 'next-model');
  assert.equal((modelUpdate?.params.collaborationMode as Collaboration)?.settings?.model, 'next-model');

  await handle.setEffort?.('high');
  const effortUpdate = lastUpdate();
  assert.equal(effortUpdate?.params.effort, 'high');
  assert.equal((effortUpdate?.params.collaborationMode as Collaboration)?.settings?.reasoning_effort, 'high');

  // Clearing effort travels through the collaboration mode: the top-level
  // `effort: null` preserves the thread's old value on the runtime.
  await handle.setEffort?.(null);
  const cleared = lastUpdate();
  assert.equal('effort' in (cleared?.params ?? {}), false);
  assert.equal((cleared?.params.collaborationMode as Collaboration)?.settings?.reasoning_effort, null);
});

test('clearing a resumed active goal waits for the turn the runtime already started', async () => {
  fake = new FakeConnection();
  fake.resumeGoal = { objective: '数到 3', status: 'active', createdAt: 1 };
  fake.threadStatus = 'active';
  const { events } = await startGoalRun('/goal clear');
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/read'));
  await sleep(10);

  // The clear stopped future turns, not the one already running. Releasing
  // the slot here would let the next prompt merge into that turn.
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 0);
  assert.equal(fake.endTurns, 0);

  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await waitFor(() => events.some((event) => event.type === 'turn_end'));

  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  assert.equal(fake.endTurns, 1);
});

test('a stop after the runtime confirmed a live turn rebuilds the connection', async () => {
  fake = new FakeConnection();
  fake.resumeGoal = { objective: '数到 3', status: 'active', createdAt: 1 };
  fake.threadStatus = 'active';
  const { events, handle } = await startGoalRun('/goal clear');
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/read'));
  await sleep(10);

  // `turn/started` has not named the turn yet, so it cannot be interrupted
  // directly. Releasing the slot here would let the next prompt merge into
  // that turn; closing the process is the only safe settle.
  handle.interrupt();
  await sleep(50);

  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  assert.equal(fake.closed, true);
});

test('a stop while an active goal is being read back pauses it instead of starting a turn', async () => {
  fake = new FakeConnection();
  fake.resumeGoal = { objective: '数到 3', status: 'active', createdAt: 1 };
  fake.hold = 'thread/goal/get';
  const events: RunEvent[] = [];
  const handle = startCodexRun({
    runId: 'run-resume-hold',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: '继续做',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid-3',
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
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/goal/get'));

  // The stop lands while `thread/goal/get` is on the wire. The abort keeps the
  // slot for this answer: settling now would let the next run claim the thread
  // before the runtime's goal state is known.
  handle.interrupt();
  await sleep(20);
  assert.equal(fake.claimed, true);
  assert.equal(fake.endTurns, 0);
  assert.equal(
    events.some((event) => event.type === 'turn_end'),
    false,
  );

  // When the answer arrives it says active; the run must pause that goal
  // instead of keeping it on a connection whose sink is already gone.
  fake.release();
  await waitFor(() => events.some((event) => event.type === 'turn_end'));
  await waitFor(() =>
    fake.calls.some(
      (call) => call.method === 'thread/goal/set' && (call.params as { status?: string }).status === 'paused',
    ),
  );

  assert.equal(
    fake.calls.some((call) => call.method === 'turn/start'),
    false,
  );
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  // The runtime confirmed no turn is live, so the connection survives.
  assert.equal(fake.closed, false);
});

test('a stop during the goal read destroys a turn the runtime already started', async () => {
  fake = new FakeConnection();
  fake.resumeGoal = { objective: '数到 3', status: 'active', createdAt: 1 };
  fake.threadStatus = 'active';
  fake.hold = 'thread/goal/get';
  const events: RunEvent[] = [];
  const handle = startCodexRun({
    runId: 'run-resume-hold-live',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: '继续做',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid-5',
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
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/goal/get'));

  handle.interrupt();
  await sleep(20);
  assert.equal(fake.claimed, true);
  assert.equal(fake.endTurns, 0);

  // Hold the confirmation too, and stop a second time: that stop must not
  // release the slot locally while the settle is still asking the runtime.
  fake.hold = 'thread/read';
  fake.release();
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/read'));
  handle.interrupt();
  await sleep(20);
  assert.equal(fake.claimed, true);
  assert.equal(fake.endTurns, 0);
  assert.equal(
    events.some((event) => event.type === 'turn_end'),
    false,
  );
  fake.release();
  await waitFor(() => fake.closed);

  // The read answered active, and the runtime had already started a turn this
  // run never observed. Releasing it would let the next prompt merge into it.
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'thread/goal/set' && (call.params as { status?: string }).status === 'paused',
    ),
  );
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
});

test('a stop while a goal is being set pauses it before the run lets go', async () => {
  fake = new FakeConnection();
  fake.hold = 'thread/goal/set';
  const events: RunEvent[] = [];
  const handle = startCodexRun({
    runId: 'run-goal-hold',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: '/goal 数到 3',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid-4',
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
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/goal/set'));

  handle.interrupt();
  await sleep(20);
  assert.equal(fake.claimed, true);
  assert.equal(fake.endTurns, 0);
  assert.equal(
    events.some((event) => event.type === 'turn_end'),
    false,
  );
  fake.release();
  await waitFor(() => events.some((event) => event.type === 'turn_end'));
  await waitFor(() =>
    fake.calls.some(
      (call) => call.method === 'thread/goal/set' && (call.params as { status?: string }).status === 'paused',
    ),
  );

  // The set landed active after the stop; only the pause keeps the runtime
  // from starting automatic turns with nobody watching.
  const statuses = fake.calls
    .filter((call) => call.method === 'thread/goal/set')
    .map((call) => (call.params as { status?: string }).status);
  assert.deepEqual(statuses, ['active', 'paused']);
});

test('a stop during a goal command sent between turns keeps the slot until it answers', async () => {
  fake = new FakeConnection();
  const { events, handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  fake.hold = 'thread/goal/clear';
  const steer = handle.steer({ text: '/goal clear', images: [], uuid: 'msg-clear' });
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/goal/clear'));
  handle.interrupt();
  await sleep(20);

  // The clear is on the wire and the run sits between automatic turns. The
  // abort keeps the slot until the runtime answers, so no later run can take
  // the thread while this command is still landing.
  assert.equal(fake.claimed, true);
  assert.equal(fake.endTurns, 0);
  assert.equal(
    events.some((event) => event.type === 'turn_end'),
    false,
  );

  fake.release();
  assert.equal(await steer, null);
  await waitFor(() => events.some((event) => event.type === 'turn_end'));
  assert.equal(fake.closed, false);
  assert.equal(fake.endTurns, 1);
});

test('a gap stop rebuilds the connection when the runtime already started the next turn', async () => {
  fake = new FakeConnection();
  const { events, handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  // Between turns the runtime starts the next automatic turn itself. If that
  // turn is already live but `turn/started` has not arrived, releasing the
  // slot would let the next prompt merge into it.
  fake.threadStatus = 'active';
  handle.interrupt();
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/read'));
  await waitFor(() => events.some((event) => event.type === 'turn_end'));

  assert.equal(fake.closed, true);
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
});

test('clearing a resumed active goal ends immediately when the runtime is idle', async () => {
  fake = new FakeConnection();
  fake.resumeGoal = { objective: '数到 3', status: 'active', createdAt: 1 };
  fake.threadStatus = 'idle';
  const { events } = await startGoalRun('/goal clear');

  await waitFor(() => events.some((event) => event.type === 'turn_end'));
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  assert.equal(fake.endTurns, 1);
});

test('a failed start of a resumed active goal pauses it before the run lets go', async () => {
  fake = new FakeConnection();
  fake.resumeGoal = { objective: '数到 3', status: 'active', createdAt: 1 };
  fake.failTurnStart = true;
  const events: RunEvent[] = [];
  const goals: (GoalState | null)[] = [];
  startCodexRun({
    runId: 'run-resume',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: '继续做',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid-2',
    permissionMode: 'acceptEdits',
    images: [],
    emit: (message) => events.push(message as RunEvent),
    onSession: () => {},
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: (_sessionId, goal) => goals.push(goal),
  });

  await waitFor(() => events.some((event) => event.type === 'turn_end'));
  // The goal was active when the thread loaded; a failed turn must not leave
  // the runtime free to start another one with no sink.
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'thread/goal/set' && (call.params as { status?: string }).status === 'paused',
    ),
  );
  assert.equal(goals.at(-1)?.paused, true);
});

test('a rejected follow-up turn pauses the goal and ends the run', async () => {
  fake = new FakeConnection();
  const { events, goals, handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  // The runtime refused to open the turn, so no completion will ever arrive.
  // Waiting for one would strand the message and keep the goal running.
  fake.turnStartError = new CodexRpcError(-32000, 'turn rejected');
  const turnId = await handle.steer({ text: '继续做', images: [], uuid: 'msg-rejected' });
  await waitFor(() => events.some((event) => event.type === 'turn_end'));

  assert.equal(turnId, null);
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  assert.equal(fake.closed, false);
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'thread/goal/set' && (call.params as { status?: string }).status === 'paused',
    ),
  );
  assert.equal(goals.at(-1)?.paused, true);
});

test('a failed follow-up turn with no answer closes the connection', async () => {
  fake = new FakeConnection();
  const { events, handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  // A timeout may have opened a turn the run never saw. Only closing the
  // connection guarantees it cannot swallow the next prompt.
  fake.turnStartError = new CodexRequestTimeoutError('turn/start', 30_000);
  const turnId = await handle.steer({ text: '继续做', images: [], uuid: 'msg-timeout' });
  await waitFor(() => events.some((event) => event.type === 'turn_end'));

  assert.equal(turnId, null);
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  assert.equal(fake.closed, true);
});

test('a stop while the goal probe is in flight keeps the slot until it answers', async () => {
  fake = new FakeConnection();
  const { events, handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  // Clearing the goal ends the loop; its probe asks the runtime whether a turn
  // is live. A stop that lands while that read is on the wire must not release
  // the slot on its own, or a live turn would outlive this run.
  fake.hold = 'thread/read';
  const steer = handle.steer({ text: '/goal clear', images: [], uuid: 'msg-clear' });
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/goal/clear'));
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/read'));
  handle.interrupt();
  await sleep(20);
  assert.equal(fake.claimed, true);
  assert.equal(
    events.some((event) => event.type === 'turn_end'),
    false,
  );

  fake.release();
  assert.equal(await steer, 'msg-clear');
  await waitFor(() => events.some((event) => event.type === 'turn_end'));
  assert.equal(fake.claimed, false);
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  assert.equal(events.find((event) => event.type === 'turn_end')?.aborted, true);
});

test('a goal set in plan mode writes the mode before the runtime starts it', async () => {
  fake = new FakeConnection();
  const events: RunEvent[] = [];
  startCodexRun({
    runId: 'run-goal-plan',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: '/goal 数到 3',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid-plan',
    permissionMode: 'plan',
    images: [],
    emit: (message) => events.push(message as RunEvent),
    onSession: () => {},
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/goal/set'));

  // The runtime starts the goal's turns itself, so the mode has to be on the
  // thread before the goal is set; a local flag would never reach them.
  const methods = fake.calls.map((call) => call.method);
  const settingsAt = methods.indexOf('thread/settings/update');
  const goalAt = methods.indexOf('thread/goal/set');
  assert.ok(settingsAt >= 0 && settingsAt < goalAt);
  const update = fake.calls[settingsAt];
  assert.equal((update?.params.collaborationMode as { mode?: string } | undefined)?.mode, 'plan');
  assert.deepEqual(update?.params.sandboxPolicy, { type: 'readOnly' });
});

test('a failed gap compact pauses the goal and closes the connection', async () => {
  fake = new FakeConnection();
  const { events, goals, handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  // The compact RPC failed in transport, not with a runtime answer. The goal
  // is still active, so leaving the run without pausing it would show a bar
  // with nobody watching and let the next run resume the loop.
  fake.methodErrors['thread/compact/start'] = new Error('socket closed');
  const turnId = await handle.steer({ text: '/compact', images: [], uuid: 'msg-compact' });
  await waitFor(() => events.some((event) => event.type === 'turn_end'));

  assert.equal(turnId, null);
  assert.equal(fake.closed, true);
  assert.equal(events.find((event) => event.type === 'turn_end')?.aborted, true);
  assert.ok(
    fake.calls.some(
      (call) => call.method === 'thread/goal/set' && (call.params as { status?: string }).status === 'paused',
    ),
  );
  assert.equal(goals.at(-1)?.paused, true);
});

test('a second follow-up between turns waits for the first turn/start', async () => {
  fake = new FakeConnection();
  const { handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  // The first follow-up's turn/start is still on the wire. Opening a second
  // turn now would merge on the runtime or be refused; the manager queues it
  // until this turn exists instead.
  fake.hold = 'turn/start';
  const first = handle.steer({ text: '第一条', images: [], uuid: 'msg-a' });
  await waitFor(() => fake.calls.some((call) => call.method === 'turn/start'));

  const second = await handle.steer({ text: '第二条', images: [], uuid: 'msg-b' });
  assert.equal(second, null);
  assert.equal(fake.calls.filter((call) => call.method === 'turn/start').length, 1);

  fake.release();
  assert.ok(await first);
});

test('a goal update during startup does not open a turn before the prompt', async () => {
  fake = new FakeConnection();
  fake.resumeGoal = { objective: '数到 3', status: 'active', createdAt: 1 };
  const events: RunEvent[] = [];
  let handle!: ReturnType<typeof startCodexRun>;
  let steerResult: Promise<string | null> | null = null;
  handle = startCodexRun({
    runId: 'run-startup-goal',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: '继续做',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid-startup',
    permissionMode: 'acceptEdits',
    images: [],
    emit: (message) => events.push(message as RunEvent),
    onSession: () => {},
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: (_sessionId, goal) => {
      // Mirrors the manager's queue flush: a listener steers as soon as the
      // resumed active goal is reported, while the start sequence is still
      // about to send the prompt's own turn/start.
      if (goal?.active && !steerResult) {
        steerResult = Promise.resolve(handle.steer({ text: '排队消息', images: [], uuid: 'msg-queued' }));
      }
    },
  });

  await waitFor(() => steerResult !== null);
  assert.equal(await steerResult, null);
  await waitFor(() => fake.calls.some((call) => call.method === 'turn/start'));
  const starts = fake.calls.filter((call) => call.method === 'turn/start');
  assert.equal(starts.length, 1);
  assert.ok(JSON.stringify(starts[0]?.params).includes('继续做'));
});

test('two follow-ups in the same tick open only one gap turn', async () => {
  fake = new FakeConnection();
  const mention = formatSessionReferenceMention({ sessionId: 's-gap', label: 'GAP' });
  const snapshot = renderSessionReferenceContext('{"entries":[{"sessionId":"s-gap"}]}');
  let releaseContext!: (value: {
    text: string;
    summary: { mentions: number; bytes: number; truncated: boolean; unavailable: number };
  }) => void;
  const contextGate = new Promise<{
    text: string;
    summary: { mentions: number; bytes: number; truncated: boolean; unavailable: number };
  }>((resolve) => {
    releaseContext = resolve;
  });
  let contextCalls = 0;
  const events: RunEvent[] = [];
  const handle = startCodexRun({
    runId: 'run-gap-race',
    sessionId: 'thread-1',
    backend: 'codex',
    cwd: stateDir,
    text: '/goal 数到 3',
    prompt: { kind: 'none' },
    turnUuid: 'turn-uuid-gap-race',
    permissionMode: 'acceptEdits',
    images: [],
    emit: (message) => events.push(message as RunEvent),
    onSession: () => {},
    onProcessExit: () => {},
    onSessionTitle: () => {},
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
    referenceContext: () => {
      contextCalls += 1;
      return contextGate;
    },
  });
  await waitFor(() => fake.calls.some((call) => call.method === 'thread/goal/set'));
  await sleep(10);
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  // Both calls run on the same stack, while the first waits on reference
  // context. The gap must be claimed before that await, or both open turns.
  const first = handle.steer({ text: `A ${mention}`, images: [], uuid: 'msg-a' });
  const second = handle.steer({ text: 'B', images: [], uuid: 'msg-b' });
  assert.equal(await second, null);
  assert.equal(contextCalls, 1);
  assert.equal(fake.calls.filter((call) => call.method === 'turn/start').length, 0);

  releaseContext({
    text: snapshot,
    summary: { mentions: 1, bytes: snapshot.length, truncated: false, unavailable: 0 },
  });
  assert.ok(await first);
  const starts = fake.calls.filter((call) => call.method === 'turn/start');
  assert.equal(starts.length, 1);
  assert.ok(JSON.stringify(starts[0]?.params).includes('"A'));
  assert.ok(JSON.stringify(starts[0]?.params).includes('Referenced sessions'));
});

test('resuming a non-active goal is refused with the matching error code', async () => {
  for (const [status, code, message] of [
    ['budgetLimited', 'goal_budget_limited', '目标已达到 token 预算上限，无法继续；请清除目标后重新创建'],
    ['usageLimited', 'goal_usage_limited', '目标受使用额度限制，暂时无法继续'],
    ['blocked', 'goal_blocked', '目标处于受阻状态，运行时没有恢复它'],
    ['paused', 'goal_resume_refused', '目标未能恢复为进行中状态'],
  ] as const) {
    fake = new FakeConnection();
    fake.goalStatus = status;
    if (status === 'budgetLimited') {
      fake.goalBudget = 250_000;
      fake.goalTokensUsed = 302_562;
    }
    fake.resumeGoal = {
      objective: '数到 3',
      status,
      ...(status === 'budgetLimited' ? { tokenBudget: 250_000, tokensUsed: 302_562 } : {}),
      createdAt: 1,
    };
    const { events, goals } = await startGoalRun('/goal resume');
    await waitFor(() => events.some((event) => event.type === 'turn_end'));
    const end = events.find((event) => event.type === 'turn_end');
    assert.equal(end?.errorCode, code, status);
    assert.equal(end?.error, message, status);
    // The real runtime state reaches the client before the refusal surfaces.
    const last = goals.at(-1);
    assert.equal(last?.active, true, status);
    assert.equal(last?.paused, true, status);
    assert.equal(
      last?.limited,
      status === 'budgetLimited' ? 'budget' : status === 'usageLimited' ? 'usage' : undefined,
    );
    assert.equal(last?.blocked, status === 'blocked' ? true : undefined);
    assert.equal(
      fake.calls.some((call) => call.method === 'turn/start'),
      false,
      status,
    );
    // A refused resume does not issue a pause: the goal was never active.
    const statuses = fake.calls
      .filter((call) => call.method === 'thread/goal/set')
      .map((call) => (call.params as { status?: string }).status);
    assert.deepEqual(statuses, ['active'], status);
  }
});

test('resuming a blocked or usage-limited goal activates it when the runtime accepts', async () => {
  for (const status of ['blocked', 'usageLimited'] as const) {
    fake = new FakeConnection();
    fake.resumeGoal = { objective: '数到 3', status, createdAt: 1 };
    const { events, goals, handle } = await startGoalRun('/goal resume');
    await sleep(20);
    assert.equal(
      events.some((event) => event.type === 'turn_end'),
      false,
      status,
    );
    const last = goals.at(-1);
    assert.equal(last?.active, true, status);
    assert.equal(last?.paused, undefined, status);
    assert.equal(last?.blocked, undefined, status);
    assert.equal(last?.limited, undefined, status);
    const set = fake.calls.find((call) => call.method === 'thread/goal/set');
    assert.equal(set?.params.status, 'active', status);
    handle.interrupt();
    await waitFor(() => events.some((event) => event.type === 'turn_end'));
  }
});

test('editing a budget-limited goal keeps its budget and does not clear it', async () => {
  fake = new FakeConnection();
  fake.goalStatus = 'budgetLimited';
  fake.goalBudget = 250_000;
  fake.goalTokensUsed = 302_562;
  fake.resumeGoal = {
    objective: '数到 3',
    status: 'budgetLimited',
    tokenBudget: 250_000,
    tokensUsed: 302_562,
    createdAt: 1,
  };
  const { events, goals } = await startGoalRun('/goal 新条件');
  await waitFor(() => events.some((event) => event.type === 'turn_end'));

  const set = fake.calls.find((call) => call.method === 'thread/goal/set');
  assert.equal(set?.params.objective, '新条件');
  assert.equal(set?.params.status, 'active');
  // Editing must not send `tokenBudget: null` (or any budget) implicitly.
  assert.equal(Object.hasOwn(set?.params ?? {}, 'tokenBudget'), false);

  const last = goals.at(-1);
  assert.equal(last?.condition, '新条件');
  assert.equal(last?.paused, true);
  assert.equal(last?.limited, 'budget');
  assert.equal(last?.tokenBudget, 250_000);
  assert.equal(last?.tokens, 302_562);
  assert.equal(
    fake.calls.some((call) => call.method === 'turn/start'),
    false,
  );
  const end = events.find((event) => event.type === 'turn_end');
  assert.equal(end?.aborted, undefined);
  assert.equal(end?.error, undefined);
});

test('a refused goal resume between automatic turns surfaces its code and settles the loop', async () => {
  fake = new FakeConnection();
  const { events, goals, handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await sleep(20);

  fake.goalStatus = 'budgetLimited';
  fake.goalBudget = 250_000;
  fake.goalTokensUsed = 302_562;
  await assert.rejects(
    async () => {
      await handle.steer({ text: '/goal resume', images: [], uuid: 'msg-resume' });
    },
    (error: unknown) => error instanceof CodedError && error.code === 'goal_budget_limited',
  );
  assert.equal(goals.at(-1)?.limited, 'budget');
  assert.equal(goals.at(-1)?.tokenBudget, 250_000);
  assert.equal(
    fake.calls.some(
      (call) => call.method === 'thread/goal/set' && (call.params as { status?: string }).status === 'paused',
    ),
    false,
  );
  await waitFor(() => events.some((event) => event.type === 'turn_end'));
  assert.equal(events.filter((event) => event.type === 'turn_end').length, 1);
  assert.equal(events.find((event) => event.type === 'turn_end')?.aborted, undefined);
  assert.equal(
    fake.calls.some((call) => call.method === 'turn/start'),
    false,
  );
});

test('a refused goal resume during a live turn leaves the turn running', async () => {
  fake = new FakeConnection();
  const { events, goals, handle } = await startGoalRun();
  notify('turn/started', { threadId: 'thread-1', turnId: 'turn-1' });
  await sleep(10);

  fake.goalStatus = 'budgetLimited';
  fake.goalBudget = 250_000;
  fake.goalTokensUsed = 302_562;
  await assert.rejects(
    async () => {
      await handle.steer({ text: '/goal resume', images: [], uuid: 'msg-resume-live' });
    },
    (error: unknown) => error instanceof CodedError && error.code === 'goal_budget_limited',
  );
  await sleep(20);
  // The turn already in flight is untouched; only the loop flag dropped.
  assert.equal(
    events.some((event) => event.type === 'turn_end'),
    false,
  );
  assert.equal(fake.claimed, true);
  assert.equal(goals.at(-1)?.limited, 'budget');

  notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
  await waitFor(() => events.some((event) => event.type === 'turn_end'));
  const end = events.find((event) => event.type === 'turn_end');
  assert.equal(end?.aborted, undefined);
  assert.equal(end?.error, undefined);
});
