import type { ReactNode } from 'react';
import { ScrollArea } from '../ui/ScrollArea';

/**
 * The scrolling content column every extension page shares. Kept apart from
 * `shared.tsx` so a lazy fallback can draw the same frame without pulling the
 * extension detail components into the main bundle.
 */
export function ExtPageScaffold({
  children,
  className,
}: {
  children: ReactNode;
  /** Extra class on the content column, for a page that is a query container. */
  className?: string;
}) {
  return (
    <div className="ext-page">
      <ScrollArea align="center" className="ext-page-scroll" data-mobile-scroll="">
        <div className={className ? `ext-page-inner ${className}` : 'ext-page-inner'}>{children}</div>
      </ScrollArea>
    </div>
  );
}
