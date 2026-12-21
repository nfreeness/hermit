import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { CheckIcon, ChevronDown } from '../Icons';
import { useOverlayBack } from '../../utils/overlayBack';
import { PopoverLayer } from './PopoverLayer';
import { isInsideFloatingLayer } from './floatingLayers';

interface SelectOption {
  value: string;
  label: string;
  /** A leading mark, such as a harness logo; the label stays the name. */
  icon?: ReactNode;
  /** Secondary line in the list only, for values that need disambiguating. */
  description?: string;
}

interface Props {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  /** Accessible name for the trigger and the option list. */
  label: string;
  /** Shown in place of the label while nothing is selected. */
  placeholder?: string;
  disabled?: boolean;
  /**
   * A header trigger that has no room for text: only the option's icon stays
   * on the trigger, while the list and the accessible name keep the labels.
   */
  iconOnly?: boolean;
  /** One step up, for a page toolbar that opens a page without a heading. */
  large?: boolean;
}

const MENU_GAP = 7;
const MENU_MIN_WIDTH = 190;
const MENU_MAX_WIDTH = 320;
const MENU_MAX_HEIGHT = 300;

/**
 * One dropdown for the whole app: the trigger copies the new-chat project
 * picker (content-width pill, 6px gap before a 12px chevron), and the list
 * reuses the shared menu surface from menus.css. The list renders in a portal
 * with fixed coordinates because settings cards clip their overflow.
 */
export function Select({
  value,
  options,
  onChange,
  label,
  placeholder,
  disabled,
  iconOnly = false,
  large = false,
}: Props) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** Only move focus into the list when it was opened from the keyboard. */
  const keyboardOpen = useRef(false);
  const selected = options.find((option) => option.value === value);

  // The list is a menu surface: a phone's back gesture dismisses it before the
  // settings page underneath.
  useOverlayBack(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || isInsideFloatingLayer(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Capture + stopPropagation: the settings page closes itself on Escape,
      // and one Escape should only dismiss the list, not leave the page.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const focusOption = (index: number) => {
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    if (!items || items.length === 0) return;
    const next = ((index % items.length) + items.length) % items.length;
    items[next].focus();
  };

  useEffect(() => {
    if (!open || !keyboardOpen.current) return;
    const index = Math.max(
      0,
      options.findIndex((option) => option.value === value),
    );
    const frame = requestAnimationFrame(() => focusOption(index));
    return () => cancelAnimationFrame(frame);
  }, [open, options, value]);

  const choose = (next: string) => {
    onChange(next);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    keyboardOpen.current = true;
    if (open) {
      // Already open (typically after a mouse click): jump straight to the
      // selected row instead of waiting for a state change that never comes.
      const index = Math.max(
        0,
        options.findIndex((option) => option.value === value),
      );
      focusOption(event.key === 'ArrowDown' ? index : index - 1);
      return;
    }
    setOpen(true);
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusOption(current + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusOption(current - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusOption(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusOption(items.length - 1);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <div className="ui-select">
      <button
        ref={triggerRef}
        type="button"
        className={`select-trigger${iconOnly ? ' is-icon-only' : ''}${large ? ' large' : ''}`}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={label}
        disabled={disabled}
        onClick={() => {
          keyboardOpen.current = false;
          setOpen((current) => !current);
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span className={`select-value${selected?.icon ? ' has-icon' : ''}${selected ? '' : ' is-placeholder'}`}>
          {selected?.icon}
          {!iconOnly && <span className="select-value-text">{selected?.label ?? (value || placeholder || '')}</span>}
        </span>
        {!iconOnly && <ChevronDown size={12} aria-hidden="true" />}
      </button>
      {open && (
        <PopoverLayer
          anchor={triggerRef.current}
          placement="bottom-start"
          gap={MENU_GAP}
          minWidth={MENU_MIN_WIDTH}
          minWidthFromAnchor
          maxWidth={MENU_MAX_WIDTH}
          maxHeight={MENU_MAX_HEIGHT}
          phonePlacement="floating"
          className="select-popover"
          role="listbox"
          aria-label={label}
          id={listId}
          tabIndex={-1}
          onKeyDown={onMenuKeyDown}
          panelRef={menuRef}
        >
          {options.map((option) => {
            const active = option.value === value;
            return (
              <button
                key={option.value || '__unset__'}
                type="button"
                role="option"
                aria-selected={active}
                tabIndex={-1}
                className={`select-option${active ? ' selected' : ''}`}
                onClick={() => choose(option.value)}
              >
                {option.icon}
                {option.description ? (
                  <span className="select-option-text">
                    <span className="select-option-label">{option.label}</span>
                    <span className="select-option-description">{option.description}</span>
                  </span>
                ) : (
                  <span>{option.label}</span>
                )}
                {active && <CheckIcon size={13} className="menu-check" />}
              </button>
            );
          })}
        </PopoverLayer>
      )}
    </div>
  );
}
