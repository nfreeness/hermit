/**
 * Visual exit ghosts for overlays and chips.
 *
 * A real overlay keeps handling Escape, Tab, modal stacking and outside
 * presses until its component unmounts. This module only captures a frozen,
 * inert clone in the component's layout cleanup (before React detaches the
 * node) and lets it fade out for ~140ms. Callers never query or move live
 * overlays; a registry tracks ghosts per kind so a new instance can clear an
 * older ghost of the same kind without touching anything on screen.
 */

export type OverlayGhostKind = 'dialog' | 'popover' | 'sheet';

export interface GhostHandle {
  readonly kind: OverlayGhostKind;
  dispose(): void;
}

export interface GhostRegistry {
  add(handle: GhostHandle): void;
  release(handle: GhostHandle): void;
  /** Dispose every live ghost of one kind; other kinds and live DOM stay put. */
  clearKind(kind: OverlayGhostKind): void;
  live(kind: OverlayGhostKind): GhostHandle[];
}

export function createGhostRegistry(): GhostRegistry {
  const live = new Map<OverlayGhostKind, Set<GhostHandle>>();
  const setFor = (kind: OverlayGhostKind): Set<GhostHandle> => {
    let set = live.get(kind);
    if (!set) {
      set = new Set();
      live.set(kind, set);
    }
    return set;
  };
  return {
    add(handle) {
      setFor(handle.kind).add(handle);
    },
    release(handle) {
      live.get(handle.kind)?.delete(handle);
    },
    clearKind(kind) {
      const set = live.get(kind);
      if (!set) return;
      const handles = [...set];
      set.clear();
      for (const handle of handles) handle.dispose();
    },
    live(kind) {
      return [...(live.get(kind) ?? [])];
    },
  };
}

export interface GhostCleanupSteps {
  cancel(): void;
  clearTimer(): void;
  remove(): void;
}

/**
 * Run cleanup steps at most once. Animation cancel, timer clearing and node
 * removal may arrive from finish, fallback timeout, a new mount and unmount in
 * any order; repeated calls are no-ops.
 */
export function createGhostDisposer(steps: GhostCleanupSteps): () => void {
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    // One failing step must not leave the ghost on screen or leak the timer.
    for (const step of [steps.cancel, steps.clearTimer, steps.remove]) {
      try {
        step();
      } catch {
        /* cleanup continues with the other steps */
      }
    }
  };
}

export interface GhostSlot {
  readonly kind: OverlayGhostKind;
  /** Component setup: drop the ghost this slot owns and older ghosts of its kind. */
  reset(): void;
  /** Component cleanup: remember the ghost just captured for this instance. */
  attach(handle: GhostHandle | null): void;
  disposeOwn(): void;
  current(): GhostHandle | null;
}

export function createGhostSlot(registry: GhostRegistry, kind: OverlayGhostKind): GhostSlot {
  let own: GhostHandle | null = null;
  const disposeOwn = () => {
    const handle = own;
    own = null;
    if (!handle) return;
    registry.release(handle);
    handle.dispose();
  };
  return {
    kind,
    reset() {
      disposeOwn();
      registry.clearKind(kind);
    },
    attach(handle) {
      if (handle === own) return;
      disposeOwn();
      own = handle;
      if (handle) registry.add(handle);
    },
    disposeOwn,
    current: () => own,
  };
}

/** The app-wide registry shared by Dialog, PopoverLayer and Sheet. */
export const overlayGhostRegistry = createGhostRegistry();

const GHOST_DURATION_MS = 140;
const GHOST_FALLBACK_MS = 80;
const GHOST_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)';

/** Whether a motion exit should be shown at all. */
export function ghostMotionAllowed(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (document.hidden) return false;
  if (typeof window.matchMedia !== 'function') return true;
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** The captured rect when the element is visible, sized and on screen. */
export function visibleGhostRect(element: HTMLElement | null): DOMRect | null {
  if (!element || !element.isConnected) return null;
  const style = window.getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return null;
  if (Number.parseFloat(style.opacity) === 0) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
  if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= viewportWidth || rect.top >= viewportHeight) return null;
  return rect;
}

export type GhostMotion = 'fade' | 'scale' | 'scale-only';

export interface GhostTarget {
  source: HTMLElement;
  rect: DOMRect;
  motion: GhostMotion;
  scaleTo?: number;
  transformOrigin?: string;
}

export interface MountFrozenGhostOptions {
  root: GhostTarget;
  /** Elements inside `root.source` that already live in the root clone. */
  nested?: GhostTarget[];
  /** Element whose computed z-index the ghost layer reuses. */
  zSource: HTMLElement;
  className: string;
  fallbackZIndex?: string;
  durationMs?: number;
  fallbackMs?: number;
  onDispose?: () => void;
}

export interface MountedFrozenGhost {
  element: HTMLElement;
  dispose: () => void;
}

