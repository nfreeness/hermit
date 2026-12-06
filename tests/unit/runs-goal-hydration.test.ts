import assert from 'node:assert/strict';
import test from 'node:test';
import type { GoalState, RunSnapshot, ServerMsg } from '@hermit/protocol';
import { emptyRuns, runsReducer } from '../../web/src/state/runs.ts';

const goal: GoalState = { condition: '全量测试通过', active: true, setAt: 1 };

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

test('hello hydrates a goal the run already knows', () => {
  const state = runsReducer(emptyRuns, { type: 'hello', message: hello([snapshot({ goal })]) });
  assert.deepEqual(state.goals['session-1'], goal);
  assert.equal(Object.hasOwn(state.goals, 'session-1'), true);
});

test('an explicit null is a known clear, not an unknown', () => {
  let state = runsReducer(emptyRuns, { type: 'hello', message: hello([snapshot({ goal })]) });
  state = runsReducer(state, { type: 'hello', message: hello([snapshot({ goal: null })]) });
  assert.equal(Object.hasOwn(state.goals, 'session-1'), true);
  assert.equal(state.goals['session-1'], null);
});

test('an absent goal leaves the transcript fallback in charge', () => {
  const state = runsReducer(emptyRuns, { type: 'hello', message: hello([snapshot()]) });
  assert.equal(Object.hasOwn(state.goals, 'session-1'), false);
});

test('an absent goal does not erase one a live event already delivered', () => {
  let state = runsReducer(emptyRuns, {
    type: 'event',
    message: { type: 'goal_update', sessionId: 'session-1', goal },
  });
  state = runsReducer(state, { type: 'hello', message: hello([snapshot()]) });
  assert.deepEqual(state.goals['session-1'], goal);
});
