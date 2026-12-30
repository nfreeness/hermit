import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { AgentBackendInfo, ProjectInfo, SessionSummary } from '@hermit/protocol';
import { SessionMenu } from '../SessionMenu';
import { ChevronLeftIcon, CostIcon, PuzzleIcon, MenuIcon, MessageIcon, PanelRightIcon, SettingsIcon } from '../Icons';
import { isOverlayOpen } from '../../utils/overlayBack';
import { RunningRing } from '../ui/RunningRing';
import { t } from '@lingui/core/macro';
import { i18n } from '../../i18n/core';

export type MobileTab = 'chat' | 'extensions' | 'costs' | 'settings';

function buildTabs(): { id: MobileTab; label: string; icon: typeof MessageIcon }[] {
  return [
    { id: 'chat', label: t`会话`, icon: MessageIcon },
    { id: 'extensions', label: t`扩展`, icon: PuzzleIcon },
    { id: 'costs', label: t`用量`, icon: CostIcon },
    { id: 'settings', label: t`设置`, icon: SettingsIcon },
  ];
}

let TABS = buildTabs();
i18n.on('change', () => {
  TABS = buildTabs();
});

/** Marks the one scroll container a phone page returns to the top. */
const MOBILE_SCROLL_SELECTOR = '[data-mobile-scroll]';
const TAP_SLOP_PX = 8;
const DOUBLE_TAP_SLOP_PX = 24;
const DOUBLE_TAP_WINDOW_MS = 350;
/** A tap on any of these belongs to the control, not to the page gesture. */
const CONTROL_SELECTOR = 'button, a, input, textarea, select, label, [role="button"], [contenteditable="true"]';

function scrollPageToTop(header: HTMLElement) {
  const scroller = header.parentElement?.querySelector<HTMLElement>(MOBILE_SCROLL_SELECTOR);
  if (!scroller || scroller.scrollTop === 0) return;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  scroller.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
}

/**
 * Double-tapping a header's blank space returns the page below it to the top,
 * mirroring the system status-bar gesture. Controls keep their own taps: the
 * gesture only counts when both taps land on the bar or its title.
 */
function useHeaderDoubleTap() {
  const start = useRef<{ x: number; y: number } | null>(null);
  const lastTap = useRef<{ at: number; x: number; y: number } | null>(null);

  return {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      if (!event.isPrimary || event.button !== 0) {
        start.current = null;
        lastTap.current = null;
        return;
      }
      start.current = { x: event.clientX, y: event.clientY };
    },
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
      const down = start.current;
      start.current = null;
      if (!down || !event.isPrimary) return;
      // A finger that travelled was scrolling or dragging, not tapping twice.
      if (Math.abs(event.clientX - down.x) > TAP_SLOP_PX || Math.abs(event.clientY - down.y) > TAP_SLOP_PX) {
        lastTap.current = null;
        return;
      }
      if (event.target instanceof Element && event.target.closest(CONTROL_SELECTOR)) {
        lastTap.current = null;
        return;
      }
      const at = performance.now();
      const previous = lastTap.current;
      if (
        previous &&
        at - previous.at <= DOUBLE_TAP_WINDOW_MS &&
        Math.abs(event.clientX - previous.x) <= DOUBLE_TAP_SLOP_PX &&
        Math.abs(event.clientY - previous.y) <= DOUBLE_TAP_SLOP_PX
      ) {
        lastTap.current = null;
        scrollPageToTop(event.currentTarget);
        return;
      }
      lastTap.current = { at, x: event.clientX, y: event.clientY };
    },
    onPointerCancel: () => {
      start.current = null;
      lastTap.current = null;
    },
  };
}