function cloneWithin(cloneRoot: HTMLElement, sourceRoot: HTMLElement, target: HTMLElement): HTMLElement | null {
  if (target === sourceRoot) return cloneRoot;
  const path: number[] = [];
  let current: Element | null = target;
  while (current && current !== sourceRoot) {
    const parent: Element | null = current.parentElement;
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(parent.children, current));
    current = parent;
  }
  if (current !== sourceRoot) return null;
  let node: Element | null = cloneRoot;
  for (const index of path) {
    if (!node) return null;
    node = node.children[index] ?? null;
  }
  return node instanceof HTMLElement ? node : null;
}

function freezeSubtree(root: HTMLElement): void {
  const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))];
  for (const node of nodes) {
    const style = node.style;
    style.setProperty('animation', 'none', 'important');
    style.setProperty('transition', 'none', 'important');
    style.pointerEvents = 'none';
    style.removeProperty('transform');
    style.removeProperty('translate');
    style.removeProperty('rotate');
    style.removeProperty('scale');
    node.removeAttribute('id');
    node.removeAttribute('draggable');
    node.removeAttribute('autofocus');
  }
}

function freezeRect(element: HTMLElement, rect: DOMRect): void {
  const style = element.style;
  style.position = 'fixed';
  style.left = `${rect.left}px`;
  style.top = `${rect.top}px`;
  style.right = 'auto';
  style.bottom = 'auto';
  style.width = `${rect.width}px`;
  style.height = `${rect.height}px`;
  style.minWidth = '0';
  style.minHeight = '0';
  style.maxWidth = 'none';
  style.maxHeight = 'none';
  style.margin = '0';
  style.boxSizing = 'border-box';
  style.transform = 'none';
  style.pointerEvents = 'none';
}

function pairLiveState(sourceRoot: HTMLElement, cloneRoot: HTMLElement): void {
  const sources: HTMLElement[] = [sourceRoot, ...Array.from(sourceRoot.querySelectorAll<HTMLElement>('*'))];
  const clones: HTMLElement[] = [cloneRoot, ...Array.from(cloneRoot.querySelectorAll<HTMLElement>('*'))];
  const count = Math.min(sources.length, clones.length);
  for (let index = 0; index < count; index += 1) {
    const source = sources[index]!;
    const clone = clones[index]!;
    if (source instanceof HTMLInputElement && clone instanceof HTMLInputElement) {
      if (source.type === 'checkbox' || source.type === 'radio') clone.checked = source.checked;
      else if (source.type !== 'file') clone.value = source.value;
    } else if (source instanceof HTMLTextAreaElement && clone instanceof HTMLTextAreaElement) {
      clone.value = source.value;
    } else if (source instanceof HTMLSelectElement && clone instanceof HTMLSelectElement) {
      clone.selectedIndex = source.selectedIndex;
    }
    if (source.scrollTop || source.scrollLeft) {
      clone.scrollTop = source.scrollTop;
      clone.scrollLeft = source.scrollLeft;
    }
  }
}

function computedZIndex(source: HTMLElement, fallback?: string): string {
  const z = window.getComputedStyle(source).zIndex;
  if (z && z !== 'auto') return z;
  return fallback ?? 'var(--z-menu)';
}

/**
 * Clone one root (and any nested targets inside it), freeze every captured
 * rect, block inherited animations, copy live form/scroll state, append the
 * inert layer to body and animate it out with WAAPI. Returns null when the
 * root can't be cloned (the caller never leaves a half-mounted ghost).
 */
