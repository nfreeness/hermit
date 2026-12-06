import { useEffect, useRef, useState, type ReactNode } from 'react';
import { EllipsisIcon } from '../Icons';
import { MenuRow } from './Menu';
import { PopoverLayer } from './PopoverLayer';
import { Sheet } from './Sheet';
import { isInsideFloatingLayer } from './floatingLayers';
import { usePhoneLayout } from '../../utils/media';
import { useOverlayBack } from '../../utils/overlayBack';
import { t } from '@lingui/core/macro';

interface RowMenuItem {
  key: string;
  label: string;
  icon: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/**
 * A row's secondary actions behind one "…" target. The phone gets the same
 * bottom sheet as conversation menus; the desktop gets the shared context-menu
 * surface. The row itself stays the primary target.
 */
export function RowMenu({ label = t`更多操作`, items }: { label?: string; items: RowMenuItem[] }) {
  const phone = usePhoneLayout();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // The phone's back gesture belongs to the Sheet; registering here as well
  // would stack two guards for one menu.
  useOverlayBack(open && !phone, () => setOpen(false));

  useEffect(() => {
    if (!open || phone) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || isInsideFloatingLayer(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab' && menuRef.current?.contains(document.activeElement)) {
        // Return focus before the item unmounts, then let the browser continue
        // the Tab from the trigger instead of dropping focus onto <body>.
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    // Focus that leaves the menu some other way (programmatic move, a dialog
    // taking over) closes it too, instead of leaving it floating.
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && (menuRef.current?.contains(next) || triggerRef.current?.contains(next))) {
        return;
      }
      setOpen(false);
    };
    const menu = menuRef.current;
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    menu?.addEventListener('focusout', onFocusOut);
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
      menu?.removeEventListener('focusout', onFocusOut);
    };
  }, [open, phone]);

  const run = (item: RowMenuItem) => {
    if (item.disabled) return;
    setOpen(false);
    // The menu item unmounts with the menu; return focus to the row's trigger
    // so the keyboard user stays where they were. A row that removes itself
    // (archive/delete) leaves a disconnected trigger, and the action takes
    // over focus.
    if (triggerRef.current?.isConnected) triggerRef.current.focus();
    item.onSelect();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="settings-row-menu"
        aria-label={label}
        aria-haspopup={phone ? 'dialog' : 'menu'}
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
      >
        <EllipsisIcon size={17} />
      </button>
      {open &&
        (phone ? (
          <Sheet title={label} label={label} onClose={() => setOpen(false)}>
            {items.map((item) => (
              <MenuRow
                key={item.key}
                icon={item.icon}
                label={item.label}
                danger={item.danger}
                disabled={item.disabled}
                onClick={() => run(item)}
              />
            ))}
          </Sheet>
        ) : (
          <PopoverLayer
            anchor={triggerRef.current}
            placement="bottom-end"
            gap={6}
            maxWidth={260}
            className="ctx-menu is-compact"
            role="menu"
            aria-label={label}
            panelRef={menuRef}
          >
            {items.map((item) => (
              <MenuRow
                key={item.key}
                icon={item.icon}
                label={item.label}
                danger={item.danger}
                disabled={item.disabled}
                onClick={() => run(item)}
              />
            ))}
          </PopoverLayer>
        ))}
    </>
  );
}
