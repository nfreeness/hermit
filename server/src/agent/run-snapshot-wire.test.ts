import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { RunResyncPayload, RunSnapshot, ServerMsg } from '@hermit/protocol';
import { applyRunResyncFrame, emptyRunResyncAssembly } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-snapshot-wire-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { RunManager, WIRE_SNAPSHOT_BUDGET_BYTES } = await import('./run-manager.js');
const { startTurnClock } = await import('./turn-clock.js');
const { PromptStore } = await import('./system-prompts.js');
const { RunLiveAccumulator } = await import('./run-transition.js');
const promptStore = new PromptStore();
const noHarness = (() => {
  throw new Error('this test does not start runs');
}) as never;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

interface SeededRun {
  manager: InstanceType<typeof RunManager>;
  entries: Map<string, Record<string, unknown>>;
  caseDir: string;
}

function seeded(): SeededRun {
  const caseDir = fs.mkdtempSync(path.join(stateDir, 'case-'));
  const manager = new RunManager(
    {
      broadcast: () => {},
      notifySessionsChanged: () => {},
      onSessionChanged: () => {},
    } as never,
    noHarness,
    promptStore,
    undefined,
    {
      spool: {
        stateDir: caseDir,
        limits: {
          memoryLimitBytes: 512 * 1024,
          runLimitBytes: 16 * 1024 * 1024,
          globalLimitBytes: 32 * 1024 * 1024,
          softWatermarkBytes: 4 * 1024 * 1024,
          writeChunkBytes: 4096,
        },
      },
    },
  );
  const entries = (manager as unknown as { runs: Map<string, Record<string, unknown>> }).runs;
  return { manager, entries, caseDir };
}

let nextRun = 0;

function addRun(
  fixture: SeededRun,
  options: {
    runId?: string;
    sessionId?: string | null;
    events?: ServerMsg[];
    seedItem?: Record<string, unknown>;
    endedAt?: string;
    extra?: Record<string, unknown>;
  } = {},
): { runId: string; entry: Record<string, unknown>; sessionId: string | null } {
  const runId = options.runId ?? `run-${++nextRun}`;
  const sessionId = options.sessionId === undefined ? `session-${nextRun}` : options.sessionId;
  const events = options.events ?? [];
  const entry: Record<string, unknown> = {
    handle: {
      runId,
      sessionId,
      abort: () => {},
      interrupt: () => {},
      steer: () => 'new-turn',
      tasks: {
        snapshot: () => [],
        refresh: async () => [],
        output: async () => null,
        runningCount: () => 0,
        liveCount: () => 0,
        stop: async () => 'gone' as const,
      },
    },
    runId,
    sessionId,
    backend: 'claude-code',
    cwd: fixture.caseDir,
    startedAt: '2026-01-01T00:00:00.000Z',
    turnUuid: 'turn-1',
    clock: startTurnClock(Date.parse('2026-01-01T00:00:00.000Z')),
    status: 'running',
    paused: false,
    events,
    seq: events.length,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
    ...(options.seedItem ? { seedItem: options.seedItem } : {}),
    ...(options.endedAt ? { endedAt: options.endedAt } : {}),
    ...(options.extra ?? {}),
  };
  fixture.entries.set(runId, entry);
  if (sessionId) {
    (fixture.manager as unknown as { runBySession: Map<string, string> }).runBySession.set(sessionId, runId);
  }
  return { runId, entry, sessionId };
}

function deltaEvents(runId: string, count: number, textChars: number): ServerMsg[] {
  const events: ServerMsg[] = [];
  for (let index = 0; index < count; index += 1) {
    events.push({
      type: 'block_delta',
      runId,
      itemId: 'a1',
      blockId: 'a1:0',
      channel: 'text',
      text: `${index}:${'x'.repeat(textChars)}`,
    });
  }
  return events;
}

function replayBytes(snapshot: RunSnapshot): number {
  let total = snapshot.seedItems ? Buffer.byteLength(JSON.stringify(snapshot.seedItems)) : 0;
  for (const event of snapshot.events) total += Buffer.byteLength(JSON.stringify(event)) + 1;
  return total;
}

