import type { ReactNode } from 'react';

/** One key cap. Styling lives in `styles/controls.css` as `.hm-kbd`. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={className ? `hm-kbd ${className}` : 'hm-kbd'}>{children}</kbd>;
}
