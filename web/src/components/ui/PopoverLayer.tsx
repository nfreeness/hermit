import {
  autoUpdate,
  flip,
  limitShift,
  offset,
  shift,
  size,
  useFloating,
  type VirtualElement,
} from '@floating-ui/react-dom';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { isPhoneLayout } from '../../utils/media';
import { registerFloatingLayer } from './floatingLayers';
import { SubmenuGroup } from './SubmenuGroup';
import { capturePopoverGhost, createGhostSlot, overlayGhostRegistry, type GhostSlot } from './overlayGhost';

type PopoverPlacement =
  | 'top'
  | 'top-start'
  | 'top-end'
  | 'bottom'
  | 'bottom-start'
  | 'bottom-end'
  | 'left'
  | 'left-start'
  | 'left-end'
  | 'right'
  | 'right-start'
  | 'right-end';

interface Props extends Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'> {
  /** Trigger element, or a point for cursor-anchored context menus. */
  anchor: HTMLElement | VirtualElement | null;
  /** Preferred side; the collision pass flips it when that side has no room. */
  placement?: PopoverPlacement;
  gap?: number;
  /** Cross-axis offset, for panels that overlap their anchor slightly. */
  alignOffset?: number;
  /** Viewport margin, shared by flip, shift and the available-space measurement. */
  padding?: number;
  /** Design floor, independent of the anchor width. */
  minWidth?: number;
  /** Keep the panel at least as wide as its anchor (selects). */
  minWidthFromAnchor?: boolean;
  /** Match the anchor width exactly (composer-wide lists). */
  matchAnchorWidth?: boolean;
  /** Design caps; the space available against the viewport still wins. */
  maxWidth?: number;
  maxHeight?: number;
  /**
   * Phones keep their existing IME-aware bottom anchoring in the stylesheet
   * (default). `floating` opts into measured placement there too.
   */
  phonePlacement?: 'css' | 'floating';
  /** Skip the fade-out clone on close (submenus swap instantly). */
  exitGhost?: boolean;
  className: string;
  style?: CSSProperties;
  panelRef?: MutableRefObject<HTMLDivElement | null>;
  onPlaced?: (placement: PopoverPlacement) => void;
  children: ReactNode;
}

/** A zero-size anchor at a viewport point, for context menus. */
export function pointAnchor(x: number, y: number): VirtualElement {
  return {
    getBoundingClientRect() {
      return { x, y, width: 0, height: 0, top: y, left: x, right: x, bottom: y };
    },
  };
}

/**
 * The one floating-panel primitive: body portal, fixed coordinates, and a
 * collision pass that flips, shifts and caps the panel to the app viewport.
 *
 * `size` publishes the space it measured as `--pop-available-width/height`;
 * the shared menu styles cap every surface with those values, so a design cap
 * (272px, 430px, …) never pushes a panel past the visible edge. The app shell
 * is the boundary rather than the window: its height already excludes the
 * on-screen keyboard on both phone shells.
 */
