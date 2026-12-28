import type { ComponentProps, ReactNode } from 'react';
import { t } from '@lingui/core/macro';
import { CheckIcon, InfoIcon, LoaderCircleIcon, WarningIcon, XIcon } from '../Icons';
import { Button } from './Button';

export type NoticeTone = 'neutral' | 'warning' | 'danger' | 'success';

export interface NoticeAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

interface Props extends Omit<ComponentProps<'div'>, 'children' | 'role'> {
  tone?: NoticeTone;
  children: ReactNode;
  /** Secondary line under the message: why it happened or what stays true. */
  detail?: ReactNode;
  actions?: readonly NoticeAction[];
  onDismiss?: () => void;
  /** Swap the tone icon for a spinner while work is in progress. */
  loading?: boolean;
  /** Override the tone icon; `false` hides the icon column. */
  icon?: ReactNode | false;
  /** Raised above content: transcript overlay or floating toast. */
  floating?: boolean;
  /** `false` keeps historical rows in the transcript out of live-region announcements. */
  live?: boolean;
  role?: 'status' | 'alert';
}

function toneIcon(tone: NoticeTone, loading: boolean, icon: ReactNode | false | undefined): ReactNode {
  if (icon !== undefined) return icon;
  if (loading) return <LoaderCircleIcon size={14} className="focus-spinner" />;
  switch (tone) {
    case 'success':
      return <CheckIcon size={14} />;
    case 'warning':
    case 'danger':
      return <WarningIcon size={14} />;
    default:
      return <InfoIcon size={14} />;
  }
}

/**
 * One status notice: inline errors, dock rows above the composer, transcript
 * overlays and toasts share this surface so type, radius and actions read the
 * same everywhere. The surface and icon stay neutral; meaning lives in the
 * wording, the icon shape and the ARIA role. Transient info-only feedback
 * stays Toast.
 */
export function Notice({
  tone = 'neutral',
  children,
  detail,
  actions,
  onDismiss,
  loading = false,
  icon,
  floating = false,
  live = true,
  className,
  role,
  ...rest
}: Props) {
  const classes = [
    'hm-notice',
    `tone-${tone}`,
    loading ? 'is-loading' : '',
    floating ? 'is-floating' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  const resolvedIcon = toneIcon(tone, loading, icon);
  return (
    <div
      className={classes}
      role={role ?? (live ? (tone === 'danger' ? 'alert' : 'status') : undefined)}
      aria-live={live ? (tone === 'danger' ? 'assertive' : 'polite') : undefined}
      aria-busy={loading || undefined}
      {...rest}
    >
      <span className={`hm-notice-body${resolvedIcon !== false ? ' has-icon' : ''}`}>
        {resolvedIcon !== false && (
          <span className="hm-notice-icon" aria-hidden="true">
            {resolvedIcon}
          </span>
        )}
        <span className="hm-notice-text">
          <span className="hm-notice-message">{children}</span>
          {detail && <span className="hm-notice-detail">{detail}</span>}
        </span>
      </span>
      {actions && actions.length > 0 && (
        <span className="hm-notice-actions">
          {actions.map((action) => (
            <Button key={action.label} variant="quiet" size="sm" disabled={action.disabled} onClick={action.onClick}>
              {action.label}
            </Button>
          ))}
        </span>
      )}
      {onDismiss && (
        <button type="button" className="hm-notice-close" aria-label={t`关闭提示`} onClick={onDismiss}>
          <XIcon size={14} />
        </button>
      )}
    </div>
  );
}