function seedItem(text = 'opening prompt'): Record<string, unknown> {
  return {
    kind: 'user',
    id: 'turn-1',
    turnId: 'turn-1',
    text,
    timestamp: '2026-01-01T00:00:00.000Z',
  };
}

function collectResync(manager: InstanceType<typeof RunManager>, runId: string, resyncId: string) {
  let state = emptyRunResyncAssembly();
  let resolvePayload!: (payload: RunResyncPayload) => void;
  let rejectPayload!: (error: Error) => void;
  const done = new Promise<RunResyncPayload>((resolve, reject) => {
    resolvePayload = resolve;
    rejectPayload = reject;
  });
  const error = manager.startRunResync(runId, resyncId, {
    onStart: (frame) => {
      const next = applyRunResyncFrame(state, frame);
      assert.equal(next.ok, true);
      state = next.state;
    },
    onChunk: (frame) => {
      const next = applyRunResyncFrame(state, frame);
      assert.equal(next.ok, true);
      state = next.state;
    },
    onCommit: (frame) => {
      const next = applyRunResyncFrame(state, frame);
      if (!next.ok || !next.payload) rejectPayload(new Error(next.ok ? 'missing payload' : next.code));
      else resolvePayload(next.payload);
    },
    onError: (frame) => rejectPayload(new Error(frame.message ? `${frame.code}: ${frame.message}` : frame.code)),
  });
  return { error, done };
}

test('wire snapshots keep the newest contiguous suffix and complete metadata within the budget', () => {
  const fixture = seeded();
  try {
    const budget = 4096;
    const events = deltaEvents('run-main', 20, 1000);
    const { runId, entry } = addRun(fixture, {
      runId: 'run-main',
      sessionId: 'session-main',
      events,
      seedItem: seedItem(),
    });
    const task = {
      taskId: 'task-1',
      taskType: 'local_bash',
      description: 'serve',
      status: 'running',
      startedAt: '2026-01-01T00:00:01.000Z',
    };
    const permission = {
      requestId: 'perm-1',
      runId,
      backend: 'claude-code',
      toolName: 'Bash',
      toolUseId: 'tool-1',
      input: { command: 'ls' },
    };
    const question = {
      requestId: 'q-1',
      runId,
      toolUseId: null,
      questions: [{ question: '继续？', header: '确认', multiSelect: false, options: [] }],
    };
    const approval = {
      id: 'appr-1',
      runId,
      kind: 'plan',
      payload: { plan: 'do it' },
      createdAt: '2026-01-01T00:00:02.000Z',
    };
    Object.assign(entry, {
      paused: true,
      permissionMode: 'plan',
      planBaseMode: 'default',
      model: 'model-x',
      effort: 'high',
      editFrom: 'row-1',
      editFromAt: '2026-01-01T00:00:03.000Z',
      tasks: [task],
      costUsd: 1.5,
      durationMs: 2000,
      aborted: true,
      context: { usedTokens: 100, maxTokens: 200000, percentage: 0.05 },
      error: 'stopped',
      status: 'requires_action',
    });
    (entry.permissions as Map<string, unknown>).set(permission.requestId, permission);
    (entry.questions as Map<string, unknown>).set(question.requestId, question);
    (entry.approvals as Map<string, unknown>).set(approval.id, approval);
    (fixture.manager as unknown as { sessionGoals: Map<string, unknown> }).sessionGoals.set('session-main', {
      condition: '全部通过',
      active: true,
      setAt: 42,
    });

    const snap = fixture.manager.snapshots({ replayBudgetBytes: budget })[0]!;
    assert.equal(snap.runId, 'run-main');
    assert.equal(snap.truncated, true);
    assert.equal(snap.seedItems?.[0]?.id, 'turn-1');
    assert.ok(snap.events.length > 0 && snap.events.length < events.length);
    const start = events.length - snap.events.length;
    assert.deepEqual(snap.events, events.slice(start));
    assert.ok(replayBytes(snap) <= budget);
    // The first omitted event must not have fit: the kept events are the
    // longest contiguous suffix, not an arbitrary subset.
    assert.ok(replayBytes(snap) + Buffer.byteLength(JSON.stringify(events[start - 1]!)) + 1 > budget);
    assert.equal(snap.seq, events.length);
    assert.equal(snap.status, 'requires_action');
    assert.equal(snap.paused, true);
    assert.equal(snap.goal !== undefined && snap.goal?.condition, '全部通过');
    assert.deepEqual(snap.context, { usedTokens: 100, maxTokens: 200000, percentage: 0.05 });
    assert.deepEqual(snap.tasks, [task]);
    assert.deepEqual(snap.permissions, [permission]);
    assert.deepEqual(snap.questions, [question]);
    assert.deepEqual(snap.approvals, [approval]);
    assert.equal(snap.permissionMode, 'plan');
    assert.equal(snap.planBaseMode, 'default');
    assert.equal(snap.model, 'model-x');
    assert.equal(snap.effort, 'high');
    assert.equal(snap.editFrom, 'row-1');
    assert.equal(snap.editFromAt, '2026-01-01T00:00:03.000Z');
    assert.equal(snap.costUsd, 1.5);
    assert.equal(snap.durationMs, 2000);
    assert.equal(snap.aborted, true);
    assert.equal(snap.error, 'stopped');
    assert.equal(snap.turnStartedAt, '2026-01-01T00:00:00.000Z');

    const unbounded = fixture.manager.snapshots({ replayBudgetBytes: 1024 * 1024 })[0]!;
    assert.equal(Object.hasOwn(unbounded, 'truncated'), false);
    assert.deepEqual(unbounded.events, events);
    assert.ok(WIRE_SNAPSHOT_BUDGET_BYTES >= budget);
  } finally {
    fixture.manager.shutdown();
  }
});

