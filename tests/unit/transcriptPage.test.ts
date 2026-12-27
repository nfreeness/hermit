import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import type { Item, SessionDetail } from '@hermit/protocol';
import {
  applyUpdatedItems,
  foldLocalNotices,
  lastServerRow,
  mergeForwardPage,
  mergeOlderPage,
  newestTrimLimitFor,
  slideOlderWindow,
  trimOldestWindow,
  trimTailWindow,
} from '../../web/src/state/transcriptPage.ts';

/**
 * A delta carries rows from the cursor on. A plan card rewritten by
 * `update_plan` keeps its id but sits before the cursor, so it travels in
 * `updatedItems` and must be replaced in place.
 */

function user(id: string, text: string): Item {
  return { id, kind: 'user', text, timestamp: null };
}

function plan(id: string, text: string): Item {
  return {
    id,
    kind: 'plan',
    timestamp: null,
    plan: {
      scope: 'work',
      items: [{ content: text, status: 'pending' }],
    },
  };
}

test('updated items replace rows in place and never append', () => {
  const items = [user('u0', 'ask'), plan('p1', 'first'), user('u2', 'next')];
  const next = applyUpdatedItems(items, [plan('p1', 'second')]);
  assert.deepEqual(
    next.map((item) => item.id),
    ['u0', 'p1', 'u2'],
  );
  assert.equal(next[1]!.kind === 'plan' && next[1]!.plan.items[0]!.content, 'second');
});

test('an updated row outside the window is dropped, not appended', () => {
  const items = [user('u0', 'ask')];
  // The plan row scrolled out of the loaded window; appending it would put a
  // second plan card at the bottom of the transcript.
  const next = applyUpdatedItems(items, [plan('p1', 'second')]);
  assert.equal(next.length, 1);
  assert.deepEqual(
    next.map((item) => item.id),
    ['u0'],
  );
});

test('no updated rows leaves the window untouched', () => {
  const items = [user('u0', 'ask')];
  assert.equal(applyUpdatedItems(items, undefined), items);
  assert.equal(applyUpdatedItems(items, []), items);
});

/**
 * An older page prepends in front of the loaded window. The cursor has to stay
 * valid: a tail reload while the page was in flight already replaced the window,
 * and prepending then would leave a hole in the transcript.
 */

function session(id: string, items: Item[], page: Pick<SessionDetail, 'hasMoreBefore' | 'before'> = {}): SessionDetail {
  return {
    summary: {
      id,
      projectId: 'project',
      projectPath: '/tmp/project',
      title: id,
      createdAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
      messageCount: items.length,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 1024,
    },
    items,
    ...page,
  };
}

test('an older page lands in front and advances the cursor to its first row', () => {
  const current = session('s1', [user('u3', 'c')], { hasMoreBefore: true, before: 'u3' });
  const page = session('s1', [user('u1', 'a'), user('u2', 'b')], { hasMoreBefore: true, before: 'u1' });
  const merged = mergeOlderPage(current, page, 'u3');
  assert.ok(merged);
  assert.equal(merged.prepended, true);
  assert.deepEqual(
    merged.detail.items.map((item) => item.id),
    ['u1', 'u2', 'u3'],
  );
  assert.equal(merged.detail.before, 'u1');
  assert.equal(merged.detail.hasMoreBefore, true);
});

test('rows already in the window are not duplicated', () => {
  const current = session('s1', [user('u2', 'b'), user('u3', 'c')], { hasMoreBefore: true, before: 'u2' });
  const page = session('s1', [user('u1', 'a'), user('u2', 'b')], { hasMoreBefore: true, before: 'u1' });
  const merged = mergeOlderPage(current, page, 'u2');
  assert.ok(merged);
  assert.deepEqual(
    merged.detail.items.map((item) => item.id),
    ['u1', 'u2', 'u3'],
  );
});

test('a page whose cursor row is gone is rejected', () => {
  // A tail reload replaced the window while the page was in flight.
  const current = session('s1', [user('u9', 'new')], { hasMoreBefore: true, before: 'u9' });
  const page = session('s1', [user('u1', 'a')], { hasMoreBefore: true, before: 'u1' });
  assert.equal(mergeOlderPage(current, page, 'u3'), null);
});