export function mountFrozenGhost(options: MountFrozenGhostOptions): MountedFrozenGhost | null {
  const rootTarget = options.root;
  if (!rootTarget.source.isConnected) return null;
  const rootClone = rootTarget.source.cloneNode(true) as HTMLElement;
  freezeSubtree(rootClone);
  freezeRect(rootClone, rootTarget.rect);
  const nestedClones: { target: GhostTarget; clone: HTMLElement }[] = [];
  for (const target of options.nested ?? []) {
    const clone = cloneWithin(rootClone, rootTarget.source, target.source);
    if (!clone) return null;
    freezeRect(clone, target.rect);
    nestedClones.push({ target, clone });
  }

  const ghost = document.createElement('div');
  ghost.className = `overlay-ghost ${options.className}`.trim();
  ghost.setAttribute('aria-hidden', 'true');
  ghost.setAttribute('inert', '');
  ghost.style.position = 'fixed';
  ghost.style.left = '0';
  ghost.style.top = '0';
  ghost.style.width = '0';
  ghost.style.height = '0';
  ghost.style.pointerEvents = 'none';
  ghost.style.zIndex = computedZIndex(options.zSource, options.fallbackZIndex);
  ghost.appendChild(rootClone);
  document.body.appendChild(ghost);

  pairLiveState(rootTarget.source, rootClone);
  for (const entry of nestedClones) pairLiveState(entry.target.source, entry.clone);

  const duration = options.durationMs ?? GHOST_DURATION_MS;
  const animations: Animation[] = [];
  const animateTarget = (clone: HTMLElement, target: GhostTarget) => {
    if (target.motion === 'scale-only' && target.transformOrigin) {
      clone.style.transformOrigin = target.transformOrigin;
    }
    if (typeof clone.animate !== 'function') return;
    const opacity = window.getComputedStyle(target.source).opacity;
    const startOpacity = Number.isFinite(Number.parseFloat(opacity)) ? opacity : '1';
    const scaleTo = target.scaleTo ?? 0.98;
    const frames: Keyframe[] =
      target.motion === 'fade'
        ? [{ opacity: startOpacity }, { opacity: 0 }]
        : target.motion === 'scale'
          ? [
              { opacity: startOpacity, transform: 'scale(1)' },
              { opacity: 0, transform: `scale(${scaleTo})` },
            ]
          : [{ transform: 'scale(1)' }, { transform: `scale(${scaleTo})` }];
    try {
      animations.push(clone.animate(frames, { duration, easing: GHOST_EASING, fill: 'forwards' }));
    } catch {
      /* no WAAPI: the fallback timer still removes the ghost */
    }
  };
  animateTarget(rootClone, rootTarget);
  for (const entry of nestedClones) animateTarget(entry.clone, entry.target);

  let timer = 0;
  const dispose = createGhostDisposer({
    cancel() {
      for (const animation of animations) {
        try {
          animation.cancel();
        } catch {
          /* already finished or cancelled */
        }
      }
    },
    clearTimer() {
      if (!timer) return;
      window.clearTimeout(timer);
      timer = 0;
    },
    remove() {
      ghost.remove();
      options.onDispose?.();
    },
  });
  timer = window.setTimeout(dispose, duration + (options.fallbackMs ?? GHOST_FALLBACK_MS));
  if (animations.length > 0) {
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => dispose());
  }
  return { element: ghost, dispose };
}

function registerGhost(
  kind: OverlayGhostKind,
  build: (onDispose: () => void) => MountedFrozenGhost | null,
): GhostHandle | null {
  let handle: GhostHandle | null = null;
  const mounted = build(() => {
    if (handle) overlayGhostRegistry.release(handle);
  });
  if (!mounted) return null;
  handle = { kind, dispose: mounted.dispose };
  overlayGhostRegistry.add(handle);
  return handle;
}

/** Capture a Dialog's scrim (with its panel nested) before React removes it. */
export function captureDialogGhost(scrim: HTMLElement | null, panel: HTMLElement | null): GhostHandle | null {
  if (!ghostMotionAllowed()) return null;
  const scrimRect = visibleGhostRect(scrim);
  const panelRect = visibleGhostRect(panel);
  if (!scrim || !panel || !scrimRect || !panelRect) return null;
  return registerGhost('dialog', (onDispose) =>
    mountFrozenGhost({
      root: { source: scrim, rect: scrimRect, motion: 'fade' },
      nested: [{ source: panel, rect: panelRect, motion: 'scale-only', scaleTo: 0.98 }],
      zSource: scrim,
      className: 'overlay-ghost-dialog',
      onDispose,
    }),
  );
}

/** Capture a PopoverLayer's root before React removes it. */
export function capturePopoverGhost(root: HTMLElement | null): GhostHandle | null {
  if (!ghostMotionAllowed()) return null;
  const rect = visibleGhostRect(root);
  if (!root || !rect) return null;
  return registerGhost('popover', (onDispose) =>
    mountFrozenGhost({
      root: { source: root, rect, motion: 'scale', scaleTo: 0.98 },
      zSource: root,
      className: 'overlay-ghost-popover',
      onDispose,
    }),
  );
}

/** Capture a phone Sheet's layer (scrim + bottom sheet nested) before removal. */
export function captureSheetGhost(
  layer: HTMLElement | null,
  scrim: HTMLElement | null,
  sheet: HTMLElement | null,
): GhostHandle | null {
  if (!ghostMotionAllowed()) return null;
  const layerRect = visibleGhostRect(layer);
  const scrimRect = visibleGhostRect(scrim);
  const sheetRect = visibleGhostRect(sheet);
  if (!layer || !scrim || !sheet || !layerRect || !scrimRect || !sheetRect) return null;
  return registerGhost('sheet', (onDispose) =>
    mountFrozenGhost({
      root: { source: layer, rect: layerRect, motion: 'fade' },
      nested: [
        { source: scrim, rect: scrimRect, motion: 'fade' },
        { source: sheet, rect: sheetRect, motion: 'scale-only', scaleTo: 0.98, transformOrigin: 'bottom center' },
      ],
      zSource: layer,
      className: 'overlay-ghost-sheet',
      onDispose,
    }),
  );
}
