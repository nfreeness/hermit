/** One image offered to the lightbox by a rendered Markdown block. */
export interface GalleryItem {
  url: string;
  name?: string;
}

/** Minimum horizontal travel before a touch swipe changes the image. */
export const SWIPE_THRESHOLD_PX = 48;

/**
 * Drop entries without a URL while keeping the clicked item selected. The
 * returned index is the clicked item's position in the filtered list, not its
 * old position in the caller's array (empty entries before it shift it down).
 */
export function gallerySelection<T extends GalleryItem>(
  items: T[],
  index: number,
): { items: T[]; index: number } | null {
  if (items.length === 0) return null;
  const at = Math.min(Math.max(0, Math.trunc(index)), items.length - 1);
  const clicked = items[at];
  if (!clicked || clicked.url.trim() === '') return null;
  const kept: T[] = [];
  let selected = 0;
  for (let cursor = 0; cursor < items.length; cursor += 1) {
    const item = items[cursor];
    if (!item || item.url.trim() === '') continue;
    if (cursor === at) selected = kept.length;
    kept.push(item);
  }
  return { items: kept, index: selected };
}

/**
 * Which way a touch/pen swipe should move: left is next (+1), right is
 * previous (-1). Zoomed images pan instead, and mouse drags never switch.
 */
export function swipeDirection({
  dx,
  dy,
  zoom,
  pointerType,
}: {
  dx: number;
  dy: number;
  zoom: number;
  pointerType: string;
}): -1 | 0 | 1 {
  if (zoom > 1 || pointerType === 'mouse') return 0;
  if (Math.abs(dx) < SWIPE_THRESHOLD_PX) return 0;
  if (Math.abs(dx) <= Math.abs(dy)) return 0;
  return dx < 0 ? 1 : -1;
}

export type ImageSaveMode = 'download' | 'external';

/**
 * Same-origin sources (our signed image route, relative paths, `blob:` and
 * `data:`) download in place; a cross-origin http(s) image opens in a new
 * tab/window so the browser does not navigate the app away. Invalid input
 * stays conservative.
 */
export function imageSaveMode(source: string, pageHref: string): ImageSaveMode {
  try {
    const page = new URL(pageHref);
    const target = new URL(source, page);
    if (target.protocol === 'blob:' || target.protocol === 'data:') return 'download';
    return target.origin === page.origin ? 'download' : 'external';
  } catch {
    return 'external';
  }
}
