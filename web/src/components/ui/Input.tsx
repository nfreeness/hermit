import type { ComponentProps } from 'react';

/**
 * Single-line field. The visual contract lives in `styles/controls.css`
 * (`.hm-input`); callers add layout classes but never redeclare border,
 * background or focus.
 */
export function Input({ className, ...rest }: ComponentProps<'input'>) {
  return <input className={className ? `hm-input ${className}` : 'hm-input'} {...rest} />;
}
