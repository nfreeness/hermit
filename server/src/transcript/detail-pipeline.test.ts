import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo, Item, SessionDetail, SessionSummary } from '@hermit/protocol';
import {
  arrayDetailSource,
  buildDetailResponse,
  buildDetailResponseFromSource,
  type DetailItemSource,
} from './detail-pipeline.js';
import { mergeSummaryFromSnapshot, type TranscriptDynamicSnapshot } from './detail-merge.js';

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    projectId: 'proj',
    projectPath: '/repo',
    backend: 'claude-code',
    title: 'Session',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:05:00.000Z',
    messageCount: 4,
    model: 'claude-sonnet-5-5',
    permissionMode: 'default',
    costUsd: null,
    size: 200,
    turnEnded: true,
    ...overrides,
  };
}

function snapshot(overrides: Partial<TranscriptDynamicSnapshot> = {}): TranscriptDynamicSnapshot {
  return {
    state: {},
    external: null,
    run: { isWorking: false, isRunning: false, runStartedAt: null, sessionActivity: null, taskSnapshot: null },
    promptBinding: null,
    liveActivity: null,
    taskInventory: null,
    projectionListed: true,
    originSummary: null,
    live: false,
    ownerStartedAt: null,
    recordedBackend: 'claude-code',
    ...overrides,
  };
}

function user(id: string, turnId: string, text = 'hi'): Item {
  return { id, kind: 'user', turnId, timestamp: '2026-01-01T00:00:00.000Z', text } as unknown as Item;
}

function assistant(id: string, turnId: string, blocks: unknown[] = [{ kind: 'text', text: 'answer' }]): Item {
  return {
    id,
    kind: 'assistant',
    turnId,
    timestamp: '2026-01-01T00:00:01.000Z',
    model: 'claude-sonnet-5-5',
    blocks,
  } as unknown as Item;
}

function task(taskId: string, status: BackgroundTaskInfo['status']): BackgroundTaskInfo {
  return {
    taskId,
    status,
    description: taskId,
    taskType: 'local_bash',
    startedAt: '2026-01-01T00:00:00.000Z',
    ...(status === 'running' ? {} : { endedAt: '2026-01-01T00:01:00.000Z' }),
  } as BackgroundTaskInfo;
}

test('projection-lag external waiting and task settlement fields match the captured snapshot', () => {
  const base = summary({ running: false, held: false, turnEnded: false });
  const items = [user('u1', 't1'), assistant('a1', 't1')];
  const waitingExternal = {
    alive: true,
    busy: false,
    held: true,
    source: 'terminal',
    pid: 42,
    statusUpdatedAt: 1000,
    waitingFor: 'permission prompt',
    startedAt: 500,
  };
  const episode = '42:1000:permission prompt';
  const table: {
    name: string;
    snap: TranscriptDynamicSnapshot;
    expected: Record<string, unknown>;
  }[] = [
    {
      name: 'external waiting unacked',
      snap: snapshot({ external: waitingExternal }),
      expected: {
        running: false,
        held: true,
        heldBy: 'terminal',
        runningSource: 'terminal',
        waitingEpisode: episode,
        waitingAcked: false,
      },
    },
    {
      name: 'external waiting acked',
      snap: snapshot({ external: waitingExternal, state: { waitingAck: episode } }),
      expected: { waitingEpisode: episode, waitingAcked: true, heldBy: 'terminal' },
    },
    {
      name: 'external waiting suppressed while running',
      snap: snapshot({
        external: { ...waitingExternal, busy: true },
        state: { waitingAck: episode },
      }),
      expected: { running: true, held: true, heldBy: 'terminal', waitingEpisode: undefined, waitingAcked: undefined },
    },
    {
      name: 'hermit run owns waiting fields',
      snap: snapshot({
        run: {
          isWorking: true,
          isRunning: true,
          runStartedAt: '2026-01-01T00:02:00.000Z',
          sessionActivity: null,
          taskSnapshot: null,
        },
        external: waitingExternal,
        state: { waitingAck: episode },
      }),
      expected: {
        running: true,
        held: true,
        heldBy: 'hermit',
        runningSource: 'hermit',
        waitingEpisode: undefined,
        waitingAcked: undefined,
      },
    },
  ];
  for (const row of table) {
    const response = buildDetailResponse({ summary: base, items, turns: [] }, row.snap, {});
    for (const [key, value] of Object.entries(row.expected)) {
      assert.deepEqual((response.summary as unknown as Record<string, unknown>)[key], value, `${row.name}: ${key}`);
    }
  }

  // Task settlement: persisted running inventory is stale when no writer is
  // live, live while a run is running, and live task snapshots win.
  const storedTask = task('task-1', 'running');
  const stale = buildDetailResponse(
    { summary: base, items, turns: [] },
    snapshot({ taskInventory: { tasks: [storedTask], updatedAt: '2026-01-01T00:00:00.000Z' } }),
    {},
  ) as SessionDetail;
  assert.equal(stale.tasksStale, true);
  assert.equal(stale.tasks?.[0]?.status, 'unknown');

  const liveRun = buildDetailResponse(
    { summary: base, items, turns: [] },
    snapshot({
      live: true,
      run: {
        isWorking: true,
        isRunning: true,
        runStartedAt: '2026-01-01T00:02:00.000Z',
        sessionActivity: null,
        taskSnapshot: null,
      },
      taskInventory: { tasks: [storedTask], updatedAt: '2026-01-01T00:00:00.000Z' },
    }),
    {},
  ) as SessionDetail;
  assert.notEqual(liveRun.tasksStale, true);
  assert.equal(liveRun.tasks?.[0]?.status, 'running');

  const liveTasks = buildDetailResponse(
    { summary: base, items, turns: [] },
    snapshot({
      live: true,
      run: {
        isWorking: true,
        isRunning: true,
        runStartedAt: '2026-01-01T00:02:00.000Z',
        sessionActivity: null,
        taskSnapshot: [task('task-2', 'running')],
      },
    }),
    {},
  ) as SessionDetail;
  assert.deepEqual(
    liveTasks.tasks?.map((item) => item.taskId),
    ['task-2'],
  );
});