export function PopoverLayer({
  anchor,
  placement = 'bottom-start',
  gap = 7,
  alignOffset = 0,
  padding = 8,
  minWidth,
  minWidthFromAnchor = false,
  matchAnchorWidth = false,
  maxWidth,
  maxHeight,
  phonePlacement = 'css',
  exitGhost = true,
  className,
  style,
  panelRef,
  onPlaced,
  children,
  ...rest
}: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const ghostSlot = useRef<GhostSlot | null>(null);
  const cssOnPhone = phonePlacement === 'css' && isPhoneLayout();

  // A popover unmounts the moment its owner closes; leave a frozen clone so
  // the exit does not depend on the anchor staying where it was.
  useLayoutEffect(() => {
    if (!exitGhost) return;
    const slot = createGhostSlot(overlayGhostRegistry, 'popover');
    ghostSlot.current = slot;
    slot.reset();
    return () => {
      slot.attach(capturePopoverGhost(rootRef.current));
      ghostSlot.current = null;
    };
  }, [exitGhost]);
  const boundary = useMemo(
    () =>
      typeof document === 'undefined'
        ? 'clippingAncestors'
        : (document.querySelector<HTMLElement>('.app-shell') ?? 'clippingAncestors'),
    [],
  );
  const middleware = useMemo(
    () => [
      offset({ mainAxis: gap, alignmentAxis: alignOffset }),
      flip({ padding, boundary }),
      // `crossAxis` matters for side-anchored panels: shift's default main axis
      // is the alignment axis, so a right/left submenu would otherwise keep its
      // horizontal overflow (flip alone can put it off-screen).
      shift({ padding, boundary, crossAxis: true, limiter: limitShift() }),
      size({
        padding,
        boundary,
        apply({ availableWidth, availableHeight, rects, elements }) {
          // Phones anchor these panels in the stylesheet (full-width, above the
          // IME). Writing a measured width here would override `left/right` and
          // leave the panel short of the edge it was pinned to.
          if (cssOnPhone) return;
          const floating = elements.floating;
          floating.style.setProperty('--pop-available-width', `${Math.max(0, Math.floor(availableWidth))}px`);
          floating.style.setProperty('--pop-available-height', `${Math.max(0, Math.floor(availableHeight))}px`);
          if (matchAnchorWidth) {
            const width = Math.min(rects.reference.width, availableWidth);
            floating.style.width = `${width}px`;
            // The shared surface caps itself at a 360px design width; a list
            // spanning its composer must be allowed the anchor's width instead.
            floating.style.setProperty('--pop-max-width', `${width}px`);
          } else if (minWidthFromAnchor || minWidth !== undefined) {
            const floor = Math.max(minWidth ?? 0, minWidthFromAnchor ? rects.reference.width : 0);
            floating.style.minWidth = `${Math.min(floor, availableWidth)}px`;
          }
        },
      }),
    ],
    [alignOffset, boundary, cssOnPhone, gap, matchAnchorWidth, minWidth, minWidthFromAnchor, padding],
  );

  const {
    refs,
    floatingStyles,
    isPositioned,
    placement: resolvedPlacement,
  } = useFloating({
    strategy: 'fixed',
    transform: false,
    placement,
    open: !cssOnPhone,
    elements: { reference: anchor },
    whileElementsMounted: (reference, floating, update) =>
      autoUpdate(reference, floating, update, { animationFrame: false }),
    middleware,
  });

  // The callback identity changes on every render; keep it in a ref so the
  // placement report only fires when the resolved side actually changes.
  const placed = useRef(onPlaced);
  placed.current = onPlaced;
  useEffect(() => {
    if (!isPositioned || cssOnPhone) return;
    placed.current?.(resolvedPlacement);
  }, [cssOnPhone, isPositioned, resolvedPlacement]);

  useEffect(() => {
    const node = refs.floating.current;
    if (!node) return;
    return registerFloatingLayer(node);
  }, [refs]);

  // A window that crosses the phone breakpoint may carry a measured width from
  // the desktop pass; the stylesheet owns the phone geometry, so drop it.
  useEffect(() => {
    if (!cssOnPhone) return;
    const node = refs.floating.current;
    if (!node) return;
    node.style.width = '';
    node.style.minWidth = '';
  }, [cssOnPhone, refs]);

  const setPanel = (node: HTMLDivElement | null) => {
    refs.setFloating(node);
    rootRef.current = node;
    if (panelRef) panelRef.current = node;
  };

  const caps = {
    '--pop-max-width': maxWidth === undefined ? undefined : `${maxWidth}px`,
    '--pop-max-height': maxHeight === undefined ? undefined : `${maxHeight}px`,
  } as CSSProperties;
  const layerStyle: CSSProperties = cssOnPhone
    ? { ...caps, ...style }
    : {
        ...floatingStyles,
        ...caps,
        ...(isPositioned ? null : { visibility: 'hidden', pointerEvents: 'none' }),
        ...style,
      };

  return createPortal(
    <div {...rest} ref={setPanel} className={className} style={layerStyle}>
      <SubmenuGroup>{children}</SubmenuGroup>
    </div>,
    document.body,
  );
}