test('an exhausted empty page stops asking, but keeps the cursor', () => {
  const current = session('s1', [user('u2', 'b')], { hasMoreBefore: true, before: 'u2' });
  // Every row on the page is already loaded; the server has nothing older.
  const page = session('s1', [user('u2', 'b')], { hasMoreBefore: false, before: 'u1' });
  const merged = mergeOlderPage(current, page, 'u2');
  assert.ok(merged);
  assert.equal(merged.prepended, false);
  assert.equal(merged.detail.hasMoreBefore, false);
  // Adopting page.before would skip the rows the reader still has not loaded.
  assert.equal(merged.detail.before, 'u2');
});

test('an empty page that still has more leaves the window as it was', () => {
  const current = session('s1', [user('u2', 'b')], { hasMoreBefore: true, before: 'u2' });
  const page = session('s1', [user('u2', 'b')], { hasMoreBefore: true, before: 'u1' });
  const merged = mergeOlderPage(current, page, 'u2');
  assert.ok(merged);
  assert.equal(merged.detail, current);
});

const idArb = fc
  .uniqueArray(fc.integer({ min: 0, max: 999 }), { minLength: 1, maxLength: 12 })
  .map((values) => values.map((value) => `i${value}`));

test('property: an older page prepends without reordering or duplicating the window', () => {
  fc.assert(
    fc.property(idArb, idArb, fc.nat({ max: 1000 }), (currentIds, pageIds, seed) => {
      const current = session(
        's1',
        currentIds.map((id) => user(id, `current-${id}`)),
        { hasMoreBefore: true, before: currentIds[0]! },
      );
      const page = session(
        's1',
        pageIds.map((id) => user(id, `page-${id}`)),
        { hasMoreBefore: true, before: pageIds[0] ?? null },
      );
      const cursor = currentIds[seed % currentIds.length]!;
      const merged = mergeOlderPage(current, page, cursor);
      assert.ok(merged);

      const ids = merged.detail.items.map((item) => item.id);
      assert.equal(new Set(ids).size, ids.length);
      // The loaded window stays a suffix in its original order.
      assert.deepEqual(ids.slice(-currentIds.length), currentIds);
      // Exactly the unknown page rows are prepended, in page order.
      const expectedOlder = pageIds.filter((id) => !currentIds.includes(id));
      assert.deepEqual(ids.slice(0, ids.length - currentIds.length), expectedOlder);
      assert.equal(merged.prepended, expectedOlder.length > 0);
    }),
    { numRuns: 80 },
  );
});

test('property: merging the same page twice does not move the window again', () => {
  fc.assert(
    fc.property(idArb, idArb, fc.nat({ max: 1000 }), (currentIds, pageIds, seed) => {
      const current = session(
        's1',
        currentIds.map((id) => user(id, `current-${id}`)),
        { hasMoreBefore: true, before: currentIds[0]! },
      );
      const page = session(
        's1',
        pageIds.map((id) => user(id, `page-${id}`)),
        { hasMoreBefore: true, before: pageIds[0] ?? null },
      );
      const cursor = currentIds[seed % currentIds.length]!;
      const first = mergeOlderPage(current, page, cursor);
      assert.ok(first);
      const second = mergeOlderPage(first.detail, page, cursor);
      assert.ok(second);

      assert.deepEqual(
        second.detail.items.map((item) => item.id),
        first.detail.items.map((item) => item.id),
      );
      assert.equal(second.prepended, false);
    }),
    { numRuns: 60 },
  );
});

test('property: updated rows replace in place without changing order or count', () => {
  fc.assert(
    fc.property(idArb, idArb, (currentIds, updatedIds) => {
      const current = currentIds.map((id) => user(id, `old-${id}`));
      const updated = updatedIds.map((id) => user(id, `new-${id}`));
      const result = applyUpdatedItems(current, updated);

      assert.equal(result.length, current.length);
      assert.deepEqual(
        result.map((item) => item.id),
        currentIds,
      );
      const replacements = new Map(updated.map((item) => [item.id, item]));
      for (let index = 0; index < result.length; index += 1) {
        // A matching row is the replacement object; everything else is the
        // original row, so an unknown id can never be appended.
        assert.equal(result[index], replacements.get(currentIds[index]!) ?? current[index]);
      }
    }),
    { numRuns: 80 },
  );
});

test('a window under the cap is untouched', () => {
  const detail = session('s1', [user('u1', 'a'), user('u2', 'b')], { hasMoreBefore: true, before: 'u1' });
  assert.equal(trimTailWindow(detail, 2), detail);
});

