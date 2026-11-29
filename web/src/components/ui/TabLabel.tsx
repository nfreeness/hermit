import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/**
 * A tab title with a fade instead of an ellipsis, applied only while it is
 * actually clipped. A strip with room shows every name in full; when the pills
 * are squeezed, the cut edge fades out.
 */
export function TabLabel({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);

  // The label itself is the only thing whose width changes when pills shrink
  // or grow, so observing it covers both a crowded and a roomy strip.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setOverflowing(el.scrollWidth > el.clientWidth + 1);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, [children]);

  return (
    <span ref={ref} className={`hm-tab-label${overflowing ? ' overflowing' : ''}`}>
      {children}
    </span>
  );
}
