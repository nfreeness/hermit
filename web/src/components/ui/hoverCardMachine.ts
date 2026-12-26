/**
 * Timing and shared-list coordination for `HoverCard`, kept free of React and
 * DOM so the dwell, grace, fade and group handoff rules are unit-testable.
 */

export const HOVER_CARD_OPEN_DELAY_MS = 800;
export const HOVER_CARD_CLOSE_GRACE_MS = 200;
export const HOVER_CARD_CLOSE_FADE_MS = 100;

export type HoverCardPhase = 'closed' | 'open' | 'closing';

export interface TimerScheduler {
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

const browserScheduler: TimerScheduler = {
  setTimeout(callback, ms) {
    if (typeof window === 'undefined') return 0;
    return window.setTimeout(callback, ms);
  },
  clearTimeout(id) {
    if (typeof window === 'undefined') return;
    window.clearTimeout(id);
  },
};

/** Shared first-display dwell for cards in one list and its active portal. */
export interface HoverCardGroupApi {
  /** Whether a card was already displayed in this pointer visit. */
  isWarm(): boolean;
  /** Claim the visible slot; a different owner's card is dismissed at once. */
  shown(owner: symbol, dismiss: () => void, element: HTMLElement): void;
  /** Release the slot after closing; an outside visit resets the dwell. */
  release(owner: symbol): void;
  /** Whether a pointer target is inside the active card portal. */
  containsCard(target: EventTarget | null): boolean;
}

export interface HoverCardGroupPointerEvent {
  currentTarget: HTMLElement;
  target: EventTarget | null;
  relatedTarget: EventTarget | null;
}

export interface HoverCardGroupHost {
  api: HoverCardGroupApi;
  onPointerOverCapture(event: HoverCardGroupPointerEvent): void;
  onPointerOutCapture(event: HoverCardGroupPointerEvent): void;
}

function isNode(value: unknown): value is Node {
  return typeof Node !== 'undefined' && value instanceof Node;
}

export function createHoverCardGroupHost(): HoverCardGroupHost {
  let pointer: 'outside' | 'list' | 'card' = 'outside';
  let warm = false;
  let active: { owner: symbol; dismiss: () => void; element: HTMLElement } | null = null;

  const containsCard = (target: EventTarget | null): boolean =>
    isNode(target) && active !== null && active.element.contains(target);

  const api: HoverCardGroupApi = {
    isWarm: () => warm,
    containsCard,
    shown(owner, dismiss, element) {
      // Keyboard focus can replace the portal under the pointer without a
      // pointer-out event; that visit is no longer warm.
      if (pointer === 'card') {
        pointer = 'outside';
        warm = false;
      }
      if (pointer === 'list') warm = true;
      const previous = active;
      active = { owner, dismiss, element };
      if (previous !== null && previous.owner !== owner) previous.dismiss();
    },
    release(owner) {
      if (active?.owner !== owner) return;
      active = null;
      if (pointer !== 'list') {
        pointer = 'outside';
        warm = false;
      }
    },
  };

  const contains = (currentTarget: HTMLElement, target: EventTarget | null): boolean =>
    isNode(target) && currentTarget.contains(target);

  return {
    api,
    onPointerOverCapture(event) {
      const overCard = containsCard(event.target);
      if (overCard || contains(event.currentTarget, event.target)) {
        pointer = overCard ? 'card' : 'list';
        if (overCard) warm = true;
      }
    },
    onPointerOutCapture(event) {
      const fromGroup = contains(event.currentTarget, event.target) || containsCard(event.target);
      const intoGroup = contains(event.currentTarget, event.relatedTarget) || containsCard(event.relatedTarget);
      if (!fromGroup || intoGroup) return;
      pointer = 'outside';
      if (active === null) warm = false;
    },
  };
}

export interface HoverCardControllerOptions {
  delayMs?: () => number;
  graceMs?: () => number;
  fadeMs?: () => number;
  reducedMotion?: () => boolean;
  group?: () => HoverCardGroupApi | null;
  /**
   * `instant` is true when the card opens over a card that was just visible
   * (warm group handoff) or resumes a closing card, so the view can skip the
   * enter fade and keep the opaque surface in place.
   */
  onPhase: (phase: HoverCardPhase, instant: boolean) => void;
  scheduler?: TimerScheduler;
}

export interface HoverCardController {
  phase(): HoverCardPhase;
  pointerEnter(): void;
  pointerLeave(): void;
  cardEnter(): void;
  cardLeave(): void;
  focusVisible(): void;
  focusLeave(): void;
  dismiss(): void;
  escape(): void;
  setDisabled(disabled: boolean): void;
  destroy(): void;
}

export function createHoverCardController(options: HoverCardControllerOptions): HoverCardController {
  const scheduler = options.scheduler ?? browserScheduler;
  const delay = () => options.delayMs?.() ?? HOVER_CARD_OPEN_DELAY_MS;
  const grace = () => options.graceMs?.() ?? HOVER_CARD_CLOSE_GRACE_MS;
  const fade = () => options.fadeMs?.() ?? HOVER_CARD_CLOSE_FADE_MS;
  const reduced = () => options.reducedMotion?.() ?? false;

  let current: HoverCardPhase = 'closed';
  let hovered = false;
  let disabled = false;
  let openTimer: number | null = null;
  let graceTimer: number | null = null;
  let fadeTimer: number | null = null;

  const clearOpen = () => {
    if (openTimer === null) return;
    scheduler.clearTimeout(openTimer);
    openTimer = null;
  };
  const clearGrace = () => {
    if (graceTimer === null) return;
    scheduler.clearTimeout(graceTimer);
    graceTimer = null;
  };
  const clearFade = () => {
    if (fadeTimer === null) return;
    scheduler.clearTimeout(fadeTimer);
    fadeTimer = null;
  };
  const clearAll = () => {
    clearOpen();
    clearGrace();
    clearFade();
  };
  const setPhase = (next: HoverCardPhase, instant = false) => {
    if (current === next) return;
    current = next;
    options.onPhase(next, instant);
  };
  const openNow = (instant = false) => {
    clearAll();
    setPhase('open', instant);
  };
  const closeImmediately = () => {
    clearAll();
    setPhase('closed');
  };
  const closeGracefully = () => {
    clearOpen();
    clearGrace();
    if (current !== 'open') return;
    if (reduced()) {
      clearFade();
      setPhase('closed');
      return;
    }
    setPhase('closing');
    clearFade();
    const ms = Math.max(0, fade());
    if (ms === 0) {
      setPhase('closed');
      return;
    }
    fadeTimer = scheduler.setTimeout(() => {
      fadeTimer = null;
      setPhase('closed');
    }, ms);
  };
  const armGrace = () => {
    clearGrace();
    if (current !== 'open') return;
    const ms = Math.max(0, grace());
    if (ms === 0) {
      closeGracefully();
      return;
    }
    graceTimer = scheduler.setTimeout(() => {
      graceTimer = null;
      closeGracefully();
    }, ms);
  };
  const scheduleOpen = () => {
    clearOpen();
    const ms = Math.max(0, delay());
    if (ms === 0) {
      openNow();
      return;
    }
    openTimer = scheduler.setTimeout(() => {
      openTimer = null;
      setPhase('open');
    }, ms);
  };

  return {
    phase: () => current,
    pointerEnter() {
      hovered = true;
      if (disabled) return;
      clearGrace();
      if (current === 'closing') {
        clearFade();
        setPhase('open', true);
        return;
      }
      if (current === 'open') return;
      clearOpen();
      if (options.group?.()?.isWarm()) {
        openNow(true);
        return;
      }
      scheduleOpen();
    },
    pointerLeave() {
      hovered = false;
      clearOpen();
      if (current === 'open') armGrace();
    },
    cardEnter() {
      clearGrace();
      if (current === 'closing') {
        clearFade();
        setPhase('open', true);
      }
    },
    cardLeave() {
      if (current === 'open') armGrace();
    },
    focusVisible() {
      if (disabled) return;
      openNow();
    },
    focusLeave() {
      if (hovered) return;
      if (current === 'open') closeGracefully();
    },
    dismiss() {
      hovered = false;
      closeImmediately();
    },
    escape() {
      hovered = false;
      closeImmediately();
    },
    setDisabled(next) {
      if (disabled === next) return;
      disabled = next;
      if (disabled) {
        clearAll();
        setPhase('closed');
        return;
      }
      if (hovered) {
        clearGrace();
        clearFade();
        scheduleOpen();
      }
    },
    destroy() {
      clearAll();
    },
  };
}
