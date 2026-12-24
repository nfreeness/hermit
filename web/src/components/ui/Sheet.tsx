import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { holdModalOpen } from './Dialog';
import { Tip } from './Tooltip';
import { useOverlayBack } from '../../utils/overlayBack';
import { captureSheetGhost, createGhostSlot, overlayGhostRegistry, type GhostSlot } from './overlayGhost';
import { t } from '@lingui/core/macro';

interface Props {
  title: string;
  /** Accessible name for the action list, e.g. 会话操作. */
  label: string;
  /** Action menus use `menu`; a value picker uses `radiogroup`. */
  listRole?: 'menu' | 'radiogroup';
  onClose: () => void;
  children: ReactNode;
}

/**
 * The phone's bottom action sheet: scrim, pull-down dismissal, a scrollable
 * action list and a cancel row. Session and project menus share this shell;
 * only the rows differ. `Dialog` owns the same modal contract for real dialogs,
 * so a sheet also holds the global shortcut gate while it is on screen.
 */
export function Sheet({ title, label, listRole = 'menu', onClose, children }: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const scrimRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    started: boolean;
  } | null>(null);
  const dragYRef = useRef(0);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const suppressClickRef = useRef(false);
  // A pull-down past the threshold already animated the sheet off screen, so
  // its unmount must not leave a second visual exit behind. Escape, cancel,
  // scrim and back still take the normal closing path.
  const skipGhostRef = useRef(false);
  const closedRef = useRef(false);
  const ghostSlot = useRef<GhostSlot | null>(null);
  // A long-press opens the sheet with the finger still down. The compatibility
  // click that follows touchend lands on the scrim, and must not dismiss the
  // sheet that gesture just opened. Only a press that started on the scrim
  // counts as "tap outside".
  const scrimPressRef = useRef(false);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [scrollable, setScrollable] = useState(false);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const requestClose = useCallback((skipGhost: boolean) => {
    if (closedRef.current) return;
    closedRef.current = true;
    skipGhostRef.current = skipGhost;
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
    onCloseRef.current();
  }, []);

  // Capture the visual exit before React detaches the portal; the drag path
  // sets skipGhostRef so its already-visible slide-out is not repeated.
  useLayoutEffect(() => {
    const slot = createGhostSlot(overlayGhostRegistry, 'sheet');
    ghostSlot.current = slot;
    slot.reset();
    return () => {
      if (!skipGhostRef.current) {
        slot.attach(captureSheetGhost(layerRef.current, scrimRef.current, ref.current));
      }
      ghostSlot.current = null;
    };
  }, []);

  // The system back gesture closes the sheet, like Escape and the scrim.
  useOverlayBack(true, () => requestClose(false));

  useEffect(() => holdModalOpen(), []);

  // Hand focus back to the trigger after a button-opened sheet closes. A
  // long-press starts on <body>, so there is nothing useful to restore then.
  useEffect(() => {
    const opener = document.activeElement;
    return () => {
      if (document.activeElement !== document.body) return;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        requestClose(false);
      }
    };
    document.addEventListener('keydown', onKey, true);
    // A sheet has a full-screen scrim, so it closes on the scrim's click, not
    // on pointerdown: unmounting the scrim mid-gesture would let the same
    // press fall through to the row or button underneath it.
    const clearScrimPress = () => {
      scrimPressRef.current = false;
    };
    document.addEventListener('pointerdown', clearScrimPress, true);
    return () => {
      document.removeEventListener('pointerdown', clearScrimPress, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [requestClose]);

  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, []);

  useEffect(
    () => () => {
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    },
    [],
  );

  // When the action list fits, there is no scroll to preserve and the whole
  // sheet can be pulled down. When it overflows, only the handle/title drag so
  // the list keeps its native scrolling.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setScrollable(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const canStartSheetDrag = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false;
    if (target.closest('.session-sheet-handle, .session-sheet-title')) return true;
    return Boolean(target.closest('.session-sheet-scroll')) && !scrollable;
  };

  const finishSheetDrag = (cancelled: boolean) => {
    const state = dragRef.current;
    dragRef.current = null;
    if (!state?.started) return;
    setDragging(false);
    if (!cancelled && dragYRef.current > 80 && !closedRef.current) {
      // Let the sheet finish its downward motion before unmounting it. The
      // already-animated slide-out replaces the shared exit ghost.
      skipGhostRef.current = true;
      const height = ref.current?.offsetHeight ?? 0;
      dragYRef.current = height;
      setDragY(height);
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = undefined;
        requestClose(true);
      }, 200);
      return;
    }
    dragYRef.current = 0;
    setDragY(0);
  };

  const onSheetPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    if (!canStartSheetDrag(event.target)) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      started: false,
    };
  };

  const onSheetPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (!state.started) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      // Only a mostly-vertical downward gesture pulls the sheet; anything else
      // stays a click, a horizontal gesture, or a list scroll.
      if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) {
        dragRef.current = null;
        return;
      }
      state.started = true;
      setDragging(true);
      suppressClickRef.current = true;
      ref.current?.setPointerCapture(event.pointerId);
    }
    event.preventDefault();
    const next = Math.max(0, dy);
    dragYRef.current = next;
    setDragY(next);
  };

  const onSheetPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || event.pointerId !== state.pointerId) return;
    if (ref.current?.hasPointerCapture(event.pointerId)) {
      ref.current.releasePointerCapture(event.pointerId);
    }
    finishSheetDrag(false);
  };

  const onSheetPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || event.pointerId !== state.pointerId) return;
    if (ref.current?.hasPointerCapture(event.pointerId)) {
      ref.current.releasePointerCapture(event.pointerId);
    }
    finishSheetDrag(true);
  };

  const onSheetClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  const onScrimClick = () => {
    if (!scrimPressRef.current) return;
    scrimPressRef.current = false;
    requestClose(false);
  };

  return createPortal(
    <div ref={layerRef} className="session-sheet-layer">
      <div
        ref={scrimRef}
        className="session-sheet-scrim"
        aria-hidden="true"
        style={dragY ? { opacity: Math.max(0, 1 - dragY / 320) } : undefined}
        onPointerDown={() => {
          scrimPressRef.current = true;
        }}
        onClick={onScrimClick}
      />
      <div
        ref={ref}
        className={`session-sheet${dragging ? ' is-dragging' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        style={{
          transform: dragY ? `translateY(${dragY}px)` : undefined,
          transition: dragging ? 'none' : undefined,
        }}
        onPointerDown={onSheetPointerDown}
        onPointerMove={onSheetPointerMove}
        onPointerUp={onSheetPointerUp}
        onPointerCancel={onSheetPointerCancel}
        onClickCapture={onSheetClickCapture}
      >
        <div className="session-sheet-handle" aria-hidden="true" />
        <Tip text={title} side="top" wide>
          <div className="session-sheet-title">{title}</div>
        </Tip>
        <div
          ref={scrollRef}
          className={`session-sheet-scroll${scrollable ? '' : ' is-static'}`}
          role={listRole}
          aria-label={label}
        >
          {children}
        </div>
        <button type="button" className="session-sheet-cancel" onClick={() => requestClose(false)}>
          {t`取消`}
        </button>
      </div>
    </div>,
    document.body,
  );
}
