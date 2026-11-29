import { useCallback, useEffect, useRef, useState } from 'react';

interface Props {
  text: string;
  className?: string;
  /**
   * Keep scrolling while the pointer is anywhere inside this ancestor (the
   * session/project row), not just on the text itself. Moving onto the pin or
   * archive button is still a hover of the row, so the title stays revealed.
   */
  hoverRoot?: string;
}

/** Wait a beat on hover so titles do not move when the pointer just passes by. */
const START_DELAY_MS = 260;
/** One reading-speed crawl regardless of title length. */
const SPEED_PX_PER_SECOND = 45;

/**
 * One-line sidebar label. Rather than an ellipsis it fades at the cut edge,
 * and while hovered the inner span slides left just far enough to show the
 * end of a truncated title. It never moves when the full title fits.
 */
export function ScrollingText({ text, className, hoverRoot }: Props) {
  const outerRef = useRef<HTMLSpanElement | null>(null);
  const innerRef = useRef<HTMLSpanElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  // The title fades both edges while it travels, then drops the right
  // fade once the end is reached so the tail is not dimmed at its stop.
  const [atEnd, setAtEnd] = useState(false);
  const [motion, setMotion] = useState<{ distance: number; duration: number } | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const measure = useCallback(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return 0;
    // A row may widen the clip to the left with a negative margin and put the
    // same width back as padding-left, so the text keeps its column while the
    // viewport reaches further left. clientWidth counts that padding, so the
    // room the text can actually scroll through is the content box, not the
    // padding box.
    const paddingLeft = parseFloat(getComputedStyle(outer).paddingLeft) || 0;
    return Math.max(0, Math.ceil(inner.scrollWidth - (outer.clientWidth - paddingLeft)));
  }, []);

  // Keep the fade in step with the available width: the hover actions shrink
  // the title, so "overflowing" can become true only while the row is hovered.
  useEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer) return;
    const sync = () => setOverflowing(measure() > 1);
    sync();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    observer?.observe(outer);
    if (inner) observer?.observe(inner);
    return () => {
      observer?.disconnect();
      clearTimer();
    };
  }, [measure, clearTimer, text]);

  useEffect(() => {
    setMotion(null);
    setScrolling(false);
    setAtEnd(false);
  }, [text]);

  const start = useCallback(() => {
    clearTimer();
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      // A drag may have started while the pointer rested on the source row;
      // titles must stay put for the whole gesture.
      if (outerRef.current?.closest('.sidebar.dragging')) return;
      const distance = measure();
      if (distance <= 1) return;
      setAtEnd(false);
      setScrolling(true);
      setMotion({
        distance,
        // Constant speed reads better than a fixed time that races long titles.
        duration: Math.min(6000, Math.max(450, Math.round((distance / SPEED_PX_PER_SECOND) * 1000))),
      });
    }, START_DELAY_MS);
  }, [clearTimer, measure]);

  const stop = useCallback(() => {
    clearTimer();
    setScrolling(false);
    setAtEnd(false);
    setMotion(null);
  }, [clearTimer]);

  // Hovering the whole row (including its pin/archive buttons) counts as
  // hovering the title, so the revealed end does not slide back when the
  // pointer moves onto an action.
  useEffect(() => {
    const outer = outerRef.current;
    if (!outer) return;
    const ancestor = hoverRoot ? outer.closest(hoverRoot) : null;
    const target = ancestor instanceof HTMLElement ? ancestor : outer;
    const enter = () => {
      // Moving across rows during a drag is not a hover: no title may start
      // traveling under the insertion line.
      if (target.closest('.sidebar.dragging')) return;
      start();
    };
    target.addEventListener('mouseenter', enter);
    target.addEventListener('mouseleave', stop);
    return () => {
      target.removeEventListener('mouseenter', enter);
      target.removeEventListener('mouseleave', stop);
    };
  }, [hoverRoot, start, stop]);

  // A title already traveling when the drag begins snaps back with the rest
  // of the hover feedback.
  useEffect(() => {
    if (!scrolling) return;
    const stopOnDrag = () => stop();
    document.addEventListener('dragstart', stopOnDrag);
    return () => document.removeEventListener('dragstart', stopOnDrag);
  }, [scrolling, stop]);

  const classes = [
    'scrolling-text',
    className,
    overflowing ? 'overflowing' : '',
    scrolling ? 'scrolling' : '',
    atEnd ? 'at-end' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span ref={outerRef} className={classes}>
      <span
        ref={innerRef}
        className="scrolling-text-inner"
        onTransitionEnd={(event) => {
          if (event.propertyName !== 'transform' || !scrolling) return;
          setAtEnd(true);
        }}
        style={
          motion
            ? {
                transform: `translateX(-${motion.distance}px)`,
                transitionDuration: `${motion.duration}ms`,
                transitionTimingFunction: 'linear',
              }
            : undefined
        }
      >
        {text}
      </span>
    </span>
  );
}
