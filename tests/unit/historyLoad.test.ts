import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, SessionDetail } from '@hermit/protocol';
import {
  applyHistoryCancelReason,
  itemMatchesTarget,
  loadHistoryToTarget,
  windowContainsTarget,
  type HistoryLoadOptions,
  type HistoryPageRequest,
} from '../../web/src/state/historyLoad.ts';
import { RESTORE_MAX_PAGES, RESTORE_MAX_ROWS, WINDOW_ROWS } from '../../web/src/state/memoryBudget.ts';

function item(id: string, opts: Partial<{ kind: 'user' | 'assistant'; turnId: string; messageId: string }> = {}): Item {
  if (opts.kind === 'assistant') {
    return {
      id,
      kind: 'assistant',
      timestamp: null,
      blocks: [],
      ...(opts.turnId ? { turnId: opts.turnId } : {}),
      ...(opts.messageId ? { messageId: opts.messageId } : {}),
    } as Item;
  }
  return {
    id,
    kind: 'user',
    text: id,
    timestamp: null,
    ...(opts.turnId ? { turnId: opts.turnId } : {}),
  } as Item;
}

function detail(ids: string[], opts: Partial<SessionDetail> = {}): SessionDetail {
  return {
    summary: {
      id: 's1',
      projectId: 'p',
      projectPath: '/tmp/p',
      title: 's1',
      createdAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
      messageCount: ids.length,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 100,
    },
    items: ids.map((id) => item(id)),
    before: ids[0] ?? null,
    hasMoreBefore: ids.length > 0,
    ...opts,
  };
}

interface Harness {
  window: SessionDetail;
  applied: SessionDetail[];
  requests: HistoryPageRequest[];
  options: (overrides?: Partial<HistoryLoadOptions>) => HistoryLoadOptions;
}

function harness(
  initial: SessionDetail,
  fetchPage: (request: HistoryPageRequest) => Promise<SessionDetail>,
  overrides: Partial<HistoryLoadOptions> = {},
): Harness {
  const state: Harness = {
    window: initial,
    applied: [],
    requests: [],
    options: (next = {}) => ({
      sessionId: 's1',
      targetId: 'none',
      startRows: initial.items.length,
      pageLimit: 4,
      signal: new AbortController().signal,
      currentWindow: () => state.window,
      fetchPage: async (request) => {
        state.requests.push(request);
        return fetchPage(request);
      },
      applyPage: (next, previous) => {
        state.applied.push(next);
        state.window = next;
        assert.ok(next.items.length >= previous.items.length);
      },
      ...overrides,
      ...next,
    }),
  };
  return state;
}

test('item identities: item id, turn id and assistant message id all locate a target', () => {
  const assistant = item('a1', { kind: 'assistant', turnId: 't1', messageId: 'm1' });
  assert.equal(itemMatchesTarget(assistant, 'a1'), true);
  assert.equal(itemMatchesTarget(assistant, 't1'), true);
  assert.equal(itemMatchesTarget(assistant, 'm1'), true);
  assert.equal(itemMatchesTarget(assistant, 'other'), false);
  assert.equal(windowContainsTarget(detail(['u1']), 'u1'), true);
  assert.equal(windowContainsTarget(detail(['u1']), 'u2'), false);
  assert.equal(windowContainsTarget(null, 'u1'), false);
});

test('an already loaded target returns found without fetching', async () => {
  const state = harness(detail(['u1', 'u2']), async () => {
    throw new Error('must not fetch');
  });
  const outcome = await loadHistoryToTarget(state.options({ targetId: 'u1' }));
  assert.deepEqual(outcome, {
    result: 'found',
    pages: 0,
    rows: 0,
    budgetPages: RESTORE_MAX_PAGES,
    budgetRows: RESTORE_MAX_ROWS,
  });
  assert.equal(state.requests.length, 0);
});

test('pages backwards until the target is loaded, merging each page and updating the cursor', async () => {
  const initial = detail(['u3', 'u4'], { before: 'u3', hasMoreBefore: true });
  const pages: Record<string, SessionDetail> = {
    u3: detail(['u1', 'u2'], { before: 'u1', hasMoreBefore: true }),
    u1: detail(['t0'], { before: 't0', hasMoreBefore: true }),
  };
  const state = harness(initial, async ({ before }) => pages[before]!);
  const outcome = await loadHistoryToTarget(state.options({ targetId: 't0', pageLimit: 2 }));
  assert.equal(outcome.result, 'found');
  assert.equal(outcome.pages, 2);
  assert.equal(outcome.rows, 3);
  assert.deepEqual(
    state.window.items.map((row) => row.id),
    ['t0', 'u1', 'u2', 'u3', 'u4'],
  );
  assert.equal(state.applied.length, 2);
  assert.equal(state.requests[0]?.before, 'u3');
  assert.equal(state.requests[1]?.before, 'u1');
  assert.equal(state.window.before, 't0');
  assert.equal(state.window.hasMoreBefore, true);
});

