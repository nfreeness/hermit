import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionControl } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-rm-control-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { RunManager } = await import('./run-manager.js');
const { PromptStore } = await import('./system-prompts.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const promptStore = new PromptStore();

type Guard = { status: 'clear' } | { status: 'held'; control: SessionControl } | { status: 'unknown'; reason: string };

const held: Guard = {
  status: 'held',
  control: { holder: 'background', phase: 'running', action: 'stop', revision: 'rev-1' },
};
const unknown: Guard = { status: 'unknown', reason: 'scan failed' };
const clear: Guard = { status: 'clear' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function fakeHandle(options: Record<string, unknown>) {
  return {
    runId: options.runId,
    sessionId: options.sessionId,
    abort: () => {},
    interrupt: () => {},
    steer: () => null,
    setPermissionMode: async () => {},
    setModel: async () => {},
    setEffort: async () => true,
    answerApproval: () => true,
    answerPermission: () => true,
    answerQuestion: () => false,
    rejectQuestion: () => false,
    stopTask: async () => false,
    backgroundTaskCount: () => 0,
    tasks: { snapshot: () => [], liveCount: () => 0 },
  };
}

function fixture(
  options: {
    isSessionBusy?: (sessionId: string) => boolean;
    verifyEditCheckpoint?: (sessionId: string, turnUuid: string) => boolean;
    refresh?: (sessionId: string) => Promise<Guard>;
  } = {},
) {
  const starts: Record<string, unknown>[] = [];
  const broadcasts: Array<Record<string, unknown>> = [];
  const syncGuards = new Map<string, Guard>();
  const writeGuards = new Map<string, Guard>();
  const assertCalls: string[] = [];
  const refreshCalls: string[] = [];
  const controls = {
    current: (sessionId: string) => {
      const guard = syncGuards.get(sessionId);
      return guard && guard.status === 'held' ? guard.control : null;
    },
    guardSync: (sessionId: string) => syncGuards.get(sessionId) ?? clear,
    assertWritable: async (sessionId: string) => {
      assertCalls.push(sessionId);
      return writeGuards.get(sessionId) ?? syncGuards.get(sessionId) ?? clear;
    },
    refresh: async (sessionId: string) => {
      refreshCalls.push(sessionId);
      return options.refresh ? options.refresh(sessionId) : clear;
    },
  };
  const manager = new RunManager(
    {
      broadcast: (message: Record<string, unknown>) => broadcasts.push(message),
      onSessionChanged: () => {},
      isSessionBusy: options.isSessionBusy,
      verifyEditCheckpoint: options.verifyEditCheckpoint,
    } as never,
    ((start: Record<string, unknown>) => {
      const snapshot = { ...start };
      starts.push(snapshot);
      return fakeHandle(snapshot);
    }) as never,
    promptStore,
  );
  manager.setControls(controls);
  return {
    manager,
    starts,
    broadcasts,
    syncGuards,
    writeGuards,
    assertCalls,
    refreshCalls,
    private: manager as unknown as {
      queues: Map<string, { sessionId: string | null; items: Record<string, unknown>[]; paused: boolean }>;
      runs: Map<string, Record<string, unknown>>;
      runBySession: Map<string, string>;
      editGates: Map<string, Record<string, unknown>>;
      taskOwners: Map<string, string>;
    },
  };
}

function privateDispatch(manager: ReturnType<typeof fixture>['manager'], sessionId: string): void {
  (manager as unknown as { dispatchNext: (sessionId: string) => void }).dispatchNext(sessionId);
}

function seedQueue(manager: ReturnType<typeof fixture>['manager'], sessionId: string, paused = false) {
  const queues = (
    manager as unknown as {
      queues: Map<string, { sessionId: string | null; items: Record<string, unknown>[]; paused: boolean }>;
    }
  ).queues;
  const queue = {
    sessionId,
    items: [
      {
        id: 'q1',
        sessionId,
        cwd: stateDir,
        text: 'queued message',
        imageIds: [],
        permissionMode: 'default',
        backend: 'claude-code',
        createdAt: new Date().toISOString(),
      },
    ],
    paused,
  };
  queues.set(`s:${sessionId}`, queue);
  return queue;
}

test('start checks local conflicts before occupancy controls', () => {
  const f = fixture({ isSessionBusy: () => true });
  f.syncGuards.set('sess-busy-side', held);
  assert.deepEqual(
    f.manager.start({
      runId: 'r-side',
      sessionId: 'sess-busy-side',
      cwd: stateDir,
      text: 'hi',
      images: [],
      permissionMode: 'default',
    }),
    { ok: false, error: '当前会话有侧边提问正在进行，请稍候', code: 'session_side_question_busy' },
  );
  assert.equal(f.assertCalls.length, 0);

  const g = fixture();
  g.syncGuards.set('sess-edit', held);
  g.private.editGates.set('sess-edit', {
    runId: 'old',
    editFrom: 'row',
    turnUuid: 'turn',
    phase: 'awaiting-exit',
    exitSeen: false,
    aborted: false,
    attempts: 0,
  });
  assert.deepEqual(
    g.manager.start({
      runId: 'r-edit',
      sessionId: 'sess-edit',
      cwd: stateDir,
      text: 'hi',
      images: [],
      permissionMode: 'default',
    }),
    { ok: false, error: '正在确认编辑结果，请稍候', code: 'edit_confirming' },
  );

  // A live run in the same session keeps session_busy even while held.
  const h = fixture();
  h.syncGuards.set('sess-run', held);
  h.private.runs.set('run-existing', { runId: 'run-existing', sessionId: 'sess-run', backend: 'claude-code' });
  h.private.runBySession.set('sess-run', 'run-existing');
  assert.deepEqual(
    h.manager.start({
      runId: 'r-next',
      sessionId: 'sess-run',
      cwd: stateDir,
      text: 'hi',
      images: [],
      permissionMode: 'default',
    }),
    { ok: false, error: '这个会话正在运行，先停止或等它结束', code: 'session_busy' },
  );
});

test('start rejects held and unknown controls with stable codes', () => {
  const f = fixture();
  f.syncGuards.set('sess-held', held);
  assert.deepEqual(
    f.manager.start({
      runId: 'r-held',
      sessionId: 'sess-held',
      cwd: stateDir,
      text: 'hi',
      images: [],
      permissionMode: 'default',
    }),
    { ok: false, error: '会话正在被占用，暂时不能在这里继续。', code: 'session_controlled' },
  );
  assert.equal(f.starts.length, 0);

  f.syncGuards.set('sess-unknown', unknown);
  assert.deepEqual(
    f.manager.start({
      runId: 'r-unknown',
      sessionId: 'sess-unknown',
      cwd: stateDir,
      text: 'hi',
      images: [],
      permissionMode: 'default',
    }),
    { ok: false, error: '暂时无法确认会话状态，请稍后再试。', code: 'session_state_unknown' },
  );
  assert.equal(f.starts.length, 0);
});

test('isLocallyHeld covers edit gate, live run, task owners and side questions but not queues', () => {
  const f = fixture({ isSessionBusy: (id) => id === 'sess-side' });
  assert.equal(f.manager.isLocallyHeld('sess-side'), true);
  assert.equal(f.manager.isLocallyHeld('sess-clear'), false);
  seedQueue(f.manager, 'sess-clear', false);
  assert.equal(f.manager.isLocallyHeld('sess-clear'), false, 'a queue is not a local writer');

  f.private.taskOwners.set('sess-task', 'run-task');
  assert.equal(f.manager.isLocallyHeld('sess-task'), true);

  f.private.runs.set('run-edit', { runId: 'run-edit', sessionId: 'sess-edit', endedAt: null });
  f.private.runBySession.set('sess-edit', 'run-edit');
  assert.equal(f.manager.isLocallyHeld('sess-edit'), true);
  f.private.runs.get('run-edit')!.endedAt = '2026-01-01T00:00:00.000Z';
  assert.equal(f.manager.isLocallyHeld('sess-edit'), false);

  f.private.editGates.set('sess-gate', { phase: 'verifying' });
  assert.equal(f.manager.isLocallyHeld('sess-gate'), true);
  f.private.editGates.get('sess-gate')!.phase = 'done';
  assert.equal(f.manager.isLocallyHeld('sess-gate'), false);
});

test('control appearance pauses an unpaused queue once and broadcasts it', () => {
  const f = fixture();
  const queue = seedQueue(f.manager, 'sess-q', false);
  f.manager.pauseQueueForControl('sess-q');
  assert.equal(queue.paused, true);
  const queueMsgs = f.broadcasts.filter((message) => message.type === 'queue_state');
  assert.equal(queueMsgs.length, 1);
  assert.equal((queueMsgs[0]!.state as { paused: boolean }).paused, true);

  f.manager.pauseQueueForControl('sess-q');
  assert.equal(f.broadcasts.filter((message) => message.type === 'queue_state').length, 1);
});

test('dispatchNext pauses on held, skips and refreshes on unknown, and only dispatches after user resume on clear', async () => {
  const f = fixture();
  const queue = seedQueue(f.manager, 'sess-dispatch', false);
  f.syncGuards.set('sess-dispatch', held);
  f.manager.flushLocalQueuesAfterSideQuestion('sess-dispatch');
  assert.equal(f.starts.length, 0);
  assert.equal(queue.paused, true);
  assert.equal(queue.items.length, 1);
  assert.equal(f.assertCalls.at(-1), 'sess-dispatch');

  const g = fixture();
  const unknownQueue = seedQueue(g.manager, 'sess-unknown', false);
  g.syncGuards.set('sess-unknown', unknown);
  g.manager.flushLocalQueuesAfterSideQuestion('sess-unknown');
  assert.equal(g.starts.length, 0);
  assert.equal(unknownQueue.paused, false, 'unknown does not pause the queue');
  assert.equal(unknownQueue.items.length, 1);
  assert.equal(g.refreshCalls.at(-1), 'sess-unknown');

  // A later clear dispatch after user resume starts the queued item.
  g.syncGuards.set('sess-unknown', clear);
  g.writeGuards.set('sess-unknown', clear);
  assert.equal(await g.manager.queueResume('sess-unknown', null), true);
  assert.equal(g.starts.length, 1);
  assert.equal(g.starts[0]!.sessionId, 'sess-unknown');
  assert.equal(unknownQueue.items.length, 0);
  assert.equal(unknownQueue.paused, false);
});

test('dispatchNext retries after an unknown guard refresh resolves clear', async () => {
  const pending = deferred<Guard>();
  const f = fixture({ refresh: () => pending.promise });
  const queue = seedQueue(f.manager, 'sess-retry', false);
  f.syncGuards.set('sess-retry', unknown);
  privateDispatch(f.manager, 'sess-retry');
  assert.equal(f.starts.length, 0);
  assert.equal(queue.paused, false);
  assert.equal(queue.items.length, 1);
  assert.deepEqual(f.refreshCalls, ['sess-retry']);

  f.syncGuards.set('sess-retry', clear);
  pending.resolve(clear);
  await tick();
  assert.equal(queue.paused, false);
  assert.equal(queue.items.length, 0);
  assert.equal(f.starts.length, 1);
  assert.equal(f.starts[0]!.sessionId, 'sess-retry');
});

test('dispatchNext does not loop or dispatch when guardSync is still unknown after refresh', async () => {
  const pending = deferred<Guard>();
  const f = fixture({ refresh: () => pending.promise });
  const queue = seedQueue(f.manager, 'sess-still-unknown', false);
  f.syncGuards.set('sess-still-unknown', unknown);
  privateDispatch(f.manager, 'sess-still-unknown');
  assert.equal(f.refreshCalls.length, 1);

  // The refresh claims clear but the latest synchronous guard is still unknown.
  pending.resolve(clear);
  await tick();
  assert.equal(f.refreshCalls.length, 1);
  assert.equal(f.starts.length, 0);
  assert.equal(queue.paused, false);
  assert.equal(queue.items.length, 1);
});

test('dispatchNext pauses the queue when an unknown refresh resolves held', async () => {
  const pending = deferred<Guard>();
  const f = fixture({ refresh: () => pending.promise });
  const queue = seedQueue(f.manager, 'sess-refresh-held', false);
  f.syncGuards.set('sess-refresh-held', unknown);
  privateDispatch(f.manager, 'sess-refresh-held');

  pending.resolve(held);
  await tick();
  assert.equal(f.starts.length, 0);
  assert.equal(queue.paused, true);
  assert.equal(queue.items.length, 1);
  assert.equal(f.refreshCalls.length, 1);
  assert.equal(f.assertCalls.at(-1), 'sess-refresh-held');
  const queueMsgs = f.broadcasts.filter((message) => message.type === 'queue_state');
  assert.equal(queueMsgs.length, 1);
  assert.equal((queueMsgs[0]!.state as { paused: boolean }).paused, true);
});

test('dispatchNext keeps paused/empty/local-conflict behavior after an unknown refresh resolves clear', async () => {
  // Empty queue never even starts a refresh.
  {
    const f = fixture();
    f.syncGuards.set('sess-empty', unknown);
    privateDispatch(f.manager, 'sess-empty');
    assert.equal(f.refreshCalls.length, 0);
    assert.equal(f.starts.length, 0);
  }

  // A paused queue stays paused and is never auto-resumed by clear.
  {
    const pending = deferred<Guard>();
    const f = fixture({ refresh: () => pending.promise });
    const queue = seedQueue(f.manager, 'sess-paused', true);
    f.syncGuards.set('sess-paused', unknown);
    privateDispatch(f.manager, 'sess-paused');
    f.syncGuards.set('sess-paused', clear);
    pending.resolve(clear);
    await tick();
    assert.equal(queue.paused, true);
    assert.equal(queue.items.length, 1);
    assert.equal(f.starts.length, 0);
  }

  // A local run started during the refresh blocks the retry.
  {
    const pending = deferred<Guard>();
    const f = fixture({ refresh: () => pending.promise });
    const queue = seedQueue(f.manager, 'sess-wait', false);
    f.syncGuards.set('sess-wait', unknown);
    privateDispatch(f.manager, 'sess-wait');
    f.private.runs.set('run-local', { runId: 'run-local', sessionId: 'sess-wait', endedAt: null });
    f.private.runBySession.set('sess-wait', 'run-local');
    f.syncGuards.set('sess-wait', clear);
    pending.resolve(clear);
    await tick();
    assert.equal(queue.items.length, 1);
    assert.equal(f.starts.length, 0);
  }

  // An edit gate appearing during the refresh blocks the retry.
  {
    const pending = deferred<Guard>();
    const f = fixture({ refresh: () => pending.promise });
    const queue = seedQueue(f.manager, 'sess-gate-retry', false);
    f.syncGuards.set('sess-gate-retry', unknown);
    privateDispatch(f.manager, 'sess-gate-retry');
    f.private.editGates.set('sess-gate-retry', { phase: 'verifying' });
    f.syncGuards.set('sess-gate-retry', clear);
    pending.resolve(clear);
    await tick();
    assert.equal(queue.items.length, 1);
    assert.equal(f.starts.length, 0);
  }

  // A side question appearing during the refresh blocks the retry.
  {
    const pending = deferred<Guard>();
    let sideBusy = false;
    const f = fixture({
      isSessionBusy: (sessionId) => sessionId === 'sess-side-retry' && sideBusy,
      refresh: () => pending.promise,
    });
    const queue = seedQueue(f.manager, 'sess-side-retry', false);
    f.syncGuards.set('sess-side-retry', unknown);
    privateDispatch(f.manager, 'sess-side-retry');
    sideBusy = true;
    f.syncGuards.set('sess-side-retry', clear);
    pending.resolve(clear);
    await tick();
    assert.equal(queue.items.length, 1);
    assert.equal(f.starts.length, 0);
  }
});

test('queueSendNow and queueResume guard held and unknown states', async () => {
  const f = fixture();
  const queue = seedQueue(f.manager, 'sess-queue', true);
  f.writeGuards.set('sess-queue', held);
  assert.deepEqual(await f.manager.queueSendNow('sess-queue', null), {
    ok: false,
    error: '会话正在被占用，暂时不能在这里继续。',
    code: 'session_controlled',
  });
  assert.equal(queue.paused, true);
  assert.equal(queue.items.length, 1);

  f.writeGuards.set('sess-queue', unknown);
  assert.deepEqual(await f.manager.queueSendNow('sess-queue', null), {
    ok: false,
    error: '暂时无法确认会话状态，请稍后再试。',
    code: 'session_state_unknown',
  });
  assert.equal(queue.paused, true);
  assert.equal(await f.manager.queueResume('sess-queue', null), false);
  assert.equal(queue.paused, true);

  f.writeGuards.set('sess-queue', held);
  assert.equal(await f.manager.queueResume('sess-queue', null), false);
  assert.equal(queue.paused, true);

  f.writeGuards.set('sess-queue', clear);
  assert.equal(await f.manager.queueResume('sess-queue', null), true);
  assert.equal(queue.paused, false);
  assert.equal(f.starts.length, 1);
});

test('an unpaused local queue flushes after a side question only when no control holds it', () => {
  const f = fixture();
  seedQueue(f.manager, 'sess-side-flush', false);
  f.syncGuards.set('sess-side-flush', held);
  f.manager.flushLocalQueuesAfterSideQuestion('sess-side-flush');
  assert.equal(f.starts.length, 0);
  const queue = f.private.queues.get('s:sess-side-flush')!;
  assert.equal(queue.paused, true);
  // A paused queue is never auto-resumed just because control disappeared.
  f.syncGuards.set('sess-side-flush', clear);
  f.manager.flushLocalQueuesAfterSideQuestion('sess-side-flush');
  assert.equal(f.starts.length, 0);
  assert.equal(queue.paused, true);
});
