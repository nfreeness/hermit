import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo, ContentOrder, SessionSummary, StateOrder } from '@hermit/protocol';
import { buildStateFrameFrom, projectionTasksSource, stateFrameMessage, type TailCapture } from './tail-service.js';
import type { TranscriptDynamicSnapshot } from './detail-merge.js';
import { TAIL_FRAME_MAX_BYTES } from './tail-projection.js';
import type { ReadModelTailView } from '../read-model/index.js';

function summary(id: string, extra: Record<string, unknown> = {}): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/repo',
    title: id,
    createdAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 100,
    ...extra,
  } as unknown as SessionSummary;
}

function view(id: string, tail: Record<string, unknown>, baseSummary = summary(id)): ReadModelTailView {
  return {
    id,
    summary: baseSummary,
    backend: 'claude-code',
    file: `/tmp/${id}.jsonl`,
    metaVersion: 'm1',
    contentOrder: { epoch: 'E1', ms: 10, seq: 1 } as ContentOrder,
    tail: {
      summary: baseSummary,
      items: [],
      metadataComplete: false,
      updatedItemsComplete: true,
      ...tail,
    } as unknown as ReadModelTailView['tail'],
  };
}

function snapshot(
  overrides: Omit<Partial<TranscriptDynamicSnapshot>, 'run' | 'state'> & {
    state?: Record<string, unknown>;
    run?: Partial<NonNullable<TranscriptDynamicSnapshot['run']>>;
  } = {},
): TranscriptDynamicSnapshot {
  const { state: stateOverride, run: runOverride, ...rest } = overrides;
  const base = {
    state: {},
    external: null,
    run: {
      isWorking: false,
      isRunning: false,
      runStartedAt: null,
      sessionActivity: null,
      taskSnapshot: null,
    },
    promptBinding: null,
    liveActivity: null,
    taskInventory: null,
    projectionListed: true,
    originSummary: null,
    live: false,
    ownerStartedAt: null,
    recordedBackend: 'claude-code' as const,
    control: null,
    backgroundOwned: false,
  };
  return {
    ...base,
    ...rest,
    state: { ...base.state, ...(stateOverride ?? {}) },
    run: { ...base.run, ...(runOverride ?? {}) },
  } as unknown as TranscriptDynamicSnapshot;
}

const stateOrder = (seq: number): StateOrder => ({ epoch: 'E1', ms: 10, seq });
function captured(snap = snapshot(), seq = 1): TailCapture {
  return { snapshot: snap, stateOrder: stateOrder(seq) };
}

function task(id: string, extra: Partial<BackgroundTaskInfo> = {}): BackgroundTaskInfo {
  return {
    taskId: id,
    taskType: 'local_bash',
    description: `task ${id}`,
    command: `echo ${id}`,
    status: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  } as BackgroundTaskInfo;
}

test('state summary strips cleared state-derived fields and keeps static-coupled base values', () => {
  const base = summary('s1', {
    turnEnded: true,
    permissionMode: 'plan',
    planBaseMode: 'plan',
    bypassAvailable: true,
    activity: { kind: 'external', text: 'working' },
    pinnedAt: '2026-01-01T00:00:00.000Z',
    archivedAt: '2026-01-01T00:00:00.000Z',
    unreadAt: '2026-01-01T00:00:00.000Z',
    unreadContentOrder: { epoch: 'Eold', ms: 1, seq: 1 },
    unreadEpoch: 'Eold',
    waitingAcked: 'old-episode',
    effort: 'high',
    preferredEffort: 'high',
    fastMode: true,
    preferredFastMode: false,
    ultracode: true,
    preferredUltracode: false,
    backgroundOwned: true,
    systemPrompt: undefined,
  });
  const built = buildStateFrameFrom(view('s1', {}, base), captured(snapshot()), null);
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  const s = built.frame.summary as unknown as Record<string, unknown>;
  assert.equal(s.turnEnded, true);
  assert.equal(s.permissionMode, 'plan');
  assert.equal(s.planBaseMode, 'plan');
  assert.equal(s.bypassAvailable, true);
  assert.deepEqual(s.activity, { kind: 'external', text: 'working' });
  assert.equal('pinnedAt' in s, false);
  assert.equal('archivedAt' in s, false);
  assert.equal('unreadAt' in s, false);
  assert.equal('unreadContentOrder' in s, false);
  assert.equal('unreadEpoch' in s, false);
  assert.equal('waitingAcked' in s, false);
  assert.equal('effort' in s, false);
  assert.equal('preferredEffort' in s, false);
  assert.equal('fastMode' in s, false);
  assert.equal('preferredFastMode' in s, false);
  assert.equal('ultracode' in s, false);
  assert.equal('preferredUltracode' in s, false);
  assert.equal('backgroundOwned' in s, false);
  assert.equal(s.preferredModel, null);
});

