import assert from 'node:assert/strict';
import test from 'node:test';
import type { GoalState } from '@hermit/protocol';
import { emptyRuns, runsReducer } from '../../web/src/state/runs.ts';

const goal: GoalState = { condition: '所有测试通过', active: true };

test('a live event that landed during the read wins over its snapshot', () => {
  // The restore carries the epoch the request saw when it started. A live
  // event applied in between is newer and keeps its value, even when the read
  // says "cleared".
  const live = runsReducer(emptyRuns, {
    type: 'event',
    message: { type: 'goal_update', sessionId: 's1', goal: null },
  });
  assert.equal(runsReducer(live, { type: 'goal-restore', sessionId: 's1', goal, epoch: 0 }), live);
  // The same read after that event (epoch 1) is authoritative.
  assert.deepEqual(runsReducer(live, { type: 'goal-restore', sessionId: 's1', goal, epoch: 1 }).goals.s1, goal);
});

test('a transcript detail does not invalidate a goal restore in flight', () => {
  // The native goal read carries the live epoch it saw at request time. A
  // fresh transcript detail racing it writes a goal and bumps `goalEpoch`, but
  // it is not authoritative for a native target: the live counter and the
  // restore result stay intact.
  const nativeGoal: GoalState = { condition: '等外部依赖恢复', active: true, paused: true, blocked: true, setAt: 2 };
  let state = runsReducer(emptyRuns, {
    type: 'detail-goal',
    sessionId: 's-detail-race',
    goal: null,
    connection: 0,
    epoch: 0,
    transcript: true,
  });
  assert.equal(state.goals['s-detail-race'], null);
  assert.equal(state.goalEpoch['s-detail-race'], 1);
  assert.equal(state.goalLiveEpoch['s-detail-race'], undefined);
  state = runsReducer(state, { type: 'goal-restore', sessionId: 's-detail-race', goal: nativeGoal, epoch: 0 });
  assert.deepEqual(state.goals['s-detail-race'], nativeGoal);
});

test('a restore bumps the epoch so only a newer read replaces it', () => {
  // A stale `goals` entry is not evidence that a live event arrived after this
  // read; the runtime is the authority for a read no event raced. A restore
  // itself is a target transition, so a newer read must carry the new epoch.
  const stale = runsReducer(emptyRuns, { type: 'goal-restore', sessionId: 's2', goal, epoch: 0 });
  assert.equal(stale.goalEpoch.s2, 1);
  assert.deepEqual(runsReducer(stale, { type: 'goal-restore', sessionId: 's2', goal: null, epoch: 0 }), stale);
  const cleared = runsReducer(stale, { type: 'goal-restore', sessionId: 's2', goal: null, epoch: 1 });
  assert.equal(cleared.goals.s2, null);
});

test('a restored clear is recorded, so the transcript fallback stays off', () => {
  // null is an answer, not "unknown": the runtime has no goal, and a completed
  // goal in the transcript must not resurrect the bar.
  const cleared = runsReducer(emptyRuns, { type: 'goal-restore', sessionId: 's3', goal: null, epoch: 0 });
  assert.equal(Object.hasOwn(cleared.goals, 's3'), true);
  assert.equal(cleared.goals.s3, null);
});

test('hello bumps the epoch so a read already on the wire cannot overwrite it', () => {
  // The snapshot is newer than an HTTP read that started before the reconnect;
  // its explicit goal therefore invalidates that read's epoch.
  const hello = runsReducer(emptyRuns, {
    type: 'hello',
    message: {
      type: 'hello',
      tokenRequired: false,
      revision: 0,
      runs: [
        {
          runId: 'r1',
          sessionId: 's4',
          cwd: '/tmp',
          startedAt: new Date(0).toISOString(),
          status: 'running',
          events: [],
          goal: null,
        },
      ],
      approvals: [],
      questions: [],
      telemetry: null,
      models: {},
      queues: [],
      interrupted: [],
    } as never,
  });
  assert.equal(hello.goalEpoch.s4, 1);
  assert.equal(hello.helloSeq, 1);
  assert.equal(hello.goals.s4, null);
});
