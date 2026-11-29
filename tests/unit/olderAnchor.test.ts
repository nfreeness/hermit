import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
  contentTopOf,
  rebaseOlderAnchor,
  resolveOlderAnchorDelta,
  type AnchorGeometry,
  type AnchorRowTops,
  type OlderAnchor,
} from '../../web/src/utils/olderAnchor.ts';

/**
 * Prepending a page moves every row on screen without changing where the row
 * sits in the content. These cover the correction that keeps the reader's row
 * still, and the fallbacks that take over when the row disappears.
 */

function anchor(partial: Partial<OlderAnchor> = {}): OlderAnchor {
  return {
    sessionId: 's1',
    viewId: 'v',
    edgeId: 'e',
    userId: 'u',
    inner: [{ id: 'k', contentTop: 700 }],
    viewContentTop: 800,
    edgeContentTop: 400,
    userContentTop: 100,
    scrollTop: 0,
    heightBaseline: 1000,
    expiresAt: Number.POSITIVE_INFINITY,
    ...partial,
  };
}

function top(partial: Partial<AnchorRowTops> = {}): AnchorRowTops {
  return { view: null, edge: null, user: null, inner: [], ...partial };
}

function geometry(partial: Partial<AnchorGeometry> = {}): AnchorGeometry {
  return { scrollTop: 0, scrollHeight: 2000, clientHeight: 600, ...partial };
}

test('a reader scroll changes rect and scrollTop alike, so the content offset holds', () => {
  assert.equal(contentTopOf(120, 20, 0), 100);
  // Same row after scrolling 500px: rect.top drops by 500, scrollTop grows by 500.
  assert.equal(contentTopOf(-380, 20, 500), 100);
});

test('reader movement advances the captured position so late layout follows them', () => {
  // Captured at 1000; the first pass corrected a 500px prepend and left the
  // scrollport at 1500. The reader then scrolls up 200px.
  const captured = anchor({ scrollTop: 1000 });
  rebaseOlderAnchor(captured, 1300, 1500, 4000);
  assert.equal(captured.scrollTop, 800);

  // A later measurement adds another 100px above the row. The total growth is
  // 600px, but 500px were already corrected and 200px belong to the reader;
  // only the late 100px may move the scrollport.
  const result = resolveOlderAnchorDelta(
    captured,
    top({ view: 1400, edge: 600, user: 300 }),
    geometry({ scrollTop: 1300, scrollHeight: 2400 }),
    false,
  );
  assert.equal(result.delta, 100);
});

test('a shrink clamp is not reader movement', () => {
  // The acknowledged 1500 is beyond the new floor; the browser clamped to
  // 1200. That is layout, not the reader, and must not shift the anchor.
  const captured = anchor({ scrollTop: 1000 });
  rebaseOlderAnchor(captured, 1200, 1500, 1200);
  assert.equal(captured.scrollTop, 1000);
});

test('our own acknowledged write is not reader movement', () => {
  const captured = anchor({ scrollTop: 1000 });
  rebaseOlderAnchor(captured, 1500, 1500, 4000);
  assert.equal(captured.scrollTop, 1000);
});

test('the row under the viewport top decides the correction', () => {
  const result = resolveOlderAnchorDelta(anchor(), top({ view: 1000, edge: 600, user: 300 }), geometry(), false);
  // 200px were prepended above the view row; move the scrollport by the same
  // amount to keep that row where the reader left it.
  assert.deepEqual(result, { delta: 200, baseline: 2000, usedRow: true });
});

test('a missing row falls back to the next one, measured against its own offset', () => {
  const byEdge = resolveOlderAnchorDelta(anchor(), top({ edge: 600, user: 300 }), geometry(), false);
  assert.deepEqual(byEdge, { delta: 200, baseline: 2000, usedRow: true });
  // The edge row is gone too; the user divider keeps the place.
  const byUser = resolveOlderAnchorDelta(anchor(), top({ user: 300 }), geometry(), false);
  assert.deepEqual(byUser, { delta: 200, baseline: 2000, usedRow: true });
});

test('a row that measures smaller than its placeholder moves the reader back', () => {
  // An off-screen row above the reading position is laid out at its
  // `content-visibility` placeholder height until it is measured. When the real
  // content is shorter, everything below — including the reader's row — jumps
  // up by the difference. That is a lost position like any other, so the
  // correction is the signed growth.
  const inside = resolveOlderAnchorDelta(anchor(), top({ inner: [672] }), geometry(), false);
  assert.deepEqual(inside, { delta: -28, baseline: 2000, usedRow: true });
  const above = resolveOlderAnchorDelta(anchor(), top({ view: 772 }), geometry(), false);
  assert.deepEqual(above, { delta: -28, baseline: 2000, usedRow: true });
});