test('a long window keeps the newest rows and moves the cursor to the first kept row', () => {
  const detail = session('s1', [user('u1', 'a'), user('u2', 'b'), user('u3', 'c')], {
    hasMoreBefore: false,
    before: null,
  });
  const next = trimTailWindow(detail, 2);
  assert.deepEqual(
    next.items.map((item) => item.id),
    ['u2', 'u3'],
  );
  assert.equal(next.before, 'u2');
  assert.equal(next.hasMoreBefore, true);
});

test('rows the open run still owns are never trimmed', () => {
  const detail = session('s1', [user('u1', 'a'), user('u2', 'b'), user('u3', 'c')], {
    hasMoreBefore: false,
    before: null,
  });
  // Keeping only u3 would cut u2, which the live run still renders; dropping
  // it would make the renderer append it after u3 instead of at its position.
  const next = trimTailWindow(detail, 1, new Set(['u2']));
  assert.deepEqual(
    next.items.map((item) => item.id),
    ['u2', 'u3'],
  );
  assert.equal(next.before, 'u2');
  assert.equal(next.hasMoreBefore, true);
});

test('a pinned row at the cut leaves the whole window in place', () => {
  const detail = session('s1', [user('u1', 'a'), user('u2', 'b'), user('u3', 'c')], {
    hasMoreBefore: true,
    before: 'u1',
  });
  // The oldest row is pinned, so the cap yields: a live run's row has no
  // position to be re-inserted at, and the window may exceed the cap until the
  // run is dropped.
  assert.equal(trimTailWindow(detail, 1, new Set(['u1'])), detail);
});

function notice(id: string, text: string, local = true): Item {
  return { id, kind: 'notice', timestamp: null, text, level: 'error', ...(local ? { local: true as const } : {}) };
}

test('a client-only notice keeps its place among the rows the transcript has', () => {
  const items = [user('u1', 'a'), user('u2', 'b'), user('u3', 'c')];
  const runItems = [user('u1', 'a'), notice('notice-1', '失败'), user('u2', 'b'), user('u3', 'c')];
  // Without folding, dropping the run erases the notice; appending it at the
  // end would move it after rows that came later in the turn.
  assert.deepEqual(
    foldLocalNotices(items, runItems).map((item) => item.id),
    ['u1', 'notice-1', 'u2', 'u3'],
  );
});

test('a notice before the page starts goes before the next loaded row, not above older turns', () => {
  // The page starts mid-turn: r1 and r2 were written before the page cursor.
  const items = [user('old1', 'o'), user('old2', 'o'), user('r3', 'b'), user('r4', 'c')];
  const runItems = [user('r1', 'a'), notice('notice-1', '失败'), user('r2', 'b'), user('r3', 'b'), user('r4', 'c')];
  assert.deepEqual(
    foldLocalNotices(items, runItems).map((item) => item.id),
    ['old1', 'old2', 'notice-1', 'r3', 'r4'],
  );
});

test('a notice whose run has no loaded rows goes at the end', () => {
  const items = [user('old1', 'o')];
  const runItems = [user('r1', 'a'), notice('notice-1', '失败')];
  assert.deepEqual(
    foldLocalNotices(items, runItems).map((item) => item.id),
    ['old1', 'notice-1'],
  );
});

test('a notice the parser also writes is left to the transcript', () => {
  // local command output is folded from jsonl with its own id; folding the
  // client copy would show the same line twice.
  const items = [user('u1', 'a')];
  const runItems = [user('u1', 'a'), notice('notice-1', '输出', false)];
  assert.equal(foldLocalNotices(items, runItems), items);
});

test('notices already in the transcript are not duplicated', () => {
  const items = [user('u1', 'a'), notice('notice-1', '失败')];
  const runItems = [user('u1', 'a'), notice('notice-1', '失败')];
  assert.equal(foldLocalNotices(items, runItems), items);
});

test('the delta cursor skips a trailing client-only notice', () => {
  // The server never writes a local notice's id; naming it would reset the
  // whole window on the next delta.
  const items = [user('u1', 'a'), notice('notice-1', '失败')];
  assert.equal(lastServerRow(items)?.id, 'u1');
});

