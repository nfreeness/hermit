import assert from 'node:assert/strict';
import test from 'node:test';
import type { GoalState, RunSnapshot } from '@hermit/protocol';
import { emptyRuns, runsReducer } from '../../web/src/state/runs.ts';

const goal: GoalState = { condition: '继续', active: true, setAt: 1 };

function snapshot(extra: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    runId: 'run-1',
    sessionId: 'session-1',
    cwd: '/work',
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    events: [],
    seq: 1,
    ...extra,
  };
}

test('run-snapshot replaces a known run, preserves local, and hydrates its goal', () => {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-1',
    uuid: 'turn-1',
    sessionId: 'session-1',
    cwd: '/work',
    text: 'hi',
    images: [],
    permissionMode: 'default',
  });
  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [
      snapshot({
        goal,
        events: [
          {
            type: 'user_item',
            runId: 'run-1',
            item: {
              kind: 'user',
              id: 'turn-1',
              turnId: 'turn-1',
              text: 'hi',
              timestamp: '2026-01-01T00:00:00.000Z',
            },
          },
        ],
      }),
    ],
  });
  assert.equal(state.runs['run-1']?.local, true);
  assert.equal(state.runs['run-1']?.items.length, 1);
  assert.deepEqual(state.order, ['run-1']);
  assert.deepEqual(state.goals['session-1'], goal);
});

test('an empty run-snapshot leaves other sessions untouched', () => {
  const state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-local',
    uuid: 'turn-2',
    sessionId: null,
    cwd: '/work',
    text: 'draft',
    images: [],
    permissionMode: 'default',
  });
  assert.equal(runsReducer(state, { type: 'run-snapshot', runs: [] }), state);
});

test('run-snapshot keeps earlier live items the bounded event log dropped', () => {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-long',
    uuid: 'turn-long',
    sessionId: 'session-long',
    cwd: '/work',
    text: '长任务',
    images: [],
    permissionMode: 'default',
  });
  state = runsReducer(state, {
    type: 'event',
    message: {
      type: 'assistant_started',
      runId: 'run-long',
      itemId: 'assistant-early',
      timestamp: '2026-01-01T00:00:01.000Z',
    },
  });
  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [
      snapshot({
        runId: 'run-long',
        sessionId: 'session-long',
        seq: 5,
        events: [
          {
            type: 'assistant_started',
            runId: 'run-long',
            itemId: 'assistant-late',
            timestamp: '2026-01-01T00:00:02.000Z',
          },
          {
            type: 'assistant_started',
            runId: 'run-long',
            itemId: 'assistant-early',
            timestamp: '2026-01-01T00:00:01.000Z',
          },
        ],
      }),
    ],
  });
  assert.deepEqual(
    state.runs['run-long']?.items.map((item) => item.id),
    ['turn-long', 'assistant-early', 'assistant-late'],
  );
});

const liveTask = {
  taskId: 'task-live',
  taskType: 'local_bash',
  description: 'serve',
  status: 'running' as const,
};
const pendingPermission = {
  requestId: 'permission-live',
  runId: 'run-live',
  backend: 'claude-code' as const,
  toolName: 'Bash',
  toolUseId: 'tool-live',
  input: { command: 'ls' },
};

function liveRunState() {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-live',
    uuid: 'turn-live',
    sessionId: 'session-live',
    cwd: '/work',
    text: '跑任务',
    images: [],
    permissionMode: 'default',
  });
  state = runsReducer(state, {
    type: 'event',
    message: { type: 'background_tasks', runId: 'run-live', sessionId: 'session-live', tasks: [liveTask] },
  });
  state = runsReducer(state, {
    type: 'event',
    message: {
      type: 'permission_request',
      runId: 'run-live',
      requestId: 'permission-live',
      backend: 'claude-code',
      toolName: 'Bash',
      toolUseId: 'tool-live',
      input: { command: 'ls' },
    },
  });
  state = runsReducer(state, {
    type: 'event',
    message: {
      type: 'question_request',
      runId: 'run-live',
      requestId: 'question-live',
      toolUseId: null,
      questions: [{ question: '选哪个？', header: '选择', multiSelect: false, options: [] }],
    },
  });
  state = runsReducer(state, {
    type: 'event',
    message: {
      type: 'approval_request',
      runId: 'run-live',
      approvals: [
        { id: 'approval-live', runId: 'run-live', kind: 'plan', payload: {}, createdAt: '2026-01-01T00:00:00.000Z' },
      ],
    },
  });
  return state;
}

