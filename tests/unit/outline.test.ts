import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { OutlineItem, SessionOutlinePage } from '@hermit/protocol';
import {
  OUTLINE_MAX_DOM_TICKS,
  appendOutlineOlderPage,
  applyOutlineLatestPage,
  emptyOutlineState,
  finalizeOutlineFill,
  mergeOutlineNavEntries,
  outlineAutoShouldContinue,
  outlineEntryZone,
  outlineRemainingCount,
  sampleOutlineEntries,
  settleExplicitOutlinePage,
  windowOutlineBounds,
} from '../../web/src/state/outline.ts';
import {
  OUTLINE_AUTO_MAX_ENTRIES,
  OUTLINE_CACHE_BYTES,
  OUTLINE_CACHE_ENTRIES,
  WINDOW_ROWS,
} from '../../web/src/state/memoryBudget.ts';

function entry(index: number, preview = `prompt ${index}`): OutlineItem {
  return { index, itemId: `u${index}`, preview, turnId: `t${index}` };
}

function page(items: OutlineItem[], total: number, olderCursor: string | null, version = 'v1'): SessionOutlinePage {
  return {
    sessionId: 's1',
    outlineVersion: version,
    total,
    items,
    olderCursor,
  };
}

test('latest page replaces old items and 4000-entry budget keeps newer entries', () => {
  const first = applyOutlineLatestPage(emptyOutlineState('s1'), page([entry(9), entry(8)], 10, 'c1'));
  assert.equal(first.loadedCount, 2);
  assert.equal(first.complete, false);
  assert.equal(outlineRemainingCount(first), 8);
  assert.equal(outlineAutoShouldContinue(first), true);

  const older = appendOutlineOlderPage(first, page([entry(6), entry(7)], 10, null));
  assert.ok(older);
  assert.deepEqual(
    older.items.map((item) => item.index),
    [6, 7, 8, 9],
  );
  assert.equal(older.complete, true);
  assert.equal(outlineAutoShouldContinue(older), false);

  // A new version's latest page replaces rather than merging old entries.
  const replaced = applyOutlineLatestPage(older, page([entry(0, 'new')], 1, null, 'v2'));
  assert.equal(replaced.outlineVersion, 'v2');
  assert.deepEqual(
    replaced.items.map((item) => item.preview),
    ['new'],
  );

  // `total > 4000` auto-stops at the newest 4000; explicit loading still
  // appends more entries without clipping rendered entries.
  let state = applyOutlineLatestPage(emptyOutlineState('s1'), page([entry(5000), entry(5001)], 5002, 'c1'));
  // Simulate a client that already walked down to 4000 loaded entries.
  state = {
    ...state,
    items: Array.from({ length: OUTLINE_AUTO_MAX_ENTRIES }, (_, i) => entry(1002 + i)),
    loadedCount: OUTLINE_AUTO_MAX_ENTRIES,
    olderCursor: 'c-old',
    complete: false,
  };
  assert.equal(outlineAutoShouldContinue(state), false);
  assert.equal(outlineRemainingCount(state), 1002);
  const more = appendOutlineOlderPage(state, page([entry(950), entry(1001)], 5002, 'c-older'));
  assert.ok(more);
  assert.ok(more.loadedCount > OUTLINE_AUTO_MAX_ENTRIES);
  assert.equal(more.items[0]?.index, 950);
  assert.equal(more.items[more.items.length - 1]?.index, 5001);
});

test('finalizeOutlineFill pauses auto-fill instead of hiding the load-more control', () => {
  const partial = applyOutlineLatestPage(emptyOutlineState('s1'), page([entry(4009)], 4010, 'c4009'));
  assert.equal(outlineAutoShouldContinue(partial), true);
  const paused = finalizeOutlineFill(partial);
  assert.equal(paused.status, 'idle');
  assert.equal(paused.autoPaused, true);
  assert.equal(outlineAutoShouldContinue(paused), false);
  assert.equal(paused.olderCursor, 'c4009');
  assert.equal(outlineRemainingCount(paused), 4009);

  // An explicit older page appends while staying paused so the control remains.
  const more = appendOutlineOlderPage(paused, page([entry(4008)], 4010, 'c4008'));
  assert.ok(more);
  assert.equal(more.autoPaused, true);
  assert.equal(outlineAutoShouldContinue(more), false);

  // A fresh latest page (next refresh attempt) clears the pause.
  const restarted = applyOutlineLatestPage(paused, page([entry(4009)], 4010, 'c4009', 'v2'));
  assert.equal(restarted.autoPaused, false);
  assert.equal(outlineAutoShouldContinue(restarted), true);

  // Complete or budget-capped results do not need the pause flag.
  const complete = finalizeOutlineFill(
    applyOutlineLatestPage(emptyOutlineState('s1'), page([entry(0), entry(1)], 2, null)),
  );
  assert.equal(complete.autoPaused, false);
  assert.equal(outlineAutoShouldContinue(complete), false);
});

