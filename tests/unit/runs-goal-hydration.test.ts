import assert from 'node:assert/strict';
import test from 'node:test';
import type { GoalState, RunSnapshot, ServerMsg } from '@hermit/protocol';
import { emptyRuns, goalForSession, runsReducer } from '../../web/src/state/runs.ts';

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

test('hello replaces pending goals and records an awaiting gate', () => {
  let state = runsReducer(emptyRuns, {
    type: 'event',
    message: { type: 'goal_update', sessionId: 'session-1', goal },
  });
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'goal_state', sessionId: 'session-1', pending: true, hasGoal: false },
  });
  assert.equal(goalForSession(state, 'session-1'), null);
  state = runsReducer(state, {
    type: 'hello',
    message: { ...hello([snapshot()]), goalPending: ['session-2'] },
  });
  assert.deepEqual(state.goalPending, { 'session-2': true });
  assert.equal(goalForSession(state, 'session-2'), null);
  // Session-1 lost its pending status but has no confirmed source this connection.
  assert.equal(goalForSession(state, 'session-1'), null);
  assert.equal(Object.hasOwn(state.goalAwaiting, 'session-1'), true);
});

test('goal_state three states and paired confirmation update the selector', () => {
  let state = runsReducer(emptyRuns, {
    type: 'event',
    message: { type: 'goal_update', sessionId: 'session-1', goal },
  });
  const epochBefore = state.goalEpoch['session-1'] ?? 0;
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'goal_state', sessionId: 'session-1', pending: true, hasGoal: false },
  });
  assert.equal(goalForSession(state, 'session-1'), null);
  assert.equal(state.goalEpoch['session-1'], epochBefore + 1);

  state = runsReducer(state, {
    type: 'event',
    message: { type: 'goal_state', sessionId: 'session-1', pending: false, hasGoal: false },
  });
  assert.equal(goalForSession(state, 'session-1'), null);
  assert.equal(Object.hasOwn(state.goals, 'session-1'), false);
  assert.equal(state.goalPending['session-1'], undefined);
  assert.equal(state.goalAwaiting['session-1'], true);

  const nextGoal: GoalState = { condition: '新条件', active: true, setAt: 2 };
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'goal_state', sessionId: 'session-1', pending: false, hasGoal: true, goal: nextGoal },
  });
  assert.deepEqual(goalForSession(state, 'session-1'), nextGoal);
  assert.equal(state.goalAwaiting['session-1'], undefined);
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'goal_update', sessionId: 'session-1', goal: nextGoal },
  });
  assert.deepEqual(goalForSession(state, 'session-1'), nextGoal);
});

test('an in-flight fresh detail is discarded after a goal frame changes the epoch', () => {
  let state = runsReducer(emptyRuns, { type: 'hello', message: hello([snapshot()]) });
  const sid = 'session-1';
  const connection = state.helloSeq;
  const staleEpoch = state.goalEpoch[sid] ?? 0;
  const oldGoal: GoalState = { condition: '旧详情', active: true, setAt: 1 };
  const newGoal: GoalState = { condition: '新详情', active: true, setAt: 2 };
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'goal_state', sessionId: sid, pending: false, hasGoal: true, goal: newGoal },
  });
  state = runsReducer(state, {
    type: 'detail-goal',
    sessionId: sid,
    goal: oldGoal,
    connection,
    epoch: staleEpoch,
    transcript: true,
  });
  assert.deepEqual(goalForSession(state, sid), newGoal);

  // A detail started after the frame carries the new epoch and applies.
  const freshConnection = state.helloSeq;
  const freshEpoch = state.goalEpoch[sid] ?? 0;
  state = runsReducer(state, {
    type: 'detail-goal',
    sessionId: sid,
    goal: oldGoal,
    connection: freshConnection,
    epoch: freshEpoch,
    transcript: true,
  });
  assert.deepEqual(goalForSession(state, sid), oldGoal);
  assert.equal(state.goalEpoch[sid], freshEpoch + 1);

  // Native detail never writes a goal.
  const after = runsReducer(state, {
    type: 'detail-goal',
    sessionId: sid,
    goal: null,
    connection: freshConnection,
    epoch: state.goalEpoch[sid] ?? 0,
    transcript: false,
  });
  assert.equal(after, state);
});

