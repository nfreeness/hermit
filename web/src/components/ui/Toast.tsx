import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Notice, type NoticeTone } from './Notice';

export type ToastTone = 'info' | 'error' | 'success';

export interface ToastOptions {
  tone?: ToastTone;
  dismissible?: boolean;
}

export type ToastNotify = (message: string, options?: ToastOptions) => void;

interface ToastAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

export interface ToastContent {
  /** Rich text lets an action read as a link inside the sentence. */
  message: ReactNode;
  /** Errors announce as alerts; results announce as status. */
  tone?: ToastTone;
  icon?: ReactNode;
  actions?: ToastAction[];
  /** Overrides the auto-dismiss delay in ms. */
  duration?: number;
  /** Show the close button for a non-error toast whose actions live inside the message. */
  dismissible?: boolean;
}

interface Props extends Omit<ToastContent, 'message'> {
  message: ReactNode | null;
  /** `floating` is the pill over the app; `inline` stays in flow. */
  placement?: 'floating' | 'inline';
  /** Changes when the same message is shown again; replays the enter animation. */
  nonce?: number;
  onDismiss?: () => void;
  className?: string;
}

interface Snapshot {
  message: ReactNode;
  tone: ToastTone;
  icon?: ReactNode;
  actions?: ToastAction[];
  placement: 'floating' | 'inline';
  duration?: number;
  dismissible?: boolean;
  className?: string;
  nonce?: number;
}

const EXIT_MS = 160;

function noticeTone(tone: ToastTone): NoticeTone {
  if (tone === 'error') return 'danger';
  if (tone === 'success') return 'success';
  return 'neutral';
}

/**
 * Transient feedback. Owns the auto-dismiss timer so callers only keep the
 * message state, the live-region role so every toast reads the same to
 * assistive tech, and the exit delay so hiding animates instead of popping.
 * The visible surface is the shared `Notice`; the wrapper only places and
 * animates it (`.hm-toast` in controls.css).
 */
export function Toast({
  message,
  tone = 'info',
  icon,
  actions,
  placement = 'floating',
  duration,
  dismissible,
  nonce,
  onDismiss,
  className,
}: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() =>
    message ? { message, tone, icon, actions, placement, duration, dismissible, className, nonce } : null,
  );
  const [leaving, setLeaving] = useState(false);
  const visibleRef = useRef(Boolean(message));
  // Callers pass an inline dismiss handler, so the timer must not depend on it:
  // a re-render would otherwise restart the countdown forever.
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    if (message) {
      visibleRef.current = true;
      setSnapshot({ message, tone, icon, actions, placement, duration, dismissible, className, nonce });
      setLeaving(false);
      return;
    }
    if (!visibleRef.current) return;
    visibleRef.current = false;
    setLeaving(true);
    const timer = window.setTimeout(() => {
      setSnapshot(null);
      setLeaving(false);
    }, EXIT_MS);
    return () => window.clearTimeout(timer);
    // The snapshot is refreshed on identity changes only; icon/actions are
    // owned by the state that produced the message and do not change in place.
  }, [message, nonce]);

  useEffect(() => {
    if (!snapshot || leaving) return;
    const delay = duration ?? snapshot.duration ?? (snapshot.actions?.length ? 8000 : 4200);
    const timer = window.setTimeout(() => dismissRef.current?.(), delay);
    return () => window.clearTimeout(timer);
  }, [snapshot, leaving, duration]);

  if (!snapshot) return null;

  const classes = [
    'hm-toast',
    `tone-${snapshot.tone}`,
    snapshot.tone === 'error' ? 'is-error' : '',
    snapshot.placement === 'floating' ? 'is-floating' : '',
    leaving ? 'is-leaving' : '',
    snapshot.className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const runAction = (action: ToastAction) => {
    dismissRef.current?.();
    action.onClick();
  };

  // Only dismissible when closing is a real choice: errors (may be important
  // enough to clear), action toasts (undo/refresh) and inline-action toasts
  // opted in by the caller. Auto-fading success and info toasts do not get an X.
  const showDismiss =
    Boolean(onDismiss) &&
    (snapshot.tone === 'error' || Boolean(snapshot.actions?.length) || Boolean(snapshot.dismissible));

  return (
    <div
      key={`${typeof snapshot.message === 'string' ? snapshot.message : ''}:${snapshot.nonce ?? 0}`}
      className={classes}
    >
      <Notice
        tone={noticeTone(snapshot.tone)}
        icon={snapshot.icon}
        actions={snapshot.actions?.map((action) => ({
          label: action.label,
          disabled: action.disabled,
          onClick: () => runAction(action),
        }))}
        onDismiss={showDismiss ? () => dismissRef.current?.() : undefined}
        floating
      >
        <span className="hm-toast-message">{snapshot.message}</span>
      </Notice>
    </div>
  );
}