test('settleExplicitOutlinePage resumes auto-fill after recovering from an error', () => {
  const base = applyOutlineLatestPage(emptyOutlineState('s1'), page([entry(4009)], 4010, 'c4009'));
  const failed = { ...base, status: 'error' as const, failureKind: 'http' };
  assert.equal(outlineAutoShouldContinue(failed), false);
  const recovered = appendOutlineOlderPage(failed, page([entry(4008)], 4010, 'c4008'));
  assert.ok(recovered);
  assert.equal(recovered.autoPaused, false);
  assert.equal(outlineAutoShouldContinue(recovered), true);
  const outcome = settleExplicitOutlinePage(recovered);
  assert.equal(outcome.resume, true);
  assert.equal(outlineAutoShouldContinue(outcome.state), true);
  assert.equal(outcome.state.loadedCount, 2);

  // Explicit pages loaded while paused (for example after repeated resets)
  // stay paused so the "load earlier" control remains usable.
  const paused = appendOutlineOlderPage({ ...recovered, autoPaused: true }, page([entry(4007)], 4010, 'c4007'));
  assert.ok(paused);
  const stay = settleExplicitOutlinePage(paused);
  assert.equal(stay.resume, false);
  assert.equal(stay.state.autoPaused, true);
  assert.equal(stay.state.status, 'idle');
  assert.equal(stay.state.olderCursor, 'c4007');

  // Reaching the auto budget settles idle without a pause flag.
  const atBudget = { ...recovered, loadedCount: OUTLINE_AUTO_MAX_ENTRIES };
  const done = settleExplicitOutlinePage(atBudget);
  assert.equal(done.resume, false);
  assert.equal(done.state.status, 'idle');
  assert.equal(done.state.autoPaused, false);
});

test('older page from another version or reset is rejected for merging', () => {
  const state = applyOutlineLatestPage(emptyOutlineState('s1'), page([entry(2), entry(3)], 4, 'c1'));
  assert.equal(appendOutlineOlderPage(state, page([entry(0), entry(1)], 4, null, 'v2')), null);
  assert.equal(appendOutlineOlderPage(state, { ...page([entry(0)], 4, null), reset: true }), null);
  assert.equal(appendOutlineOlderPage(state, { ...page([entry(0)], 4, null, 'v2'), reset: true }), null);
});

test('merged entries dedupe outline, window and live rows by itemId with preview precedence', () => {
  const outline = applyOutlineLatestPage(emptyOutlineState('s1'), page([entry(0, 'old'), entry(1, 'ask 2')], 3, 'c1'));
  const merged = mergeOutlineNavEntries(
    outline,
    [
      { itemId: 'u1', preview: 'window ask 2', turnId: 't1', rowKey: 'k1' },
      { itemId: 'u-live-local', preview: 'local prompt', rowKey: 'local:1' },
    ],
    [{ itemId: 'u-live', preview: 'live only' }],
  );
  assert.deepEqual(
    merged.map((row) => [row.id, row.loaded, row.preview, row.outlineIndex]),
    [
      ['u0', false, 'old', 0],
      ['u1', true, 'window ask 2', 1],
      ['u-live-local', true, 'local prompt', undefined],
      ['u-live', true, 'live only', undefined],
    ],
  );
  // A live row that is already in the outline marks it loaded without duplication.
  const liveMatched = mergeOutlineNavEntries(outline, [], [{ itemId: 'u0', preview: 'live text' }]);
  assert.equal(liveMatched.length, 2);
  assert.equal(liveMatched[0]?.loaded, true);
  assert.equal(liveMatched[0]?.preview, 'live text');
});