test('an empty exhausted page clears hasMoreBefore without moving the cursor; reset/404 exhaust', async () => {
  const initial = detail(['u1', 'u2'], { before: 'u1', hasMoreBefore: true });
  const state = harness(initial, async () => ({
    ...detail([]),
    before: null,
    hasMoreBefore: false,
  }));
  const outcome = await loadHistoryToTarget(state.options({ targetId: 'old' }));
  assert.equal(outcome.result, 'exhausted');
  assert.equal(state.applied.length, 1);
  assert.equal(state.window.hasMoreBefore, false);
  assert.equal(state.window.before, 'u1');

  const resetState = harness(initial, async () => ({ ...detail([]), reset: true }));
  assert.equal((await loadHistoryToTarget(resetState.options({ targetId: 'old' }))).result, 'exhausted');
  assert.equal(resetState.applied.length, 0);

  const missingState = harness(initial, async () => {
    throw Object.assign(new Error('missing'), { status: 404 });
  });
  assert.equal((await loadHistoryToTarget(missingState.options({ targetId: 'old' }))).result, 'exhausted');
});

test('a failed page keeps the window; an empty page claiming more is also a failure', async () => {
  const initial = detail(['u1', 'u2'], { before: 'u1', hasMoreBefore: true });
  const failure = harness(initial, async () => {
    throw new Error('network');
  });
  assert.equal((await loadHistoryToTarget(failure.options({ targetId: 'old' }))).result, 'failed');
  assert.equal(failure.applied.length, 0);
  assert.equal(failure.window, initial);

  const emptyMore = harness(initial, async () => ({ ...detail([]), hasMoreBefore: true }));
  assert.equal((await loadHistoryToTarget(emptyMore.options({ targetId: 'old' }))).result, 'failed');
  assert.equal(emptyMore.applied.length, 0);
});

test('budget stops at maxPages, at maxRows, and never exceeds WINDOW_ROWS', async () => {
  const initial = detail(['u5'], { before: 'u5', hasMoreBefore: true });
  const page = (ids: string[], before: string) => detail(ids, { before, hasMoreBefore: true });
  const byPage = async ({ before }: HistoryPageRequest) =>
    before === 'u5' ? page(['u3', 'u4'], 'u3') : page(['u1', 'u2'], 'u1');

  const byPages = harness(initial, byPage);
  const pagesOutcome = await loadHistoryToTarget(
    byPages.options({ targetId: 'old', maxPages: 2, maxRows: 100, pageLimit: 4 }),
  );
  assert.equal(pagesOutcome.result, 'budget');
  assert.equal(pagesOutcome.pages, 2);
  assert.equal(pagesOutcome.rows, 4);
  assert.equal(pagesOutcome.budgetPages, 2);
  assert.equal(pagesOutcome.budgetRows, 100);

  // Remaining row budget clamps the request and stops once spent.
  const byRows = harness(initial, byPage);
  const rowsOutcome = await loadHistoryToTarget(
    byRows.options({ targetId: 'old', maxPages: 6, maxRows: 3, pageLimit: 4 }),
  );
  assert.equal(rowsOutcome.result, 'budget');
  assert.equal(rowsOutcome.rows <= 3, true);
  assert.equal(byRows.requests[0]?.limit, 3);
  assert.equal(byRows.window.items.length <= WINDOW_ROWS, true);

  // A page whose addition would pass the row budget is not applied.
  const overshoot = harness(initial, async () => page(['u2', 'u3', 'u4'], 'u2'));
  const overshootOutcome = await loadHistoryToTarget(overshoot.options({ targetId: 'old', maxRows: 2, pageLimit: 4 }));
  assert.equal(overshootOutcome.result, 'budget');
  assert.equal(overshootOutcome.rows, 0);
  assert.equal(overshoot.applied.length, 0);
  assert.equal(overshoot.window, initial);

  // Effective budget is capped by the room left in the window.
  const full = detail(
    Array.from({ length: WINDOW_ROWS }, (_, i) => `u${i}`),
    {
      before: 'u0',
      hasMoreBefore: true,
    },
  );
  const fullState = harness(full, async () => {
    throw new Error('must not fetch');
  });
  const fullOutcome = await loadHistoryToTarget(fullState.options({ targetId: 'old', startRows: WINDOW_ROWS }));
  assert.equal(fullOutcome.result, 'budget');
  assert.equal(fullOutcome.budgetRows, 0);
  assert.equal(fullState.requests.length, 0);
});