test('an oversized newest event leaves events empty while keeping metadata and seed', () => {
  const fixture = seeded();
  try {
    const budget = 1024;
    const { runId, entry } = addRun(fixture, {
      events: [
        {
          type: 'block_delta',
          runId: 'pending',
          itemId: 'a1',
          blockId: 'a1:0',
          channel: 'text',
          text: 'small',
        },
        {
          type: 'block_delta',
          runId: 'pending',
          itemId: 'a1',
          blockId: 'a1:0',
          channel: 'text',
          text: 'x'.repeat(5000),
        },
      ],
      seedItem: seedItem(),
      extra: { permissionMode: 'acceptEdits', model: 'm1' },
    });
    for (const event of entry.events as ServerMsg[]) {
      (event as { runId: string }).runId = runId;
    }
    const snap = fixture.manager.snapshots({ replayBudgetBytes: budget })[0]!;
    assert.deepEqual(snap.events, []);
    assert.equal(snap.truncated, true);
    assert.equal(snap.seedItems?.[0]?.id, 'turn-1');
    assert.equal(snap.permissionMode, 'acceptEdits');
    assert.equal(snap.model, 'm1');
    assert.equal(snap.status, 'running');
    assert.equal(snap.seq, 2);
  } finally {
    fixture.manager.shutdown();
  }
});

test('seedItems share the replay budget and are omitted only when they do not fit', () => {
  const fixture = seeded();
  try {
    const budget = 1024;
    const fits = addRun(fixture, {
      seedItem: seedItem('seed'),
      events: deltaEvents('pending', 10, 300),
    });
    for (const event of fits.entry.events as ServerMsg[]) {
      (event as { runId: string }).runId = fits.runId;
    }
    const snap = fixture.manager
      .snapshots({ replayBudgetBytes: budget })
      .find((candidate) => candidate.runId === fits.runId)!;
    assert.equal(snap.seedItems?.[0]?.kind, 'user');
    assert.ok(snap.events.length > 0);
    assert.equal(snap.truncated, true);
    assert.ok(replayBytes(snap) <= budget);

    const oversized = addRun(fixture, { seedItem: seedItem('s'.repeat(5000)) });
    const withoutSeed = fixture.manager
      .snapshots({ replayBudgetBytes: budget })
      .find((candidate) => candidate.runId === oversized.runId)!;
    assert.equal(withoutSeed.seedItems, undefined);
    assert.equal(withoutSeed.truncated, true);
    assert.deepEqual(withoutSeed.events, []);
    assert.equal(withoutSeed.runId, oversized.runId);
  } finally {
    fixture.manager.shutdown();
  }
});

