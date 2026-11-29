import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  RESIZE_REOPEN_HYSTERESIS,
  startResizeDrag,
  stepResizeDrag,
  type ResizeDragBounds,
  type ResizeDragState,
} from './resizeDragCore';

/** Same travel that separates a click from a drag elsewhere in the app. */
const OVERLAY_DRAG_THRESHOLD = 8;
/** A second press within this window and distance still counts as a double click. */
const DOUBLE_CLICK_MS = 500;
const DOUBLE_CLICK_DISTANCE = 8;

interface Options {
  value: number;
  min: number;
  max: number;
  axis: 'x' | 'y';
  invert?: boolean;
  onChange: (value: number) => void;
  onReset?: () => void;
  /** Distance past `max` the pointer must travel before the panel maximizes. */
  overflow?: number;
  /** Fired once when a drag crosses past `max`. */
  onOverflow?: () => void;
  /** Fired when that same drag reverses back past the maximize boundary. */
  onOverflowReturn?: () => void;
  /** Distance past `min` the pointer must travel before the panel collapses. */
  underflow?: number;
  /** Fired once when a drag crosses past `min`. */
  onUnderflow?: () => void;
  /** Fired when that same drag reverses back past the collapse boundary. */
  onUnderflowReturn?: () => void;
}

export function useResizablePanel({
  value,
  min,
  max,
  axis,
  invert = false,
  onChange,
  onReset,
  overflow,
  onOverflow,
  onOverflowReturn,
  underflow,
  onUnderflow,
  onUnderflowReturn,
}: Options) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<ResizeDragState>(startResizeDrag(0, value));
  const pointerIdRef = useRef<number | null>(null);
  const pressRef = useRef({ x: 0, y: 0 });
  const lastPressRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const pendingResetRef = useRef(false);
  const optionsRef = useRef({
    axis,
    invert,
    min,
    max,
    onChange,
    onReset,
    overflow,
    onOverflow,
    onOverflowReturn,
    underflow,
    onUnderflow,
    onUnderflowReturn,
  });

  // One gesture keeps one set of window listeners. The handlers read the
  // latest props from here, so a panel closing mid-drag (which re-renders the
  // shell on every onChange) does not tear the listeners down and re-add them.
  useLayoutEffect(() => {
    optionsRef.current = {
      axis,
      invert,
      min,
      max,
      onChange,
      onReset,
      overflow,
      onOverflow,
      onOverflowReturn,
      underflow,
      onUnderflow,
      onUnderflowReturn,
    };
  });

  const clamp = useCallback((next: number) => Math.min(max, Math.max(min, next)), [min, max]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const x = event.clientX;
      const y = event.clientY;
      const previous = lastPressRef.current;
      lastPressRef.current = { time: event.timeStamp, x, y };
      // A second press this close in time and space may be the second click of
      // a double click. The browser decides the dblclick target from the
      // pointerup hit test, which the full-screen drag layer can intercept
      // after a jittery second press, so the gesture itself decides instead:
      // stay a click while travel stays under the drag threshold, then drag.
      pendingResetRef.current = Boolean(
        onReset &&
          previous &&
          event.timeStamp - previous.time <= DOUBLE_CLICK_MS &&
          Math.hypot(x - previous.x, y - previous.y) <= DOUBLE_CLICK_DISTANCE,
      );
      pressRef.current = { x, y };
      pointerIdRef.current = event.pointerId;
      dragRef.current = startResizeDrag(axis === 'x' ? x : y, value);
      setDragging(true);
    },
    [axis, onReset, value],
  );

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => {
      if (pointerIdRef.current !== null && event.pointerId !== pointerIdRef.current) return;
      const options = optionsRef.current;
      const pointer = options.axis === 'x' ? event.clientX : event.clientY;
      const travel = Math.hypot(event.clientX - pressRef.current.x, event.clientY - pressRef.current.y);
      // A click must still land on the divider so its double-click reset can
      // fire. A double-click candidate stays a click until it travels as far
      // as a drag; a normal press may still resize by a few pixels first, but
      // neither may swallow the divider's clicks.
      if (pendingResetRef.current) {
        if (travel < OVERLAY_DRAG_THRESHOLD) return;
        pendingResetRef.current = false;
      }
      if (travel >= OVERLAY_DRAG_THRESHOLD) {
        // This press became a drag, so it must not pair with a later press as
        // a double click even if the pointer comes back near the start.
        lastPressRef.current = null;
        document.body.classList.add(axis === 'x' ? 'resizing-x' : 'resizing-y', 'resizing-overlay');
      }
      const bounds: ResizeDragBounds = {
        min: options.min,
        max: options.max,
        invert: options.invert,
        underflow: options.underflow,
        overflow: options.overflow,
        hysteresis: RESIZE_REOPEN_HYSTERESIS,
        canCollapse: Boolean(options.underflow && options.onUnderflow && options.onUnderflowReturn),
        canMaximize: Boolean(options.overflow && options.onOverflow && options.onOverflowReturn),
      };
      const step = stepResizeDrag(dragRef.current, pointer, bounds);
      dragRef.current = step.state;
      // Reopen before the new size lands so the panel is already visible when
      // it is measured; closing writes the last legal size before it hides.
      if (step.transition === 'expand') options.onUnderflowReturn?.();
      else if (step.transition === 'restore') options.onOverflowReturn?.();
      if (step.size !== null) options.onChange(step.size);
      if (step.transition === 'collapse') options.onUnderflow?.();
      else if (step.transition === 'maximize') options.onOverflow?.();
    };
    const finish = (canceled: boolean) => {
      pointerIdRef.current = null;
      // Drop the overlay as soon as the gesture ends; the effect cleanup also
      // removes it, but that runs after paint.
      document.body.classList.remove(axis === 'x' ? 'resizing-x' : 'resizing-y', 'resizing-overlay');
      // A press that never became a drag is the second click of a double
      // click: reset on release so a quick second drag is not swallowed.
      if (canceled) {
        pendingResetRef.current = false;
        lastPressRef.current = null;
      } else if (pendingResetRef.current) {
        pendingResetRef.current = false;
        lastPressRef.current = null;
        optionsRef.current.onReset?.();
      }
      setDragging(false);
    };
    const onUp = (event: PointerEvent) => {
      if (pointerIdRef.current !== null && event.pointerId !== pointerIdRef.current) return;
      finish(false);
    };
    const onCancel = (event: PointerEvent) => {
      if (pointerIdRef.current !== null && event.pointerId !== pointerIdRef.current) return;
      finish(true);
    };
    const onBlur = () => finish(true);
    document.body.classList.add(axis === 'x' ? 'resizing-x' : 'resizing-y');
    // Capture phase: once a panel is hidden the pointer sits over the chat,
    // and a descendant stopping propagation must not strand the drag.
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.body.classList.remove('resizing-x', 'resizing-y', 'resizing-overlay');
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [dragging, axis]);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      const step = event.shiftKey ? 40 : 12;
      let delta = 0;
      if (axis === 'x') {
        if (event.key === 'ArrowRight') delta = step;
        if (event.key === 'ArrowLeft') delta = -step;
      } else {
        if (event.key === 'ArrowDown') delta = -step;
        if (event.key === 'ArrowUp') delta = step;
      }
      if (event.key === 'Home') delta = min - value;
      if (event.key === 'End') delta = max - value;
      if (!delta) return;
      event.preventDefault();
      onChange(clamp(value + (invert ? -delta : delta)));
    },
    [axis, invert, value, min, max, onChange, clamp],
  );

  const onDoubleClick = useCallback(() => onReset?.(), [onReset]);

  return { dragging, onPointerDown, onKeyDown, onDoubleClick };
}
