import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunResyncPayload, RunSnapshot, ServerMsg } from '@hermit/protocol';
import { emptyRuns, runsReducer, type RunsState } from '../../web/src/state/runs.ts';

function snapshot(extra: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 'run-1',
    sessionId: 'session-1',
    cwd: '/work',
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    events: [],
    seq: 0,
    ...extra,
  };
}

function hello(runs: RunSnapshot[]): Extract<ServerMsg, { type: 'hello' }> {
  return {
    type: 'hello',
    tokenRequired: true,
    revision: 1,
    runs,
    approvals: [],
    questions: [],
    telemetry: { totalCostUsd: 0, turns: 0, durationMs: 0 },
    models: {},
  };
}

function status(stage?: unknown): ServerMsg {
  return {
    type: 'run_status',
    runId: 'run-1',
    sessionId: 'session-1',
    state: 'running',
    ...(stage === undefined ? {} : { stage: stage as never }),
  };
}

function localDraft(): RunsState {
  return runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-1',
    uuid: 'turn-1',
    sessionId: 'session-1',
    cwd: '/work',
    text: 'hi',
    images: [],
    permissionMode: 'default',
  });
}

test('run_status sets a stage when present and clears it when absent; local-run stays unknown', () => {
  let state = localDraft();
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false);

  state = runsReducer(state, { type: 'event', message: status('starting') });
  assert.equal(state.runs['run-1']?.stage, 'starting');
  state = runsReducer(state, { type: 'event', message: status('preparing') });
  assert.equal(state.runs['run-1']?.stage, 'preparing');

  // Authoritative absent field clears an older stage.
  state = runsReducer(state, { type: 'event', message: status() });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false);

  // A future stage value is treated as unknown, not stored or rendered.
  state = runsReducer(state, { type: 'event', message: status('running') });
  state = runsReducer(state, { type: 'event', message: status('future-stage') });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false);
});

test('turn_pause and turn_end clear the stage', () => {
  let state = localDraft();
  state = runsReducer(state, { type: 'event', message: status('running') });
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'turn_pause', runId: 'run-1', sessionId: 'session-1', backgroundTasks: 1 },
  });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false);

  state = runsReducer(state, { type: 'event', message: status('running') });
  state = runsReducer(state, { type: 'event', message: { type: 'turn_end', runId: 'run-1', sessionId: 'session-1' } });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false);
});

test('a snapshot is authoritative for the stage: present restores it, absent removes a stale value', () => {
  let state = localDraft();
  state = runsReducer(state, { type: 'event', message: status('running') });

  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [
      snapshot({
        stage: 'preparing',
        events: [status('running')],
      }),
    ],
  });
  assert.equal(state.runs['run-1']?.stage, 'preparing', 'the snapshot field beats the replayed event');

  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [snapshot({ events: [status('running')], paused: true })],
  });
  assert.equal(
    Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'),
    false,
    'absent snapshot field clears the replayed stage',
  );

  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [snapshot({ events: [status('running')] })],
  });
  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [snapshot({ stage: 'preparing', events: [] })],
  });
  assert.equal(state.runs['run-1']?.stage, 'preparing');

  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [snapshot({ events: [] })],
  });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false, 'a later snapshot without stage clears it');

  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [snapshot({ stage: 'future-stage' as never, events: [] })],
  });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false, 'unknown snapshot stage is ignored');
});

test('resync and hello restore the stage from the snapshot and clear stale values', () => {
  let state = localDraft();
  state = runsReducer(state, { type: 'event', message: status('running') });

  const resync = (run: RunSnapshot): RunResyncPayload => ({ version: 1, run, items: [] });
  state = runsReducer(state, { type: 'run-resync', payload: resync(snapshot({ stage: 'preparing' })) });
  assert.equal(state.runs['run-1']?.stage, 'preparing');
  state = runsReducer(state, { type: 'run-resync', payload: resync(snapshot()) });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false);
  state = runsReducer(state, {
    type: 'run-resync',
    payload: resync(snapshot({ stage: 'future-stage' as never })),
  });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false);

  state = runsReducer(state, { type: 'hello', message: hello([snapshot({ stage: 'starting' })]) });
  assert.equal(state.runs['run-1']?.stage, 'starting');
  state = runsReducer(state, { type: 'hello', message: hello([snapshot()]) });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false);

  // A truncated hello snapshot without a stage clears the existing one too.
  state = runsReducer(state, { type: 'run-resync', payload: resync(snapshot({ stage: 'running' })) });
  assert.equal(state.runs['run-1']?.stage, 'running');
  state = runsReducer(state, { type: 'hello', message: hello([snapshot({ truncated: true })]) });
  assert.equal(Object.hasOwn(state.runs['run-1'] ?? {}, 'stage'), false);
});