test('a shrink after a prepend is the net growth above the reader', () => {
  // The page arrived and a placeholder above it collapsed in the same pass; only
  // the net change moves the row the reader is looking at.
  const result = resolveOlderAnchorDelta(
    anchor({ scrollTop: 700 }),
    top({ view: 1200 }),
    geometry({ scrollTop: 700, scrollHeight: 2400 }),
    false,
  );
  assert.equal(result.delta, 400);
});

test('a shrink while the reader moved keeps their newer position', () => {
  // Captured at 1000; the reader scrolled down to 100 (the row is 900px further
  // down the content than the capture point) while a row above shrank by 28.
  // The write restores the captured position plus the reader's own movement.
  const result = resolveOlderAnchorDelta(
    anchor({ scrollTop: 1000 }),
    top({ view: 772 }),
    geometry({ scrollTop: 100 }),
    false,
  );
  assert.equal(result.delta, 872);
});

test('a stationary row at the reading position wins over a moving row below it', () => {
  // The row under the viewport top did not move; a lower row is still
  // measuring and must not pull the reader away.
  const result = resolveOlderAnchorDelta(anchor(), top({ view: 800, edge: 600, user: 300 }), geometry(), false);
  assert.deepEqual(result, { delta: 0, baseline: 2000, usedRow: true });
});

test('the closest moving row wins over a farther one', () => {
  // The view row moved with the reader's own scroll; the edge is lower and its
  // offset can still be distorted by unmeasured rows above it.
  const result = resolveOlderAnchorDelta(anchor(), top({ view: 810, edge: 600, user: 300 }), geometry(), false);
  assert.equal(result.delta, 10);
});

test('a body row carries the prepend when its turn container absorbs it', () => {
  // The turn under the viewport top keeps its digest in place while older rows
  // enter its body: both the turn container and the window edge report zero,
  // but the row the reader is looking at moved by the page height.
  const result = resolveOlderAnchorDelta(
    anchor({ edgeContentTop: 800 }),
    top({ view: 800, edge: 800, inner: [900] }),
    geometry(),
    false,
  );
  assert.deepEqual(result, { delta: 200, baseline: 2000, usedRow: true });
});

test('a merged first body row hands over to the next body row', () => {
  // Older text joined the first row's node, so its key disappeared with the
  // new page; the next body row moved by the same prepended height.
  const result = resolveOlderAnchorDelta(
    anchor({
      inner: [
        { id: 'a', contentTop: 700 },
        { id: 'b', contentTop: 760 },
      ],
    }),
    top({ inner: [null, 960] }),
    geometry(),
    false,
  );
  assert.deepEqual(result, { delta: 200, baseline: 2000, usedRow: true });
});

test('a turn header that stayed put does not hide a body insertion', () => {
  // The view row is the turn container: older rows joined its body, so the
  // header is stationary while the window edge and the first prompt moved.
  const result = resolveOlderAnchorDelta(
    anchor({ viewId: 't:turn-1' }),
    top({ view: 800, edge: 600, user: 300 }),
    geometry(),
    false,
  );
  assert.deepEqual(result, { delta: 200, baseline: 2000, usedRow: true });
});

test('a stationary item row still decides; only a turn header is inconclusive', () => {
  const result = resolveOlderAnchorDelta(
    anchor({ viewId: 'i:item-1' }),
    top({ view: 800, edge: 600 }),
    geometry(),
    false,
  );
  assert.deepEqual(result, { delta: 0, baseline: 2000, usedRow: true });
});

test('a lone turn header with no lower row falls back to the height baseline', () => {
  // Every body row was rebuilt by the merge, and the header cannot report the
  // insertion below it. The list grew by a page, so the scrollport follows.
  const result = resolveOlderAnchorDelta(
    anchor({ viewId: 't:turn-1' }),
    top({ view: 800 }),
    geometry({ scrollHeight: 1300 }),
    false,
  );
  assert.deepEqual(result, { delta: 300, baseline: 1300, usedRow: false });
});

test('a stationary edge with the header key does not end the search at zero', () => {
  // The window starts inside the turn: the edge fallback resolves to the same
  // turn container as the view. It sits above the insertion and stays put, so
  // only the height can report the page.
  const result = resolveOlderAnchorDelta(
    anchor({ viewId: 't:turn-1', edgeId: 't:turn-1', edgeContentTop: 800 }),
    top({ view: 800, edge: 800, user: 100 }),
    geometry({ scrollHeight: 1300 }),
    false,
  );
  assert.deepEqual(result, { delta: 300, baseline: 1300, usedRow: false });
});

