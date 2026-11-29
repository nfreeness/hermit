import type { ComponentProps } from 'react';

/**
 * Multi-line field. The visual contract lives in `styles/controls.css`
 * (`.hm-textarea`); callers own height and resize needs only.
 */
export function Textarea({ className, ...rest }: ComponentProps<'textarea'>) {
  return <textarea className={className ? `hm-textarea ${className}` : 'hm-textarea'} {...rest} />;
}
