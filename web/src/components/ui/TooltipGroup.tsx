import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { claimTooltip, releaseTooltip, suppressTooltips, tooltipsSuppressed } from './tooltipRegistry';

type Side = 'top' | 'bottom' | 'left' | 'right';

interface Entry {
  text: ReactNode;
  side: Side;
}

interface GroupApi {
  bubbleId: string;
  register: (id: string, entry: Entry, trigger: HTMLElement | null) => void;
  unregister: (id: string) => void;
  show: (id: string, point?: { x: number; y: number }) => void;
  hide: () => void;
  scheduleHide: () => void;
}

const TipGroupContext = createContext<GroupApi | null>(null);

// Same offsets as `Tip` so a grouped tip sits where a lone one would.
const GAP = 4;
const MARGIN = 8;
/**
 * The union of the triggers already covers the gap between them, so leaving
 * it means the pointer is on its way somewhere else: drop the bubble at once.
 */
const HIDE_GRACE = 0;

let groupCounter = 0;

/**
 * A row of neighbouring buttons sharing one tooltip bubble. The bubble keeps
 * its DOM node and travels between triggers — retargeting tweens its x and
 * width, so moving along the row reads as one bubble sliding, not a series of
 * pops. It opens on the first hover frame: no delay, because the tip is the
 * button's label, not a discovery aid. Standalone buttons keep using `Tip`.
 */
export function TipGroup({ children }: { children: ReactNode }) {
  const entriesRef = useRef(new Map<string, Entry>());
  const triggersRef = useRef(new Map<string, HTMLElement>());
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const contentRef = useRef<HTMLSpanElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  // Stable identity in the shared tooltip slot; another tooltip may hide
  // this bubble while it is up.
  const tokenRef = useRef<object>({});
  const [bubbleId] = useState(() => `hermit-tip-${++groupCounter}`);
  const [active, setActive] = useState<{ id: string; side: Side } | null>(null);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const hideBubble = useCallback(() => {
    releaseTooltip(tokenRef.current);
    const bubble = bubbleRef.current;
    if (!bubble) return;
    bubble.dataset.show = 'false';
    bubble.setAttribute('aria-hidden', 'true');
  }, []);

  const hide = useCallback(() => {
    clearHideTimer();
    hideBubble();
  }, [clearHideTimer, hideBubble]);

  const scheduleHide = useCallback(() => {
    if (bubbleRef.current?.dataset.show !== 'true') return;
    // Do not restart the timer on every move. Pointermove fires continuously
    // while the pointer travels, so resetting here would keep the bubble up
    // until the pointer stops — moving to another row's buttons would leave
    // the old tip hanging. The first move outside the group starts the clock.
    if (hideTimerRef.current !== null) return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      hideBubble();
    }, HIDE_GRACE);
  }, [hideBubble]);

  const register = useCallback((id: string, entry: Entry, trigger: HTMLElement | null) => {
    entriesRef.current.set(id, entry);
    if (trigger) triggersRef.current.set(id, trigger);
  }, []);

  const unregister = useCallback((id: string) => {
    entriesRef.current.delete(id);
    triggersRef.current.delete(id);
  }, []);

  const open = useCallback(
    (id: string) => {
      const entry = entriesRef.current.get(id);
      if (!entry) return;
      clearHideTimer();
      claimTooltip(tokenRef.current, hide);
      setActive({ id, side: entry.side });
    },
    [clearHideTimer, hide],
  );

  // Hover opens on the first frame. A bubble that is already up simply travels
  // to the new trigger, so moving along the row still reads as one bubble.
  const show = useCallback(
    (id: string, point?: { x: number; y: number }) => {
      if (!entriesRef.current.has(id)) return;
      // Same rule as `Tip`: a click dismisses the bubble, and the element it
      // replaced must not reopen it under the parked pointer.
      if (tooltipsSuppressed(point)) return;
      open(id);
    },
    [open],
  );

  useEffect(
    () => () => {
      clearHideTimer();
      releaseTooltip(tokenRef.current);
    },
    [clearHideTimer],
  );

  // Render first, measure second: hidden bubbles jump into place with their
  // transitions off (only the appear animation plays); a bubble that is
  // already showing only moves its x / width, which is the travel.
  useLayoutEffect(() => {
    if (!active) return;
    const bubble = bubbleRef.current;
    const content = contentRef.current;
    const trigger = triggersRef.current.get(active.id);
    if (!bubble || !content || !trigger) return;

    const showing = bubble.dataset.show === 'true';
    if (!showing) bubble.style.transition = 'none';

    const style = getComputedStyle(bubble);
    const width = Math.ceil(content.scrollWidth + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight));
    bubble.style.width = `${width}px`;
    const height = bubble.offsetHeight;

    const rect = trigger.getBoundingClientRect();
    let x = rect.left + rect.width / 2 - width / 2;
    let y = rect.top - GAP - height;
    if (active.side === 'bottom') {
      y = rect.bottom + GAP;
    } else if (active.side === 'left') {
      x = rect.left - GAP - width;
      y = rect.top + rect.height / 2 - height / 2;
    } else if (active.side === 'right') {
      x = rect.right + GAP;
      y = rect.top + rect.height / 2 - height / 2;
    }

    // Flip vertically when there is no room, then keep the bubble on screen.
    if (y < MARGIN) y = rect.bottom + GAP;
    if (y + height > window.innerHeight - MARGIN) y = Math.max(MARGIN, rect.top - GAP - height);
    x = Math.min(window.innerWidth - MARGIN - width, Math.max(MARGIN, x));

    // The appear offset lives in CSS, one direction per side.
    bubble.dataset.side = active.side;
    bubble.style.setProperty('--tip-x', `${x}px`);
    bubble.style.setProperty('--tip-y', `${y}px`);

    if (!showing) {
      void bubble.offsetWidth;
      bubble.style.transition = '';
    }
    bubble.dataset.show = 'true';
    bubble.setAttribute('aria-hidden', 'false');
  }, [active]);

  // The triggers are ordinary buttons in flex rows, so the "inside the group"
  // area is the union of their boxes — that keeps the bubble alive while the
  // pointer crosses the gap between two of them.
  useEffect(() => {
    if (!active) return;
    const onMove = (event: PointerEvent) => {
      const rects = [...triggersRef.current.values()]
        .filter((element) => element.isConnected)
        .map((element) => element.getBoundingClientRect());
      if (rects.length === 0) return;
      const left = Math.min(...rects.map((r) => r.left)) - MARGIN;
      const right = Math.max(...rects.map((r) => r.right)) + MARGIN;
      const top = Math.min(...rects.map((r) => r.top)) - MARGIN;
      const bottom = Math.max(...rects.map((r) => r.bottom)) + MARGIN;
      const inside = event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom;
      if (inside) clearHideTimer();
      else scheduleHide();
    };
    const onDown = (event?: Event) => {
      const point =
        event && 'clientX' in event
          ? { x: (event as PointerEvent).clientX, y: (event as PointerEvent).clientY }
          : undefined;
      suppressTooltips(point);
      hide();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };
    const onScroll = () => hide();
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('blur', onDown);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onDown);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [active, clearHideTimer, scheduleHide, hide]);

  const api = useMemo<GroupApi>(
    () => ({ bubbleId, register, unregister, show, hide, scheduleHide }),
    [bubbleId, register, unregister, show, hide, scheduleHide],
  );

  return (
    <TipGroupContext.Provider value={api}>
      {children}
      {createPortal(
        <span
          ref={bubbleRef}
          id={bubbleId}
          role="tooltip"
          aria-hidden="true"
          data-show="false"
          className="ui-tip-group"
        >
          <span ref={contentRef} className="ui-tip-group-text">
            {active ? entriesRef.current.get(active.id)?.text : null}
          </span>
        </span>,
        document.body,
      )}
    </TipGroupContext.Provider>
  );
}

