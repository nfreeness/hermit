/**
 * Follow-intent decisions for the transcript scrollport.
 *
 * One scroll event cannot tell "the reader scrolled up" from "rows above
 * folded and the browser clamped the offset": both arrive as a smaller
 * scrollTop. Keep the two questions apart.
 *
 * - Leaving the bottom is still input intent first: wheel, touch, keyboard and
 *   scrollbar drags call it before the browser moves the scroller. A scroll
 *   event also detaches when the offset really moved away from our last write
 *   and is no longer at the bottom — that is how a find jump, a focused row or
 *   a native ⌘F leaves the tail without a gesture event of its own.
 * - No scroll event can re-attach while a destination owns the viewport. A
 *   jump, a find match or a search hit writes the offset itself; an event that
 *   arrives mid-flight is the destination's, not the reader's.
 * - Returning to the bottom needs real movement: the echo of our own pin
 *   (delta 0 or ±1px) must not re-arm following, or the next streamed token
 *   pins the viewport back and fights the jump.
 * - A live selection inside the scrollport is the reader holding it: pins and
 *   folds yield. Explicit destinations write instantly when the reader asked
 *   for reduced motion.
 *
 * Layout movement is attributed with `movedByReader`: a clamp caused by the
 * list shrinking lands exactly on the new floor, content growth leaves the
 * offset alone, and every one of our own writes acknowledges the position it
 * left behind.
 */

/** Sub-pixel rounding (DPR ≠ 1) can leave 1px of fake scroll range. */
const NO_SCROLL_TOLERANCE_PX = 1;
/** Within this distance the viewport counts as sitting on the floor. */
const REATTACH_DISTANCE_PX = 4;
/** Scroll deltas at or below this are noise, not a direction. */
export const DIRECTION_DEAD_ZONE_PX = 1;

/** The scroll geometry of one scrollport. */
export interface ViewportMetrics {
  top: number;
  /** Highest reachable scrollTop. */
  floor: number;
  height: number;
}

