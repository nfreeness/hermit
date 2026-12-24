import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { ComponentProps, RefObject } from 'react';
import { useOverlayBack } from '../../utils/overlayBack';
import { captureDialogGhost, createGhostSlot, overlayGhostRegistry, type GhostSlot } from './overlayGhost';

interface Props extends Omit<ComponentProps<'div'>, 'role'> {
  /** Accessible name. Omit when the panel labels itself with `aria-labelledby`. */
  label?: string;
  /** Extra class on the scrim (e.g. `confirm-scrim` for stacking order). */
  scrimClassName?: string;
  /** Element to focus when this dialog is the top one (e.g. a safe default). */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Callers that own their own phone history entry can opt out. */
  backGuard?: boolean;
  onClose: () => void;
}

/*
 * Modal stack. Only the top dialog owns Escape, Tab and scrim dismissal, so a
 * second dialog opened on top of the first can never close both at once. The
 * lower one keeps its DOM (and typed state) but is hidden from assistive tech.
 */
const stack: symbol[] = [];
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify() {
  for (const listener of listeners) listener();
}

// Phone action sheets are modal too, but they are not `Dialog`s: they portal a
// scrim and a panel instead of joining the stack above. They still hold the
// shortcut gate so ⌘K cannot open the palette underneath a sheet.
let sheets = 0;

/** Register a non-Dialog modal surface for the shortcut gate. Returns cleanup. */
export function holdModalOpen(): () => void {
  sheets += 1;
  return () => {
    sheets = Math.max(0, sheets - 1);
  };
}

/**
 * Whether a modal is on screen. Global shortcuts consult this so ⌘B or ⌘N
 * cannot rearrange the page underneath a dialog that is waiting for an answer.
 */
export function isDialogOpen(): boolean {
  return stack.length > 0 || sheets > 0;
}

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

function focusablesIn(panel: HTMLElement) {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) => element.getClientRects().length > 0,
  );
}

/**
 * Scrim + dialog panel. The surface contract is `.hm-dialog` in
 * `styles/controls.css`; dialog-specific width/padding/radius stay on the
 * `className` the caller passes.
 *
 * Behaviour owned here, so callers don't repeat it:
 * - Escape closes only the top dialog (capture phase, so a page-level Escape
 *   such as "leave settings" doesn't fire in the same keystroke).
 * - Tab cycles inside the panel; focus moves in on open and back to the opener
 *   on close.
 * - A press that starts on the scrim closes the top dialog; presses inside the
 *   panel never bubble out.
 */
export function Dialog({
  label,
  scrimClassName,
  initialFocus,
  backGuard = true,
  onClose,
  className,
  children,
  ...rest
}: Props) {
  const panelRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const ghostSlot = useRef<GhostSlot | null>(null);
  const [token] = useState(() => Symbol('dialog'));

  // Capture the visual exit before React detaches the portal. Real behaviour
  // (modal stack, focus, Escape/Tab, outside press) is already cleaned up by
  // the effects below; the ghost only fades what was on screen for a moment.
  useLayoutEffect(() => {
    const slot = createGhostSlot(overlayGhostRegistry, 'dialog');
    ghostSlot.current = slot;
    slot.reset();
    return () => {
      slot.attach(captureDialogGhost(scrimRef.current, panelRef.current));
      ghostSlot.current = null;
    };
  }, []);
  // The phone's system back dismisses the top dialog before it touches the
  // page underneath. Search owns an entry of its own and opts out.
  useOverlayBack(backGuard, onClose);
  const top = useSyncExternalStore(subscribe, () => stack[stack.length - 1] === token);
  const wasTop = useRef(false);

  useEffect(() => {
    stack.push(token);
    notify();
    return () => {
      const index = stack.indexOf(token);
      if (index >= 0) stack.splice(index, 1);
      notify();
    };
  }, [token]);

  // Hand focus back to whatever opened the dialog. By the time this cleanup
  // runs the panel is gone, so focus is on <body>; anything else means the user
  // (or a newer dialog) already moved it, and we leave it alone.
  useEffect(() => {
    const opener = document.activeElement;
    return () => {
      if (document.activeElement !== document.body) return;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    if (!top) {
      wasTop.current = false;
      return;
    }
    if (wasTop.current) return;
    wasTop.current = true;
    const panel = panelRef.current;
    if (!panel) return;
    // A child with `autoFocus` has already claimed focus; don't steal it.
    if (panel.contains(document.activeElement)) return;
    const preferred = initialFocus?.current;
    if (preferred && !preferred.hasAttribute('disabled')) {
      preferred.focus();
      return;
    }
    (focusablesIn(panel)[0] ?? panel).focus();
  }, [top, initialFocus]);

  useEffect(() => {
    if (!top) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const panel = panelRef.current;
      if (!panel) return;
      const items = focusablesIn(panel);
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (!panel.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [top, onClose]);

  // The panel is fixed to the viewport, so it must not live under an ancestor
  // that creates a containing block. The phone shell's swipe track is one:
  // every tab page sits in a `translate3d` strip, which would pin this scrim
  // to that column and push it off-screen. The body is the one place where
  // `position: fixed` means what it says on every shell.
  return createPortal(
    <div
      ref={scrimRef}
      className={scrimClassName ? `modal-scrim ${scrimClassName}` : 'modal-scrim'}
      onMouseDown={(event) => {
        if (top && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-hidden={top ? undefined : true}
        tabIndex={-1}
        className={className ? `hm-dialog ${className}` : 'hm-dialog'}
        {...rest}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