/**
 * One trigger in a `TipGroup`. The span wrapper carries the pointer and focus
 * events, so a disabled button still explains itself, and the button keeps
 * its own `aria-describedby`.
 */
export function TipItem({
  text,
  side = 'top',
  className,
  children,
}: {
  text: ReactNode;
  side?: Side;
  className?: string;
  children: ReactElement;
}) {
  const group = useContext(TipGroupContext);
  const id = useId();
  const nodeRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!group) return;
    group.register(id, { text, side }, nodeRef.current);
    return () => group.unregister(id);
  }, [group, id, text, side]);

  if (!group) return children;
  if (!isValidElement(children)) return children;
  const childProps = children.props as Record<string, unknown>;

  return (
    <span
      ref={nodeRef}
      className={`ui-tip-item ${className ?? ''}`}
      onPointerEnter={(event) => {
        (childProps.onPointerEnter as ((event: React.PointerEvent) => void) | undefined)?.(event);
        if (event.pointerType === 'mouse') {
          group.show(id, { x: event.clientX, y: event.clientY });
        }
      }}
      onPointerLeave={(event) => {
        (childProps.onPointerLeave as ((event: React.PointerEvent) => void) | undefined)?.(event);
      }}
      onFocus={(event) => {
        // Keyboard focus opens right away. A click focuses the button too,
        // but `:focus-visible` filters that out so clicking stays quiet.
        const target = event.target;
        if (target instanceof Element && target.matches(':focus-visible')) {
          // Focus has no pointer position; use the trigger's centre so a Tab
          // to another control is not muted by a click that landed elsewhere.
          const rect = target.getBoundingClientRect();
          group.show(id, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
        }
      }}
      onBlur={() => group.hide()}
    >
      {cloneElement(children as ReactElement<Record<string, unknown>>, {
        'aria-describedby': (childProps['aria-describedby'] as string | undefined) ?? group.bubbleId,
      })}
    </span>
  );
}