const SWIPE_DECIDE_PX = 10;
/** A gesture must be this much more horizontal than vertical to take over. */
const SWIPE_AXIS_RATIO = 1.4;
const SWIPE_EDGE_PX = 20;
const SWIPE_THRESHOLD_RATIO = 0.22;
const SWIPE_MAX_THRESHOLD_PX = 96;
const SWIPE_ANIM_MS = 190;
/** A tap right after a swipe would otherwise open the row the swipe crossed. */
const SWIPE_CLICK_GUARD_MS = 400;

interface SwipeGesture {
  pointerId: number;
  startX: number;
  startY: number;
  width: number;
  index: number;
  decided: 'horizontal' | 'vertical' | null;
}

/** A gesture that starts inside a scrollable strip owns that strip. */
function hasHorizontalScroller(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  for (let element: Element | null = target; element; element = element.parentElement) {
    if (element.classList.contains('mobile-page')) return false;
    const overflowX = getComputedStyle(element).overflowX;
    if ((overflowX === 'auto' || overflowX === 'scroll') && element.scrollWidth > element.clientWidth + 1) {
      return true;
    }
  }
  return false;
}

function isTextEntry(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

/**
 * Horizontal swipe between bottom-bar destinations. The destinations are one
 * ordered list (`TABS`) and they are drawn as one strip: each destination is a
 * column of the same track, so the neighbouring page — whatever it is showing
 * while it loads — moves with the finger from the first frame instead of
 * appearing after the switch.
 *
 * The strip follows the finger, then snaps back or lands on the next column.
 * The first and last tab only rubber-band. Vertical gestures are left to the
 * browser, and a swipe that starts on a horizontal scroller or a text field is
 * ignored.
 */
function useTabSwipe(
  tab: MobileTab,
  enabled: boolean,
  onTab: (tab: MobileTab) => void,
  mountTab: (tab: MobileTab) => void,
) {
  const pageRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<SwipeGesture | null>(null);
  const offsetRef = useRef(0);
  const suppressedClickAt = useRef(Number.NEGATIVE_INFINITY);
  const timersRef = useRef<number[]>([]);
  const animatingRef = useRef(false);
  const transitioningRef = useRef(false);
  const onTabRef = useRef(onTab);
  onTabRef.current = onTab;
  const mountTabRef = useRef(mountTab);
  mountTabRef.current = mountTab;
  const [offset, setOffset] = useState(0);
  const [animating, setAnimating] = useState(false);
  const index = Math.max(
    0,
    TABS.findIndex((item) => item.id === tab),
  );

  useEffect(
    () => () => {
      timersRef.current.forEach((timer) => {
        window.clearTimeout(timer);
      });
      timersRef.current = [];
    },
    [],
  );

  const setAnimatingState = (next: boolean) => {
    animatingRef.current = next;
    setAnimating(next);
  };

  const resetOffset = () => {
    offsetRef.current = 0;
    setOffset(0);
  };

  const clearTimers = () => {
    timersRef.current.forEach((timer) => {
      window.clearTimeout(timer);
    });
    timersRef.current = [];
  };

  /** Land the transition and allow a new gesture. */
  const settle = () => {
    clearTimers();
    transitioningRef.current = false;
    setAnimatingState(false);
  };

  const scheduleSettle = () => {
    const timer = window.setTimeout(settle, SWIPE_ANIM_MS + 30);
    timersRef.current.push(timer);
  };

  const snapBack = () => {
    resetOffset();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setAnimatingState(false);
      return;
    }
    setAnimatingState(true);
    scheduleSettle();
  };

  const commit = (target: MobileTab) => {
    resetOffset();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setAnimatingState(false);
      onTabRef.current(target);
      return;
    }
    // The new index and the zero offset land in the same render, so the strip
    // transitions from the finger's position straight onto the next column.
    transitioningRef.current = true;
    setAnimatingState(true);
    onTabRef.current(target);
    scheduleSettle();
  };

  /**
   * A tap on the bottom bar wins over an in-flight swipe. Without this the
   * strip would finish its slide after the tap had already switched tabs.
   */
  const interrupt = () => {
    clearTimers();
    gestureRef.current = null;
    transitioningRef.current = false;
    setAnimatingState(false);
    resetOffset();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled || transitioningRef.current) return;
    // A dropdown or sheet keeps the page still until it is dismissed.
    if (isOverlayOpen()) return;
    if (!event.isPrimary || event.button !== 0) return;
    // A snap-back is just the page returning home; take the new swipe from
    // there immediately instead of ignoring the finger for another frame.
    if (animatingRef.current) {
      clearTimers();
      setAnimatingState(false);
      resetOffset();
    }
    // A fresh press is a new interaction; only the click that closes out the
    // swipe itself needs suppressing.
    suppressedClickAt.current = Number.NEGATIVE_INFINITY;
    // The screen edge belongs to the system's own back gesture.
    if (event.clientX <= SWIPE_EDGE_PX) return;
    if (isTextEntry(event.target) || hasHorizontalScroller(event.target)) return;
    const index = TABS.findIndex((item) => item.id === tab);
    if (index < 0) return;
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      width: pageRef.current?.clientWidth ?? window.innerWidth,
      index,
      decided: null,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    if (gesture.decided === 'vertical') return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (!gesture.decided) {
      const ax = Math.abs(dx);
      const ay = Math.abs(dy);
      if (ax < SWIPE_DECIDE_PX && ay < SWIPE_DECIDE_PX) return;
      // Let a vertical scroll win outright; the browser keeps the gesture.
      if (ay >= ax) {
        gesture.decided = 'vertical';
        return;
      }
      // A slightly slanted scroll is still a scroll. Wait for the gesture to
      // become clearly horizontal instead of cancelling a scroll that was
      // only 10px sideways at first.
      if (ax < ay * SWIPE_AXIS_RATIO) return;
      gesture.decided = 'horizontal';
      setAnimatingState(false);
      // The strip only draws columns that exist. Mount both neighbours now so
      // whichever way the finger goes, that page is already there to slide in.
      const previous = TABS[gesture.index - 1];
      const next = TABS[gesture.index + 1];
      if (previous) mountTabRef.current(previous.id);
      if (next) mountTabRef.current(next.id);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Dispatched (synthetic) events have no active pointer to capture.
      }
    }
    const canPrevious = gesture.index > 0;
    const canNext = gesture.index < TABS.length - 1;
    const atEdge = (dx > 0 && !canPrevious) || (dx < 0 && !canNext);
    const next = atEdge ? dx * 0.3 : dx;
    const clamped = Math.max(-gesture.width, Math.min(gesture.width, next));
    offsetRef.current = clamped;
    setOffset(clamped);
  };

  const finish = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const gesture = gestureRef.current;
    gestureRef.current = null;
    if (!gesture) return;
    try {
      if (event.currentTarget.hasPointerCapture?.(gesture.pointerId)) {
        event.currentTarget.releasePointerCapture(gesture.pointerId);
      }
    } catch {
      // The pointer may already be gone (or the event was dispatched).
    }
    if (gesture.decided !== 'horizontal') return;
    suppressedClickAt.current = performance.now();
    if (cancelled) {
      snapBack();
      return;
    }
    const threshold = Math.min(SWIPE_MAX_THRESHOLD_PX, gesture.width * SWIPE_THRESHOLD_RATIO);
    const dx = offsetRef.current;
    const targetIndex = dx > threshold ? gesture.index - 1 : dx < -threshold ? gesture.index + 1 : -1;
    const target = targetIndex >= 0 && targetIndex < TABS.length ? TABS[targetIndex].id : null;
    if (!target) {
      snapBack();
      return;
    }
    commit(target);
  };

  const onClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (performance.now() - suppressedClickAt.current > SWIPE_CLICK_GUARD_MS) return;
    event.preventDefault();
    event.stopPropagation();
  };
  // A pushed page hides the bar: land any in-flight swipe before that.
  useEffect(() => {
    if (enabled) return;
    clearTimers();
    gestureRef.current = null;
    transitioningRef.current = false;
    setAnimatingState(false);
    resetOffset();
  }, [enabled]);

  const trackStyle: CSSProperties = {
    transform: `translate3d(calc(${-index * 100}% + ${offset}px), 0, 0)`,
    transition: animating ? `transform ${SWIPE_ANIM_MS}ms cubic-bezier(0.22, 0.61, 0.36, 1)` : 'none',
    willChange: animating || offset !== 0 ? 'transform' : undefined,
  };

  return {
    pageRef,
    trackStyle,
    interrupt,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => finish(event, false),
      onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => finish(event, true),
      onClickCapture,
    },
  };
}