test('multiple runs share the frame budget fairly and carry unused shares forward', () => {
  const fixture = seeded();
  try {
    const budget = 6000;
    const small = addRun(fixture, { events: deltaEvents('pending', 1, 100) });
    const empty = addRun(fixture, {});
    const large = addRun(fixture, { events: deltaEvents('pending', 30, 1000) });
    for (const run of [small, large]) {
      for (const event of run.entry.events as ServerMsg[]) {
        (event as { runId: string }).runId = run.runId;
      }
    }
    const snapshots = fixture.manager.snapshots({ replayBudgetBytes: budget });
    const byId = new Map(snapshots.map((snapshot) => [snapshot.runId, snapshot]));
    const smallSnap = byId.get(small.runId)!;
    const emptySnap = byId.get(empty.runId)!;
    const largeSnap = byId.get(large.runId)!;
    assert.deepEqual(smallSnap.events, small.entry.events);
    assert.equal(Object.hasOwn(smallSnap, 'truncated'), false);
    assert.deepEqual(emptySnap.events, []);
    assert.equal(Object.hasOwn(emptySnap, 'truncated'), false);
    assert.equal(largeSnap.truncated, true);
    assert.ok(largeSnap.events.length > 0 && largeSnap.events.length < 30);
    const start = 30 - largeSnap.events.length;
    assert.deepEqual(largeSnap.events, (large.entry.events as ServerMsg[]).slice(start));
    const total = snapshots.reduce((sum, snapshot) => sum + replayBytes(snapshot), 0);
    assert.ok(total <= budget);
    // The empty and small runs' unused shares rolled into the large run, which
    // therefore keeps more than a naive floor(budget / 3) slice would allow.
    const naiveShare = Math.floor(budget / 3);
    let naiveBytes = 0;
    let naiveCount = 0;
    for (let index = (large.entry.events as ServerMsg[]).length - 1; index >= 0; index -= 1) {
      const bytes = Buffer.byteLength(JSON.stringify((large.entry.events as ServerMsg[])[index]!)) + 1;
      if (naiveBytes + bytes > naiveShare) break;
      naiveBytes += bytes;
      naiveCount += 1;
    }
    assert.ok(largeSnap.events.length > naiveCount);
  } finally {
    fixture.manager.shutdown();
  }
});

test('liveSnapshots returns only bounded live runs of the requested session', () => {
  const fixture = seeded();
  try {
    const live = addRun(fixture, {
      events: deltaEvents('pending', 12, 800),
      sessionId: 'session-live',
    });
    for (const event of live.entry.events as ServerMsg[]) {
      (event as { runId: string }).runId = live.runId;
    }
    addRun(fixture, {
      events: deltaEvents('pending', 12, 800),
      sessionId: 'session-live',
      endedAt: '2026-01-01T00:10:00.000Z',
    });
    addRun(fixture, { events: deltaEvents('pending', 12, 800), sessionId: 'session-other' });

    const snaps = fixture.manager.liveSnapshots('session-live', { replayBudgetBytes: 2500 });
    assert.equal(snaps.length, 1);
    assert.equal(snaps[0]!.runId, live.runId);
    assert.equal(snaps[0]!.truncated, true);
    const start = (live.entry.events as ServerMsg[]).length - snaps[0]!.events.length;
    assert.deepEqual(snaps[0]!.events, (live.entry.events as ServerMsg[]).slice(start));
    assert.ok(replayBytes(snaps[0]!) <= 2500);
  } finally {
    fixture.manager.shutdown();
  }
});

