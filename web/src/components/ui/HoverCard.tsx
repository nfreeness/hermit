import { autoUpdate, flip, offset, shift, useFloating } from '@floating-ui/react-dom';
import {
  cloneElement,
  isValidElement,
  useCallback,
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
import { useHoverCardGroup } from './HoverCardGroup';
import {
  createHoverCardController,
  HOVER_CARD_OPEN_DELAY_MS,
  type HoverCardController,
  type HoverCardGroupApi,
  type HoverCardPhase,
} from './hoverCardMachine';

interface Props {
  /** Card body, rendered in a body portal only while open or fading out. */
  content: ReactNode;
  /** The element that reveals the card on hover or keyboard focus. */
  children: ReactElement;
  /** Hover dwell before the first card; keyboard focus opens immediately. */
  delayMs?: number;
  /** Gap between the trigger edge and the card. */
  gap?: number;
  className?: string;
  /** Suppress opening and dismiss immediately while a menu, drag or rename owns the row. */
  disabled?: boolean;
  /** Share first-display dwell with the surrounding `HoverCardGroupProvider` list. */
  grouped?: boolean;
  /**
   * Selector inside the wrapped element for the primary focusable control that
   * receives `aria-describedby`. Omit to put it on the wrapped element itself.
   */
  describedByTarget?: string;
}

function callHandler(props: Record<string, unknown>, name: string, event: unknown): void {
  const handler = props[name];
  if (typeof handler === 'function') (handler as (event: unknown) => void)(event);
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function isHoverCapableMouse(event: React.PointerEvent<HTMLElement>): boolean {
  if (event.pointerType === 'touch') return false;
  if (
    event.pointerType === 'mouse' &&
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    !window.matchMedia('(any-hover: hover)').matches
  ) {
    return false;
  }
  return true;
}

function isElement(value: unknown): value is Element {
  return typeof Element !== 'undefined' && value instanceof Element;
}

function isNode(value: unknown): value is Node {
  return typeof Node !== 'undefined' && value instanceof Node;
}

/**
 * A large hover card anchored beside its trigger, separate from `Tip`: it is
 * a multi-line surface that opens after its configured dwell (callers pass 0
 * for an immediate card), can be entered to read or scroll, repositions with
 * the trigger and stays inside the viewport. It wraps its child without adding
 * a DOM node.
 */
export function HoverCard({
  content,
  children,
  delayMs = HOVER_CARD_OPEN_DELAY_MS,
  gap = 8,
  className,
  disabled = false,
  grouped = false,
  describedByTarget,
}: Props) {
  const id = useId();
  const [phase, setPhase] = useState<HoverCardPhase>('closed');
  const [instant, setInstant] = useState(false);
  const contextGroup = useHoverCardGroup();
  const activeGroup = grouped ? contextGroup : null;

  const delayRef = useRef(delayMs);
  delayRef.current = delayMs;
  const groupRef = useRef<HoverCardGroupApi | null>(activeGroup);
  groupRef.current = activeGroup;

  const controllerRef = useRef<HoverCardController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createHoverCardController({
      delayMs: () => delayRef.current,
      reducedMotion: prefersReducedMotion,
      group: () => groupRef.current,
      onPhase: (nextPhase, instantOpen) => {
        setPhase(nextPhase);
        setInstant(nextPhase === 'open' && instantOpen);
      },
    });
  }
  const controller = controllerRef.current;

  const rootRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [groupOwner] = useState(() => Symbol('hover-card'));

  const clearTimers = useCallback(() => controller.destroy(), [controller]);

  useEffect(() => clearTimers, [clearTimers]);

  useEffect(() => {
    controller.setDisabled(disabled);
  }, [controller, disabled]);

  useEffect(() => {
    if (phase === 'closed') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') controller.escape();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [phase, controller]);

  const middleware = useMemo(
    () => [
      offset({ mainAxis: gap, alignmentAxis: 0 }),
      // Keep the card on the row's side: only flip horizontally when that side
      // lacks room. Vertical overflow is handled by shift so the card slides
      // up/down beside the list instead of jumping over the anchor.
      flip({ fallbackPlacements: ['left-start'], crossAxis: false, padding: 8 }),
      shift({ padding: 8, mainAxis: true, crossAxis: true }),
    ],
    [gap],
  );

  const open = phase !== 'closed';
  const { refs, floatingStyles, isPositioned } = useFloating({
    open,
    strategy: 'fixed',
    transform: false,
    placement: 'right-start',
    middleware,
    whileElementsMounted: autoUpdate,
  });

  const setCardRef = useCallback(
    (node: HTMLDivElement | null) => {
      cardRef.current = node;
      refs.setFloating(node);
    },
    [refs],
  );

  const dismissImmediately = useCallback(() => controller.dismiss(), [controller]);
  const groupVisible = activeGroup !== null && phase !== 'closed' && isPositioned;

  useLayoutEffect(() => {
    if (!groupVisible || !activeGroup) return;
    const element = cardRef.current;
    if (!element) return;
    activeGroup.shown(groupOwner, dismissImmediately, element);
    return () => {
      activeGroup.release(groupOwner);
    };
  }, [groupVisible, activeGroup, groupOwner, dismissImmediately]);

  // The attribute belongs on the focusable control inside the wrapped row, so
  // a screen reader announces the card when the row button is focused.
  const describedByOpen = Boolean(describedByTarget) && phase === 'open';
  useEffect(() => {
    if (!describedByOpen || !describedByTarget) return;
    const root = rootRef.current;
    if (!root) return;
    const target = root.querySelector<HTMLElement>(describedByTarget);
    if (!target) return;
    const previous = target.getAttribute('aria-describedby');
    target.setAttribute('aria-describedby', previous ? `${previous} ${id}` : id);
    return () => {
      if (previous === null) target.removeAttribute('aria-describedby');
      else target.setAttribute('aria-describedby', previous);
    };
  }, [describedByOpen, describedByTarget, id]);

  if (!isValidElement(children)) return <>{children}</>;

  const childProps = children.props as Record<string, unknown>;
  const existingDescribedBy = childProps['aria-describedby'];
  const describedBy = describedByTarget
    ? existingDescribedBy
    : phase === 'open'
      ? typeof existingDescribedBy === 'string' && existingDescribedBy
        ? `${existingDescribedBy} ${id}`
        : id
      : existingDescribedBy;

  const trigger = cloneElement(children as ReactElement<Record<string, unknown>>, {
    ref: (node: HTMLElement | null) => {
      rootRef.current = node;
      refs.setReference(node);
      const original = childProps.ref;
      if (typeof original === 'function') (original as (node: HTMLElement | null) => void)(node);
      else if (original && typeof original === 'object') {
        (original as { current: HTMLElement | null }).current = node;
      }
    },
    ...(describedByTarget ? {} : { 'aria-describedby': describedBy }),
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
      callHandler(childProps, 'onPointerEnter', event);
      if (!isHoverCapableMouse(event)) return;
      controller.pointerEnter();
    },
    onPointerLeave: (event: React.PointerEvent<HTMLElement>) => {
      callHandler(childProps, 'onPointerLeave', event);
      controller.pointerLeave();
    },
    onPointerDownCapture: (event: React.PointerEvent<HTMLElement>) => {
      callHandler(childProps, 'onPointerDownCapture', event);
      controller.dismiss();
    },
    onClickCapture: (event: React.MouseEvent<HTMLElement>) => {
      callHandler(childProps, 'onClickCapture', event);
      controller.dismiss();
    },
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      callHandler(childProps, 'onFocus', event);
      if (disabled) return;
      const target = event.target;
      if (isElement(target) && target.matches(':focus-visible')) controller.focusVisible();
    },
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      callHandler(childProps, 'onBlur', event);
      const related = event.relatedTarget;
      if (isNode(related) && event.currentTarget.contains(related)) return;
      controller.focusLeave();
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
            ref={setCardRef}
            role="tooltip"
            data-closing={phase === 'closing' || undefined}
            data-instant={instant || undefined}
            className={className ? `ui-hover-card ${className}` : 'ui-hover-card'}
            style={{ ...floatingStyles, visibility: isPositioned ? 'visible' : 'hidden' }}
            onPointerEnter={(event) => {
              if (event.pointerType === 'touch') return;
              controller.cardEnter();
            }}
            onPointerLeave={() => controller.cardLeave()}
            onContextMenu={(event) => event.stopPropagation()}
          >
            {content}
          </div>,
          document.body,
        )}
    </>
  );
}
