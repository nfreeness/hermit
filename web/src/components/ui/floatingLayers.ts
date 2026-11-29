/**
 * The floating panels currently mounted in body portals.
 *
 * A portaled panel is outside its opener's DOM subtree, so `ref.contains`
 * cannot recognize a press inside it. Every outside-press handler asks this
 * registry instead: a press inside any open panel — including a nested
 * submenu — belongs to the floating layer, not to the page underneath.
 */
const layers = new Set<HTMLElement>();

/** Track one open panel until its component unmounts. */
export function registerFloatingLayer(element: HTMLElement): () => void {
  layers.add(element);
  return () => {
    layers.delete(element);
  };
}

/** Whether the event target sits inside any currently open floating panel. */
export function isInsideFloatingLayer(target: EventTarget | null): boolean {
  if (!(target instanceof Node)) return false;
  for (const layer of layers) {
    if (layer.contains(target)) return true;
  }
  return false;
}
