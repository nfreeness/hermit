/**
 * Pure window geometry and URL parsing, kept out of `main.ts` so the rules can
 * be tested without Electron. Multi-display bounds are not a rectangle around
 * the origin: a display to the left of the main one has negative x, and its
 * work area excludes the menu bar/Dock.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Smallest desktop window. 720px is where the compact shell starts collapsing
 * (see App.tsx and layout.css); the touch/phone layout at 860px only applies to
 * coarse pointers, so a narrow desktop window never becomes a phone.
 */
export const MIN_WINDOW_WIDTH = 720;
export const MIN_WINDOW_HEIGHT = 600;

/** The `/session/<id>` part of a loaded URL, if it is a valid session id. */
export function sessionIdFromUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/\/+$/, '');
    if (!path.startsWith('/session/')) return null;
    const encoded = path.slice('/session/'.length);
    if (!encoded || encoded.includes('/')) return null;
    const id = decodeURIComponent(encoded);
    return /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/** Keep a remembered window inside the display it would appear on. */
export function clampBounds(value: Rect, workArea: Rect): Rect {
  const width = clamp(value.width, MIN_WINDOW_WIDTH, workArea.width);
  const height = clamp(value.height, MIN_WINDOW_HEIGHT, workArea.height);
  return {
    width,
    height,
    x: clamp(value.x, workArea.x, workArea.x + workArea.width - width),
    y: clamp(value.y, workArea.y, workArea.y + workArea.height - height),
  };
}

/**
 * A new window inherits the source window's size and steps down/right. The
 * step wraps after eight windows instead of walking off the display; the final
 * clamp keeps it inside the source display's work area even when that area has
 * negative coordinates.
 */
export function cascadeBounds(
  source: Rect | null,
  workArea: Rect,
  count: number,
  minWidth = MIN_WINDOW_WIDTH,
  minHeight = MIN_WINDOW_HEIGHT,
): Rect {
  const width = clamp(source?.width ?? 1280, minWidth, workArea.width);
  const height = clamp(source?.height ?? 840, minHeight, workArea.height);
  const step = 28 * ((count % 8) + 1);
  const x = source ? source.x + step : workArea.x + Math.round((workArea.width - width) / 2);
  const y = source ? source.y + step : workArea.y + Math.round((workArea.height - height) / 2);
  return {
    width,
    height,
    x: clamp(x, workArea.x, workArea.x + workArea.width - width),
    y: clamp(y, workArea.y, workArea.y + workArea.height - height),
  };
}