interface ShellProps {
  tab: MobileTab;
  onTab: (tab: MobileTab) => void;
  /** Start a destination's chunk as the finger lands on its tab. */
  onPreloadTab?: (tab: MobileTab) => void;
  /** A pushed page owns the screen: the tab bar steps aside. */
  detail: boolean;
  /** The page that owns each bottom-bar destination. */
  pageForTab: (tab: MobileTab) => ReactNode;
  right: ReactNode;
  rightOpen: boolean;
}

/**
 * The phone shell: one full-height page, a bottom bar for the four root
 * destinations, and the existing workbench as a sheet (terminals live inside
 * it; there is no bottom terminal on a phone). It deliberately owns no desktop
 * geometry — the desktop shell stays in `AppShell`.
 */
export function MobileShell({ tab, onTab, onPreloadTab, detail, pageForTab, right, rightOpen }: ShellProps) {
  // The workbench is a pushed page like a conversation: its exit has to keep
  // the panel mounted until the slide finishes, or the chat would flash back
  // in underneath.
  const [rightMounted, setRightMounted] = useState(rightOpen);
  const [rightClosing, setRightClosing] = useState(false);
  // A tab stays mounted once it has been shown, or was about to slide into
  // view. Switching back keeps its list, scroll and loading state, and a
  // swipe can show the neighbour before the switch lands.
  const [mountedTabs, setMountedTabs] = useState<Set<MobileTab>>(() => new Set([tab]));
  const mountTab = useCallback((next: MobileTab) => {
    setMountedTabs((current) => {
      if (current.has(next)) return current;
      const updated = new Set(current);
      updated.add(next);
      return updated;
    });
  }, []);
  useEffect(() => {
    mountTab(tab);
  }, [tab, mountTab]);
  const swipe = useTabSwipe(tab, !detail, onTab, mountTab);

  useEffect(() => {
    if (rightOpen) {
      setRightMounted(true);
      setRightClosing(false);
      return;
    }
    if (!rightMounted) return;
    setRightClosing(true);
    // Matches the 220ms exit animation below; the sheet unmounts after it.
    const timer = window.setTimeout(() => {
      setRightMounted(false);
      setRightClosing(false);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [rightOpen, rightMounted]);

  return (
    <div className={`mobile-shell${detail ? ' detail' : ''}`}>
      <div
        ref={swipe.pageRef}
        className="mobile-page"
        {...swipe.handlers}
        inert={rightOpen || undefined}
        aria-hidden={rightOpen || undefined}
      >
        <div className="mobile-swipe-track" style={swipe.trackStyle}>
          {TABS.map((item) => {
            const active = tab === item.id;
            return (
              <div
                key={item.id}
                className="mobile-swipe-cell"
                data-tab={item.id}
                aria-hidden={active ? undefined : true}
                inert={active ? undefined : true}
              >
                {/* The active tab always paints, even on the render that
                    makes it active; the mounted set keeps it alive after
                    that. Otherwise a tab-bar tap would show an empty column
                    for one frame. */}
                {mountedTabs.has(item.id) || active ? pageForTab(item.id) : null}
              </div>
            );
          })}
        </div>
      </div>

      {!detail && (
        <nav className="mobile-tabbar" aria-label={t`主导航`}>
          {TABS.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`mobile-tab${active ? ' active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onPointerDown={() => onPreloadTab?.(item.id)}
                onClick={() => {
                  // Land any commit animation before switching, so the delayed
                  // swipe target cannot override the tapped tab.
                  swipe.interrupt();
                  onTab(item.id);
                }}
              >
                <Icon size={22} strokeWidth={active ? 2.1 : 1.8} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      )}

      {rightMounted && (
        <div
          className={`mobile-right-sheet${rightClosing ? ' is-closing' : ''}`}
          inert={rightClosing || undefined}
          aria-hidden={rightClosing || undefined}
        >
          {right}
        </div>
      )}
    </div>
  );
}

interface ChatHeadProps {
  title: string;
  pendingCount: number;
  /** Live, session-owned work; shown as the badge on the workbench toggle. */
  runningTasks: number;
  rightOpen: boolean;
  session: SessionSummary | null;
  /** Registered runtimes; the session menu reads their declared features. */
  backends: AgentBackendInfo[] | null;
  relocateProjects?: readonly ProjectInfo[];
  onRelocate?: (projectPath: string) => void;
  onBack: () => void;
  onToggleRight: () => void;
  /** Opens the workbench straight on its tasks tab, like the desktop count. */
  onOpenTasks?: () => void;
  onOpenPending: () => void;
  onFind?: () => void;
  onRename: (title: string) => void;
  onCopyId: () => void;
  onOpenInNewWindow: () => void;
  onFork: () => void;
  onExportMarkdown: () => void;
  onExportHtml: () => void;
  onTogglePin: () => void;
  onToggleUnread?: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
}

/** Compact navigation bar for a conversation. The title is the back target's
    neighbour, not a large heading: the transcript still owns the screen. */
export function MobileChatHeader({
  title,
  pendingCount,
  runningTasks,
  rightOpen,
  session,
  backends,
  relocateProjects,
  onRelocate,
  onBack,
  onToggleRight,
  onOpenTasks,
  onOpenPending,
  onFind,
  onRename,
  onCopyId,
  onOpenInNewWindow,
  onFork,
  onExportMarkdown,
  onExportHtml,
  onTogglePin,
  onToggleUnread,
  onToggleArchive,
  onDelete,
}: ChatHeadProps) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [value, setValue] = useState(title);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cancelledRef = useRef(false);
  const doubleTap = useHeaderDoubleTap();

  useEffect(() => {
    if (!renaming) setValue(title);
  }, [title, renaming]);

  useEffect(() => {
    if (!renaming) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [renaming]);

  const submitRename = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setValue(title);
      return;
    }
    const next = value.trim();
    setRenaming(false);
    if (next && next !== title) onRename(next);
    else setValue(title);
  };

  return (
    <header className="mobile-nav-head is-centered" {...doubleTap}>
      <button type="button" className="mobile-head-btn" aria-label={t`返回会话`} onClick={onBack}>
        <ChevronLeftIcon size={22} />
      </button>
      {renaming ? (
        <input
          ref={inputRef}
          className="mobile-nav-title mobile-nav-title-input"
          value={value}
          maxLength={200}
          aria-label={t`重命名会话`}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              submitRename();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              cancelledRef.current = true;
              setRenaming(false);
              setValue(title);
            }
          }}
          onBlur={submitRename}
        />
      ) : (
        <div className="mobile-nav-title">{title || t`会话`}</div>
      )}
      <div className="mobile-head-actions">
        {pendingCount > 0 && (
          <button
            type="button"
            className="mobile-pending"
            aria-label={t`${pendingCount} 个待处理`}
            onClick={onOpenPending}
          >
            {pendingCount > 99 ? '99+' : pendingCount}
          </button>
        )}
        {session && (
          <button
            type="button"
            className="mobile-head-btn"
            aria-label={t`会话操作`}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setMenu({ x: rect.right, y: rect.bottom + 4 });
            }}
          >
            <MenuIcon size={20} />
          </button>
        )}
        {session && (
          <button
            type="button"
            className={`mobile-head-btn${rightOpen ? ' active' : ''}`}
            aria-label={runningTasks > 0 ? t`辅助侧栏，${runningTasks} 个后台任务运行中` : t`辅助侧栏`}
            aria-pressed={rightOpen}
            onClick={() => {
              if (runningTasks > 0 && onOpenTasks) onOpenTasks();
              else onToggleRight();
            }}
          >
            <PanelRightIcon size={20} />
            {runningTasks > 0 && (
              <span className="mobile-head-badge" aria-hidden="true">
                {runningTasks > 99 ? '99+' : runningTasks}
                <RunningRing className="mobile-head-badge-ring" />
              </span>
            )}
          </button>
        )}
      </div>

      {session && menu && (
        <SessionMenu
          session={session}
          backends={backends}
          x={menu.x}
          y={menu.y}
          alignRight
          sheet
          onClose={() => setMenu(null)}
          onFind={
            onFind
              ? () => {
                  setMenu(null);
                  onFind();
                }
              : undefined
          }
          onRename={() => {
            setMenu(null);
            cancelledRef.current = false;
            setValue(title);
            setRenaming(true);
          }}
          onCopyId={() => {
            setMenu(null);
            onCopyId();
          }}
          onOpenInNewWindow={() => {
            setMenu(null);
            onOpenInNewWindow();
          }}
          onFork={() => {
            setMenu(null);
            onFork();
          }}
          onExportMarkdown={() => {
            setMenu(null);
            onExportMarkdown();
          }}
          onExportHtml={() => {
            setMenu(null);
            onExportHtml();
          }}
          onTogglePin={() => {
            setMenu(null);
            onTogglePin();
          }}
          onToggleUnread={
            onToggleUnread
              ? () => {
                  setMenu(null);
                  onToggleUnread();
                }
              : undefined
          }
          onToggleArchive={() => {
            setMenu(null);
            onToggleArchive();
          }}
          onDelete={() => {
            setMenu(null);
            onDelete();
          }}
          relocateProjects={relocateProjects}
          onRelocate={
            onRelocate
              ? (projectPath) => {
                  setMenu(null);
                  onRelocate(projectPath);
                }
              : undefined
          }
        />
      )}
    </header>
  );
}

interface DetailHeadProps {
  title: string;
  onBack: () => void;
  actions?: ReactNode;
}

/** Back bar for a pushed page that has no conversation actions. */
export function MobileDetailHeader({ title, onBack, actions }: DetailHeadProps) {
  const doubleTap = useHeaderDoubleTap();
  return (
    <header className="mobile-nav-head is-centered" {...doubleTap}>
      <button type="button" className="mobile-head-btn" aria-label={t`返回`} onClick={onBack}>
        <ChevronLeftIcon size={22} />
      </button>
      <div className="mobile-nav-title">{title}</div>
      <div className="mobile-head-actions">{actions}</div>
    </header>
  );
}

interface RootHeadProps {
  title: string;
  /** Left slot for a page-level toggle; the centre title stays put. */
  leading?: ReactNode;
  actions?: ReactNode;
}

/**
 * Compact bar for a root destination. Every page uses the same left / middle /
 * right slots; the empty left slot is what keeps the title exactly on the
 * viewport's centre line. A large title would spend the first screenful of a
 * phone on a heading that scrolls away; the list is the page.
 */
export function MobileRootHeader({ title, leading, actions }: RootHeadProps) {
  const doubleTap = useHeaderDoubleTap();
  return (
    <header className="mobile-root-head" {...doubleTap}>
      {leading ? (
        <div className="mobile-root-leading">{leading}</div>
      ) : (
        <span className="mobile-head-slot" aria-hidden="true" />
      )}
      <h1>{title}</h1>
      {actions ? <div className="mobile-root-actions">{actions}</div> : null}
    </header>
  );
}
