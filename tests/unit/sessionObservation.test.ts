import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo, ContentOrder, SessionSummary } from '@hermit/protocol';
import {
  applyDynamicObservation,
  isIncompleteDetailBlocked,
  planVersionedLoadFull,
  planVersionedReload,
  staticAtLeast,
  staticKnown,
  TailMetadataGate,
} from '../../web/src/state/sessionObservation.ts';
import { SessionTailRuntime, type DynamicObservation } from '../../web/src/state/sessionTail.ts';

function order(ms: number, seq = 1, epoch = 'E1'): ContentOrder {
  return { epoch, ms, seq };
}

function summary(id = 's1'): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/tmp/p',
    title: id,
    createdAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 100,
    goal: null,
    context: null,
  } as SessionSummary;
}

function obs(overrides: Partial<DynamicObservation> = {}): DynamicObservation {
  return {
    epoch: 'E1',
    stateOrder: order(20),
    metaVersion: 'm2',
    contentOrder: order(20),
    summary: summary(),
    tasksStale: false,
    tasksComplete: false,
    ...overrides,
  };
}

test('staticKnown and staticAtLeast compare content orders and versions', () => {
  assert.equal(staticKnown({ metaVersion: 'm1', contentOrder: order(1) }), true);
  assert.equal(staticKnown({}), false);
  const base = { metaVersion: 'm1', contentOrder: order(10) };
  assert.equal(staticAtLeast(obs({ metaVersion: 'm1', contentOrder: order(10) }), base), true);
  assert.equal(staticAtLeast(obs({ metaVersion: 'm1', contentOrder: order(9) }), base), false);
  assert.equal(staticAtLeast(obs({ metaVersion: 'm2', contentOrder: order(10) }), base), false);
  assert.equal(staticAtLeast(obs({ metaVersion: 'm2', contentOrder: order(11) }), base), true);
  assert.equal(staticAtLeast(obs({ contentOrder: order(1, 1, 'E9') }), base), false);
  assert.equal(staticAtLeast(obs(), { metaVersion: 'm1' }), false);
});

test('state summary keys always override or clear without mutating the base window', () => {
  const baseSummary = {
    ...summary(),
    running: false,
    held: true,
    pinnedAt: '2026-01-01T00:00:00.000Z',
    preferredModel: 'old-model',
    systemPrompt: 'old-prompt',
    title: 'base title',
  } as unknown as SessionSummary;
  const base = {
    summary: baseSummary,
    items: [{ id: 'u1' }],
    metaVersion: 'm1',
    contentOrder: order(10),
    tasks: [{ id: 'base-task', status: 'running' }],
    tasksStale: true,
  } as never as Record<string, unknown>;
  const observation = obs({
    // Older static content still carries newer dynamic state.
    metaVersion: 'm1',
    contentOrder: order(5),
    stateOrder: order(30),
    summary: {
      ...summary(),
      running: true,
      backgroundOwned: false,
      preferredModel: null,
      control: { kind: 'stop' },
      // No pinnedAt / held / systemPrompt / preferredEffort => must be cleared.
    } as unknown as SessionSummary,
  });
  const next = applyDynamicObservation(base as never, observation) as unknown as Record<string, unknown>;
  const nextSummary = next.summary as unknown as Record<string, unknown>;
  assert.equal(nextSummary.running, true);
  assert.equal(nextSummary.backgroundOwned, false);
  assert.equal(nextSummary.preferredModel, null);
  assert.deepEqual(nextSummary.control, { kind: 'stop' });
  assert.equal('held' in nextSummary, false);
  assert.equal('pinnedAt' in nextSummary, false);
  assert.equal('systemPrompt' in nextSummary, false);
  assert.equal('preferredEffort' in nextSummary, false);
  assert.equal(nextSummary.title, 'base title');
  assert.equal((base as Record<string, unknown>).summary, baseSummary);
  assert.equal((baseSummary as unknown as Record<string, unknown>).running, false);
  assert.equal((base as Record<string, unknown>).items, next.items);
});