test('state summary overlays live state, binding, activity, control and background ownership', () => {
  const binding = { id: 'b1', title: 'bound', content: 'prompt' };
  const control = { state: 'held', holder: 'background', episode: 'e1' };
  const snap = snapshot({
    state: {
      pinnedAt: '2026-02-01T00:00:00.000Z',
      unreadAt: '2026-02-02T00:00:00.000Z',
      unreadContentOrder: { epoch: 'E1', ms: 9, seq: 1 },
      unreadEpoch: 'E1',
      waitingAck: 'episode-1',
      model: 'claude-sonnet-5-6',
      effort: 'medium',
      preferredEffort: 'max',
      fastMode: true,
      preferredFastMode: false,
      ultracode: true,
      preferredUltracode: false,
      permissionMode: 'acceptEdits',
      planBaseMode: 'default',
      bypassAvailable: false,
    },
    promptBinding: binding as never,
    liveActivity: { kind: 'tool', text: 'bash' } as never,
    control: control as never,
    backgroundOwned: true,
    run: { isWorking: true, isRunning: true, runStartedAt: '2026-01-01T00:00:00.000Z' },
  });
  const built = buildStateFrameFrom(view('s2', {}, summary('s2', { backgroundOwned: true })), captured(snap), null);
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  const s = built.frame.summary as unknown as Record<string, unknown>;
  assert.equal(s.pinnedAt, '2026-02-01T00:00:00.000Z');
  assert.equal(s.unreadAt, '2026-02-02T00:00:00.000Z');
  assert.deepEqual(s.unreadContentOrder, { epoch: 'E1', ms: 9, seq: 1 });
  assert.equal(s.unreadEpoch, 'E1');
  assert.equal(s.preferredModel, 'claude-sonnet-5-6');
  assert.equal(s.effort, 'medium');
  assert.equal(s.preferredEffort, 'max');
  assert.equal(s.fastMode, true);
  assert.equal(s.preferredFastMode, false);
  assert.equal(s.ultracode, true);
  assert.equal(s.preferredUltracode, false);
  assert.equal(s.permissionMode, 'acceptEdits');
  assert.equal(s.planBaseMode, 'default');
  assert.equal(s.bypassAvailable, false);
  assert.equal(s.systemPrompt, binding);
  assert.deepEqual(s.activity, { kind: 'tool', text: 'bash' });
  assert.equal(s.backgroundOwned, true);
  assert.deepEqual(s.control, control);
  assert.equal(s.running, true);
  assert.equal('waitingEpisode' in s, false);
});

test('state task source matrix: authoritative empty, SQLite/full metadata, incomplete projection and omitted tasks', () => {
  const completeEmpty = buildStateFrameFrom(
    view('s3', { metadataComplete: true, tasks: [] }),
    captured(snapshot()),
    null,
  );
  assert.equal(completeEmpty.kind, 'state');
  if (completeEmpty.kind !== 'state') return;
  assert.deepEqual(completeEmpty.frame.tasks, []);
  assert.equal(completeEmpty.frame.tasksComplete, true);

  // Projection is incomplete, but complete metadata came from SQLite/memory.
  const old = task('old', { status: 'completed', endedAt: '2026-01-01T00:00:00.000Z' });
  const live = task('live', { description: 'live task' });
  const snap = snapshot({ run: { taskSnapshot: [live] }, live: true, ownerStartedAt: '2026-01-01T00:00:00.000Z' });
  const fromMeta = buildStateFrameFrom(view('s4', { metadataComplete: false, tasks: [] }), captured(snap), {
    tasks: [old],
  } as never);
  assert.equal(fromMeta.kind, 'state');
  if (fromMeta.kind !== 'state') return;
  assert.deepEqual(
    fromMeta.frame.tasks?.map((t) => t.taskId),
    ['live', 'old'],
  );
  assert.equal(fromMeta.frame.tasksComplete, true);

  const incomplete = buildStateFrameFrom(
    view('s5', {
      metadataComplete: false,
      tasks: [old],
    }),
    captured(snap),
    null,
  );
  assert.equal(incomplete.kind, 'state');
  if (incomplete.kind !== 'state') return;
  assert.deepEqual(
    incomplete.frame.tasks?.map((t) => t.taskId),
    ['live', 'old'],
  );
  assert.equal(incomplete.frame.tasksComplete, false);

  const omitted = buildStateFrameFrom(
    view('s6', {
      metadataComplete: true,
      metadataOmitted: { tasks: 3 },
      tasks: [old],
    }),
    captured(snapshot()),
    null,
  );
  assert.equal(omitted.kind, 'state');
  if (omitted.kind !== 'state') return;
  assert.equal(omitted.frame.tasksComplete, false);
  assert.deepEqual(projectionTasksSource(view('s6b', { metadataComplete: true, metadataOmitted: { tasks: 1 } })), {
    sourceTasks: undefined,
    sourceComplete: false,
  });
});

