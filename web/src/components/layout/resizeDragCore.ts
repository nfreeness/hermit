/**
 * The boundary zones a resize drag can enter. `open` is the normal range
 * between `min` and `max`; the other two park the panel while the pointer
 * keeps travelling, so the same gesture can reverse out of them.
 */
export type ResizeZone = 'open' | 'under' | 'over';

export type ResizeTransition = 'none' | 'collapse' | 'expand' | 'maximize' | 'restore';

/** The traveling pointer and the panel size it is anchored to. */
export interface ResizeDragState {
  pointer: number;
  size: number;
  zone: ResizeZone;
}

export interface ResizeDragBounds {
  min: number;
  max: number;
  invert: boolean;
  /** Distance past `min` that parks the panel in the collapse zone. */
  underflow?: number;
  /** Distance past `max` that parks the panel in the maximize zone. */
  overflow?: number;
  /**
   * Reverse travel needed to leave a boundary zone. Without it a pointer
   * resting on the threshold would toggle the panel on every sub-pixel move.
   */
  hysteresis: number;
  /** Both the collapse and the reopen callback must exist. */
  canCollapse: boolean;
  /** Both the maximize and the restore callback must exist. */
  canMaximize: boolean;
}

export interface ResizeDragStep {
  state: ResizeDragState;
  /** Size to write to the panel, or null while parked at a boundary. */
  size: number | null;
  transition: ResizeTransition;
}

export const RESIZE_REOPEN_HYSTERESIS = 8;

export function startResizeDrag(pointer: number, size: number): ResizeDragState {
  return { pointer, size, zone: 'open' };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Advance one pointer move. A boundary does not end the drag: the state stays
 * in `under` / `over` until the pointer reverses past the hysteresis, then it
 * re-anchors at the boundary size so the next pixel maps 1:1 again.
 */
export function stepResizeDrag(state: ResizeDragState, pointer: number, bounds: ResizeDragBounds): ResizeDragStep {
  const { min, max, invert, hysteresis, canCollapse, canMaximize } = bounds;
  const underflow = canCollapse && bounds.underflow ? bounds.underflow : 0;
  const overflow = canMaximize && bounds.overflow ? bounds.overflow : 0;
  const raw = state.size + (pointer - state.pointer) * (invert ? -1 : 1);

  let zone: ResizeZone = 'open';
  if (underflow && raw < min - underflow) zone = 'under';
  else if (overflow && raw > max + overflow) zone = 'over';

  // Once a boundary is entered, a small reversal must stay inside it. The
  // check is deliberately one-sided: crossing straight from one boundary to
  // the other (a very fast pointer jump) still lands in the new zone.
  if (state.zone === 'under' && underflow && raw < min - underflow + hysteresis) {
    zone = 'under';
  }
  if (state.zone === 'over' && overflow && raw > max + overflow - hysteresis) {
    zone = 'over';
  }

  if (zone !== state.zone) {
    if (zone === 'under') {
      return {
        state: { ...state, zone },
        size: min,
        transition: 'collapse',
      };
    }
    if (zone === 'over') {
      return {
        state: { ...state, zone },
        size: max,
        transition: 'maximize',
      };
    }
    // Coming back out of a boundary. Re-anchor at the current pointer instead
    // of keeping the overshoot distance, otherwise the panel would sit still
    // while the pointer travelled the whole way back to `min` / `max`.
    const size = clamp(raw, min, max);
    return {
      state: { pointer, size, zone: 'open' },
      size,
      transition: state.zone === 'under' ? 'expand' : 'restore',
    };
  }

  if (zone === 'open') {
    return { state, size: clamp(raw, min, max), transition: 'none' };
  }
  return { state, size: null, transition: 'none' };
}