test('a stationary prompt after the header also leaves the decision to the height', () => {
  const result = resolveOlderAnchorDelta(
    anchor({ viewId: 't:turn-1', userId: 'u' }),
    top({ view: 800, user: 100 }),
    geometry({ scrollHeight: 1300 }),
    false,
  );
  assert.deepEqual(result, { delta: 300, baseline: 1300, usedRow: false });
});

test('a moving prompt after a stationary edge is still used', () => {
  // Both rows above the viewport stay put, but the prompt sits below the
  // insertion and moves. Its own growth is more precise than the list height.
  const result = resolveOlderAnchorDelta(
    anchor({ viewId: 't:turn-1', edgeId: 't:turn-1', edgeContentTop: 800 }),
    top({ view: 800, edge: 800, user: 300 }),
    geometry({ scrollHeight: 1300 }),
    false,
  );
  assert.deepEqual(result, { delta: 200, baseline: 1300, usedRow: true });
});

test('a lone turn header while streaming does not trust height growth', () => {
  const result = resolveOlderAnchorDelta(
    anchor({ viewId: 't:turn-1' }),
    top({ view: 800 }),
    geometry({ scrollHeight: 1400 }),
    true,
  );
  assert.deepEqual(result, { delta: 0, baseline: 1400, usedRow: false });
});

test('every row stationary means the digest is at the top: a taller list is not a prepend', () => {
  // Had the reader been at the turn digest, a prepend into the body below it
  // leaves it in place. Growing below (streaming or late layout) must not be
  // mistaken for content inserted above the reading position.
  const result = resolveOlderAnchorDelta(
    anchor({ edgeContentTop: 800, userContentTop: 800, inner: [{ id: 'k', contentTop: 800 }] }),
    top({ view: 800, edge: 800, user: 800, inner: [800] }),
    geometry({ scrollTop: 0, scrollHeight: 2400, clientHeight: 600 }),
    false,
  );
  assert.deepEqual(result, { delta: 0, baseline: 2400, usedRow: true });
});

test('a transient shrink asks for the remainder, not the original delta', () => {
  // Captured at scrollTop 800. A page is prepended, but the list first shrinks
  // as old rows turn into shorter placeholders; the browser clamps the
  // scrollport to 0 and the scroll height is still below the old baseline.
  const captured = anchor({
    viewContentTop: 22,
    edgeContentTop: 22,
    userContentTop: 1608,
    inner: [{ id: 'k', contentTop: 521 }],
    scrollTop: 800,
  });
  const tops = top({ view: 22, edge: 22, user: 135, inner: [1022] });
  const first = resolveOlderAnchorDelta(
    captured,
    tops,
    geometry({ scrollTop: 0, scrollHeight: 852, clientHeight: 700 }),
    false,
  );
  // The row grew by 501 and the scrollport fell 800 behind the capture point.
  assert.equal(first.delta, 1301);

  // Once the correction lands, the same rows ask for nothing; the old code
  // replayed the row delta on every resize.
  const second = resolveOlderAnchorDelta(
    captured,
    tops,
    geometry({ scrollTop: 1301, scrollHeight: 2578, clientHeight: 700 }),
    false,
  );
  assert.equal(second.delta, 0);
});

test('no row and a streaming run: no correction, height growth below is not prepend', () => {
  const result = resolveOlderAnchorDelta(
    anchor(),
    top(),
    geometry({ scrollTop: 100, scrollHeight: 2400, clientHeight: 600 }),
    true,
  );
  assert.deepEqual(result, { delta: 0, baseline: 2400, usedRow: false });
});

test('no row and no streaming: grow by the scroll height delta', () => {
  const result = resolveOlderAnchorDelta(
    anchor(),
    top(),
    geometry({ scrollTop: 100, scrollHeight: 1500, clientHeight: 600 }),
    false,
  );
  assert.deepEqual(result, { delta: 500, baseline: 1500, usedRow: false });
});

test('the height fallback is clamped to the scroll range', () => {
  const capped = resolveOlderAnchorDelta(
    anchor({ heightBaseline: 900 }),
    top(),
    geometry({ scrollTop: 800, scrollHeight: 1600, clientHeight: 600 }),
    false,
  );
  // floor = 1000; 800 + 700 would overshoot, so only 200 applies.
  assert.equal(capped.delta, 200);
  const shrunk = resolveOlderAnchorDelta(
    anchor({ heightBaseline: 2000 }),
    top(),
    geometry({ scrollTop: 50, scrollHeight: 1200, clientHeight: 600 }),
    false,
  );
  // Content shrank by 800; the scrollport cannot move above zero.
  assert.deepEqual(shrunk, { delta: -50, baseline: 1200, usedRow: false });
});

