import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NOTICE_CONNECTING_DELAY_MS,
  RECONCILE_AUTO_RETRY_MAX,
  ReconcileCoordinator,
  activeNoticeSlot,
  classifyRequestFailure,
  connectionNoticeVisible,
  dataNoticeVisible,
  planReconcileScopes,
} from '../../web/src/state/connectionRecovery.ts';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('failure classification ignores navigator state and follows connection status only', () => {
  assert.equal(classifyRequestFailure({ connStatus: 'recovering', kind: 'timeout' }), 'transport');
  assert.equal(classifyRequestFailure({ connStatus: 'reconnecting', kind: 'network' }), 'transport');
  assert.equal(classifyRequestFailure({ connStatus: 'connecting', kind: 'timeout' }), 'transport');
  assert.equal(classifyRequestFailure({ connStatus: 'online', kind: 'timeout', startedOffline: true }), 'transport');
  assert.equal(classifyRequestFailure({ connStatus: 'online', kind: 'timeout', inRecovery: true }), 'transport');
  assert.equal(classifyRequestFailure({ connStatus: 'online', kind: 'timeout' }), 'data');
  assert.equal(classifyRequestFailure({ connStatus: 'online', kind: 'http', httpStatus: 500 }), 'data');
  assert.equal(classifyRequestFailure({ connStatus: 'online', kind: 'parse' }), 'data');
});

test('connection notice timing: delayed connecting, never recovering, reconnecting immediate', () => {
  assert.equal(connectionNoticeVisible('connecting', 0, NOTICE_CONNECTING_DELAY_MS - 1), false);
  assert.equal(connectionNoticeVisible('connecting', 0, NOTICE_CONNECTING_DELAY_MS), true);
  assert.equal(connectionNoticeVisible('reconnecting', 0, 1), true);
  assert.equal(connectionNoticeVisible('recovering', 0, 100_000), false);
  assert.equal(connectionNoticeVisible('online', 0, 100_000), false);
  assert.equal(connectionNoticeVisible('unauthorized', 0, 100_000), false);
});

test('notice overlay keeps one slot with connection > data > restorePrompt > jumpNotice', () => {
  assert.equal(activeNoticeSlot({ connection: true, data: true, restorePrompt: true, jumpNotice: true }), 'connection');
  assert.equal(activeNoticeSlot({ connection: false, data: true, restorePrompt: true, jumpNotice: true }), 'data');
  assert.equal(
    activeNoticeSlot({ connection: false, data: false, restorePrompt: true, jumpNotice: true }),
    'restorePrompt',
  );
  assert.equal(
    activeNoticeSlot({ connection: false, data: false, restorePrompt: false, jumpNotice: true }),
    'jumpNotice',
  );
  assert.equal(activeNoticeSlot({ connection: false, data: false, restorePrompt: false, jumpNotice: false }), null);
  // Clearing the top slot lets the next priority take over with no residue.
  assert.equal(
    activeNoticeSlot({ connection: false, data: false, restorePrompt: true, jumpNotice: true }),
    'restorePrompt',
  );
});

test('data notices are suppressed off-online and during the first reconcile', () => {
  assert.equal(dataNoticeVisible('online', false, true), true);
  assert.equal(dataNoticeVisible('online', true, true), false);
  assert.equal(dataNoticeVisible('recovering', false, true), false);
  assert.equal(dataNoticeVisible('reconnecting', false, true), false);
  assert.equal(dataNoticeVisible('connecting', false, true), false);
  assert.equal(dataNoticeVisible('online', false, false), false);
});

test('reconcile scope planning covers hello/online/visible and respects hidden pages', () => {
  const visible = { visible: true, activeSessionId: 's1' };
  assert.deepEqual(planReconcileScopes('hello', visible), [
    'list',
    'activeContent',
    'activeState',
    'outline',
    'subagents',
    'systemPrompts',
  ]);
  assert.deepEqual(planReconcileScopes('online', visible), [
    'list',
    'activeContent',
    'activeState',
    'outline',
    'subagents',
  ]);
  assert.deepEqual(planReconcileScopes('visible', visible), ['list', 'activeState', 'activeContent', 'outline']);
  assert.deepEqual(planReconcileScopes('hello', { visible: false, activeSessionId: 's1' }), []);
  assert.deepEqual(planReconcileScopes('hello', { visible: true, activeSessionId: null }), ['list']);
});

test('reconcile coordinator is single-flight, retries once automatically, then surfaces a data error', async () => {
  let calls = 0;
  const coordinator = new ReconcileCoordinator({ retryDelayMs: 0, now: () => calls });
  coordinator.setConnection({ status: 'online', connGen: 1, epoch: 'e1' });
  const first = coordinator.reconcile('activeContent', 'hello', async () => {
    calls += 1;
    throw Object.assign(new Error('boom'), { classification: 'data' });
  });
  const second = coordinator.reconcile('activeContent', 'hello', async () => {
    calls += 100;
  });
  assert.equal(first, second, 'the second call joins the in-flight scope');
  const outcome = await first;
  assert.equal(outcome.result, 'failed');
  assert.equal(outcome.classification, 'data');
  // The queued same-reason call runs once after failure instead of looping.
  assert.equal(calls, 1 + RECONCILE_AUTO_RETRY_MAX + 100);
  await flush();
  assert.equal(calls, 1 + RECONCILE_AUTO_RETRY_MAX + 100, 'the queued reason does not loop after failure');
  assert.equal(coordinator.scopeError('activeContent'), null, 'the successful queued run cleared the error');
});