test('a fresh detail started after hello writes the goal and clears awaiting without a viewing frame', () => {
  // Hello with no goal in any run snapshot leaves the session awaiting a
  // fresh detail (the background/second-window reconnect path).
  let state = runsReducer(emptyRuns, { type: 'hello', message: hello([snapshot()]) });
  const sid = 'session-1';
  assert.equal(state.goalAwaiting[sid], true);
  assert.equal(goalForSession(state, sid), null);

  // An in-flight detail stamped before the hello is still discarded.
  state = runsReducer(state, {
    type: 'detail-goal',
    sessionId: sid,
    goal: { condition: '旧连接', active: true, setAt: 1 },
    connection: state.helloSeq - 1,
    epoch: (state.goalEpoch[sid] ?? 0) - 1,
    transcript: true,
  });
  assert.equal(state.goalAwaiting[sid], true);
  assert.equal(goalForSession(state, sid), null);

  // A detail started after the hello reads the new connection and epoch.
  const fresh: GoalState = { condition: '重连后的目标', active: true, setAt: 2 };
  state = runsReducer(state, {
    type: 'detail-goal',
    sessionId: sid,
    goal: fresh,
    connection: state.helloSeq,
    epoch: state.goalEpoch[sid] ?? 0,
    transcript: true,
  });
  assert.deepEqual(goalForSession(state, sid), fresh);
  assert.equal(state.goalAwaiting[sid], undefined);
});

test('goal hasGoal:false hides a run-snapshot goal without erasing storage', () => {
  let state = runsReducer(emptyRuns, { type: 'run-snapshot', runs: [snapshot({ goal })] });
  assert.deepEqual(goalForSession(state, 'session-1'), goal);
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'goal_state', sessionId: 'session-1', pending: false, hasGoal: false },
  });
  assert.equal(goalForSession(state, 'session-1'), null);
  assert.equal(Object.hasOwn(state.goals, 'session-1'), true);
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'goal_state', sessionId: 'session-1', pending: false, hasGoal: true, goal: null },
  });
  assert.equal(goalForSession(state, 'session-1'), null);
  assert.equal(state.goals['session-1'], null);
  assert.equal(state.goalAwaiting['session-1'], undefined);
});

test('a run snapshot with goalPending hides the goal until confirmation', () => {
  let state = runsReducer(emptyRuns, { type: 'run-snapshot', runs: [snapshot({ goal })] });
  state = runsReducer(state, { type: 'run-snapshot', runs: [snapshot({ goalPending: true })] });
  assert.equal(goalForSession(state, 'session-1'), null);
  assert.equal(Object.hasOwn(state.goals, 'session-1'), false);
  state = runsReducer(state, { type: 'run-snapshot', runs: [snapshot({ goal: goal })] });
  assert.deepEqual(goalForSession(state, 'session-1'), goal);
});

test('cold-start native detail null does not clear a goal restore or bump its epoch', () => {
  const sid = 'session-native-cold';
  const nativeGoal: GoalState = { condition: '等外部依赖恢复', active: true, paused: true, blocked: true, setAt: 1 };
  // Cold start: `/api/backends` is not loaded yet and the draft runtime differs;
  // the commit-time capability check refuses to write a native detail's null.
  let state = runsReducer(emptyRuns, { type: 'hello', message: hello([snapshot()]) });
  const restoreEpoch = state.goalLiveEpoch[sid] ?? 0;
  const detailEpoch = state.goalEpoch[sid] ?? 0;
  const afterDetail = runsReducer(state, {
    type: 'detail-goal',
    sessionId: sid,
    goal: null,
    connection: state.helloSeq,
    epoch: detailEpoch,
    transcript: false,
  });
  assert.equal(afterDetail, state);
  assert.equal(afterDetail.goalEpoch[sid] ?? 0, detailEpoch);
  assert.equal(afterDetail.goalLiveEpoch[sid] ?? 0, restoreEpoch);
  state = runsReducer(state, { type: 'goal-restore', sessionId: sid, goal: nativeGoal, epoch: restoreEpoch });
  assert.deepEqual(goalForSession(state, sid), nativeGoal);
});
