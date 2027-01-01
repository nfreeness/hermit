import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { Dialog } from '../ui/Dialog';
import { PopoverLayer } from '../ui/PopoverLayer';
import { Tip } from '../ui/Tooltip';
import { CheckIcon, GripVerticalIcon, LayoutGridIcon, RotateCcwIcon, SlidersHorizontalIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import { DEFAULT_SIDEBAR_NAV_HIDDEN, DEFAULT_SIDEBAR_NAV_ORDER } from '@hermit/protocol';

export interface SidebarNavItem {
  id: string;
  label: string;
  icon: ReactNode;
  active: boolean;
  onClick: () => void;
  onPreload?: () => void;
}

interface Props {
  /** Every registered destination, keyed by id. */
  items: readonly SidebarNavItem[];
  /** Resolved shared order (all destinations, visible or hidden). */
  order: readonly string[];
  /** Resolved hidden destination ids. */
  hidden: ReadonlySet<string>;
  /** Applies one edit immediately; closing the customizer only dismisses it. */
  onSave: (order: string[], hidden: string[]) => void;
  /** Called after a destination was chosen (dismiss a floating sheet). */
  onNavigate?: () => void;
}

const OPEN_DELAY_MS = 90;
const CLOSE_DELAY_MS = 160;

function reorderList(order: readonly string[], source: string, target: string, after: boolean): string[] {
  if (source === target) return [...order];
  const next = order.filter((id) => id !== source);
  const targetIndex = next.indexOf(target);
  if (targetIndex < 0) return [...order];
  next.splice(after ? targetIndex + 1 : targetIndex, 0, source);
  return next;
}

type DropTarget = { id: string; after: boolean } | null;

function SidebarMore({
  hiddenItems,
  onCustomize,
  onNavigate,
}: {
  hiddenItems: readonly SidebarNavItem[];
  onCustomize: () => void;
  onNavigate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const [sticky, setSticky] = useState(false);
  const stickyRef = useRef(sticky);
  stickyRef.current = sticky;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const keyboardOpen = useRef(false);
  const moreActive = hiddenItems.some((item) => item.active);

  const clearTimers = () => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  };

  useEffect(() => clearTimers, []);

  const show = (next: boolean, nextSticky = false) => {
    clearTimers();
    stickyRef.current = nextSticky;
    setSticky(nextSticky);
    openRef.current = next;
    setOpen(next);
  };

  const scheduleOpen = () => {
    if (openRef.current) {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
      return;
    }
    if (openTimer.current !== null) return;
    openTimer.current = window.setTimeout(() => {
      openTimer.current = null;
      keyboardOpen.current = false;
      show(true, false);
    }, OPEN_DELAY_MS);
  };

  const scheduleClose = () => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    openTimer.current = null;
    if (!openRef.current || stickyRef.current || closeTimer.current !== null) return;
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      show(false, false);
    }, CLOSE_DELAY_MS);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      show(false, false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      show(false, false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !keyboardOpen.current) return;
    const first = panelRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus();
  }, [open]);

  const toggle = (fromKeyboard: boolean) => {
    // A hover-opened menu pins itself on the first click instead of toggling
    // shut under the pointer; a pinned menu closes on the next click.
    if (openRef.current && stickyRef.current) {
      show(false, false);
      return;
    }
    keyboardOpen.current = fromKeyboard;
    show(true, true);
  };

  const choose = (item: SidebarNavItem) => {
    show(false, false);
    item.onClick();
    onNavigate?.();
  };

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const menuItems = Array.from(panelRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []).filter(
      (node) => !node.hasAttribute('disabled'),
    );
    if (menuItems.length === 0) return;
    event.preventDefault();
    const index = menuItems.indexOf(document.activeElement as HTMLElement);
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const next =
      index < 0 ? (delta > 0 ? 0 : menuItems.length - 1) : (index + delta + menuItems.length) % menuItems.length;
    menuItems[next]?.focus();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`sidebar-nav-row sidebar-more-btn${moreActive ? ' active' : ''}${open ? ' open' : ''}`}
        data-nav-id="more"
        aria-label={t`更多`}
        aria-haspopup="menu"
        aria-expanded={open}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') scheduleOpen();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') scheduleClose();
        }}
        onClick={() => toggle(false)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
            event.preventDefault();
            keyboardOpen.current = true;
            show(true, true);
          } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            toggle(true);
          } else if (event.key === 'Escape') {
            show(false, false);
          }
        }}
      >
        <span className="sidebar-nav-icon">
          <LayoutGridIcon size={16} />
        </span>
        <span>{t`更多`}</span>
      </button>
      {open && (
        <PopoverLayer
          anchor={triggerRef.current}
          placement="right-start"
          gap={2}
          padding={8}
          maxWidth={240}
          maxHeight={420}
          className="sidebar-more-menu"
          role="menu"
          aria-label={t`更多`}
          panelRef={panelRef}
          onPointerEnter={clearTimers}
          onPointerLeave={scheduleClose}
          onKeyDown={onPanelKeyDown}
        >
          {hiddenItems.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className={`sidebar-more-item${item.active ? ' active' : ''}`}
              data-nav-id={item.id}
              aria-label={item.label}
              onPointerEnter={item.onPreload}
              onFocus={item.onPreload}
              onClick={() => choose(item)}
            >
              <span className="sidebar-nav-icon">{item.icon}</span>
              <span>{item.label}</span>
              {item.active && <CheckIcon size={14} className="sidebar-more-check" />}
            </button>
          ))}
          {hiddenItems.length > 0 && <div className="sidebar-more-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className="sidebar-more-item"
            aria-label={t`自定义侧栏`}
            onClick={() => {
              show(false, false);
              onCustomize();
            }}
          >
            <span className="sidebar-nav-icon">
              <SlidersHorizontalIcon size={16} />
            </span>
            <span>{t`自定义侧栏`}</span>
          </button>
        </PopoverLayer>
      )}
    </>
  );
}

