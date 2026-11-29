import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

interface Props {
  open: boolean;
  children: ReactNode;
  /** Fade the contents along with the height (sidebar sections). */
  fade?: boolean;
  className?: string;
}

/**
 * Height transition for anything that opens in place: `0fr ⇄ 1fr` grows to the
 * content's own height without measuring it in JS.
 *
 * Closing is immediate. A closing animation spends its time shrinking rows the
 * reader has already stopped reading, and the enclosing flex gap only collapses
 * when the element finally leaves the flow, so the motion ends with a second
 * jump. The opening direction keeps the transition: children mount a frame
 * early, then the grid grows from 0fr to 1fr, so the first animated frame
 * already has its full subtree laid out.
 */
export function Collapse({ open, children, fade = false, className = '' }: Props) {
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);
  const innerRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setExpanded(false);
      setMounted(false);
      return;
    }
    setMounted(true);
    // One closed frame first, then the open class, or there is no 0fr → 1fr
    // to animate on a section that was unmounted. The layout read pays the
    // cost of a tall subtree before the first animated frame instead of
    // dropping frames while the grid is already moving.
    const frame = requestAnimationFrame(() => {
      const inner = innerRef.current;
      if (inner) void inner.scrollHeight;
      setExpanded(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  return (
    <div
      className={`collapse${expanded ? ' open' : ''}${fade ? ' fade' : ''}${className ? ` ${className}` : ''}`}
      hidden={!mounted}
    >
      <div ref={innerRef} className="collapse-inner">
        {mounted && children}
      </div>
    </div>
  );
}
