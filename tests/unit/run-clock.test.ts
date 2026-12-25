import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunSnapshot, ServerMsg } from '@hermit/protocol';
import { emptyRuns, runsReducer } from '../../web/src/state/runs.ts';

const T0 = Date.UTC(2026, 0, 1, 10, 0, 0);

function hello(run: RunSnapshot) {
  return {
    type: 'hello' as const,
    message: {
      type: 'hello' as const,
      tokenRequired: false,
      revision: 1,
      runs: [run],
      approvals: [],
      questions: [],
      telemetry: { totalCostUsd: 0, turns: 0, durationMs: 0 },
      models: {},
    },
  };
}

function snapshot(overrides: Partial<RunSnapshot> & { events: ServerMsg[] }): RunSnapshot {
  return {
    runId: 'run-1',
    sessionId: 's1',
    cwd: '/tmp',
    startedAt: new Date(T0).toISOString(),
    status: 'running',
    seq: 1,
    ...overrides,
  };
}

function send(state: ReturnType<typeof runsReducer>, message: ServerMsg) {
  return runsReducer(state, { type: 'event', message });
}

test('a reconnect takes the clock from the snapshot, not the replayed pause', () => {
  // The pause banked 5s; by the time the snapshot was taken the wake-up turn
  // had worked 60s more. Replaying the event log must not put the bank back to
  // the pause value.
  const state = runsReducer(
    emptyRuns,
    hello(
      snapshot({
        turnStartedAt: new Date(T0).toISOString(),
        turnActiveMs: 65_000,
        events: [
          { type: 'turn_pause', runId: 'run-1', sessionId: 's1', backgroundTasks: 1, turnActiveMs: 5_000 },
          {
            type: 'assistant_started',
            runId: 'run-1',
            itemId: 'a1',
            timestamp: null,
            turnActiveMs: 5_000,
          },
        ],
      }),
    ),
  );
  const run = state.runs['run-1'];
  assert.ok(run);
  assert.equal(run.turnActiveMs, 65_000);
  assert.equal(typeof run.turnActiveAt, 'number');
  assert.equal(run.paused, false);
});

test('the server echo starts the clock for a prompt this window already shows', () => {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-1',
    uuid: 't1',
    sessionId: 's1',
    cwd: '/tmp',
    text: 'hi',
    images: [],
    permissionMode: 'default',
  });
  const localTurnStart = state.runs['run-1']?.turnStartedAt;
  assert.equal(typeof localTurnStart, 'number', 'the local send starts the clock immediately');
  assert.ok(Math.abs((localTurnStart ?? 0) - Date.now()) < 5_000);
  assert.equal(state.runs['run-1']?.items.length, 1);

  state = send(state, {
    type: 'user_item',
    runId: 'run-1',
    turnStartedAt: new Date(T0).toISOString(),
    turnActiveMs: 0,
    item: { kind: 'user', id: 't1', turnId: 't1', text: 'hi', timestamp: new Date(T0).toISOString() },
  });
  const run = state.runs['run-1'];
  assert.equal(run?.items.length, 1, 'the echo does not duplicate the local row');
  assert.equal(run?.turnStartedAt, T0);
  assert.equal(run?.turnActiveMs, 0);
  assert.equal(typeof run?.turnActiveAt, 'number', 'the running clock starts at the echo');
});

test('a wake-up restarts the live clock with the banked activity', () => {
  let state = runsReducer(emptyRuns, {
    type: 'event',
    message: {
      type: 'user_item',
      runId: 'run-1',
      turnStartedAt: new Date(T0).toISOString(),
      turnActiveMs: 0,
      item: { kind: 'user', id: 'u1', turnId: 't1', text: 'hi', timestamp: new Date(T0).toISOString() },
    },
  });
  state = send(state, { type: 'turn_pause', runId: 'run-1', sessionId: 's1', backgroundTasks: 1, turnActiveMs: 5_000 });
  assert.equal(state.runs['run-1']?.paused, true);
  assert.equal(state.runs['run-1']?.turnActiveAt, undefined, 'a paused turn does not tick');

  state = send(state, {
    type: 'assistant_started',
    runId: 'run-1',
    itemId: 'a1',
    timestamp: null,
    turnId: 't1',
    turnActiveMs: 5_000,
  });
  const run = state.runs['run-1'];
  assert.equal(run?.paused, false);
  assert.equal(run?.turnActiveMs, 5_000);
  assert.equal(typeof run?.turnActiveAt, 'number', 'the wake-up starts the segment again');
});