test('static-coupled summary keys and goal/lastTurnId follow staticAtLeast', () => {
  const base = {
    summary: {
      ...summary(),
      permissionMode: 'plan',
      turnEnded: true,
      activity: { kind: 'tool', tool: 'Read' },
      goal: { condition: 'new-goal', active: true },
      lastTurnId: 'turn-new',
    } as unknown as SessionSummary,
    metaVersion: 'm2',
    contentOrder: order(20),
  };
  // Observation statically older: keep base static/gail/turn values.
  const older = applyDynamicObservation(
    base,
    obs({
      metaVersion: 'm1',
      contentOrder: order(10),
      summary: {
        ...summary(),
        permissionMode: 'default',
        goal: { condition: 'old-goal', active: false },
        lastTurnId: 'turn-old',
      } as unknown as SessionSummary,
    }),
  );
  assert.equal(older.summary.permissionMode, 'plan');
  assert.equal(older.summary.turnEnded, true);
  assert.deepEqual(older.summary.activity, { kind: 'tool', tool: 'Read' });
  assert.deepEqual(older.summary.goal, { condition: 'new-goal', active: true });
  assert.equal(older.summary.lastTurnId, 'turn-new');

  // Same version, same order: static observation is accepted and clears keys.
  const atLeast = applyDynamicObservation(
    base,
    obs({
      metaVersion: 'm2',
      contentOrder: order(20),
      summary: {
        ...summary(),
        permissionMode: 'default',
        goal: null,
      } as unknown as SessionSummary,
    }),
  );
  assert.equal(atLeast.summary.permissionMode, 'default');
  assert.equal('turnEnded' in (atLeast.summary as unknown as Record<string, unknown>), false);
  assert.equal('activity' in (atLeast.summary as unknown as Record<string, unknown>), false);
  assert.equal(atLeast.summary.goal, null);
  assert.equal(atLeast.summary.lastTurnId, 'turn-new', 'missing goal/lastTurnId keeps base');
});

test('context takes the newer contextAt and falls back to observation when base is absent', () => {
  const base = {
    summary: {
      ...summary(),
      context: { contextAt: '2026-01-01T10:00:00.000Z', items: ['base'] },
    } as unknown as SessionSummary,
    metaVersion: 'm1',
    contentOrder: order(10),
  };
  const older = applyDynamicObservation(
    base,
    obs({
      summary: {
        ...summary(),
        context: { contextAt: '2026-01-01T09:00:00.000Z', items: ['obs-old'] },
      } as unknown as SessionSummary,
    }),
  );
  assert.deepEqual(older.summary.context, { contextAt: '2026-01-01T10:00:00.000Z', items: ['base'] });
  const newer = applyDynamicObservation(
    base,
    obs({
      summary: {
        ...summary(),
        context: { contextAt: '2026-01-01T11:00:00.000Z', items: ['obs-new'] },
      } as unknown as SessionSummary,
    }),
  );
  assert.deepEqual(newer.summary.context, { contextAt: '2026-01-01T11:00:00.000Z', items: ['obs-new'] });
  const equal = applyDynamicObservation(
    base,
    obs({
      summary: {
        ...summary(),
        context: { contextAt: '2026-01-01T10:00:00.000Z', items: ['obs-equal'] },
      } as unknown as SessionSummary,
    }),
  );
  assert.deepEqual(equal.summary.context, { contextAt: '2026-01-01T10:00:00.000Z', items: ['obs-equal'] });
  const absent = applyDynamicObservation(
    { summary: summary(), metaVersion: 'm1', contentOrder: order(10) },
    obs({
      summary: {
        ...summary(),
        context: { contextAt: '2026-01-01T09:00:00.000Z', items: ['obs'] },
      } as unknown as SessionSummary,
    }),
  );
  assert.deepEqual(absent.summary.context, { contextAt: '2026-01-01T09:00:00.000Z', items: ['obs'] });
});

test('tasks honor tasksComplete, staticAtLeast and stale flags', () => {
  const base = {
    summary: summary(),
    metaVersion: 'm1',
    contentOrder: order(10),
    tasks: [
      { taskId: 'keep', status: 'running', subject: 'keep' },
      { taskId: 'old', status: 'stopped', subject: 'old' },
    ],
    tasksStale: true,
  } as never;
  const task = (taskId: string, status: BackgroundTaskInfo['status'] = 'running'): BackgroundTaskInfo => ({
    taskId,
    taskType: 'local_bash',
    description: taskId,
    status,
  });

  // Authoritative complete + static at least: empty list clears old tasks.
  const cleared = applyDynamicObservation(
    base,
    obs({ metaVersion: 'm1', contentOrder: order(10), tasksComplete: true, tasks: [], tasksStale: false }),
  ) as unknown as { tasks?: unknown[]; tasksStale?: boolean };
  assert.deepEqual(cleared.tasks, []);
  assert.equal(cleared.tasksStale, undefined);
  const staleKept = applyDynamicObservation(
    base,
    obs({ metaVersion: 'm1', contentOrder: order(10), tasksComplete: true, tasks: [], tasksStale: true }),
  ) as unknown as { tasksStale?: boolean };
  assert.equal(staleKept.tasksStale, true);

  // Complete but statically older with a known base: merge keeps base history.
  const merged = applyDynamicObservation(
    base,
    obs({
      metaVersion: 'm1',
      contentOrder: order(5),
      tasksComplete: true,
      tasks: [task('live'), task('keep', 'stopped')],
    }),
  ) as unknown as { tasks: Array<{ taskId: string }> };
  assert.deepEqual(merged.tasks.map((entry) => entry.taskId).sort(), ['keep', 'live', 'old']);

  // Incomplete observation merges and keeps history; empty array clears nothing.
  const partial = applyDynamicObservation(
    base,
    obs({
      metaVersion: 'm1',
      contentOrder: order(10),
      tasksComplete: false,
      tasks: [task('live')],
    }),
  ) as unknown as { tasks: Array<{ taskId: string }> };
  assert.deepEqual(partial.tasks.map((entry) => entry.taskId).sort(), ['keep', 'live', 'old']);
  const partialEmpty = applyDynamicObservation(
    base,
    obs({ metaVersion: 'm1', contentOrder: order(10), tasksComplete: false, tasks: [] }),
  ) as unknown as { tasks: Array<{ taskId: string }> };
  assert.deepEqual(partialEmpty.tasks.map((entry) => entry.taskId).sort(), ['keep', 'old']);
  const noTasks = applyDynamicObservation(
    base,
    obs({ metaVersion: 'm1', contentOrder: order(10), tasksComplete: false }),
  ) as unknown as { tasks: Array<{ taskId: string }> };
  assert.deepEqual(noTasks.tasks.map((entry) => entry.taskId).sort(), ['keep', 'old']);
});