test('a projection miss first response uses one consistent summary and item set', () => {
  const base = summary({ pinnedAt: undefined, title: 'projected' });
  const snap = snapshot({
    state: {
      pinnedAt: '2026-01-02T00:00:00.000Z',
      unreadAt: '2026-01-03T00:00:00.000Z',
      permissionMode: 'plan',
      planBaseMode: 'default',
      bypassAvailable: true,
      model: 'claude-opus-5-5',
      effort: 'high',
    },
    promptBinding: { id: 'claude_code', kind: 'preset' },
    liveActivity: { kind: 'acting', label: 'working' } as never,
  });
  const items = [
    user('u1', 't1'),
    assistant('a1', 't1'),
    { id: 'i1', kind: 'internal', turnId: 't1', raw: { secret: true } } as unknown as Item,
  ];
  const full = buildDetailResponse({ summary: base, items, turns: [] }, snap, {}) as SessionDetail;
  const expectedSummary = mergeSummaryFromSnapshot(base, snap, false);
  assert.deepEqual(full.summary, expectedSummary);
  assert.equal(full.summary.pinnedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(full.summary.permissionMode, 'plan');
  assert.equal(full.summary.preferredModel, 'claude-opus-5-5');
  assert.equal(full.summary.effort, 'high');
  assert.equal(full.items.length, 3);
  assert.equal((full.items[2] as { raw?: unknown }).raw, undefined);
  const paged = buildDetailResponse({ summary: base, items, turns: [] }, snap, { limit: '2' }) as SessionDetail;
  assert.deepEqual(paged.summary, full.summary);
});

test('an unchanged file changes its response with state, run, activity, permission and tasks', () => {
  const base = summary();
  const items = [user('u1', 't1'), assistant('a1', 't1')];
  const baseline = buildDetailResponse({ summary: base, items, turns: [] }, snapshot(), {}) as SessionDetail;
  const cases: {
    name: string;
    snap: TranscriptDynamicSnapshot;
    check: (response: SessionDetail) => void;
  }[] = [
    {
      name: 'state pin',
      snap: snapshot({ state: { pinnedAt: '2026-02-01T00:00:00.000Z' } }),
      check: (response) => assert.equal(response.summary.pinnedAt, '2026-02-01T00:00:00.000Z'),
    },
    {
      name: 'live run',
      snap: snapshot({
        live: true,
        run: {
          isWorking: true,
          isRunning: true,
          runStartedAt: '2026-02-01T00:00:00.000Z',
          sessionActivity: null,
          taskSnapshot: null,
        },
      }),
      check: (response) => {
        assert.equal(response.summary.running, true);
        assert.equal(response.summary.heldBy, 'hermit');
      },
    },
    {
      name: 'activity',
      snap: snapshot({
        live: true,
        run: {
          isWorking: true,
          isRunning: true,
          runStartedAt: '2026-02-01T00:00:00.000Z',
          sessionActivity: { kind: 'waiting', label: 'permission' } as never,
          taskSnapshot: null,
        },
      }),
      check: (response) => assert.deepEqual(response.summary.activity, { kind: 'waiting', label: 'permission' }),
    },
    {
      name: 'permission',
      snap: snapshot({ state: { permissionMode: 'acceptEdits' } }),
      check: (response) => assert.equal(response.summary.permissionMode, 'acceptEdits'),
    },
    {
      name: 'task inventory',
      snap: snapshot({ taskInventory: { tasks: [task('task-x', 'running')], updatedAt: '2026-02-01T00:00:00.000Z' } }),
      check: (response) => {
        assert.equal(response.tasksStale, true);
        assert.equal(response.tasks?.[0]?.taskId, 'task-x');
      },
    },
  ];
  for (const row of cases) {
    const response = buildDetailResponse({ summary: base, items, turns: [] }, row.snap, {}) as SessionDetail;
    assert.notDeepEqual(response, baseline, row.name);
    row.check(response);
  }
});

test('before page marks pending tools running on an external turn', () => {
  const base = summary({ turnEnded: false });
  const pending = assistant('a2', 't2', [{ kind: 'tool', id: 'tool-2', name: 'Bash', input: {} }]);
  const items = [user('u1', 't1'), assistant('a1', 't1'), user('u2', 't2'), pending, user('u3', 't2')];
  const external = {
    alive: true,
    busy: true,
    held: true,
    source: 'terminal',
    pid: 7,
    statusUpdatedAt: 10,
    waitingFor: null,
    startedAt: 5,
  };
  const snap = snapshot({ external });
  const page = buildDetailResponse({ summary: base, items, turns: [] }, snap, {
    before: 'u3',
    limit: '2',
  }) as SessionDetail;
  assert.ok(page.items.length > 0);
  const marked = page.items.find((item) => item.id === 'a2') as unknown as {
    blocks: { kind: string; running?: boolean }[];
  };
  assert.ok(marked?.blocks.some((block) => block.kind === 'tool' && block.running === true));

  const full = buildDetailResponse({ summary: base, items, turns: [] }, snap, {}) as SessionDetail;
  assert.equal(
    (full.items.find((item) => item.id === 'a2') as unknown as { blocks: { running?: boolean }[] }).blocks[0]?.running,
    true,
  );
});

test('after the last assistant returns the rewritten plan and last assistant before the cursor', () => {
  const base = summary();
  const planOld = { id: 'p1', kind: 'plan', turnId: 't1', text: 'old' } as unknown as Item;
  const planNew = { id: 'p2', kind: 'plan', turnId: 't1', text: 'new' } as unknown as Item;
  const items = [user('u1', 't1'), assistant('a1', 't1'), planOld, planNew, assistant('a2', 't2'), user('u2', 't2')];
  const delta = buildDetailResponse({ summary: base, items, turns: [] }, snapshot(), { after: 'u2' }) as {
    after: string;
    items: Item[];
    updatedItems?: Item[];
  };
  assert.equal(delta.after, 'u2');
  assert.deepEqual(
    delta.items.map((item) => item.id),
    ['u2'],
  );
  // The last assistant and the rewritten plan both changed in place before the
  // cursor, so a delta after the last assistant re-sends them.
  assert.deepEqual(
    delta.updatedItems?.map((item) => item.id),
    ['p2', 'a2'],
  );
});

test('lazy source response is identical to the array source response', () => {
  const base = summary();
  const items = [user('u1', 't1'), assistant('a1', 't1'), user('u2', 't2'), assistant('a2', 't2')];
  const snap = snapshot({
    external: {
      alive: true,
      busy: true,
      held: true,
      source: 'terminal',
      pid: 1,
      statusUpdatedAt: 1,
      waitingFor: null,
      startedAt: 1,
    },
  });
  let materialized = 0;
  const source: DetailItemSource = {
    length: items.length,
    idAt: (i) => items[i]!.id,
    kindAt: (i) => items[i]!.kind,
    turnIdAt: (i) => (items[i] as { turnId?: string }).turnId ?? null,
    rawAt: (i) => {
      materialized += 1;
      return items[i]!;
    },
    rawSlice: (start, end) => {
      materialized += end - start;
      return items.slice(start, end);
    },
    rawBytesAt: () => 100,
  };
  const queries: Record<string, string>[] = [{}, { limit: '2' }, { before: 'a2', limit: '2' }, { after: 'a1' }];
  for (const query of queries) {
    const array = buildDetailResponse({ summary: base, items, turns: [] }, snap, query);
    const expected = buildDetailResponseFromSource({ summary: base, turns: [] }, arrayDetailSource(items), snap, query);
    assert.deepEqual(array, expected);
    const first = buildDetailResponseFromSource({ summary: base, turns: [] }, source, snap, query);
    const second = buildDetailResponseFromSource({ summary: base, turns: [] }, source, snap, query);
    assert.deepEqual(first, expected);
    assert.deepEqual(second, expected);
  }
  // The full query materializes each item once, never the whole list for a page.
  assert.ok(materialized > 0 && materialized < items.length * queries.length * 2);
});
