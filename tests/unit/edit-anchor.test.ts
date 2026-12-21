import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, ServerMsg } from '@hermit/protocol';
import {
  editAnchorForSession,
  emptyRuns,
  mergeItems,
  runItemsForSession,
  runsReducer,
  trimFromEdit,
} from '../../web/src/state/runs.ts';
import { descFromItem, mergeViewRows } from '../../web/src/state/rowDesc.ts';

function user(id: string, text = 'hi', extra: Record<string, unknown> = {}): Item {
  return {
    kind: 'user',
    id,
    text,
    timestamp: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

/** Build a run the way the window that sent it does. */
function startLocalRun(
  state: ReturnType<typeof runsReducer>,
  options: {
    runId: string;
    sessionId: string;
    uuid: string;
    text?: string;
    editFrom?: string;
    editFromAt?: string;
  },
) {
  return runsReducer(state, {
    type: 'local-run',
    runId: options.runId,
    uuid: options.uuid,
    sessionId: options.sessionId,
    cwd: '/tmp/project',
    text: options.text ?? 'hi',
    images: [],
    permissionMode: 'default',
    ...(options.editFrom ? { editFrom: options.editFrom } : {}),
    ...(options.editFromAt ? { editFromAt: options.editFromAt } : {}),
  });
}

test('trimFromEdit drops the edited row and everything after it', () => {
  const items = [user('a'), user('b'), user('c')];
  assert.deepEqual(
    trimFromEdit(items, 'b').map((item) => item.id),
    ['a'],
  );
  assert.deepEqual(
    trimFromEdit(items, 'a').map((item) => item.id),
    [],
  );
  assert.deepEqual(
    trimFromEdit(items, 'c').map((item) => item.id),
    ['a', 'b'],
  );
});

test('trimFromEdit leaves an already-switched transcript untouched', () => {
  const items = [user('a'), user('b')];
  // Same array instance: App.tsx uses identity to know nothing was trimmed.
  assert.equal(trimFromEdit(items, 'gone'), items);
  assert.equal(trimFromEdit([], 'a').length, 0);
});

test('a window without the edited row cuts the old branch by timestamp', () => {
  const at = (id: string, timestamp: string): Item => user(id, id, { timestamp });
  // The window starts inside the old branch: everything after the edit point
  // (including its later turns) must go even though the row itself is absent.
  const tail = [
    at('old-a', '2026-01-01T00:01:00.000Z'),
    at('old-b', '2026-01-01T00:02:00.000Z'),
    at('old-c', '2026-01-01T00:03:00.000Z'),
  ];
  assert.deepEqual(
    trimFromEdit(tail, 'gone', '2026-01-01T00:02:00.000Z').map((item) => item.id),
    ['old-a'],
  );
  // A window entirely before the edit point is untouched.
  assert.equal(trimFromEdit(tail, 'gone', '2026-01-01T00:05:00.000Z'), tail);
  // A window entirely after it is dropped.
  assert.deepEqual(trimFromEdit(tail, 'gone', '2026-01-01T00:00:30.000Z'), []);
});

test('editAnchorForSession finds the latest edit run in the session', () => {
  let state = emptyRuns;
  state = startLocalRun(state, { runId: 'r1', sessionId: 's1', uuid: 'u1' });
  state = startLocalRun(state, {
    runId: 'r2',
    sessionId: 's1',
    uuid: 'u2',
    editFrom: 'u1',
    editFromAt: '2026-01-01T00:00:00.000Z',
  });
  state = startLocalRun(state, { runId: 'r3', sessionId: 's2', uuid: 'u3', editFrom: 'x' });
  state = startLocalRun(state, { runId: 'r4', sessionId: 's1', uuid: 'u4' });
  assert.deepEqual(editAnchorForSession(state, 's1'), {
    runId: 'r2',
    editFrom: 'u1',
    editFromAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(editAnchorForSession(state, 's2'), { runId: 'r3', editFrom: 'x' });
  assert.equal(editAnchorForSession(state, 'missing'), null);
  assert.equal(editAnchorForSession(state, null), null);
});

test('runItemsForSession merges the anchor run and later runs only', () => {
  let state = emptyRuns;
  state = startLocalRun(state, { runId: 'old', sessionId: 's1', uuid: 'u-old' });
  state = startLocalRun(state, {
    runId: 'edit',
    sessionId: 's1',
    uuid: 'u-new',
    text: 'new',
    editFrom: 'u-old',
  });
  state = startLocalRun(state, { runId: 'other', sessionId: 's2', uuid: 'u-other' });
  state = startLocalRun(state, { runId: 'after', sessionId: 's1', uuid: 'u-after' });
  state = startLocalRun(state, {
    runId: 'superseded',
    sessionId: 's1',
    uuid: 'u-superseded',
    editFrom: 'u-new',
  });

  const merged = runItemsForSession(state, 's1', 'edit', 'u-old');
  // The run before the anchor and a run replacing a different prompt stay out.
  assert.deepEqual(
    merged.map((item) => item.id),
    ['u-new', 'u-after'],
  );
  assert.deepEqual(runItemsForSession(state, 's1', 'missing', 'u-old'), []);
  assert.deepEqual(runItemsForSession(state, null, 'edit', 'u-old'), []);
});

test('runItemsForSession dedupes items shared by two runs', () => {
  let state = emptyRuns;
  state = startLocalRun(state, {
    runId: 'edit',
    sessionId: 's1',
    uuid: 'u-new',
    editFrom: 'u-old',
  });
  state = startLocalRun(state, { runId: 'after', sessionId: 's1', uuid: 'u-new' });
  const merged = runItemsForSession(state, 's1', 'edit', 'u-old');
  assert.deepEqual(
    merged.map((item) => item.id),
    ['u-new'],
  );
});

test('mergeItems keeps a same-text prompt under a different id while anchored', () => {
  const detail = [user('old-row', 'same words')];
  const live = [user('new-row', 'same words')];
  assert.equal(mergeItems(detail, live).length, 1);
  assert.deepEqual(
    mergeItems(detail, live, { userDedupe: 'id' }).map((item) => item.id),
    ['old-row', 'new-row'],
  );
});

test('mergeItems still drops the same row by id under either mode', () => {
  const detail = [user('row', 'same words')];
  const live = [user('row', 'same words', { timestamp: '2026-01-01T00:01:00.000Z' })];
  assert.equal(mergeItems(detail, live).length, 1);
  assert.equal(mergeItems(detail, live, { userDedupe: 'id' }).length, 1);
});

test('mergeViewRows keeps a same-text prompt under a different id while anchored', () => {
  const oldDetail = { ...user('old-row', 'same words'), turnId: 'T_old' };
  const newPrompt = { ...user('new-row', 'same words'), turnId: 'T_new' };
  const detailRows = [oldDetail].map((entry) => descFromItem(entry));
  const liveRows = [{ runId: 'r1', desc: descFromItem(newPrompt) }];
  assert.deepEqual(
    mergeViewRows(detailRows, liveRows, { currentTurnId: 'T_new', userDedupe: 'id' }).map((row) => row.key),
    ['old-row', 'new-row'],
  );
  // The anchored path still honors the dedupe mode for same-content prompts.
  assert.deepEqual(
    mergeViewRows([descFromItem(user('T_old', 'same words'))], liveRows, {
      currentTurnId: 'T_new',
      userDedupe: 'content',
    }).map((row) => row.key),
    ['T_old'],
  );
});

test('hello replays seedItems when the event log no longer has the prompt', () => {
  const seed = user('turn-1', 'edited prompt');
  const hello = {
    type: 'hello',
    tokenRequired: false,
    revision: 1,
    runs: [
      {
        runId: 'r1',
        sessionId: 's1',
        cwd: '/tmp/project',
        startedAt: '2026-01-01T00:00:00.000Z',
        status: 'running',
        editFrom: 'old-row',
        seedItems: [seed],
        events: [],
        seq: 0,
      },
    ],
    approvals: [],
    questions: [],
    telemetry: null,
    models: {},
  } as unknown as Extract<ServerMsg, { type: 'hello' }>;
  const next = runsReducer(emptyRuns, { type: 'hello', message: hello });
  assert.deepEqual(
    next.runs.r1.items.map((item) => item.id),
    ['turn-1'],
  );
  assert.equal(next.runs.r1.editFrom, 'old-row');
  assert.equal(next.runs.r1.local, undefined);
});

test('hello does not duplicate a seed the event log already replayed', () => {
  const seed = user('turn-1', 'edited prompt');
  const hello = {
    type: 'hello',
    tokenRequired: false,
    revision: 1,
    runs: [
      {
        runId: 'r1',
        sessionId: 's1',
        cwd: '/tmp/project',
        startedAt: '2026-01-01T00:00:00.000Z',
        status: 'running',
        seedItems: [seed],
        events: [{ type: 'user_item', runId: 'r1', item: seed }],
        seq: 1,
      },
    ],
    approvals: [],
    questions: [],
    telemetry: null,
    models: {},
  } as unknown as Extract<ServerMsg, { type: 'hello' }>;
  const next = runsReducer(emptyRuns, { type: 'hello', message: hello });
  assert.deepEqual(
    next.runs.r1.items.map((item) => item.id),
    ['turn-1'],
  );
});

test('hello keeps the sending window local, so only it restores a rejection', () => {
  const local = startLocalRun(emptyRuns, { runId: 'r1', sessionId: 's1', uuid: 'u1' });
  const hello = {
    type: 'hello',
    tokenRequired: false,
    revision: 1,
    runs: [
      {
        runId: 'r1',
        sessionId: 's1',
        cwd: '/tmp/project',
        startedAt: '2026-01-01T00:00:00.000Z',
        status: 'running',
        events: [],
        seq: 0,
      },
    ],
    approvals: [],
    questions: [],
    telemetry: null,
    models: {},
  } as unknown as Extract<ServerMsg, { type: 'hello' }>;
  const next = runsReducer(local, { type: 'hello', message: hello });
  assert.equal(next.runs.r1.local, true);
});

test('a rejected edit drops the run, so the old branch comes back', () => {
  const local = startLocalRun(emptyRuns, {
    runId: 'r1',
    sessionId: 's1',
    uuid: 'u1',
    editFrom: 'old-row',
  });
  const next = runsReducer(local, {
    type: 'event',
    message: {
      type: 'error',
      runId: 'r1',
      message: 'edit failed',
      code: 'edit_confirm_failed',
      rejected: true,
    } as unknown as ServerMsg,
  });
  assert.deepEqual(next.runs, {});
  assert.deepEqual(next.order, []);
});

test('run_status carries the anchor and never clears it early', () => {
  let state = startLocalRun(emptyRuns, {
    runId: 'r1',
    sessionId: 's1',
    uuid: 'u1',
    editFrom: 'old-row',
  });
  state = runsReducer(state, {
    type: 'event',
    message: {
      type: 'run_status',
      runId: 'r1',
      sessionId: 's1',
      state: 'running',
      queuedCount: 0,
    } as unknown as ServerMsg,
  });
  assert.equal(state.runs.r1.editFrom, 'old-row');
});

test('a hook notice written to the transcript replaces its live copy in place', () => {
  // The live run and the transcript describe the same hook event, so the
  // notice must not appear twice or get pushed below a later prompt.
  const notice: Item = {
    kind: 'notice',
    id: 'hook-1',
    timestamp: '2026-01-01T00:00:01.000Z',
    text: 'Stop says: warning',
    level: 'info',
  };
  const detail = [user('u1'), notice, user('u2')];
  const live = [notice, user('u2')];

  const merged = mergeItems(detail, live, { userDedupe: 'id' });
  assert.deepEqual(
    merged.map((item) => item.id),
    ['u1', 'hook-1', 'u2'],
  );
});