test('run-snapshot keeps live collections when an older snapshot omits them', () => {
  let state = liveRunState();
  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [snapshot({ runId: 'run-live', sessionId: 'session-live', status: 'requires_action', events: [] })],
  });
  const run = state.runs['run-live'];
  assert.deepEqual(
    run?.tasks.map((task) => task.taskId),
    ['task-live'],
  );
  assert.equal(run?.backgroundTasks, 1);
  assert.deepEqual(
    run?.permissions.map((item) => item.requestId),
    ['permission-live'],
  );
  assert.deepEqual(
    run?.questions.map((item) => item.requestId),
    ['question-live'],
  );
  assert.deepEqual(
    run?.approvals.map((item) => item.id),
    ['approval-live'],
  );
});

test('run-snapshot applies authoritative live state from the server', () => {
  let state = liveRunState();
  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [
      snapshot({
        runId: 'run-live',
        sessionId: 'session-live',
        status: 'requires_action',
        events: [],
        tasks: [],
        permissions: [pendingPermission],
        questions: [],
        approvals: [],
        aborted: true,
      }),
    ],
  });
  const run = state.runs['run-live'];
  assert.deepEqual(run?.tasks, []);
  assert.equal(run?.backgroundTasks, 0);
  assert.deepEqual(run?.permissions, [pendingPermission]);
  assert.deepEqual(run?.questions, []);
  assert.deepEqual(run?.approvals, []);
  assert.equal(run?.aborted, true);
});

test('an idle snapshot settles running tasks even when it carries tasks', () => {
  let state = liveRunState();
  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [
      snapshot({
        runId: 'run-live',
        sessionId: 'session-live',
        status: 'idle',
        events: [],
        tasks: [liveTask],
      }),
    ],
  });
  const run = state.runs['run-live'];
  assert.equal(run?.ended, true);
  assert.equal(run?.tasks[0]?.status, 'stopped');
  assert.equal(run?.tasks[0]?.endedAt !== null && run?.tasks[0]?.endedAt !== undefined, true);
  assert.equal(run?.backgroundTasks, 0);
});

test('hello keeps local for edit restore but clears background streaming ownership', () => {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-1',
    uuid: 'turn-1',
    sessionId: 'session-1',
    cwd: '/work',
    text: 'hi',
    images: [],
    permissionMode: 'default',
  });
  assert.equal(state.runs['run-1']?.streaming, true);
  state = runsReducer(state, {
    type: 'hello',
    message: {
      type: 'hello',
      tokenRequired: false,
      revision: 1,
      runs: [snapshot()],
      approvals: [],
      questions: [],
      models: {},
      telemetry: {},
    } as never,
  });
  assert.equal(state.runs['run-1']?.local, true);
  assert.equal(state.runs['run-1']?.streaming, undefined);
});

test('a truncated hello merges the new tail with items this window already has', () => {
  const context = { usedTokens: 1200, maxTokens: 200000, percentage: 0.6 };
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-1',
    uuid: 'turn-1',
    sessionId: 'session-1',
    cwd: '/work',
    text: 'hi',
    images: [],
    permissionMode: 'default',
  });
  state = runsReducer(state, {
    type: 'event',
    message: {
      type: 'assistant_started',
      runId: 'run-1',
      itemId: 'assistant-early',
      timestamp: '2026-01-01T00:00:01.000Z',
    },
  });
  assert.deepEqual(
    state.runs['run-1']?.items.map((item) => item.id),
    ['turn-1', 'assistant-early'],
  );
  assert.equal(state.runs['run-1']?.streaming, true);

  state = runsReducer(state, {
    type: 'hello',
    message: {
      type: 'hello',
      tokenRequired: false,
      revision: 2,
      runs: [
        snapshot({
          runId: 'run-1',
          sessionId: 'session-1',
          status: 'requires_action',
          truncated: true,
          goal,
          context,
          permissionMode: 'plan',
          model: 'model-x',
          effort: 'high',
          tasks: [liveTask],
          seedItems: [
            {
              kind: 'user',
              id: 'turn-1',
              turnId: 'turn-1',
              text: 'hi',
              timestamp: '2026-01-01T00:00:00.000Z',
            },
          ],
          events: [
            {
              type: 'assistant_started',
              runId: 'run-1',
              itemId: 'assistant-late',
              timestamp: '2026-01-01T00:00:02.000Z',
            },
          ],
        }),
      ],
      approvals: [],
      questions: [],
      models: {},
      telemetry: {},
    } as never,
  });
  const run = state.runs['run-1'];
  assert.deepEqual(
    run?.items.map((item) => item.id),
    ['turn-1', 'assistant-early', 'assistant-late'],
  );
  assert.equal(run?.local, true);
  assert.equal(run?.streaming, undefined);
  assert.equal(run?.status, 'requires_action');
  assert.equal(run?.permissionMode, 'plan');
  assert.equal(run?.model, 'model-x');
  assert.equal(run?.effort, 'high');
  assert.deepEqual(run?.tasks, [liveTask]);
  assert.deepEqual(state.goals['session-1'], goal);
  assert.deepEqual(state.contexts['session-1'], context);
});

