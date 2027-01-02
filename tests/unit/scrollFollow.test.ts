import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DIRECTION_DEAD_ZONE_PX,
  countNewContent,
  distanceFromBottom,
  foreignScrollLeavesTail,
  isNearBottom,
  isScrollable,
  isUpwardWheelIntent,
  movedByReader,
  resolveFollowOnScroll,
  scrollBehaviorFor,
  selectionTouches,
  shouldDetachOnScrollbarDrag,
  shouldDetachOnUpIntent,
  shouldDetachOnWheel,
  tailAnchorOf,
  viewportMetrics,
} from '../../web/src/utils/scrollFollow.ts';

const metrics = (top: number, floor: number, height = 600) => ({ top, floor, height });

test('viewportMetrics clamps the floor and keeps sub-pixel values', () => {
  assert.deepEqual(viewportMetrics({ scrollTop: 12.5, scrollHeight: 812.5, clientHeight: 600 }), {
    top: 12.5,
    floor: 212.5,
    height: 600,
  });
  assert.deepEqual(viewportMetrics({ scrollTop: 0, scrollHeight: 300, clientHeight: 600 }), {
    top: 0,
    floor: 0,
    height: 600,
  });
});

test('a shrink clamp is not reader movement, a real scroll is', () => {
  // Folding rows below clamps the offset onto the new floor.
  assert.equal(movedByReader(metrics(300, 300), 500), false);
  // Content growth leaves the offset where our pin put it.
  assert.equal(movedByReader(metrics(300, 400), 300), false);
  // Our pin already acknowledged the new position.
  assert.equal(movedByReader(metrics(500, 500), 500), false);
  // A reader moving up or down differs from the acknowledged offset.
  assert.equal(movedByReader(metrics(200, 500), 300), true);
  assert.equal(movedByReader(metrics(400, 500), 300), true);
  // Fractional floors at DPR ≠ 1 still compare cleanly.
  assert.equal(movedByReader(metrics(399.6, 399.6), 399.6), false);
});

test('scrollability tolerates one pixel of rounding only', () => {
  assert.equal(isScrollable(metrics(0, 0)), false);
  assert.equal(isScrollable(metrics(0, 1)), false);
  assert.equal(isScrollable(metrics(0, 2)), true);
  assert.equal(distanceFromBottom(metrics(10, 42.5)), 32.5);
});

test('an upward wheel detaches only when the transcript can scroll', () => {
  assert.equal(isUpwardWheelIntent(0, -40), true);
  assert.equal(isUpwardWheelIntent(-40, -2), false);
  assert.equal(isUpwardWheelIntent(0, 40), false);
  assert.equal(shouldDetachOnWheel(0, -40, metrics(100, 200)), true);
  assert.equal(shouldDetachOnWheel(0, -40, metrics(0, 0)), false);
  assert.equal(shouldDetachOnWheel(0, 40, metrics(100, 200)), false);
});

test('touch and keyboard up-intent use the same scrollability guard', () => {
  assert.equal(shouldDetachOnUpIntent(metrics(100, 200)), true);
  assert.equal(shouldDetachOnUpIntent(metrics(0, 1)), false);
});

test('a scrollbar drag detaches only after an actual upward move', () => {
  assert.equal(shouldDetachOnScrollbarDrag({ dragging: true, scrollDelta: -2, metrics: metrics(100, 200) }), true);
  assert.equal(shouldDetachOnScrollbarDrag({ dragging: true, scrollDelta: 2, metrics: metrics(100, 200) }), false);
  assert.equal(shouldDetachOnScrollbarDrag({ dragging: true, scrollDelta: -5, metrics: metrics(0, 0) }), false);
  assert.equal(shouldDetachOnScrollbarDrag({ dragging: false, scrollDelta: -5, metrics: metrics(100, 200) }), false);
});

