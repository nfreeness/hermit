/**
 * Find-in-conversation primitives.
 *
 * The transcript keeps rendered messages in the DOM (`content-visibility` only
 * skips off-screen layout), so counting can cover the whole conversation
 * without the scroll-and-retry dance a virtualized list needs. A folded turn
 * renders only its conclusion; text the fold removed is not on the page and is
 * not searched. Highlighting uses the CSS Custom Highlight API instead of
 * injecting `<mark>` elements: the message tree is owned by React, and
 * mutating its text nodes would fight the next render.
 */

const FIND_HIGHLIGHT = 'hermit-find';
const FIND_ACTIVE_HIGHLIGHT = 'hermit-find-active';
const MAX_FIND_MATCHES = 500;

/** One contiguous piece of a match; a phrase can span inline elements. */
interface FindSegment {
  node: Text;
  start: number;
  end: number;
}

export interface FindMatch {
  /** In document order. The first segment is the scroll anchor. */
  segments: FindSegment[];
  /** Stable across recomputes while the transcript is unchanged. */
  key: string;
  /** Nearest transcript row, used by the caller for a readable label. */
  itemId: string | null;
  /** Virtualizer row key of the rendered row, for matching index hits. */
  rowKey: string | null;
  /** Occurrence ordinal within the row (rendered document order). */
  ordinal: number;
  /** Block element index across the scanned root, for stable keys. */
  blockIndex: number;
  /** Offset and length inside the block's joined text. */
  at: number;
  length: number;
}

/**
 * Chrome that is not part of the conversation text: controls, timestamps,
 * tool headers, and internal bookkeeping. Content inside these is skipped;
 * the body of a tool card, thinking block or compact summary is kept.
 */
const SKIP_ANCESTOR = [
  'script',
  'style',
  'noscript',
  'textarea',
  'input',
  'select',
  'option',
  'button',
  '[aria-hidden="true"]',
  '.message-footer',
  '.message-time',
  '.message-action',
  '.turn-meta',
  '.turn-cancelled',
  '.turn-running-block',
  '.turn-divider > .message-time',
  '.tool-head',
  '.tool-io-label',
  '.thinking-head',
  '.compact-head',
  '.compact-meta',
  '.internal-event',
  '.recap-head',
  '.turn-segment-head',
  '.todo-head',
  '.todo-check',
  // Card titles and counts are chrome; the plan scope stays counted because
  // the data path indexes it as content.
  '.plan-title',
  '.plan-count',
  '.wrapup-head',
  // Footnote labels, reference markers and back-links are chrome; the note
  // body stays counted (including any heading inside a footnote definition).
  '.footnotes > h2',
  'sup',
  '.footnote-backref',
  '.message-worked',
  '.turn-status',
].join(',');

/**
 * Text nodes are concatenated per block before matching, so a phrase that
 * crosses an inline `<strong>`, `<code>` or link still matches. Block
 * boundaries stay boundaries, which keeps a match from spanning two
 * paragraphs.
 */
const BLOCK_SELECTOR = 'p, li, pre, td, th, h1, h2, h3, h4, h5, h6, blockquote, div';

export function collectFindMatches(root: HTMLElement, rawQuery: string): FindMatch[] {
  const query = rawQuery.trim();
  if (!query) return [];
  const needle = query.toLowerCase();
  const matches: FindMatch[] = [];
  /** Block element → its accepted text runs, in document order. */
  const blocks = new Map<Element, { node: Text; text: string; itemId: string | null; rowKey: string | null }[]>();

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const text = node.nodeValue;
      // Whitespace-only nodes are kept: the space between `<strong>foo</strong>
      // and `<em>bar</em>` is its own text node, and dropping it would glue
      // the words into a false match (and lose "foo bar").
      if (!text) return NodeFilter.FILTER_REJECT;
      const parent = (node as Text).parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP_ANCESTOR)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const text = node.nodeValue ?? '';
    const parent = node.parentElement;
    const block = parent?.closest(BLOCK_SELECTOR) ?? root;
    const itemId =
      parent?.closest<HTMLElement>('[data-item-id]')?.dataset.itemId ??
      parent?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId ??
      null;
    const rowKey = parent?.closest<HTMLElement>('[data-transcript-row]')?.dataset.transcriptRow ?? null;
    const runs = blocks.get(block);
    if (runs) runs.push({ node, text, itemId, rowKey });
    else blocks.set(block, [{ node, text, itemId, rowKey }]);
  }

  const rowOrdinals = new Map<string, number>();
  let blockIndex = 0;
  for (const runs of blocks.values()) {
    const text = runs.map((run) => run.text).join('');
    const haystack = text.toLowerCase();
    let at = haystack.indexOf(needle);
    while (at >= 0) {
      const end = at + needle.length;
      const segments: FindSegment[] = [];
      let offset = 0;
      for (const run of runs) {
        const runEnd = offset + run.text.length;
        const start = Math.max(at, offset);
        const stop = Math.min(end, runEnd);
        if (stop > start) {
          segments.push({ node: run.node, start: start - offset, end: stop - offset });
        }
        offset = runEnd;
      }
      const itemId = runs.find((run) => run.itemId)?.itemId ?? null;
      const rowKey = runs.find((run) => run.rowKey)?.rowKey ?? null;
      const ordinal = rowKey ? (rowOrdinals.get(rowKey) ?? 0) : 0;
      if (rowKey) rowOrdinals.set(rowKey, ordinal + 1);
      matches.push({
        segments,
        key: `${blockIndex}:${at}:${itemId ?? ''}`,
        itemId,
        rowKey,
        ordinal,
        blockIndex,
        at,
        length: needle.length,
      });
      if (matches.length >= MAX_FIND_MATCHES) return matches;
      at = haystack.indexOf(needle, at + Math.max(1, needle.length));
    }
    blockIndex += 1;
  }

  return matches;
}

