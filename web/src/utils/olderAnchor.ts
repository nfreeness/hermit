/**
 * Content-space anchoring for an older transcript page.
 *
 * A prepended page changes the document position of every row on screen, but
 * not the row's own content offset. The anchor therefore records where rows
 * sat in the scroll content (`rect.top - scroller.top + scrollTop`), not where
 * they sat on screen. A prepend only adds rows above the window, so a row's
 * content offset either stays the same or grows.
 *
 * The correction is the chosen row's content growth minus how far the
 * scrollport has already moved since the anchor was taken. A browser clamp or
 * a transiently short list therefore costs nothing: the next pass asks for the
 * remainder from where the scrollport actually is. Reader scrolling also moves
 * the scrollport, but it is not a correction: the caller shifts the captured
 * `scrollTop` by that movement first, so later settle passes follow the reader
 * instead of pulling the transcript back.
 *
 * The caller resolves row ids to content offsets; this module only decides
 * which row to trust and how far to move the scrollport.
 */

export interface InnerAnchorCandidate {
  id: string;
  contentTop: number;
}

export interface OlderAnchor {
  sessionId: string;
  /** Row under the viewport top; may disappear when its turn is regrouped. */
  viewId: string | null;
  /** First row of the window; stable across a prepend. */
  edgeId: string | null;
  /** First user row of the window; survives turn regrouping as a divider. */
  userId: string | null;
  /**
   * Rows inside a turn body at the viewport top, nearest first. A turn
   * container's box starts at its digest, which stays put when older rows join
   * its body; these rows carry the prepended height instead. The nearest row
   * can be rebuilt when older items merge into its node, so the caller records
   * the next node as well.
   */
  inner: InnerAnchorCandidate[];
  /** Where each row sat in the scroll content when the page arrived. */
  viewContentTop: number | null;
  edgeContentTop: number | null;
  userContentTop: number | null;
  /**
   * The scrollport position those offsets were measured at. Reader movement
   * advances this value, so the correction stays relative to where they are.
   */
  scrollTop: number;
  /** Fallback baseline: the scroll height after the last compensation. */
  heightBaseline: number;
  /** Hard release, even if no resize ever arrives. */
  expiresAt: number;
}

/** Content offset of a row, from the scrollport's content origin. */
export function contentTopOf(rectTop: number, scrollerTop: number, scrollTop: number): number {
  return rectTop - scrollerTop + scrollTop;
}

/**
 * Follow the reader before the next compensation pass.
 *
 * The correction is an absolute position: it restores `scrollTop` plus the
 * content growth above it. Reader movement since our last write must therefore
 * advance the captured position, or the correction would scroll them back. A
 * shrink clamp lands on the floor and is not movement, so it compares equal.
 */
export function rebaseOlderAnchor(
  anchor: OlderAnchor,
  scrollTop: number,
  acknowledgedTop: number,
  floor: number,
): void {
  const acknowledged = Math.min(acknowledgedTop, Math.max(0, floor));
  if (Math.abs(scrollTop - acknowledged) <= 0.5) return;
  anchor.scrollTop += scrollTop - acknowledged;
}

/** Resolved content offsets, in preference order. */
export interface AnchorRowTops {
  view: number | null;
  edge: number | null;
  user: number | null;
  /** Offsets for `anchor.inner`, in the same order. */
  inner: Array<number | null>;
}

export interface AnchorGeometry {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface OlderAnchorDelta {
  /** How far to move the scrollport; already clamped in the fallback branch. */
  delta: number;
  /** Height the next compensation compares against. */
  baseline: number;
  /** A row was found; the delta is a content-space correction. */
  usedRow: boolean;
}

/**
 * The scrollTop correction for one layout change.
 *
 * Rows are tried by proximity to the viewport top: the body rows at the top
 * edge (`inner`), the top-level row there (`view`), the window's first row
 * (`edge`), then its first prompt (`user`). The first row that resolves
 * decides; a farther row is consulted only when the closer one is gone. This
 * matters because a row below the viewport can report a smaller or even
 * negative growth while the placeholder rows above it are still unmeasured.
 *
 * A turn's own box starts at its digest, which stays put while older rows join
 * its body. Its zero growth therefore cannot rule out content inserted below
 * the header. Once that header is skipped, a later stationary row (the window
 * edge or the first prompt) cannot rule it out either: both sit above the
 * viewport, so a page can land below them and above the reader. A later row
 * that does move is still used; when none does, only the scroll height can
 * decide.
 *
 * Growth above zero is content prepended above the reading position. A row
 * that measures smaller than it did moves the reader the same way: a
 * placeholder standing in for a shorter real row (`content-visibility`'s
 * intrinsic size) collapses above them, and everything on screen jumps up. The
 * correction is therefore signed. A stationary row means nothing moved at the
 * reading position, and gives zero correction.
 * The scroll height is trusted when no row resolves at all, and when rows above
 * the viewport stay put after a turn header was skipped. It is skipped while a
 * run is streaming: growth below the viewport must not be mistaken for content
 * prepended above it. The baseline advances on every call so a fallback that
 * starts later does not replay corrections the row path already applied.
 */
export function resolveOlderAnchorDelta(
  anchor: OlderAnchor,
  tops: AnchorRowTops,
  geometry: AnchorGeometry,
  streaming: boolean,
): OlderAnchorDelta {
  const ordered: Array<{ current: number | null; captured: number | null; header: boolean }> = [
    ...anchor.inner.map((candidate, index) => ({
      current: tops.inner[index] ?? null,
      captured: candidate.contentTop,
      header: false,
    })),
    {
      current: tops.view,
      captured: anchor.viewContentTop,
      header: Boolean(anchor.viewId?.startsWith('t:')),
    },
    { current: tops.edge, captured: anchor.edgeContentTop, header: false },
    { current: tops.user, captured: anchor.userContentTop, header: false },
  ];
  let skippedHeader = false;
  for (const { current, captured, header } of ordered) {
    if (current === null || captured === null) continue;
    const growth = current - captured;
    const moved = Math.abs(growth) > 1;
    if (header && !moved) {
      skippedHeader = true;
      continue;
    }
    if (skippedHeader && !moved) continue;
    const delta = moved ? growth - (geometry.scrollTop - anchor.scrollTop) : 0;
    return { delta, baseline: geometry.scrollHeight, usedRow: true };
  }
  if (streaming) {
    return { delta: 0, baseline: geometry.scrollHeight, usedRow: false };
  }
  const floor = Math.max(0, geometry.scrollHeight - geometry.clientHeight);
  const next = Math.max(0, Math.min(floor, geometry.scrollTop + (geometry.scrollHeight - anchor.heightBaseline)));
  return { delta: next - geometry.scrollTop, baseline: geometry.scrollHeight, usedRow: false };
}