test('stale inventory marks running tasks unknown and keeps history alongside the live list', () => {
  const stored = task('stored', { status: 'running' });
  const live = task('live', { description: 'new live' });
  const snap = snapshot({
    live: true,
    run: { taskSnapshot: [live], isRunning: true },
    taskInventory: { tasks: [stored], updatedAt: '2026-01-01T00:00:00.000Z' },
  });
  const built = buildStateFrameFrom(view('s7', { metadataComplete: true, tasks: [] }), captured(snap), null);
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  assert.notEqual(built.frame.tasksStale, true);
  assert.equal(built.frame.tasks?.find((t) => t.taskId === 'stored')?.status, 'running');

  const endedSnap = snapshot({
    live: false,
    run: { taskSnapshot: null, isRunning: false },
    taskInventory: { tasks: [stored], updatedAt: '2026-01-01T00:00:00.000Z' },
  });
  const stale = buildStateFrameFrom(view('s8', { metadataComplete: true, tasks: [] }), captured(endedSnap), null);
  assert.equal(stale.kind, 'state');
  if (stale.kind !== 'state') return;
  assert.equal(stale.frame.tasksStale, true);
  assert.equal(stale.frame.tasks?.[0]?.status, 'unknown');
});

test('oversized task set trims deterministically to 768 KiB and marks tasks incomplete', () => {
  const big = (id: string, status: 'running' | 'completed', endedAt?: string) =>
    task(id, {
      status,
      description: `${id}:${'x'.repeat(250_000)}`,
      ...(endedAt ? { endedAt } : {}),
    });
  const tasks = [
    big('r1', 'running'),
    big('s-old', 'completed', '2026-01-01T00:00:00.000Z'),
    big('r2', 'running'),
    big('s-new', 'completed', '2026-03-01T00:00:00.000Z'),
    big('s-mid', 'completed', '2026-02-01T00:00:00.000Z'),
  ];
  const built = buildStateFrameFrom(
    view('s9', { metadataComplete: true, tasks }),
    captured(snapshot({ live: true, ownerStartedAt: '2026-01-01T00:00:00.000Z' })),
    null,
  );
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  const frame = built.frame;
  assert.equal(frame.tasksComplete, false);
  assert.ok((frame.tasks?.length ?? 0) > 0);
  assert.ok((frame.tasks?.length ?? 0) < tasks.length);
  assert.ok(frame.bytes <= TAIL_FRAME_MAX_BYTES);
  // Running first in original order, then settled by endedAt descending.
  assert.deepEqual(
    frame.tasks?.map((t) => t.taskId),
    ['r1', 'r2', 's-new', 's-mid', 's-old'].slice(0, frame.tasks?.length),
  );
});

test('a base summary larger than the frame cap is skipped instead of truncated', () => {
  const huge = summary('s10', { title: 'x'.repeat(TAIL_FRAME_MAX_BYTES) });
  const built = buildStateFrameFrom(
    view('s10', { metadataComplete: true, tasks: [] }, huge),
    captured(snapshot()),
    null,
  );
  assert.equal(built.kind, 'base-oversized');
  if (built.kind === 'base-oversized') assert.ok(built.bytes > TAIL_FRAME_MAX_BYTES);
});

test('stateFrameMessage carries the bound order, summary and task completeness', () => {
  const built = buildStateFrameFrom(
    view('s11', { metadataComplete: true, tasks: [task('t1')] }),
    captured(snapshot(), 42),
    null,
  );
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  const message = stateFrameMessage('s11', built.frame);
  assert.equal(message.type, 'session_tail_state');
  assert.equal(message.sessionId, 's11');
  assert.equal(message.epoch, 'E1');
  assert.equal(message.metaVersion, 'm1');
  assert.equal(message.stateOrder.seq, 42);
  assert.equal(message.tasksComplete, true);
  assert.equal(message.tasks?.[0]?.taskId, 't1');
  assert.equal(JSON.stringify(message).includes('"summary"'), true);
});

test('legacy tail-watch state frames never carry state-plane-only fields', () => {
  const built = buildStateFrameFrom(
    view('s12', { metadataComplete: true, tasks: [] }),
    captured(
      snapshot({
        turnState: { turnId: 't1', phase: 'completed', workedMs: 2_000, updatedAt: 1_700_000_000_000 },
      }),
      43,
    ),
    null,
  );
  assert.equal(built.kind, 'state');
  if (built.kind !== 'state') return;
  const message = stateFrameMessage('s12', built.frame);
  assert.equal('turnState' in message, false);
  assert.equal('stateGap' in message, false);
  assert.equal('stateStale' in message, false);
});
