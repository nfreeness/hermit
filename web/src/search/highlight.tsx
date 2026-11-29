import { Fragment, type ReactNode } from 'react';
import { mergeRanges, rangesForTerms } from '@hermit/protocol/search';
import type { SearchRange } from '@hermit/protocol';

// Re-exported so the palette can keep one import for its local title rows.
export { rangesForTerms };

/** Render a title or snippet with the server's match offsets marked. */
export function Highlighted({
  text,
  ranges,
  className,
}: {
  text: string;
  ranges: readonly SearchRange[];
  className?: string;
}): ReactNode {
  const merged = mergeRanges(ranges);
  if (merged.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  merged.forEach((range, index) => {
    const start = Math.max(0, Math.min(range.start, text.length));
    const end = Math.max(start, Math.min(range.end, text.length));
    if (start > cursor) parts.push(text.slice(cursor, start));
    if (end > start) {
      parts.push(
        <mark key={index} className={className}>
          {text.slice(start, end)}
        </mark>,
      );
    }
    cursor = Math.max(cursor, end);
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.map((part, index) => <Fragment key={index}>{part}</Fragment>);
}