test('following survives scroll events; other positions need the floor', () => {
  // Content growth, folds and the pin itself must not detach.
  assert.equal(
    resolveFollowOnScroll({
      following: true,
      metrics: metrics(100, 500),
      delta: -80,
      readerMoved: false,
      owned: false,
    }),
    true,
  );
  // A detached reader stays put until the floor.
  assert.equal(
    resolveFollowOnScroll({
      following: false,
      metrics: metrics(100, 500),
      delta: 40,
      readerMoved: false,
      owned: false,
    }),
    false,
  );
  // Landing exactly on the floor with real movement re-attaches.
  assert.equal(
    resolveFollowOnScroll({
      following: false,
      metrics: metrics(500, 500),
      delta: 20,
      readerMoved: false,
      owned: false,
    }),
    true,
  );
  // Collapsing rows clamps onto the floor: a shrink clamp must not pull a
  // detached reader back to follow.
  assert.equal(
    resolveFollowOnScroll({
      following: false,
      metrics: metrics(500, 500),
      delta: -300,
      readerMoved: false,
      owned: false,
    }),
    false,
  );
  // A small upward nudge near the floor is not an arrival at the bottom.
  assert.equal(
    resolveFollowOnScroll({
      following: false,
      metrics: metrics(499, 500),
      delta: -(DIRECTION_DEAD_ZONE_PX + 1),
      readerMoved: true,
      owned: false,
    }),
    false,
  );
  // A detached view stays detached when content shrinks below one screen.
  assert.equal(
    resolveFollowOnScroll({ following: false, metrics: metrics(0, 0), delta: -120, readerMoved: false, owned: false }),
    false,
  );
  // Following still follows when the content shrinks below one screen.
  assert.equal(
    resolveFollowOnScroll({ following: true, metrics: metrics(0, 0), delta: -120, readerMoved: false, owned: false }),
    true,
  );
  // A real reader move of one pixel onto the floor is still an arrival; only
  // the pin's own zero/±1px echo (readerMoved === false) is ignored.
  assert.equal(
    resolveFollowOnScroll({ following: false, metrics: metrics(500, 500), delta: 1, readerMoved: true, owned: false }),
    true,
  );
});

test('the echo of our own pin never re-arms following', () => {
  // A streamed token pins the bottom; the scroll event that pin left behind
  // reads as a zero or one-pixel move onto the floor. Re-arming here is what
  // used to cancel a nav-rail jump and fight it with the next token.
  assert.equal(
    resolveFollowOnScroll({ following: false, metrics: metrics(500, 500), delta: 0, readerMoved: false, owned: false }),
    false,
  );
  assert.equal(
    resolveFollowOnScroll({
      following: false,
      metrics: metrics(499.5, 500),
      delta: -0.5,
      readerMoved: false,
      owned: false,
    }),
    false,
  );
  assert.equal(
    resolveFollowOnScroll({
      following: false,
      metrics: metrics(499, 500),
      delta: -1,
      readerMoved: false,
      owned: false,
    }),
    false,
  );
});

test('a foreign move away from the bottom leaves the tail while following', () => {
  // Native find, a focused control or a selection autoscroll: no wheel, touch
  // or key event, only a scroll event that is not where our writes left it.
  assert.equal(
    resolveFollowOnScroll({ following: true, metrics: metrics(100, 500), delta: -40, readerMoved: true, owned: false }),
    false,
  );
  assert.equal(foreignScrollLeavesTail(metrics(100, 500), 140), true);
  // Still inside the bottom band: the pin owns that space.
  assert.equal(
    resolveFollowOnScroll({ following: true, metrics: metrics(498, 500), delta: -2, readerMoved: true, owned: false }),
    true,
  );
  assert.equal(foreignScrollLeavesTail(metrics(498, 500), 498), false);
  // Growth and clamps are not foreign movement.
  assert.equal(foreignScrollLeavesTail(metrics(500, 500), 500), false);
  assert.equal(foreignScrollLeavesTail(metrics(300, 500), 300), false);
});