/** Anything the DOM scrollport exposes; tests can pass plain values. */
interface ScrollViewport {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** Read one scrollport without measuring its children. */
export function viewportMetrics(element: ScrollViewport): ViewportMetrics {
  const height = element.clientHeight;
  return {
    top: element.scrollTop,
    height,
    floor: Math.max(0, element.scrollHeight - height),
  };
}

export function distanceFromBottom(metrics: ViewportMetrics): number {
  return Math.max(0, metrics.floor - metrics.top);
}

/** Whether the viewport can move at all; 1px of rounding does not count. */
export function isScrollable(metrics: ViewportMetrics): boolean {
  return metrics.floor > NO_SCROLL_TOLERANCE_PX;
}

/**
 * Whether the offset differs from where our own writes last left it.
 *
 * A shrink clamps to the new floor, so `Math.min(acknowledged, floor)` makes
 * the clamp compare equal. A reader scroll compares against the acknowledged
 * position and moves away from it.
 */
export function movedByReader(metrics: ViewportMetrics, acknowledgedTop: number): boolean {
  return Math.abs(metrics.top - Math.min(acknowledgedTop, metrics.floor)) > 0.5;
}

/**
 * An upward wheel gesture. Vertical dominance matters: a horizontal trackpad
 * pan inside a code block carries a few pixels of negative deltaY and must not
 * count as a request to leave the bottom.
 */
export function isUpwardWheelIntent(deltaX: number, deltaY: number): boolean {
  return deltaY < 0 && Math.abs(deltaY) >= Math.abs(deltaX);
}

/**
 * Whether a wheel gesture should stop following the newest row. An empty or
 * fully folded transcript cannot be scrolled, so detaching there has no visual
 * meaning and would strand the next streamed row below the fold.
 */
export function shouldDetachOnWheel(deltaX: number, deltaY: number, metrics: ViewportMetrics): boolean {
  return isUpwardWheelIntent(deltaX, deltaY) && isScrollable(metrics);
}

/** Same guard for touch pulls and keyboard navigation. */
export function shouldDetachOnUpIntent(metrics: ViewportMetrics): boolean {
  return isScrollable(metrics);
}

/** A scrollbar drag that has actually moved the thumb upward. */
export function shouldDetachOnScrollbarDrag(args: {
  dragging: boolean;
  scrollDelta: number;
  metrics: ViewportMetrics;
}): boolean {
  return args.dragging && args.scrollDelta < -DIRECTION_DEAD_ZONE_PX && isScrollable(args.metrics);
}

/**
 * Whether the offset moved away from the tail without us writing it.
 *
 * A shrink clamp lands on the new floor and compares equal; content growth
 * leaves the offset alone. Anything else is somebody else moving the viewport
 * (the reader, find, a focused control) and takes the tail away from the pin.
 */
export function foreignScrollLeavesTail(metrics: ViewportMetrics, acknowledgedTop: number): boolean {
  return movedByReader(metrics, acknowledgedTop) && distanceFromBottom(metrics) > REATTACH_DISTANCE_PX;
}

/**
 * Follow intent after one scroll event.
 *
 * A destination (jump, find match, search hit) owns the viewport while it is
 * settling: no event, echo or token may re-attach following underneath it.
 * Otherwise a foreign move away from the bottom detaches, and re-attaching
 * needs genuine movement onto the floor — the pin's own echo (delta 0) and the
 * ±1px rounding of a smooth scroll's first frame are not arrivals.
 */
export function resolveFollowOnScroll(args: {
  following: boolean;
  metrics: ViewportMetrics;
  /** Change in scrollTop since the previous scroll event. */
  delta: number;
  /** The offset moved away from our last write (see `movedByReader`). */
  readerMoved: boolean;
  /** A jump, find match or search hit owns the viewport. */
  owned: boolean;
}): boolean {
  if (args.owned) return false;
  if (args.readerMoved && distanceFromBottom(args.metrics) > REATTACH_DISTANCE_PX) return false;
  if (args.following) return true;
  if (distanceFromBottom(args.metrics) > REATTACH_DISTANCE_PX) return false;
  // Landing needs real downward movement. A shrink clamp lands on the floor
  // with a negative delta and must not pull a detached reader back to follow;
  // an unscrollable transcript likewise keeps the reader's detached state.
  // The pin's own echo is zero or ±1px and only re-arms following when the
  // reader really moved; a reader who lands on the floor with a 1px move still
  // gets the tail back.
  if (args.delta > DIRECTION_DEAD_ZONE_PX) return true;
  if (Math.abs(args.delta) <= DIRECTION_DEAD_ZONE_PX) return args.readerMoved;
  return false;
}

/** Whether the viewport sits within `threshold` px of its floor. */
export function isNearBottom(metrics: ViewportMetrics, threshold: number): boolean {
  return distanceFromBottom(metrics) <= threshold;
}

/**
 * A stable identity for the row the reader left the tail at.
 *
 * `Item.id` changes when a live row is replaced by the transcript row that
 * carries the same content (`mergeItems` keeps the disk id), so the anchor
 * prefers identities that survive that merge: the assistant message id, then
 * the turn id. Counting proceeds from the end of the anchor's turn, which also
 * keeps a growing answer from counting itself as new content.
 */
export interface TailAnchor {
  id: string;
  turnId?: string;
  messageId?: string;
}

interface ContentRow {
  id: string;
  kind: string;
  turnId?: string;
  messageId?: string;
}

export function tailAnchorOf(items: ReadonlyArray<ContentRow>): TailAnchor | null {
  const item = items[items.length - 1];
  if (!item) return null;
  return {
    id: item.id,
    ...(item.turnId ? { turnId: item.turnId } : {}),
    ...(item.messageId ? { messageId: item.messageId } : {}),
  };
}

/**
 * Conversation rows added after the anchor. Only user, assistant and peer
 * message rows are messages; notices, plans and process bookkeeping are not. A missing anchor
 * (window replacement, session switch) reports zero so the caller falls back to
 * the plain return arrow instead of inventing a count.
 */
export function countNewContent(items: ReadonlyArray<ContentRow>, anchor: TailAnchor | null): number {
  if (!anchor) return 0;
  let at = -1;
  if (anchor.turnId) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index]?.turnId === anchor.turnId) {
        at = index;
        break;
      }
    }
  }
  if (at < 0 && anchor.messageId) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index]?.messageId === anchor.messageId || items[index]?.id === anchor.id) {
        at = index;
        break;
      }
    }
  }
  if (at < 0) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index]?.id === anchor.id) {
        at = index;
        break;
      }
    }
  }
  if (at < 0) return 0;
  let count = 0;
  for (let index = at + 1; index < items.length; index += 1) {
    const kind = items[index]?.kind;
    if (kind === 'user' || kind === 'assistant' || kind === 'agent_message') count += 1;
  }
  return count;
}

/** The subset of `Selection` the transcript needs, so tests can pass a fake. */
interface SelectionLike {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt(index: number): { intersectsNode(node: Node): boolean };
}

/**
 * Whether a live text selection overlaps `root`. Selecting transcript text is
 * the reader holding the viewport: a streamed pin or a fold must not move it.
 */
export function selectionTouches(root: Node, selection?: SelectionLike | null): boolean {
  const current = selection === undefined ? (typeof window === 'undefined' ? null : window.getSelection()) : selection;
  if (!current || current.isCollapsed || current.rangeCount === 0) return false;
  for (let index = 0; index < current.rangeCount; index += 1) {
    if (current.getRangeAt(index).intersectsNode(root)) return true;
  }
  return false;
}

/** Explicit destinations move instantly when the reader asked for less motion. */
export function scrollBehaviorFor(behavior: ScrollBehavior, reduceMotion: boolean): ScrollBehavior {
  return behavior === 'smooth' && reduceMotion ? 'auto' : behavior;
}

/**
 * Whether a gesture is being consumed by a nested scroller that can still move
 * in the same direction. Code blocks and other inner panes bubble their wheel
 * and touch events to the transcript; the transcript must not treat them as
 * the reader leaving the bottom.
 */
export function scrollsNestedElement(target: EventTarget | null, root: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  for (let node: Element | null = target; node && node !== root; node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.scrollTop <= 0) continue;
    if (node.scrollHeight <= node.clientHeight + NO_SCROLL_TOLERANCE_PX) continue;
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return true;
    }
  }
  return false;
}
