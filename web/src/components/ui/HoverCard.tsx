import { autoUpdate, flip, offset, shift, useFloating } from '@floating-ui/react-dom';
import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

interface Props {
  /** Card body, rendered in a body portal only while open. */
  content: ReactNode;
  /** The element that reveals the card on hover or keyboard focus. */
  children: ReactElement;
  /** Hover delay before opening; keyboard focus opens immediately. */
  delayMs?: number;
  className?: string;
}

const OPEN_DELAY_MS = 500;

function callHandler(props: Record<string, unknown>, name: string, event: unknown): void {
  const handler = props[name];
  if (typeof handler === 'function') (handler as (event: unknown) => void)(event);
}

/**
 * A large hover card anchored beside its trigger, separate from `Tip`: it is
 * a multi-line surface that opens after a short hover delay, never captures
 * the pointer, and repositions with the trigger as the list scrolls.
 */
export function HoverCard({ content, children, delayMs = OPEN_DELAY_MS, className }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  const middleware = useMemo(
    () => [
      offset({ mainAxis: 10, alignmentAxis: -6 }),
      flip({ fallbackPlacements: ['left-start'], padding: 8 }),
      shift({ padding: 8, mainAxis: false, crossAxis: true }),
    ],
    [],
  );

  const { refs, floatingStyles, isPositioned } = useFloating({
    open,
    strategy: 'fixed',
    transform: false,
    placement: 'right-start',
    middleware,
    whileElementsMounted: autoUpdate,
  });

  if (!isValidElement(children)) return <>{children}</>;

  const childProps = children.props as Record<string, unknown>;
  const existingDescribedBy = childProps['aria-describedby'];
  const describedBy = open
    ? typeof existingDescribedBy === 'string' && existingDescribedBy
      ? `${existingDescribedBy} ${id}`
      : id
    : existingDescribedBy;

  const trigger = cloneElement(children as ReactElement<Record<string, unknown>>, {
    ref: (node: HTMLElement | null) => {
      refs.setReference(node);
      const original = childProps.ref;
      if (typeof original === 'function') (original as (node: HTMLElement | null) => void)(node);
      else if (original && typeof original === 'object') {
        (original as { current: HTMLElement | null }).current = node;
      }
    },
    'aria-describedby': describedBy,
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
      callHandler(childProps, 'onPointerEnter', event);
      if (event.pointerType === 'touch') return;
      clearTimer();
      if (delayMs <= 0) {
        setOpen(true);
        return;
      }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setOpen(true);
      }, delayMs);
    },
    onPointerLeave: (event: React.PointerEvent<HTMLElement>) => {
      callHandler(childProps, 'onPointerLeave', event);
      close();
    },
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      callHandler(childProps, 'onFocus', event);
      // Only the keyboard focus ring opens the card; a click that leaves the
      // row focused must not leave a card hanging over the conversation.
      if (event.currentTarget.matches(':focus-visible')) {
        clearTimer();
        setOpen(true);
      }
    },
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      callHandler(childProps, 'onBlur', event);
      close();
    },
  });

  return (
    <>
      {trigger}
      {open &&
        content &&
        createPortal(
          <div
            id={id}
            ref={refs.setFloating}
            role="tooltip"
            className={className ? `ui-hover-card ${className}` : 'ui-hover-card'}
            style={{ ...floatingStyles, visibility: isPositioned ? 'visible' : 'hidden' }}
          >
            {content}
          </div>,
          document.body,
        )}
    </>
  );
}