test('property: content offsets do not depend on where the scrollport sits', () => {
  fc.assert(
    fc.property(fc.integer(), fc.integer(), fc.integer(), (rectTop, scrollerTop, scrollTop) => {
      // Scrolling moves rectTop and scrollTop by the same amount; the row's
      // content offset is the part that does not move.
      assert.equal(contentTopOf(rectTop, scrollerTop, scrollTop) - scrollTop + scrollerTop, rectTop);
    }),
    { numRuns: 100 },
  );
});

test('property: a row correction restores the captured content offset', () => {
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 5000 }), fc.integer({ min: 0, max: 5000 }), (growth, scrollTop) => {
      const captured = anchor({
        inner: [],
        viewId: 'item',
        viewContentTop: 500,
        edgeContentTop: null,
        userContentTop: null,
        scrollTop: 1000,
      });
      const result = resolveOlderAnchorDelta(
        captured,
        top({ view: 500 + growth }),
        geometry({ scrollTop, scrollHeight: 10_000, clientHeight: 600 }),
        false,
      );
      assert.equal(result.usedRow, true);
      // Whatever the reader did, the write lands where the captured row's
      // new content offset says it should.
      assert.equal(scrollTop + result.delta, 1000 + growth);
    }),
    { numRuns: 80 },
  );
});

test('property: a stationary row never moves the scrollport', () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 5000 }), (scrollTop) => {
      const captured = anchor({
        inner: [],
        viewId: 'item',
        viewContentTop: 500,
        edgeContentTop: null,
        userContentTop: null,
        scrollTop: 1000,
      });
      const result = resolveOlderAnchorDelta(captured, top({ view: 500 }), geometry({ scrollTop }), false);
      assert.deepEqual(result, { delta: 0, baseline: 2000, usedRow: true });
    }),
    { numRuns: 40 },
  );
});

test('property: a stationary turn header hands the correction to a moving row', () => {
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 5000 }), fc.integer({ min: 0, max: 5000 }), (growth, scrollTop) => {
      const captured = anchor({
        inner: [],
        viewId: 't:turn',
        viewContentTop: 500,
        edgeContentTop: 400,
        userContentTop: null,
        scrollTop: 1000,
      });
      const result = resolveOlderAnchorDelta(
        captured,
        top({ view: 500, edge: 400 + growth }),
        geometry({ scrollTop, scrollHeight: 10_000, clientHeight: 600 }),
        false,
      );
      assert.equal(result.usedRow, true);
      assert.equal(scrollTop + result.delta, 1000 + growth);
    }),
    { numRuns: 60 },
  );
});

test('property: rebasing keeps the captured position relative to the reader', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 5000 }),
      fc.integer({ min: 0, max: 5000 }),
      fc.integer({ min: 0, max: 5000 }),
      fc.integer({ min: 0, max: 5000 }),
      (capturedTop, acknowledgedTop, scrollTop, floor) => {
        const captured = anchor({ scrollTop: capturedTop });
        const acknowledged = Math.min(acknowledgedTop, Math.max(0, floor));
        rebaseOlderAnchor(captured, scrollTop, acknowledgedTop, floor);

        if (Math.abs(scrollTop - acknowledged) <= 0.5) {
          // Our own write or a shrink clamp is not reader movement.
          assert.equal(captured.scrollTop, capturedTop);
        } else {
          assert.equal(captured.scrollTop - scrollTop, capturedTop - acknowledged);
        }
      },
    ),
    { numRuns: 100 },
  );
});

test('property: the height fallback stays inside the scroll range', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 5000 }),
      fc.integer({ min: 0, max: 10_000 }),
      fc.integer({ min: 0, max: 1000 }),
      fc.integer({ min: 0, max: 10_000 }),
      (scrollTop, scrollHeight, clientHeight, baseline) => {
        const result = resolveOlderAnchorDelta(
          anchor({
            inner: [],
            viewId: null,
            viewContentTop: null,
            edgeContentTop: null,
            userContentTop: null,
            heightBaseline: baseline,
          }),
          top(),
          geometry({ scrollTop, scrollHeight, clientHeight }),
          false,
        );
        const floor = Math.max(0, scrollHeight - clientHeight);
        const next = Math.max(0, Math.min(floor, scrollTop + (scrollHeight - baseline)));
        assert.equal(result.delta, next - scrollTop);
        assert.equal(result.baseline, scrollHeight);
        assert.equal(result.usedRow, false);
      },
    ),
    { numRuns: 80 },
  );
});