interface CustomizeAnchor {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
}

/**
 * Anchor the customizer over the destination rows it replaces. The floating
 * sidebar and narrow window change that column's geometry, so measure the
 * rendered nav instead of assuming the docked width.
 */
function measureCustomizeAnchor(): CustomizeAnchor {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const nav = document.querySelector<HTMLElement>('.sidebar-views');
  const rect = nav?.getBoundingClientRect();
  const usable = Boolean(rect && rect.width >= 80 && rect.right > 0 && rect.left < viewportWidth);
  const width = Math.min(
    Math.min(usable && rect ? Math.max(rect.width, 236) : 260, 360),
    Math.max(0, viewportWidth - 16),
  );
  const rawLeft = usable && rect ? rect.left : (viewportWidth - width) / 2;
  const left = Math.max(8, Math.min(rawLeft, viewportWidth - width - 8));
  const rawTop = usable && rect ? rect.top : 8;
  const top = Math.max(8, Math.min(rawTop, viewportHeight - 168));
  return { left, top, width, maxHeight: Math.max(160, viewportHeight - top - 12) };
}

function SidebarNavCustomize({
  items,
  itemsById,
  order,
  hidden,
  onSave,
  onClose,
}: {
  items: readonly SidebarNavItem[];
  itemsById: ReadonlyMap<string, SidebarNavItem>;
  order: readonly string[];
  hidden: ReadonlySet<string>;
  onSave: (order: string[], hidden: string[]) => void;
  onClose: () => void;
}) {
  const [anchor, setAnchor] = useState<CustomizeAnchor>(measureCustomizeAnchor);
  const draggingRef = useRef(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const draggingIdRef = useRef<string | null>(null);
  draggingIdRef.current = draggingId;
  const [drop, setDrop] = useState<DropTarget>(null);
  const dropRef = useRef<DropTarget>(null);
  dropRef.current = drop;
  const droppedRef = useRef(false);
  const justDraggedRef = useRef(false);

  useLayoutEffect(() => {
    const sync = () => setAnchor(measureCustomizeAnchor());
    sync();
    window.addEventListener('resize', sync);
    const nav = document.querySelector<HTMLElement>('.sidebar-views');
    const observer = nav && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => sync()) : null;
    if (nav) observer?.observe(nav);
    return () => {
      window.removeEventListener('resize', sync);
      observer?.disconnect();
    };
  }, []);

  const allOrder = useMemo(() => allOrderFrom(order, items, itemsById), [order, items, itemsById]);
  const hiddenList = useMemo(() => [...hidden].sort(), [hidden]);

  const isVisible = (id: string) => !hidden.has(id);

  const commit = (nextOrder: readonly string[], nextHidden: ReadonlySet<string>) => {
    onSave([...nextOrder], [...nextHidden].sort());
  };

  const toggle = (id: string) => {
    if (justDraggedRef.current) return;
    const next = new Set(hiddenList);
    if (isVisible(id)) next.add(id);
    else next.delete(id);
    commit(allOrder, next);
  };

  const moveBy = (id: string, direction: -1 | 1) => {
    const index = allOrder.indexOf(id);
    const target = allOrder[index + direction];
    if (!target) return;
    commit(reorderList(allOrder, id, target, direction > 0), new Set(hiddenList));
  };

  const clearDrag = () => {
    draggingRef.current = false;
    draggingIdRef.current = null;
    setDraggingId(null);
    setDrop(null);
    dropRef.current = null;
    window.setTimeout(() => {
      justDraggedRef.current = false;
    }, 0);
  };

  const finishDrag = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const source = draggingIdRef.current;
    if (!source) return;
    const target = dropRef.current;
    droppedRef.current = true;
    draggingRef.current = false;
    clearDrag();
    justDraggedRef.current = true;
    if (target && target.id !== source) {
      commit(reorderList(allOrder, source, target.id, target.after), new Set(hiddenList));
    }
  };

  const cancelDrag = () => {
    if (droppedRef.current) {
      droppedRef.current = false;
      return;
    }
    clearDrag();
  };

  return (
    <Dialog
      label={t`自定义侧栏`}
      className="sidebar-nav-customize"
      scrimClassName="sidebar-nav-customize-scrim"
      style={{
        left: anchor.left,
        top: anchor.top,
        width: anchor.width,
        maxHeight: anchor.maxHeight,
      }}
      onClose={onClose}
    >
      <div className="sidebar-nav-customize-head">
        <h2>{t`自定义侧栏`}</h2>
        <button type="button" className="sidebar-nav-done" onClick={onClose} aria-label={t`完成`}>
          {t`完成`}
        </button>
      </div>
      <div className="sidebar-nav-customize-list">
        {allOrder.map((id) => {
          const item = itemsById.get(id);
          if (!item) return null;
          const visible = isVisible(id);
          const isDrop = drop?.id === id && draggingId !== null && draggingId !== id;
          return (
            <div
              key={id}
              role="checkbox"
              aria-checked={visible}
              aria-label={item.label}
              data-nav-id={id}
              tabIndex={0}
              draggable
              className={`sidebar-nav-customize-row${visible ? ' checked' : ''}${
                draggingId === id ? ' dragging' : ''
              }${isDrop ? (drop?.after ? ' drop-after' : ' drop-before') : ''}`}
              onClick={() => toggle(id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  toggle(id);
                }
              }}
              onDragStart={(event) => {
                droppedRef.current = false;
                draggingRef.current = true;
                draggingIdRef.current = id;
                setDraggingId(id);
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', id);
                // A single row drag image is enough; the browser's default
                // snapshot of the whole row is already the right size.
              }}
              onDragOver={(event) => {
                if (!draggingIdRef.current) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                const rect = event.currentTarget.getBoundingClientRect();
                const after = event.clientY > rect.top + rect.height / 2;
                if (dropRef.current?.id === id && dropRef.current.after === after) return;
                const next = { id, after };
                dropRef.current = next;
                setDrop(next);
              }}
              onDrop={finishDrag}
              onDragEnd={cancelDrag}
            >
              <span className="sidebar-nav-check" aria-hidden>
                {visible && <CheckIcon size={12} />}
              </span>
              <span className="sidebar-nav-icon">{item.icon}</span>
              <span className="sidebar-nav-customize-label">{item.label}</span>
              <Tip text={t`拖动排序：${item.label}`} side="right">
                <button
                  type="button"
                  className="sidebar-nav-grip"
                  aria-label={t`拖动排序：${item.label}`}
                  aria-keyshortcuts="ArrowUp ArrowDown"
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                      event.preventDefault();
                      event.stopPropagation();
                      moveBy(id, event.key === 'ArrowUp' ? -1 : 1);
                    }
                  }}
                >
                  <GripVerticalIcon size={16} />
                </button>
              </Tip>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="sidebar-nav-reset"
        aria-label={t`恢复默认`}
        onClick={() => {
          commit(allOrderFrom(DEFAULT_SIDEBAR_NAV_ORDER, items, itemsById), new Set(DEFAULT_SIDEBAR_NAV_HIDDEN));
        }}
      >
        <RotateCcwIcon size={14} />
        <span>{t`恢复默认`}</span>
      </button>
    </Dialog>
  );
}

