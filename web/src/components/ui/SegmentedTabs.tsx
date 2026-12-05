import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Tip } from './Tooltip';

interface SegmentedTab<T extends string> {
  id: T;
  label: ReactNode;
  /** Accessible name for a tab whose label is only an icon. */
  ariaLabel?: string;
  /** Tooltip on hover; disabled items still show it through `Tip`'s wrapper. */
  tip?: ReactNode;
  /** Native titles are gone: a disabled tab explains itself through `tip`. */
  title?: never;
  disabled?: boolean;
}

interface Props<T extends string> {
  items: readonly SegmentedTab<T>[];
  value: T;
  onChange: (id: T) => void;
  /** Accessible name for the tab list. */
  label: string;
  /** Denser padding for tabs that sit inside a card header. */
  small?: boolean;
  /** One step up, for a page toolbar that opens a page without a heading. */
  large?: boolean;
}

/**
 * The one segmented control: a bordered group with a single pill that slides
 * to the active tab, so switching reads as movement instead of a background
 * blinking between cells. Every tab strip in the app renders through it.
 */
export function SegmentedTabs<T extends string>({
  items,
  value,
  onChange,
  label,
  small = false,
  large = false,
}: Props<T>) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttons = useRef(new Map<T, HTMLButtonElement>());
  // Only a real tab change should move the strip; data refreshes recreate
  // `items` and must not yank the user back from where they scrolled to.
  const scrolledValue = useRef<T | null>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);
  // Width changes from data arriving after mount (a tab's status dot) must not
  // animate the pill open. Transitions start with the first user selection, so
  // every switch after that keeps the slide.
  const [interactive, setInteractive] = useState(false);

  const measure = useCallback(() => {
    const wrap = wrapRef.current;
    const active = buttons.current.get(value);
    // A strip can be driven by a value none of its tabs owns (a custom date
    // range next to the presets). Then nothing is active and the pill is gone.
    if (!wrap || !active) {
      setIndicator(null);
      return;
    }
    const wrapBox = wrap.getBoundingClientRect();
    const box = active.getBoundingClientRect();
    // The pill is absolutely positioned against the wrapper's padding box, so
    // the measurement has to start inside the border too. Without this the
    // bordered control pushes the pill one border-width right of its tab.
    // A strip that scrolls on a phone (six presets) adds its scroll offset:
    // the pill lives in the scrolled content, not on the viewport.
    const left = box.left - wrapBox.left - wrap.clientLeft + wrap.scrollLeft;
    const width = box.width;
    // Compare before setting: measuring runs after every render, and an
    // unconditional state write would loop.
    setIndicator((current) =>
      current && current.left === left && current.width === width ? current : { left, width },
    );
  }, [value]);

  // Runs before paint, so the pill is already in place on first render and
  // only animates when `value` (or a label width) changes afterwards.
  useLayoutEffect(() => {
    measure();
  });

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(wrap);
    for (const node of buttons.current.values()) observer.observe(node);
    return () => observer.disconnect();
  }, [measure, items]);

  // A phone strip can be wider than the screen (six cost presets). Selecting a
  // tab that was only half visible should not leave the pill on the edge; bring
  // the active tab fully into the strip without touching the page's scroll.
  useEffect(() => {
    if (scrolledValue.current === value) return;
    scrolledValue.current = value;
    const wrap = wrapRef.current;
    const active = buttons.current.get(value);
    if (!wrap || !active || wrap.scrollWidth <= wrap.clientWidth + 1) return;
    const edge = 6;
    const left = active.offsetLeft - edge;
    const right = active.offsetLeft + active.offsetWidth + edge;
    const viewLeft = wrap.scrollLeft;
    const viewRight = viewLeft + wrap.clientWidth;
    if (left >= viewLeft && right <= viewRight) return;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const next = left < viewLeft ? left : right - wrap.clientWidth;
    wrap.scrollTo({ left: next, behavior: reduceMotion ? 'auto' : 'smooth' });
  }, [value, items]);

  return (
    <div
      ref={wrapRef}
      className={`hm-segmented hm-scroll-hidden ${small ? 'small' : ''} ${large ? 'large' : ''} ${interactive ? 'interactive' : ''}`}
      role="tablist"
      aria-label={label}
    >
      {indicator && (
        <span
          className="hm-segmented-indicator"
          aria-hidden="true"
          style={{ width: indicator.width, transform: `translateX(${indicator.left}px)` }}
        />
      )}
      {items.map((item) => {
        const button = (
          <button
            key={item.id}
            ref={(node) => {
              if (node) buttons.current.set(item.id, node);
              else buttons.current.delete(item.id);
            }}
            role="tab"
            aria-selected={value === item.id}
            aria-label={item.ariaLabel}
            className={`hm-segmented-item ${value === item.id ? 'active' : ''}`}
            disabled={item.disabled}
            onClick={() => {
              setInteractive(true);
              onChange(item.id);
            }}
          >
            {item.label}
          </button>
        );
        // Tabs without a tip render bare; the rest reuse the shared tooltip,
        // which also carries the message for a disabled tab.
        return item.tip === undefined ? (
          button
        ) : (
          <Tip key={item.id} text={item.tip} side="top">
            {button}
          </Tip>
        );
      })}
    </div>
  );
}