test('cancellation before and during a request returns cancelled without applying', async () => {
  const initial = detail(['u2'], { before: 'u2', hasMoreBefore: true });
  const preAborted = new AbortController();
  preAborted.abort();
  const pre = harness(initial, async () => {
    throw new Error('must not fetch');
  });
  assert.equal(
    (await loadHistoryToTarget(pre.options({ targetId: 'old', signal: preAborted.signal }))).result,
    'cancelled',
  );

  const controller = new AbortController();
  const during = harness(initial, async ({ signal }) => {
    return new Promise<SessionDetail>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
  });
  const pending = loadHistoryToTarget(during.options({ targetId: 'old', signal: controller.signal }));
  controller.abort();
  assert.equal((await pending).result, 'cancelled');
  assert.equal(during.applied.length, 0);
});

test('a window replaced while a page is in flight drops the stale page and refetches from its cursor', async () => {
  const initial = detail(['u2', 'u3'], { before: 'u2', hasMoreBefore: true });
  let state: Harness;
  state = harness(initial, async ({ before }) => {
    if (before === 'u2') {
      // A replacement tail window shifts the cursor while the old page is in
      // flight; the page answers a cursor the window no longer carries.
      state.window = detail(['v2', 'v3'], { before: 'v2', hasMoreBefore: true });
      return detail(['u1'], { before: 'u1', hasMoreBefore: true });
    }
    return detail(['old'], { before: 'old', hasMoreBefore: false });
  });
  const outcome = await loadHistoryToTarget(state.options({ targetId: 'old' }));
  assert.equal(outcome.result, 'found');
  assert.equal(outcome.pages, 2);
  assert.equal(outcome.rows, 1);
  assert.deepEqual(
    state.window.items.map((row) => row.id),
    ['old', 'v2', 'v3'],
  );
  assert.equal(state.requests[0]?.before, 'u2');
  assert.equal(state.requests[1]?.before, 'v2');

  // If the replacement window has nothing older, the target cannot be loaded.
  const exhausted = harness(initial, async () => {
    exhausted.window = detail(['v2', 'v3'], { before: 'v2', hasMoreBefore: false });
    return detail(['u1'], { before: 'u1', hasMoreBefore: true });
  });
  const exhaustedOutcome = await loadHistoryToTarget(exhausted.options({ targetId: 'old' }));
  assert.equal(exhaustedOutcome.result, 'exhausted');
  assert.equal(exhausted.applied.length, 0);

  const nullWindow = harness(initial, async () => {
    nullWindow.window = null as unknown as SessionDetail;
    return detail(['u1'], { before: 'u1', hasMoreBefore: true });
  });
  assert.equal((await loadHistoryToTarget(nullWindow.options({ targetId: 'old' }))).result, 'cancelled');
});

test('only a proven history reset maps a cancelled restore to exhausted', () => {
  const cancelled = {
    result: 'cancelled' as const,
    pages: 2,
    rows: 300,
    budgetPages: RESTORE_MAX_PAGES,
    budgetRows: RESTORE_MAX_ROWS,
  };
  assert.deepEqual(applyHistoryCancelReason(cancelled, 'reset'), { ...cancelled, result: 'exhausted' });
  assert.equal(applyHistoryCancelReason(cancelled, 'reader'), cancelled);
  assert.equal(applyHistoryCancelReason(cancelled, 'session'), cancelled);
  assert.equal(applyHistoryCancelReason(cancelled, 'superseded'), cancelled);
  assert.equal(applyHistoryCancelReason(cancelled, null), cancelled);
  const found = { ...cancelled, result: 'found' as const };
  assert.equal(applyHistoryCancelReason(found, 'reset'), found);
  const failed = { ...cancelled, result: 'failed' as const };
  assert.deepEqual(applyHistoryCancelReason(failed, 'reset'), { ...failed, result: 'exhausted' });
});