test('a destination owns the viewport until it settles', () => {
  // Even an arrival at the floor is the destination's business.
  assert.equal(
    resolveFollowOnScroll({ following: false, metrics: metrics(500, 500), delta: 400, readerMoved: true, owned: true }),
    false,
  );
  assert.equal(
    resolveFollowOnScroll({ following: true, metrics: metrics(100, 500), delta: -80, readerMoved: false, owned: true }),
    false,
  );
  assert.equal(
    resolveFollowOnScroll({ following: false, metrics: metrics(0, 0), delta: 0, readerMoved: false, owned: true }),
    false,
  );
});

test('the near-bottom threshold matches the caller distance', () => {
  assert.equal(isNearBottom(metrics(476, 500), 24), true);
  assert.equal(isNearBottom(metrics(475, 500), 24), false);
  assert.equal(isNearBottom(metrics(0, 0), 24), true);
});

test('explicit scrolls become instant when motion is reduced', () => {
  assert.equal(scrollBehaviorFor('smooth', true), 'auto');
  assert.equal(scrollBehaviorFor('smooth', false), 'smooth');
  assert.equal(scrollBehaviorFor('auto', true), 'auto');
});

test('a selection inside the viewport owns it; elsewhere it does not', () => {
  const root = {} as Node;
  const selection = (hits: boolean[]) => ({
    isCollapsed: false,
    rangeCount: hits.length,
    getRangeAt: (index: number) => ({ intersectsNode: () => hits[index]! }),
  });
  assert.equal(selectionTouches(root, null), false);
  assert.equal(
    selectionTouches(root, { isCollapsed: true, rangeCount: 0, getRangeAt: () => ({ intersectsNode: () => true }) }),
    false,
  );
  assert.equal(selectionTouches(root, selection([false, true])), true);
  assert.equal(selectionTouches(root, selection([false, false])), false);
});

test('new content counts rows after the turn the reader left, not ids that merge away', () => {
  const items = [
    { id: 'u1', kind: 'user', turnId: 't1' },
    { id: 'a1-live', kind: 'assistant', turnId: 't1', messageId: 'm1' },
    { id: 'u2', kind: 'user', turnId: 't2' },
    { id: 'p1', kind: 'agent_message', turnId: 't2' },
    { id: 'n1', kind: 'notice', turnId: 't2' },
    { id: 'a2', kind: 'assistant', turnId: 't2', messageId: 'm2' },
  ];
  const anchor = tailAnchorOf(items.slice(0, 2));
  assert.deepEqual(anchor, { id: 'a1-live', turnId: 't1', messageId: 'm1' });
  // The live row is replaced by its transcript copy; the turn anchor survives.
  const afterMerge = [
    { id: 'u1', kind: 'user', turnId: 't1' },
    { id: 'a1-disk', kind: 'assistant', turnId: 't1', messageId: 'm1' },
    { id: 'u2', kind: 'user', turnId: 't2' },
    { id: 'p1', kind: 'agent_message', turnId: 't2' },
    { id: 'n1', kind: 'notice', turnId: 't2' },
    { id: 'a2', kind: 'assistant', turnId: 't2', messageId: 'm2' },
  ];
  assert.equal(countNewContent(afterMerge, anchor), 3);
  // Growth inside the same turn is the same answer, not new content.
  const growing = [
    { id: 'u1', kind: 'user', turnId: 't1' },
    { id: 'a1-disk', kind: 'assistant', turnId: 't1', messageId: 'm1' },
    { id: 'a1-next', kind: 'assistant', turnId: 't1', messageId: 'm1b' },
  ];
  assert.equal(countNewContent(growing, anchor), 0);
});

test('a missing anchor reports no new content instead of a guessed count', () => {
  const items = [{ id: 'u9', kind: 'user', turnId: 't9' }];
  assert.equal(countNewContent(items, null), 0);
  assert.equal(countNewContent(items, { id: 'gone' }), 0);
});