function segmentRange(segment: FindSegment): Range {
  const range = document.createRange();
  range.setStart(segment.node, segment.start);
  range.setEnd(segment.node, segment.end);
  return range;
}

interface HighlightConstructor {
  new (...ranges: Range[]): unknown;
}

interface HighlightRegistry {
  set(name: string, value: unknown): void;
  delete(name: string): void;
}

function highlightApi(): { Ctor: HighlightConstructor; registry: HighlightRegistry } | null {
  if (typeof window === 'undefined' || typeof CSS === 'undefined') return null;
  const Ctor = (window as unknown as { Highlight?: HighlightConstructor }).Highlight;
  const registry = (CSS as unknown as { highlights?: HighlightRegistry }).highlights;
  if (!Ctor || !registry) return null;
  return { Ctor, registry };
}

export function clearFindHighlights(): void {
  const api = highlightApi();
  if (!api) return;
  api.registry.delete(FIND_HIGHLIGHT);
  api.registry.delete(FIND_ACTIVE_HIGHLIGHT);
}

export function applyFindHighlights(matches: readonly FindMatch[], activeIndex: number): void {
  const api = highlightApi();
  if (!api) return;
  api.registry.delete(FIND_HIGHLIGHT);
  api.registry.delete(FIND_ACTIVE_HIGHLIGHT);
  if (matches.length === 0) return;
  api.registry.set(FIND_HIGHLIGHT, new api.Ctor(...matches.flatMap((match) => match.segments.map(segmentRange))));
  const active = matches[activeIndex];
  if (active) {
    api.registry.set(FIND_ACTIVE_HIGHLIGHT, new api.Ctor(...active.segments.map(segmentRange)));
  }
}

function closestBlock(node: Text): HTMLElement | null {
  const parent = node.parentElement;
  if (!parent) return null;
  return parent.closest<HTMLElement>(
    '[data-item-id], [data-message-id], .focus-group, .message-anchor, .message, .recap-item, .notice',
  );
}

/**
 * Bring a match to roughly one third of the viewport. The first attempt may
 * land on a `content-visibility` placeholder whose real text has not laid out
 * yet, so measure the range again on later frames and correct.
 *
 * `onDone` fires once when the correction loop ends — settled, cancelled by the
 * reader, or out of frames — so the caller can learn when the transcript has
 * stopped being written by find.
 */
export function scrollToFindMatch(
  match: FindMatch,
  root: HTMLElement,
  token: { cancelled: boolean },
  onDone?: () => void,
): void {
  const first = match.segments[0]!;
  const range = segmentRange(first);
  const block = closestBlock(first.node);
  /**
   * Where our last write left the viewport. A write by anyone else (a rail
   * jump, a native find, the stream's pin) means this match no longer owns the
   * offset — the loop stops instead of fighting the newer destination.
   */
  let expectedTop = root.scrollTop;

  const alignBlock = () => {
    if (!block) return;
    const rect = block.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    if (rect.height <= 0) return;
    const delta = rect.top - rootRect.top - 16;
    if (Math.abs(delta) > 1) {
      root.scrollTop += delta;
      expectedTop = root.scrollTop;
    }
  };

  /**
   * A range inside a tall message has a real rect even when it is far below
   * the viewport, so align the range itself first. Only a
   * `content-visibility` placeholder (height 0) needs the block-level scroll.
   */
  const alignRange = (): 'done' | 'moved' | 'unavailable' => {
    const rect = range.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    if (rect.height <= 0) return 'unavailable';
    const targetTop = rootRect.top + Math.min(rootRect.height * 0.3, 180);
    const delta = rect.top - targetTop;
    if (Math.abs(delta) <= 2) return 'done';
    root.scrollTop += delta;
    expectedTop = root.scrollTop;
    return 'moved';
  };

  if (alignRange() === 'unavailable') alignBlock();

  // A reader who scrolls while the correction loop is running has taken over;
  // stop fighting them. The loop normally settles within a few frames.
  const onUserIntent = () => {
    token.cancelled = true;
  };
  root.addEventListener('wheel', onUserIntent, { passive: true });
  root.addEventListener('touchstart', onUserIntent, { passive: true });

  let frames = 0;
  let settled = 0;
  let finished = false;
  const stop = () => {
    root.removeEventListener('wheel', onUserIntent);
    root.removeEventListener('touchstart', onUserIntent);
    if (finished) return;
    finished = true;
    onDone?.();
  };
  const tick = () => {
    if (token.cancelled) {
      stop();
      return;
    }
    // The viewport moved without us writing it: a rail jump, a native find or
    // the reader took it over. Hand it back instead of correcting again.
    if (Math.abs(root.scrollTop - expectedTop) > 1) {
      stop();
      return;
    }
    const state = alignRange();
    if (state === 'done') {
      // Late layout (a content-visibility placeholder resolving, images
      // loading) can move the target after the first "done"; stay for a few
      // frames so the final position is stable.
      settled += 1;
      if (settled >= 3) {
        stop();
        return;
      }
    } else {
      settled = 0;
      if (state === 'unavailable') alignBlock();
    }
    frames += 1;
    if (frames > 40) {
      stop();
      return;
    }
    window.requestAnimationFrame(tick);
  };
  window.requestAnimationFrame(tick);
}