test('the delta cursor skips a late row of an older turn when the current turn is known', () => {
  const current: Item = { kind: 'assistant', id: 'a1', turnId: 'T1', timestamp: null, blocks: [] };
  const oldLate: Item = { kind: 'assistant', id: 'a-old', turnId: 'T_old', timestamp: null, blocks: [] };
  assert.equal(lastServerRow([user('u1', 'a'), current, oldLate], 'T1')?.id, 'a1');
  // Without the current turn id the old tail behavior is unchanged.
  assert.equal(lastServerRow([user('u1', 'a'), current, oldLate])?.id, 'a-old');
  // Current turn has no row in the window: no cursor to release the run.
  assert.equal(lastServerRow([oldLate], 'T1'), undefined);
});

test('an untagged notice is still a cursor candidate even while filtering old turn rows', () => {
  // Existing limitation: notices carry no turn id, so an old turn's untagged
  // notice can still sit at the tail until the current turn lands.
  const oldLate: Item = { kind: 'assistant', id: 'a-old', turnId: 'T_old', timestamp: null, blocks: [] };
  const trailingNotice = notice('notice-no-turn', '状态', false);
  assert.equal(lastServerRow([user('u1', 'a'), oldLate, trailingNotice], 'T1')?.id, 'notice-no-turn');
  assert.equal(lastServerRow([user('u1', 'a'), oldLate, notice('local-old', 'local', true)], 'T1')?.id, 'u1');
});

test('a window of only client-only notices has no server cursor', () => {
  assert.equal(lastServerRow([notice('notice-1', '失败'), notice('notice-2', '失败')]), undefined);
  assert.equal(lastServerRow([]), undefined);
});

test('trimming onto a client-only row moves the cursor to the first server row', () => {
  const detail = session('s1', [user('u1', 'a'), notice('notice-1', '失败'), user('u2', 'b')], {
    hasMoreBefore: false,
    before: null,
  });
  const next = trimTailWindow(detail, 2);
  assert.deepEqual(
    next.items.map((item) => item.id),
    ['notice-1', 'u2'],
  );
  assert.equal(next.before, 'u2');
});

test('trimOldestWindow keeps the newest rows and rewinds the before cursor', () => {
  const detail = session('s1', [notice('local-old', '本地', true), user('u1', 'a'), user('u2', 'b'), user('u3', 'c')], {
    hasMoreBefore: false,
    before: null,
  });
  const next = trimOldestWindow(detail, 2);
  assert.deepEqual(
    next.items.map((item) => item.id),
    ['u2', 'u3'],
  );
  assert.equal(next.before, 'u2');
  assert.equal(next.hasMoreBefore, true);
  const same = trimOldestWindow(detail, 9);
  assert.equal(same, detail);
});

test('a detached window at the cap slides older rows and records the forward boundary', () => {
  const current = session('s1', [user('u3', 'c'), user('u4', 'd')], { hasMoreBefore: true, before: 'u3' });
  const page = session('s1', [user('u1', 'a'), user('u2', 'b')], { hasMoreBefore: true, before: 'u1' });
  const slid = slideOlderWindow(current, page, 'u3', 3, { newestTrimLimit: 1 });
  assert.ok(slid);
  assert.equal(slid.prepended, true);
  // Prepend u1 u2 gives 4 rows; the newest end drops one at least a viewport away.
  assert.deepEqual(
    slid.detail.items.map((item) => item.id),
    ['u1', 'u2', 'u3'],
  );
  assert.equal(slid.boundaryId, 'u4');
  assert.equal(slid.detail.before, 'u1');
  assert.equal(slid.detail.hasMoreBefore, true);

  // If the caller's safe newest trim is smaller than the excess, the remaining
  // excess is cut from the oldest prepended end so the cap still holds.
  const partial = slideOlderWindow(current, page, 'u3', 3, { newestTrimLimit: 0 });
  assert.ok(partial);
  assert.deepEqual(
    partial.detail.items.map((item) => item.id),
    ['u2', 'u3', 'u4'],
  );
  assert.equal(partial.boundaryId, null);
  assert.equal(partial.detail.before, 'u2');

  // No trim is needed under the cap: no boundary is recorded.
  const roomy = slideOlderWindow(current, page, 'u3', 10);
  assert.ok(roomy);
  assert.equal(roomy.boundaryId, null);
  assert.equal(roomy.detail.items.length, 4);
  assert.equal(partial.noProgress, false);
  assert.equal(roomy.noProgress, false);
});

