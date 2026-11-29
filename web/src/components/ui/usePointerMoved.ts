import { useEffect, useState } from 'react';

/**
 * Whether the pointer has really travelled since `since` turned true.
 *
 * A list that opens under a resting pointer is hit-tested immediately: the row
 * that lands beneath the cursor is reported as pointed at, and would take the
 * highlight the keyboard owns (Enter included). Motion counts only when two
 * pointer samples differ; the first sample after opening is the resting
 * position itself, however it was delivered.
 */
export function usePointerMoved(since: boolean): boolean {
  const [moved, setMoved] = useState(false);

  useEffect(() => {
    setMoved(false);
    if (!since) return;
    let last: { x: number; y: number } | null = null;
    const onMove = (event: MouseEvent) => {
      if (last !== null && (event.clientX !== last.x || event.clientY !== last.y)) setMoved(true);
      last = { x: event.clientX, y: event.clientY };
    };
    window.addEventListener('mousemove', onMove, true);
    return () => window.removeEventListener('mousemove', onMove, true);
  }, [since]);

  return moved;
}
