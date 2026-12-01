import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { claimTooltip, releaseTooltip, suppressTooltips, tooltipsSuppressed } from './tooltipRegistry';

type Side = 'top' | 'bottom' | 'left' | 'right';

interface Props {
  text: ReactNode;
  children: ReactElement;
  side?: Side;
  disabled?: boolean;
  /** Long paths wrap instead of stretching the whole viewport. */
  wide?: boolean;
  /**
   * A filesystem path: the bubble fits the widest separator-delimited segment
   * instead of the max width, so a wrapped path does not leave the first line
   * half empty.
   */
  path?: boolean;
  /** Multi-line content (title / value / meta) gets roomier padding. */
  rich?: boolean;
  /** Tap to open, for info icons that have no hover equivalent on touch. */
  touch?: boolean;
}

interface Position {
  top: number;
  left: number;
  side: Side;
}

// Keep the tip just off the anchor: 8px read as detached from small icon
// buttons, 4px still guarantees it never touches the button surface.
const GAP = 4;
const MARGIN = 8;

/**
 * A disabled control fires no pointer events, so its tip hangs off a
 * `display: contents` wrapper. That wrapper has no box of its own; measure the
 * child it wraps instead.
 */
function anchorRect(node: HTMLElement): DOMRect {
  const rect = node.getBoundingClientRect();
  if (rect.width || rect.height) return rect;
  return node.firstElementChild?.getBoundingClientRect() ?? rect;
}

function place(anchor: DOMRect, side: Side, node: HTMLElement): Position {
  const box = node.getBoundingClientRect();
  const width = box.width;
  const height = box.height;
  const centerX = anchor.left + anchor.width / 2;
  const centerY = anchor.top + anchor.height / 2;
  let left = centerX - width / 2;
  let top = anchor.top - height - GAP;
  let resolved = side;

  if (side === 'bottom') top = anchor.bottom + GAP;
  if (side === 'left') {
    left = anchor.left - width - GAP;
    top = centerY - height / 2;
  }
  if (side === 'right') {
    left = anchor.right + GAP;
    top = centerY - height / 2;
  }

  // Flip vertically when there is no room, then clamp horizontally.
  if ((side === 'top' || side === 'bottom') && top < MARGIN && side === 'top') {
    top = anchor.bottom + GAP;
    resolved = 'bottom';
  } else if ((side === 'top' || side === 'bottom') && top + height > window.innerHeight - MARGIN && side === 'bottom') {
    top = anchor.top - height - GAP;
    resolved = 'top';
  }
  left = Math.min(window.innerWidth - width - MARGIN, Math.max(MARGIN, left));
  top = Math.min(window.innerHeight - height - MARGIN, Math.max(MARGIN, top));
  return { top, left, side: resolved };
}

/**
 * Lightweight tooltip primitive. A single portal node is mounted on demand;
 * it never captures pointer events so it cannot block menus underneath.
 */
export function Tip({ text, children, side = 'top', disabled, wide, path, rich, touch }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<Position | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  // Stable identity in the shared tooltip slot; `hide` may be called by
  // another tooltip that opens while this one is up.
  const tokenRef = useRef<object>({});

  const hide = useCallback(() => {
    releaseTooltip(tokenRef.current);
    setOpen(false);
    setPosition(null);
  }, []);

  useEffect(() => () => releaseTooltip(tokenRef.current), []);

  useEffect(() => {
    if (!open) return;
    const node = tipRef.current;
    const anchor = anchorRef.current;
    if (!node || !anchor) return;
    setPosition(place(anchorRect(anchor), side, node));
  }, [open, side, text]);

  useEffect(() => {
    if (!open) return;
    const onScroll = () => hide();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    document.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, hide]);

  // A tap-opened tip has no pointerleave to close it; a tap anywhere outside
  // the anchor or the tip itself dismisses it.
  useEffect(() => {
    if (!open || !touch) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (anchorRef.current?.contains(target) || tipRef.current?.contains(target)) return;
      hide();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open, touch, hide]);

  if (!isValidElement(children)) return children;
  const childProps = children.props as Record<string, unknown>;
  const show = (point: { x: number; y: number }) => {
    if (disabled || !text) return;
    // A click hides the tip; the element the click replaced must not re-open
    // it while the pointer is still parked on the same spot.
    if (tooltipsSuppressed(point)) return;
    // Open on the first hover frame: a tip that waits can feel like the
    // control ignored the pointer, and every trigger in the app is a control
    // whose label is worth reading at once.
    claimTooltip(tokenRef.current, hide);
    setOpen(true);
  };

  const handlers = {
    onPointerEnter: (event: React.PointerEvent) => {
      (childProps.onPointerEnter as ((event: React.PointerEvent) => void) | undefined)?.(event);
      if (event.pointerType === 'mouse') show({ x: event.clientX, y: event.clientY });
    },
    onPointerLeave: (event: React.PointerEvent) => {
      (childProps.onPointerLeave as ((event: React.PointerEvent) => void) | undefined)?.(event);
      // Lifting a finger also emits pointerleave; a tap-opened tip must stay.
      if (event.pointerType === 'mouse' || !touch) hide();
    },
    onPointerDown: (event: React.PointerEvent) => {
      (childProps.onPointerDown as ((event: React.PointerEvent) => void) | undefined)?.(event);
      if (touch && event.pointerType !== 'mouse') {
        // Tap is the touch equivalent of hover for an info icon.
        show({ x: event.clientX, y: event.clientY });
        return;
      }
      suppressTooltips({ x: event.clientX, y: event.clientY });
      hide();
    },
    onBlur: (event: React.FocusEvent) => {
      (childProps.onBlur as ((event: React.FocusEvent) => void) | undefined)?.(event);
      hide();
    },
  };

  // A disabled control fires no pointer events, so the wrapper carries the
  // hover instead. `display: contents` keeps the control as the real layout
  // box, and `anchorRect` measures through the wrapper.
  const anchor =
    childProps.disabled === true ? (
      <span
        ref={(node) => {
          anchorRef.current = node;
        }}
        className="ui-tip-anchor"
        {...handlers}
      >
        {cloneElement(children as ReactElement<Record<string, unknown>>, {
          'aria-describedby': open ? id : undefined,
        })}
      </span>
    ) : (
      cloneElement(children as ReactElement<Record<string, unknown>>, {
        ref: (node: HTMLElement | null) => {
          anchorRef.current = node;
          // React 19 exposes ref as a regular prop; reading element.ref warns.
          const original = childProps.ref;
          if (typeof original === 'function') (original as (node: unknown) => void)(node);
          else if (original && typeof original === 'object') {
            (original as { current: unknown }).current = node;
          }
        },
        'aria-describedby': open ? id : undefined,
        ...handlers,
      })
    );

  return (
    <>
      {anchor}
      {open &&
        text &&
        createPortal(
          <div
            id={id}
            ref={tipRef}
            role="tooltip"
            className={`ui-tip ${position?.side ?? side} ${wide ? 'wide' : ''}${path ? ' path' : ''} ${rich ? 'rich' : ''}`}
            style={{
              top: position?.top ?? -9999,
              left: position?.left ?? -9999,
              visibility: position ? 'visible' : 'hidden',
            }}
          >
            {text}
          </div>,
          document.body,
        )}
    </>
  );
}
