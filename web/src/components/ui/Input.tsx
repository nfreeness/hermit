import type { ComponentProps } from 'react';

/**
 * Single-line field. The visual contract lives in `styles/controls.css`
 * (`.hm-input`); callers add layout classes but never redeclare border,
 * background or focus.
 */
export function Input({ className, large = false, ...rest }: ComponentProps<'input'> & { large?: boolean }) {
  const classes = ['hm-input', large ? 'large' : '', className ?? ''].filter(Boolean).join(' ');
  return <input className={classes} {...rest} />;
}