test('a truncated hello without prior state builds the run from metadata and tail items', () => {
  const context = { usedTokens: 10, maxTokens: 100, percentage: 0.1 };
  const state = runsReducer(emptyRuns, {
    type: 'hello',
    message: {
      type: 'hello',
      tokenRequired: false,
      revision: 1,
      runs: [
        snapshot({
          runId: 'run-new',
          sessionId: 'session-new',
          status: 'running',
          truncated: true,
          goalPending: true,
          context,
          seedItems: [
            {
              kind: 'user',
              id: 'turn-new',
              turnId: 'turn-new',
              text: 'prompt',
              timestamp: '2026-01-01T00:00:00.000Z',
            },
          ],
          events: [
            {
              type: 'assistant_started',
              runId: 'run-new',
              itemId: 'assistant-tail',
              timestamp: '2026-01-01T00:00:01.000Z',
            },
          ],
        }),
      ],
      approvals: [],
      questions: [],
      models: {},
      telemetry: {},
    } as never,
  });
  assert.deepEqual(
    state.runs['run-new']?.items.map((item) => item.id),
    ['turn-new', 'assistant-tail'],
  );
  assert.equal(state.runs['run-new']?.status, 'running');
  assert.equal(state.goals['session-new'], undefined);
  assert.equal(state.goalPending['session-new'], true);
  assert.deepEqual(state.contexts['session-new'], context);
});

test('a non-truncated hello keeps whole-snapshot replacement for items', () => {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-1',
    uuid: 'turn-1',
    sessionId: 'session-1',
    cwd: '/work',
    text: 'hi',
    images: [],
    permissionMode: 'default',
  });
  state = runsReducer(state, {
    type: 'event',
    message: {
      type: 'assistant_started',
      runId: 'run-1',
      itemId: 'assistant-early',
      timestamp: '2026-01-01T00:00:01.000Z',
    },
  });
  state = runsReducer(state, {
    type: 'hello',
    message: {
      type: 'hello',
      tokenRequired: false,
      revision: 1,
      runs: [
        snapshot({
          runId: 'run-1',
          sessionId: 'session-1',
          events: [
            {
              type: 'assistant_started',
              runId: 'run-1',
              itemId: 'assistant-only',
              timestamp: '2026-01-01T00:00:02.000Z',
            },
          ],
        }),
      ],
      approvals: [],
      questions: [],
      models: {},
      telemetry: {},
    } as never,
  });
  assert.deepEqual(
    state.runs['run-1']?.items.map((item) => item.id),
    ['assistant-only'],
  );
  assert.equal(state.runs['run-1']?.local, true);
  assert.equal(state.runs['run-1']?.streaming, undefined);
});

test('a truncated run-snapshot merges items and keeps omitted live collections', () => {
  let state = liveRunState();
  state = runsReducer(state, {
    type: 'event',
    message: {
      type: 'assistant_started',
      runId: 'run-live',
      itemId: 'assistant-early',
      timestamp: '2026-01-02T00:00:01.000Z',
    },
  });
  state = runsReducer(state, {
    type: 'run-snapshot',
    runs: [
      snapshot({
        runId: 'run-live',
        sessionId: 'session-live',
        status: 'requires_action',
        truncated: true,
        events: [
          {
            type: 'assistant_started',
            runId: 'run-live',
            itemId: 'assistant-late',
            timestamp: '2026-01-02T00:00:02.000Z',
          },
        ],
      }),
    ],
  });
  const run = state.runs['run-live'];
  assert.deepEqual(
    run?.items.map((item) => item.id),
    ['turn-live', 'assistant-early', 'assistant-late'],
  );
  assert.equal(run?.local, true);
  assert.deepEqual(
    run?.tasks.map((task) => task.taskId),
    ['task-live'],
  );
  assert.deepEqual(
    run?.permissions.map((item) => item.requestId),
    ['permission-live'],
  );
  assert.deepEqual(
    run?.questions.map((item) => item.requestId),
    ['question-live'],
  );
  assert.deepEqual(
    run?.approvals.map((item) => item.id),
    ['approval-live'],
  );
});

test('run-snapshot and hello hydrate context usage for a live session', () => {
  const context = { usedTokens: 1200, maxTokens: 200000, percentage: 0.6 };
  let state = runsReducer(emptyRuns, {
    type: 'run-snapshot',
    runs: [snapshot({ sessionId: 'session-ctx', context })],
  });
  assert.deepEqual(state.contexts['session-ctx'], context);

  state = runsReducer(emptyRuns, {
    type: 'hello',
    message: {
      type: 'hello',
      tokenRequired: false,
      revision: 3,
      runs: [snapshot({ sessionId: 'session-hello', context })],
      approvals: [],
      questions: [],
      models: {},
      telemetry: {},
    } as never,
  });
  assert.deepEqual(state.contexts['session-hello'], context);
});
