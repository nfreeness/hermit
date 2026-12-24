import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

interface Props {
  open: boolean;
  children: ReactNode;
  /** Fade the contents along with the height (sidebar sections). */
  fade?: boolean;
  className?: string;
}

const CLOSING_TIMEOUT_FALLBACK_MS = 280;
const CLOSING_TIMEOUT_MARGIN_MS = 80;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function parseTimes(value: string): number[] | null {
  const tokens = value.split(',').map((token) => token.trim());
  if (tokens.length === 0 || tokens.some((token) => token === '')) return null;
  const times: number[] = [];
  for (const token of tokens) {
    const match = /^(-?(?:\d+\.?\d*|\.\d+))(ms|s)$/.exec(token);
    if (!match) return null;
    const amount = Number(match[1]) * (match[2] === 's' ? 1000 : 1);
    if (!Number.isFinite(amount)) return null;
    times.push(Math.max(0, amount));
  }
  return times;
}

/** The longest duration and the full duration + delay computed for the wrapper. */
function transitionTiming(element: HTMLDivElement | null): { duration: number; timeout: number } | null {
  if (!element) return null;
  let style: CSSStyleDeclaration;
  try {
    style = window.getComputedStyle(element);
  } catch {
    return null;
  }
  const durations = parseTimes(style.transitionDuration);
  const delays = parseTimes(style.transitionDelay);
  if (!durations || !delays) return null;
  const count = Math.max(durations.length, delays.length);
  let duration = 0;
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    const itemDuration = durations[index % durations.length] ?? 0;
    const delay = delays[index % delays.length] ?? 0;
    duration = Math.max(duration, itemDuration);
    total = Math.max(total, itemDuration + delay);
  }
  return { duration, timeout: total + CLOSING_TIMEOUT_MARGIN_MS };
}

/**
 * Height transition for anything that opens in place: `0fr ⇄ 1fr` grows to the
 * content's own height without measuring it in JS.
 *
 * Opening keeps the one-closed-frame-then-open path, so the first animated
 * frame already has its full subtree laid out. Closing keeps the last open
 * subtree frozen (the parent may already have dropped rows from its own props,
 * e.g. show-all reset when the group closes) and marks it inert, then unmounts
 * it on `transitionend` or a computed-duration timeout. Re-opening during the
 * close cancels the pending unmount and grows back from the current height.
 */
export function Collapse({ open, children, fade = false, className = '' }: Props) {
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);
  const [closing, setClosing] = useState(false);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  // The subtree rendered while closing comes from the last open render, so a
  // parent that shrinks its list in the same update cannot collapse the rows
  // before the height transition has played out.
  const frozenRef = useRef<ReactNode>(open ? children : null);
  const mountedRef = useRef(open);
  const expandedRef = useRef(open);
  const closingRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const frameRef = useRef<number | null>(null);

  if (open) frozenRef.current = children;
  const content = open ? children : frozenRef.current;

  const clearPending = () => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    cleanupRef.current?.();
    cleanupRef.current = null;
  };

  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;

    const finishClosing = () => {
      if (!closingRef.current) return;
      clearPending();
      closingRef.current = false;
      mountedRef.current = false;
      expandedRef.current = false;
      frozenRef.current = null;
      setClosing(false);
      setExpanded(false);
      setMounted(false);
    };

    if (!open) {
      if (!mountedRef.current || closingRef.current) return;
      const timing = transitionTiming(wrapper);
      const immediate = prefersReducedMotion() || (timing !== null && timing.duration === 0);
      if (immediate) {
        clearPending();
        closingRef.current = false;
        mountedRef.current = false;
        expandedRef.current = false;
        frozenRef.current = null;
        setClosing(false);
        setExpanded(false);
        setMounted(false);
        return;
      }
      expandedRef.current = false;
      closingRef.current = true;
      setExpanded(false);
      setClosing(true);

      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target !== wrapper || event.propertyName !== 'grid-template-rows') return;
        finishClosing();
      };
      wrapper?.addEventListener('transitionend', onTransitionEnd);
      const timeout = window.setTimeout(finishClosing, timing ? timing.timeout : CLOSING_TIMEOUT_FALLBACK_MS);
      cleanupRef.current = () => {
        wrapper?.removeEventListener('transitionend', onTransitionEnd);
        window.clearTimeout(timeout);
      };
      return;
    }

    if (closingRef.current) {
      clearPending();
      closingRef.current = false;
      setClosing(false);
      if (mountedRef.current) {
        // Already mounted: restoring the open class animates from the current
        // height without repeating the mount-frame wait.
        expandedRef.current = true;
        setExpanded(true);
        return;
      }
    }

    if (!mountedRef.current) {
      mountedRef.current = true;
      expandedRef.current = false;
      setMounted(true);
      setExpanded(false);
    }
    if (expandedRef.current) return;
    // One closed frame first, then the open class, or there is no 0fr → 1fr
    // to animate on a section that was unmounted. The layout read pays the
    // cost of a tall subtree before the first animated frame instead of
    // dropping frames while the grid is already moving.
    const frame = requestAnimationFrame(() => {
      frameRef.current = null;
      const inner = innerRef.current;
      if (inner) void inner.scrollHeight;
      expandedRef.current = true;
      setExpanded(true);
    });
    frameRef.current = frame;
    return () => {
      if (frameRef.current !== frame) return;
      cancelAnimationFrame(frame);
      frameRef.current = null;
    };
  }, [open]);

  useEffect(
    () => () => {
      clearPending();
      frozenRef.current = null;
    },
    [],
  );

  return (
    <div
      ref={wrapperRef}
      className={`collapse${expanded ? ' open' : ''}${closing ? ' closing' : ''}${fade ? ' fade' : ''}${className ? ` ${className}` : ''}`}
      hidden={!mounted}
      inert={closing || undefined}
      aria-hidden={closing || undefined}
    >
      <div ref={innerRef} className="collapse-inner">
        {mounted && content}
      </div>
    </div>
  );
}