test('a queued reconcile reason runs once after success and stale generations never set errors', async () => {
  let runs = 0;
  const coordinator = new ReconcileCoordinator({ retryDelayMs: 0 });
  coordinator.setConnection({ status: 'online', connGen: 1, epoch: 'e1' });
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = coordinator.reconcile('outline', 'hello', async () => {
    runs += 1;
    await gate;
  });
  const queued = coordinator.reconcile('outline', 'manual', async () => {
    runs += 1;
  });
  assert.equal(first, queued);
  release!();
  await first;
  await flush();
  assert.equal(runs, 2, 'a queued reason reruns the scope once');

  // Generation change mid-flight: the old failure is dropped, never an error.
  let rejectOld: ((error: unknown) => void) | null = null;
  const oldRun = coordinator.reconcile('activeContent', 'hello', () => {
    return new Promise<void>((_resolve, reject) => {
      rejectOld = reject;
    });
  });
  coordinator.setConnection({ status: 'online', connGen: 2, epoch: 'e1' });
  const fresh = coordinator.reconcile('activeContent', 'hello', async () => {});
  const freshOutcome = await fresh;
  assert.equal(freshOutcome.result, 'ok');
  rejectOld!(Object.assign(new Error('late'), { classification: 'data' }));
  const oldOutcome = await oldRun;
  assert.equal(oldOutcome.result, 'stale');
  assert.equal(coordinator.scopeError('activeContent'), null, 'an old-generation failure cannot light a new error');
});

test('randomized reconnect races keep the newest generation authoritative (25 seeds)', async () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const random = seededRandom(seed);
    const coordinator = new ReconcileCoordinator({ retryDelayMs: 0 });
    coordinator.setConnection({ status: 'online', connGen: 1, epoch: 'e1' });
    const pending: Array<{ reject: (error: unknown) => void; resolve: () => void }> = [];
    let oldAttempt = 0;
    const oldOutcome = coordinator.reconcile('activeContent', 'hello', () => {
      oldAttempt += 1;
      if (oldAttempt > 1) return Promise.reject(new Error('old-again'));
      return new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
    });
    // Randomly deliver: new hello before/after the old response settles.
    const helloFirst = random() < 0.5;
    const runFresh = () =>
      coordinator.reconcile('activeContent', 'hello', async () => {
        if (random() < 0.3) throw Object.assign(new Error('fail'), { classification: 'data' });
      });
    let freshOutcome: Promise<{ result: string; classification?: string }>;
    if (helloFirst) {
      coordinator.setConnection({ status: 'online', connGen: 2, epoch: 'e1' });
      freshOutcome = runFresh();
      // The old request resolves after the new generation took over.
      if (random() < 0.5) pending[0]!.reject(new Error('old'));
      else pending[0]!.resolve();
    } else {
      if (random() < 0.5) pending[0]!.reject(new Error('old'));
      else pending[0]!.resolve();
      await flush();
      coordinator.setConnection({ status: 'online', connGen: 2, epoch: 'e1' });
      freshOutcome = runFresh();
    }
    const old = await oldOutcome;
    const fresh = await freshOutcome;
    if (helloFirst) assert.equal(old.result, 'stale', `seed ${seed}: old generation is stale`);
    else assert.notEqual(old.result, 'stale', `seed ${seed}: old install finishes before reconnect`);
    if (fresh.result === 'ok') assert.equal(coordinator.scopeError('activeContent'), null);
    else assert.equal(coordinator.scopeError('activeContent'), 'data');
  }
});

test('a queued reconcile run keeps the session reconciling until idle and surfaces its error', async () => {
  const coordinator = new ReconcileCoordinator({ retryDelayMs: 0 });
  coordinator.setConnection({ status: 'online', connGen: 1, epoch: 'e1' });
  let releaseFirst: (() => void) | null = null;
  let releaseQueued: (() => void) | null = null;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const queuedGate = new Promise<void>((resolve) => {
    releaseQueued = resolve;
  });
  let reconciling = false;
  let dataErrorScopes: string[] = [];
  const allScopes = ['list', 'activeContent', 'activeState', 'outline', 'subagents', 'systemPrompts', 'listState'];
  const syncSessionState = () => {
    dataErrorScopes = allScopes.filter((scope) => coordinator.scopeError(scope as never) === 'data');
    reconciling = coordinator.isReconciling();
  };
  const runFromSession = async (reason: 'hello' | 'manual', handler: () => Promise<void>) => {
    reconciling = true;
    try {
      await coordinator.reconcileScopes(reason, ['activeState'], { activeState: handler });
    } finally {
      syncSessionState();
    }
  };

  const first = runFromSession('hello', async () => {
    await firstGate;
  });
  const queued = runFromSession('manual', async () => {
    await queuedGate;
    throw Object.assign(new Error('queued state failed'), { classification: 'data' });
  });

  releaseFirst!();
  await flush();
  releaseQueued!();
  await Promise.all([first, queued]);

  assert.equal(reconciling, false, 'the session leaves reconciling after the queued run settles');
  assert.deepEqual(dataErrorScopes, ['activeState'], 'the queued run error reaches session data errors');
  assert.equal(dataNoticeVisible('online', reconciling, dataErrorScopes.length > 0), true);
});

test('epoch change invalidates in-flight scope work', async () => {
  const coordinator = new ReconcileCoordinator({ retryDelayMs: 0 });
  coordinator.setConnection({ status: 'online', connGen: 1, epoch: 'e1' });
  let release: (() => void) | null = null;
  const oldOutcome = coordinator.reconcile('activeState', 'hello', () => {
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  coordinator.setConnection({ status: 'online', connGen: 1, epoch: 'e2' });
  const next = await coordinator.reconcile('activeState', 'epoch_changed', async () => {});
  release!();
  const old = await oldOutcome;
  assert.equal(old.result, 'stale');
  assert.equal(next.result, 'ok');
});