test('startRunResync keeps the complete state even when the wire snapshot is trimmed', async () => {
  const fixture = seeded();
  try {
    const hugeSeed = seedItem('p'.repeat(64 * 1024));
    const { runId, entry } = addRun(fixture, {
      seedItem: hugeSeed,
      events: deltaEvents('pending', 6, 20_000),
    });
    for (const event of entry.events as ServerMsg[]) {
      (event as { runId: string }).runId = runId;
    }
    const wire = fixture.manager.snapshots({ replayBudgetBytes: 1024 })[0]!;
    assert.equal(wire.truncated, true);
    assert.equal(wire.seedItems, undefined);
    assert.deepEqual(wire.events, []);

    const { error, done } = collectResync(fixture.manager, runId, 'resync-regression-seed');
    assert.equal(error, null);
    const payload = await done;
    assert.deepEqual(payload.run.events, []);
    assert.equal(Object.hasOwn(payload.run, 'truncated'), false);
    assert.deepEqual(payload.items, [hugeSeed]);
    assert.equal((payload.items[0] as { text: string }).text.length, 64 * 1024);
  } finally {
    fixture.manager.shutdown();
  }
});

test('startRunResync streams complete live items for a run with huge events', async () => {
  const fixture = seeded();
  try {
    const { runId, entry } = addRun(fixture, { sessionId: 'session-big' });
    const emit = (message: ServerMsg) =>
      (fixture.manager as unknown as { emit: (entry: unknown, message: ServerMsg) => void }).emit(entry, message);
    const expected = new RunLiveAccumulator({
      runId,
      sessionId: 'session-big',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const messages: ServerMsg[] = [
      {
        type: 'user_item',
        runId,
        item: {
          kind: 'user',
          id: 'u1',
          turnId: 'turn-1',
          text: 'big output',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      },
      { type: 'assistant_started', runId, itemId: 'a1', timestamp: '2026-01-01T00:00:01.000Z', turnId: 'turn-1' },
      { type: 'block_started', runId, itemId: 'a1', blockId: 'a1:0', block: { kind: 'text', text: '' } },
      {
        type: 'block_delta',
        runId,
        itemId: 'a1',
        blockId: 'a1:0',
        channel: 'text',
        text: 'y'.repeat(200_000),
      },
    ];
    for (const message of messages) {
      expected.apply(message);
      emit(message);
    }
    const wire = fixture.manager.snapshots({ replayBudgetBytes: 1024 })[0]!;
    assert.equal(wire.truncated, true);
    assert.deepEqual(wire.events, []);

    const { error, done } = collectResync(fixture.manager, runId, 'resync-regression-events');
    assert.equal(error, null);
    const payload = await done;
    assert.deepEqual(payload.items, expected.snapshotItems());
    assert.deepEqual(payload.run.events, []);
    assert.equal(Object.hasOwn(payload.run, 'truncated'), false);
    const assistant = payload.items.find((item) => item.kind === 'assistant');
    assert.equal(
      assistant?.kind === 'assistant' && assistant.blocks[0]?.kind === 'text' && assistant.blocks[0].text.length,
      200_000,
    );
  } finally {
    fixture.manager.shutdown();
  }
});

test('wire snapshots and run_resync carry the startup stage, and omit it when unknown', async () => {
  const fixture = seeded();
  try {
    const known = addRun(fixture, { runId: 'run-stage-known', extra: { stage: 'preparing' } });
    const unknown = addRun(fixture, { runId: 'run-stage-unknown' });
    const snapshots = fixture.manager.snapshots();
    assert.equal(snapshots.find((snapshot) => snapshot.runId === known.runId)?.stage, 'preparing');
    assert.equal(Object.hasOwn(snapshots.find((snapshot) => snapshot.runId === unknown.runId) ?? {}, 'stage'), false);

    const { error, done } = collectResync(fixture.manager, known.runId, 'resync-stage');
    assert.equal(error, null);
    const payload = await done;
    assert.equal(payload.run.stage, 'preparing');

    const absent = collectResync(fixture.manager, unknown.runId, 'resync-stage-absent');
    assert.equal(absent.error, null);
    const absentPayload = await absent.done;
    assert.equal(Object.hasOwn(absentPayload.run, 'stage'), false);
  } finally {
    fixture.manager.shutdown();
  }
});
