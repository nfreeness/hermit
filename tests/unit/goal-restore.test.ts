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

test('an old key from an earlier read does not block a newer restore', () => {
  // A stale `goals` entry is not evidence that a live event arrived after this
  // read; the runtime is the authority for a read no event raced.
  const stale = runsReducer(emptyRuns, { type: 'goal-restore', sessionId: 's2', goal, epoch: 0 });
  const cleared = runsReducer(stale, { type: 'goal-restore', sessionId: 's2', goal: null, epoch: 0 });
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