test('a versionless full-detail base keeps static fields and goal but inherits state, context and authoritative tasks', () => {
  const base = {
    summary: {
      ...summary(),
      permissionMode: 'plan',
      goal: { condition: 'full-detail-goal', active: true },
      lastTurnId: 'full-turn',
      running: false,
    } as unknown as SessionSummary,
    tasks: [{ taskId: 'old-task', status: 'stopped', subject: 'old' }],
  };
  const next = applyDynamicObservation(
    base as never,
    obs({
      metaVersion: 'm1',
      contentOrder: order(5),
      stateOrder: order(99),
      tasksComplete: true,
      tasks: [],
      summary: {
        ...summary(),
        running: true,
        permissionMode: 'default',
        goal: { condition: 'old-obs-goal', active: false },
        lastTurnId: 'obs-turn',
        context: { contextAt: '2026-01-01T00:00:00.000Z', items: ['obs'] },
      } as unknown as SessionSummary,
    }),
  ) as unknown as { summary: Record<string, unknown>; tasks?: unknown[] };
  assert.equal(next.summary.running, true);
  assert.equal(next.summary.permissionMode, 'plan');
  assert.deepEqual(next.summary.goal, { condition: 'full-detail-goal', active: true });
  assert.equal(next.summary.lastTurnId, 'full-turn');
  assert.deepEqual(next.summary.context, { contextAt: '2026-01-01T00:00:00.000Z', items: ['obs'] });
  assert.deepEqual(next.tasks, []);
});

test('isIncompleteDetailBlocked guards same-version complete records against partial replacements', () => {
  const record = {
    metaVersion: 'm1',
    contentOrder: order(10),
    metadataComplete: true,
  };
  assert.equal(
    isIncompleteDetailBlocked(record, {
      metaVersion: 'm1',
      contentOrder: order(10),
      metadataComplete: false,
    }),
    true,
  );
  assert.equal(
    isIncompleteDetailBlocked(record, {
      metaVersion: 'm1',
      contentOrder: order(10),
      metadataComplete: true,
      metadataPartial: true,
    }),
    true,
  );
  assert.equal(
    isIncompleteDetailBlocked(record, {
      metaVersion: 'm1',
      contentOrder: order(10),
      metadataComplete: true,
      metadataOmitted: { tasks: 1 },
    }),
    true,
  );
  // Complete prepend / reload passes through.
  assert.equal(
    isIncompleteDetailBlocked(record, {
      metaVersion: 'm1',
      contentOrder: order(10),
      metadataComplete: true,
    }),
    false,
  );
  // Versionless full detail passes through.
  assert.equal(isIncompleteDetailBlocked(record, { metadataComplete: false }), false);
  // Different version/order and partial records do not block.
  assert.equal(
    isIncompleteDetailBlocked(record, { metaVersion: 'm2', contentOrder: order(11), metadataComplete: false }),
    false,
  );
  assert.equal(
    isIncompleteDetailBlocked(record, { metaVersion: 'm1', contentOrder: order(9), metadataComplete: false }),
    false,
  );
  assert.equal(
    isIncompleteDetailBlocked(
      { ...record, metadataComplete: false },
      { metaVersion: 'm1', contentOrder: order(10), metadataComplete: false },
    ),
    false,
  );
  assert.equal(
    isIncompleteDetailBlocked(null, { metaVersion: 'm1', contentOrder: order(10), metadataComplete: false }),
    false,
  );
});

function connectedRuntime(): SessionTailRuntime {
  const runtime = new SessionTailRuntime();
  runtime.setConnection({ epoch: 'E1', supported: true, online: true });
  return runtime;
}

