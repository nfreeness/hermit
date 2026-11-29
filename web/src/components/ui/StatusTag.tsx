import type { ReactNode } from 'react';

/**
 * One short state capsule: a dot carries the tone, the text names the fact.
 * Non-interactive; styling lives in `styles/controls.css` as `.hm-status-tag`.
 */
export function StatusTag({
  children,
  tone = 'neutral',
  label,
  className,
}: {
  children: ReactNode;
  tone?: 'neutral' | 'danger';
  /** Spoken form when the dot's tone carries meaning the text does not. */
  label?: string;
  className?: string;
}) {
  return (
    <span className={`hm-status-tag hm-status-tag-${tone}${className ? ` ${className}` : ''}`} aria-label={label}>
      <span className="hm-status-tag-dot" aria-hidden />
      {children}
    </span>
  );
}
