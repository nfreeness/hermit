import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { CheckIcon, ChevronRight } from '../Icons';
import { PopoverLayer } from './PopoverLayer';

interface MenuRowProps {
  icon: ReactNode;
  label: string;
  shortcut?: string;
  /** Destructive rows read red in the phone sheet; the popover keeps its tone. */
  danger?: boolean;
  disabled?: boolean;
  /** Marks the current choice, as in a section flyout flattened into a sheet. */
  checked?: boolean;
  onClick: () => void;
}

export function MenuRow({ icon, label, shortcut, danger, disabled, checked, onClick }: MenuRowProps) {
  return (
    <button
      role="menuitem"
      className={`session-menu-row${danger ? ' is-danger' : ''}`}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
      <span className="ctx-menu-label">{label}</span>
      {checked ? <CheckIcon size={14} /> : null}
      {shortcut ? <span className="ctx-menu-shortcut">{shortcut}</span> : null}
    </button>
  );
}

export interface SubmenuEntry {
  key: string;
  icon: ReactNode;
  label: string;
  checked?: boolean;
  /** Draw a hairline above this entry, splitting groups inside one flyout. */
  separatorBefore?: boolean;
  onSelect: () => void;
}

interface SubmenuProps {
  icon: ReactNode;
  label: string;
  items: readonly SubmenuEntry[];
}

/**
 * One nested row group inside a context menu. The panel reuses the `.ctx-menu`
 * surface, so a new submenu only needs entries; it inherits row rhythm, hover,
 * separators and dark-mode colours from the shared menu styles.
 */
export function Submenu({ icon, label, items }: SubmenuProps) {
  const [open, setOpen] = useState(false);
  const [flipped, setFlipped] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  // Hover opens the panel without stealing focus; ArrowRight moves into it.
  const focusOnOpen = useRef(false);

  const show = () => {
    window.clearTimeout(hideTimer.current);
    setOpen(true);
  };
  const hide = () => {
    window.clearTimeout(hideTimer.current);
    setOpen(false);
  };
  const scheduleHide = () => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      // Focus may have moved into the panel during the delay (ArrowRight).
      if (panelRef.current?.contains(document.activeElement)) return;
      setOpen(false);
    }, 120);
  };
  /**
   * The panel is portaled beside the trigger, so moving between them crosses
   * DOM roots. Ignore leaves that land on either surface (or that happen while
   * the panel mounts under a stationary pointer), otherwise the panel opens,
   * schedules a hide, and flickers shut until the pointer moves again.
   */
  const handlePointerLeave = (event: ReactPointerEvent<HTMLElement>) => {
    // Touch taps emit pointerleave too; only a real mouse should close the
    // panel, otherwise nested entries are unreachable on phones.
    if (event.pointerType !== 'mouse') return;
    if (panelRef.current?.contains(document.activeElement)) return;
    const related = event.relatedTarget;
    if (related instanceof Node && (triggerRef.current?.contains(related) || panelRef.current?.contains(related))) {
      return;
    }
    const inside = (rect: DOMRect | undefined) => {
      if (!rect) return false;
      return (
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      );
    };
    if (inside(triggerRef.current?.getBoundingClientRect()) || inside(panelRef.current?.getBoundingClientRect())) {
      return;
    }
    scheduleHide();
  };

  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  // The panel exists only after this commit, so focus from an effect rather
  // than the key handler's animation frame.
  useEffect(() => {
    if (!open || !focusOnOpen.current) return;
    focusOnOpen.current = false;
    panelRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, [open]);

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      if (open) {
        panelRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
      } else {
        focusOnOpen.current = true;
        setOpen(true);
      }
    } else if (event.key === 'ArrowLeft' && open) {
      event.preventDefault();
      hide();
    }
  };

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      hide();
      triggerRef.current?.focus();
    }
  };

  return (
    <div className="ctx-menu-sub" role="none" onPointerEnter={show} onPointerLeave={handlePointerLeave}>
      <button
        ref={triggerRef}
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (!open) setOpen(true);
        }}
        onKeyDown={onTriggerKeyDown}
      >
        {icon}
        <span className="ctx-menu-label">{label}</span>
        <ChevronRight size={14} className={`ctx-menu-chevron${flipped ? ' is-flipped' : ''}`} />
      </button>
      {open && (
        <PopoverLayer
          anchor={triggerRef.current}
          placement="right-start"
          gap={-5}
          alignOffset={-5}
          maxWidth={300}
          maxHeight={430}
          phonePlacement="floating"
          className="ctx-menu ctx-submenu"
          role="menu"
          aria-label={label}
          onKeyDown={onPanelKeyDown}
          onPointerEnter={show}
          onPointerLeave={handlePointerLeave}
          panelRef={panelRef}
          onPlaced={(next) => setFlipped(next.startsWith('left'))}
        >
          {items.map((item) => (
            <Fragment key={item.key}>
              {item.separatorBefore ? <div className="ctx-sep" role="separator" /> : null}
              <button role="menuitem" onClick={item.onSelect}>
                {item.icon}
                <span className="ctx-menu-label">{item.label}</span>
                {item.checked ? <CheckIcon size={14} /> : null}
              </button>
            </Fragment>
          ))}
        </PopoverLayer>
      )}
    </div>
  );
}