function detail(
  overrides: Partial<{
    metaVersion: string;
    contentOrder: ContentOrder;
    metadataComplete: boolean;
    metadataPartial: boolean;
    text: string;
  }> = {},
) {
  return {
    summary: summary(),
    items: [{ id: 'u1', kind: 'user' as const, text: overrides.text ?? 'hi', timestamp: null }],
    metaVersion: overrides.metaVersion ?? 'm1',
    contentOrder: overrides.contentOrder ?? order(10),
    stateOrder: order(11),
    metadataComplete: overrides.metadataComplete ?? true,
    ...(overrides.metadataPartial ? { metadataPartial: true } : {}),
  };
}

test('reload planning rejects same-version partial with no observation or record side effect', () => {
  const runtime = connectedRuntime();
  const base = detail();
  assert.equal(planVersionedReload(runtime, 's1', base, null).kind, 'apply');
  const record = runtime.getRecord('s1');
  // Same-version partial/omitted response is rejected and leaves both the
  // record and dynamic observation untouched.
  const rejected = planVersionedReload(
    runtime,
    's1',
    detail({ metadataComplete: false, metadataPartial: true, text: 'late' }),
    null,
  );
  assert.equal(rejected.kind, 'reject');
  assert.equal(runtime.getRecord('s1'), record);
  assert.equal(runtime.getObservation('s1'), null);
  // A newer static version starts from partial and is accepted, but only an
  // explicit observe call records dynamic fields.
  const newer = planVersionedReload(
    runtime,
    's1',
    detail({ metaVersion: 'm2', contentOrder: order(20), metadataComplete: false, metadataPartial: true }),
    null,
  );
  assert.equal(newer.kind, 'apply');
  assert.equal(runtime.getObservation('s1'), null);
  // Older response keeps the newer window for a catch-up rerun.
  const conflict = planVersionedReload(runtime, 's1', detail({ metaVersion: 'm1', contentOrder: order(10) }), {
    summary: summary(),
    metaVersion: 'm2',
    contentOrder: order(20),
  });
  assert.equal(conflict.kind, 'conflict');
  assert.equal(runtime.getRecord('s1')?.metaVersion, 'm2');
});

test('loadFull planning rejects partial replaces and accepts complete or new versions', () => {
  const runtime = connectedRuntime();
  const first = planVersionedLoadFull(runtime, detail());
  assert.equal(first.kind, 'apply');
  const record = runtime.getRecord('s1');
  const partialSame = planVersionedLoadFull(
    runtime,
    detail({ metadataComplete: false, metadataPartial: true, text: 'partial' }),
  );
  assert.equal(partialSame.kind, 'reject');
  assert.equal(runtime.getRecord('s1'), record);
  assert.equal(runtime.getObservation('s1'), null);
  const newerComplete = planVersionedLoadFull(
    runtime,
    detail({ metaVersion: 'm2', contentOrder: order(20), text: 'newer' }),
  );
  assert.equal(newerComplete.kind, 'apply');
  if (newerComplete.kind === 'apply') assert.equal(newerComplete.record.metaVersion, 'm2');
  assert.equal(runtime.getObservation('s1'), null);
  // Missing version is rejected by acceptDetail and therefore by the plan.
  const missing = planVersionedLoadFull(runtime, {
    ...detail(),
    metaVersion: undefined,
    contentOrder: undefined,
  } as never);
  assert.equal(missing.kind, 'reject');
});

test('metadata gate enforces single-flight, failure backoff, new-version reset and success clear', () => {
  const gate = new TailMetadataGate(5_000);
  const key = gate.begin('s1', 'm1', 1_000);
  assert.equal(key, 's1\u0000m1');
  // Single-flight: a concurrent request for the same version is ignored.
  assert.equal(gate.begin('s1', 'm1', 1_001), null);
  gate.fail(key!, 1_000);
  // Backoff: the failed key is not retried before 5s.
  assert.equal(gate.begin('s1', 'm1', 3_000), null);
  assert.equal(gate.begin('s1', 'm1', 5_999), null);
  assert.equal(gate.begin('s1', 'm1', 6_000), 's1\u0000m1');
  gate.finish('s1\u0000m1');
  // A new static version clears the old key's cooldown and starts at once.
  const failedOld = gate.begin('s1', 'm1');
  gate.fail(failedOld!);
  const newKey = gate.begin('s1', 'm2');
  assert.equal(newKey, 's1\u0000m2');
  gate.succeed(newKey!);
  // Success clears both in-flight and backoff state for the key.
  assert.equal(gate.begin('s1', 'm2'), 's1\u0000m2');
  gate.clear();
  assert.equal(gate.begin('s1', 'm1'), 's1\u0000m1');
});