test('newestTrimLimitFor counts only trailing virtual rows at least a viewport below', () => {
  const items = Array.from({ length: 2000 }, (_, index) => user(`u${index + 1}`, 'row'));
  const tops = new Map(items.map((item, index) => [item.id, index * 120]));
  assert.equal(newestTrimLimitFor(items, tops, 2000 * 120), 0);
  assert.equal(newestTrimLimitFor(items, tops, 1980 * 120), 20);
  assert.equal(newestTrimLimitFor(items, tops, 0), 2000);
  // An unmapped visible row stops the trailing count; a hidden internal row
  // has no rendered height and is safe to trim.
  const mixed = [
    user('a', 'a'),
    { id: 'hidden', kind: 'internal', timestamp: null, type: 'system', text: 'x' } as Item,
    user('b', 'b'),
  ];
  const mixedTops = new Map<string, number | null>([
    ['a', 0],
    ['hidden', null],
    ['b', 300],
  ]);
  assert.equal(newestTrimLimitFor(mixed, mixedTops, 240), 2);
  const unmapped = new Map<string, number | null>([
    ['a', 0],
    ['hidden', null],
  ]);
  assert.equal(newestTrimLimitFor(mixed, unmapped, 240), 0);
});

test('a virtualized full window slides older pages and reports zero net progress', () => {
  const currentItems = Array.from({ length: 2000 }, (_, index) => user(`u${index + 1}`, 'row'));
  const olderItems = Array.from({ length: 400 }, (_, index) => user(`o${index + 1}`, 'old'));
  const current = session('s1', currentItems, { hasMoreBefore: true, before: 'u1' });
  const page = session('s1', olderItems, { hasMoreBefore: true, before: 'o1' });

  // A small safe newest trim advances the window by that many older rows.
  const slid = slideOlderWindow(current, page, 'u1', 2000, { newestTrimLimit: 5 });
  assert.ok(slid);
  assert.equal(slid.prepended, true);
  assert.equal(slid.noProgress, false);
  assert.equal(slid.boundaryId, 'u1996');
  assert.equal(slid.detail.items.length, 2000);
  assert.deepEqual(
    slid.detail.items.slice(0, 6).map((item) => item.id),
    ['o396', 'o397', 'o398', 'o399', 'o400', 'u1'],
  );
  assert.equal(slid.detail.items.at(-1)?.id, 'u1995');
  assert.equal(slid.detail.before, 'o396');

  // No safe newest rows means every prepended row is cut back off the oldest
  // end: the window is unchanged and must not be reported as progress.
  const stalled = slideOlderWindow(current, page, 'u1', 2000, { newestTrimLimit: 0 });
  assert.ok(stalled);
  assert.equal(stalled.prepended, false);
  assert.equal(stalled.noProgress, true);
  assert.equal(stalled.boundaryId, null);
  assert.equal(stalled.detail.items.length, 2000);
  assert.equal(stalled.detail.items[0]?.id, 'u1');
  assert.equal(stalled.detail.items.at(-1)?.id, 'u2000');
  assert.equal(stalled.detail.before, 'u1');
});

test('a forward page around the boundary appends new rows and trims the oldest end', () => {
  const current = session('s1', [user('u2', 'b'), user('u3', 'c'), user('u4', 'd')], {
    hasMoreBefore: true,
    before: 'u2',
  });
  // Around u4: the page overlaps the tail of the window and carries newer rows.
  const page = session('s1', [user('u3', 'c'), user('u4', 'd'), user('u5', 'e'), user('u6', 'f')], {
    hasMoreBefore: true,
    before: 'u3',
  });
  const merged = mergeForwardPage(current, page, 3);
  assert.ok(merged);
  assert.equal(merged.appended, 2);
  assert.deepEqual(
    merged.detail.items.map((item) => item.id),
    ['u4', 'u5', 'u6'],
  );
  assert.equal(merged.detail.before, 'u4');
  assert.equal(merged.detail.hasMoreBefore, true);

  // A page with no shared row answers a window that no longer exists.
  const unrelated = session('s1', [user('v5', 'x'), user('v6', 'y')], { hasMoreBefore: true, before: 'v5' });
  assert.equal(mergeForwardPage(current, unrelated, 10), null);

  // A page that only overlaps adds nothing.
  const overlapOnly = session('s1', [user('u3', 'c'), user('u4', 'd')], { hasMoreBefore: true, before: 'u3' });
  const none = mergeForwardPage(current, overlapOnly, 10);
  assert.ok(none);
  assert.equal(none.appended, 0);
  assert.equal(none.detail, current);
});
