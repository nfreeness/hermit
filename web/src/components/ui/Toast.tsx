import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { XIcon } from '../Icons';
import { t } from '@lingui/core/macro';

export type ToastTone = 'info' | 'error' | 'success';

export interface ToastAction {
  label: string;
  onClick: () => void;
  /** `primary` is the dark pill, used for the decision the toast recommends. */
  tone?: 'ghost' | 'primary';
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
  className?: string;
  nonce?: number;
}

const EXIT_MS = 160;

/**
 * Transient feedback. Owns the auto-dismiss timer so callers only keep the
 * message state, the live-region role so every toast reads the same to
 * assistive tech, and the exit delay so hiding animates instead of popping.
 * Visual contract: `.hm-toast` + `tone-*` in controls.css.
 */
export function Toast({
  message,
  tone = 'info',
  icon,
  actions,
  placement = 'floating',
  duration,
  nonce,
  onDismiss,
  className,
}: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() =>
    message ? { message, tone, icon, actions, placement, duration, className, nonce } : null,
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
      setSnapshot({ message, tone, icon, actions, placement, duration, className, nonce });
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

  return (
    <div
      key={`${typeof snapshot.message === 'string' ? snapshot.message : ''}:${snapshot.nonce ?? 0}`}
      className={classes}
      role={snapshot.tone === 'error' ? 'alert' : 'status'}
      aria-live={snapshot.tone === 'error' ? 'assertive' : 'polite'}
    >
      {snapshot.icon && <span className="hm-toast-icon">{snapshot.icon}</span>}
      <span className="hm-toast-message">{snapshot.message}</span>
      {snapshot.actions && snapshot.actions.length > 0 && (
        <span className="hm-toast-actions">
          {snapshot.actions.map((action) => (
            <button
              key={action.label}
              type="button"
              className={`hm-toast-action ${action.tone === 'primary' ? 'is-primary' : ''}`}
              onClick={() => runAction(action)}
            >
              {action.label}
            </button>
          ))}
        </span>
      )}
      {onDismiss && (
        <button
          type="button"
          className="hm-toast-close"
          aria-label={t`关闭提示`}
          onClick={() => dismissRef.current?.()}
        >
          <XIcon size={14} />
        </button>
      )}
    </div>
  );
}