function allOrderFrom(
  order: readonly string[],
  items: readonly SidebarNavItem[],
  itemsById: ReadonlyMap<string, SidebarNavItem>,
): string[] {
  const out = order.filter((id) => itemsById.has(id));
  for (const item of items) if (!out.includes(item.id)) out.push(item.id);
  return out;
}

export function SidebarNav({ items, order, hidden, onSave, onNavigate }: Props) {
  const [customizing, setCustomizing] = useState(false);
  const itemsById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const orderedItems = useMemo(
    () => order.map((id) => itemsById.get(id)).filter((item): item is SidebarNavItem => Boolean(item)),
    [order, itemsById],
  );
  const visibleItems = orderedItems.filter((item) => !hidden.has(item.id));
  const hiddenItems = orderedItems.filter((item) => hidden.has(item.id));

  return (
    <>
      {visibleItems.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`sidebar-nav-row${item.active ? ' active' : ''}`}
          data-nav-id={item.id}
          aria-label={item.label}
          aria-current={item.active ? 'page' : undefined}
          onPointerEnter={item.onPreload}
          onClick={() => {
            item.onClick();
            onNavigate?.();
          }}
        >
          <span className="sidebar-nav-icon">{item.icon}</span>
          <span>{item.label}</span>
        </button>
      ))}
      <SidebarMore hiddenItems={hiddenItems} onCustomize={() => setCustomizing(true)} onNavigate={onNavigate} />
      {customizing && (
        <SidebarNavCustomize
          items={items}
          itemsById={itemsById}
          order={order}
          hidden={hidden}
          onSave={onSave}
          onClose={() => setCustomizing(false)}
        />
      )}
    </>
  );
}