test('window-missing rows insert next to their window neighbours', () => {
  const outline = applyOutlineLatestPage(emptyOutlineState('s1'), page([entry(0), entry(2)], 3, null));
  const beforeU2 = mergeOutlineNavEntries(
    outline,
    [
      { itemId: 'u-win', preview: 'before two' },
      { itemId: 'u2', preview: 'two' },
    ],
    [],
  );
  assert.deepEqual(
    beforeU2.map((row) => row.id),
    ['u0', 'u-win', 'u2'],
  );
  const afterU0 = mergeOutlineNavEntries(
    outline,
    [
      { itemId: 'u0', preview: 'zero' },
      { itemId: 'u-after', preview: 'after zero' },
    ],
    [],
  );
  assert.deepEqual(
    afterU0.map((row) => row.id),
    ['u0', 'u-after', 'u2'],
  );
  // Window rows that are all missing from the outline are appended in order.
  const noOutline = mergeOutlineNavEntries(
    emptyOutlineState('s1'),
    [
      { itemId: 'w1', preview: 'w1' },
      { itemId: 'w2', preview: 'w2' },
    ],
    [],
  );
  assert.deepEqual(
    noOutline.map((row) => row.id),
    ['w1', 'w2'],
  );
});

test('sampling keeps at most 80 DOM ticks including pinned/current/visible', () => {
  const entries = Array.from({ length: 1000 }, (_, i) => ({ id: `e${i}` }));
  const pinned = new Set(['e250', 'e251', 'e999']);
  const sampled = sampleOutlineEntries(entries, pinned, OUTLINE_MAX_DOM_TICKS);
  assert.equal(sampled.length, OUTLINE_MAX_DOM_TICKS);
  assert.ok(sampled.some((entry) => entry.id === 'e250'));
  assert.ok(sampled.some((entry) => entry.id === 'e251'));
  assert.ok(sampled.some((entry) => entry.id === 'e999'));
  assert.ok(sampled.some((entry) => entry.id === 'e0'));
  // Sampling preserves ascending order.
  const ids = sampled.map((entry) => Number(entry.id.slice(1)));
  assert.deepEqual(
    ids,
    [...ids].sort((a, b) => a - b),
  );
  // Pinned overflow still respects the 80 cap.
  const allPinned = new Set(entries.slice(0, 120).map((entry) => entry.id));
  assert.equal(sampleOutlineEntries(entries, allPinned).length, 80);
  // Small rails keep every tick.
  assert.deepEqual(
    sampleOutlineEntries(entries.slice(0, 5), new Set()).map((entry) => entry.id),
    ['e0', 'e1', 'e2', 'e3', 'e4'],
  );
});

test('entries outside the window classify above/below while window entries use geometry', () => {
  const outline = applyOutlineLatestPage(
    emptyOutlineState('s1'),
    page(
      Array.from({ length: 6 }, (_, i) => entry(i)),
      6,
      null,
    ),
  );
  const merged = mergeOutlineNavEntries(
    outline,
    [
      { itemId: 'u2', preview: 'u2', rowKey: 'k2' },
      { itemId: 'u3', preview: 'u3', rowKey: 'k3' },
    ],
    [],
  );
  assert.deepEqual(
    merged.map((row) => row.id),
    ['u0', 'u1', 'u2', 'u3', 'u4', 'u5'],
  );
  const bounds = windowOutlineBounds(merged);
  assert.deepEqual(bounds, { min: 2, max: 3 });
  assert.equal(outlineEntryZone(merged[0]!, bounds), 'above');
  assert.equal(outlineEntryZone(merged[1]!, bounds), 'above');
  assert.equal(outlineEntryZone(merged[2]!, bounds), 'loaded');
  assert.equal(outlineEntryZone(merged[3]!, bounds), 'loaded');
  assert.equal(outlineEntryZone(merged[4]!, bounds), 'below');
  assert.equal(outlineEntryZone(merged[5]!, bounds), 'below');
  // An unloaded entry whose outline index falls inside the window bounds is
  // not misclassified as above or below; it stays "within".
  const within = { ...merged[0]!, loaded: false, outlineIndex: 2 };
  assert.equal(outlineEntryZone(within, bounds), 'within');
});

test('outline budgets live in memoryBudget and stay bounded', () => {
  assert.equal(OUTLINE_AUTO_MAX_ENTRIES, 4000);
  assert.ok(OUTLINE_CACHE_ENTRIES > 0);
  assert.ok(OUTLINE_CACHE_BYTES > 0);
  assert.ok(WINDOW_ROWS >= 400);
  const budgets = JSON.parse(readFileSync(new URL('../perf/perf-budgets.json', import.meta.url), 'utf8')) as {
    outline?: Record<string, unknown>;
  };
  assert.equal(budgets.outline?.pageMaxBytes, 65536);
  for (const key of ['concurrentRequests', 'concurrentOutlineMaxMs', 'concurrentTailFirstOpenMaxMs']) {
    const value: unknown = budgets.outline?.[key];
    assert.equal(typeof value, 'number', key);
    assert.ok((value as number) > 0, key);
  }
});
