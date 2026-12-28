import type { ComponentProps } from 'react';

type Variant = 'primary' | 'ghost' | 'quiet' | 'icon';

interface Props extends ComponentProps<'button'> {
  variant?: Variant;
  /** Compact height/padding used inside toolbars and cards. */
  size?: 'sm' | 'md';
  /** Destructive ghost button (red text/border). */
  danger?: boolean;
}

/**
 * The one button wrapper. Variants live in `styles/controls.css`; pages compose
 * this instead of inventing a new `.foo-btn` rule.
 *
 * `size="sm"` emits the existing `.small` modifier so current page-level
 * context rules (`.modal-actions .btn-ghost.small` etc.) keep applying.
 */
export function Button({ variant = 'ghost', size = 'md', danger = false, className, type = 'button', ...rest }: Props) {
  const classes = ['btn', `btn-${variant}`];
  if (size === 'sm') classes.push('small');
  if (danger) classes.push('danger');
  if (className) classes.push(className);
  return <button type={type} className={classes.join(' ')} {...rest} />;
}
