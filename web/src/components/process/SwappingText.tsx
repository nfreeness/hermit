import { useEffect, useState, type ReactNode } from 'react';

/** Matches the swap duration in `process.css` (`.swap-line`). */
const SWAP_MS = 150;
const SETTLE_MS = SWAP_MS + 40;

type Mode = 'live' | 'exit' | 'rest';

interface Slot {
  key: string;
  text: string;
  leading: ReactNode;
  mode: Mode;
}

/**
 * A live title whose text changes between steps. A hidden sizer holds the
 * current line's width, while two absolutely positioned copies swap over it:
 * the outgoing copy leaves upward through a small blur and the new one rises
 * in from below. The copy that already left waits below, invisible, until the
 * next change.
 *
 * A leading glyph rides each copy, so the icon and the text it belongs to
 * enter and leave as one line instead of the glyph changing on its own.
 *
 * The copies carry their own shimmer. A gradient clipped on an ancestor keeps
 * painting the outgoing glyphs, so its fade would never show.
 */
export function SwappingText({
  text,
  swapKey = text,
  leading,
  shimmer = false,
  className = '',
}: {
  text: string;
  /** Equality key for the whole line; needed when the glyph can change alone. */
  swapKey?: string;
  /** The glyph that travels with this text in the same swap. */
  leading?: ReactNode;
  shimmer?: boolean;
  className?: string;
}) {
  const [slots, setSlots] = useState<[Slot, Slot]>([
    { key: swapKey, text, leading, mode: 'live' },
    { key: '', text: '', leading: null, mode: 'rest' },
  ]);
  const [swap, setSwap] = useState(0);
  const live = slots[0].mode === 'live' ? slots[0] : slots[1];

  if (swapKey !== live.key) {
    setSlots(([first, second]) =>
      first.mode === 'live'
        ? [
            { ...first, mode: 'exit' },
            { key: swapKey, text, leading, mode: 'live' },
          ]
        : [
            { key: swapKey, text, leading, mode: 'live' },
            { ...second, mode: 'exit' },
          ],
    );
    setSwap((count) => count + 1);
  }

  // Park the copy that finished leaving and drop its text: it waits below,
  // invisible, so no stale line stays in the DOM or in the accessible name.
  useEffect(() => {
    if (swap === 0) return;
    const timer = window.setTimeout(() => {
      setSlots(([first, second]) => [
        first.mode === 'exit' ? { key: '', text: '', leading: null, mode: 'rest' } : first,
        second.mode === 'exit' ? { key: '', text: '', leading: null, mode: 'rest' } : second,
      ]);
    }, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [swap]);

  return (
    <span className={`swap-text${leading ? ' has-leading' : ''}${className ? ` ${className}` : ''}`}>
      <span className="swap-sizer" data-text={text} aria-hidden />
      {slots.map((slot, index) => (
        <span
          key={index}
          className={`swap-line${shimmer ? ' row-shimmer' : ''}${
            slot.mode === 'live' ? '' : slot.mode === 'exit' ? ' is-exit' : ' is-rest'
          }`}
          aria-hidden={slot.mode !== 'live'}
        >
          {slot.leading && (
            <span className="swap-leading" aria-hidden>
              {slot.leading}
            </span>
          )}
          <span className="swap-label">{slot.text}</span>
        </span>
      ))}
    </span>
  );
}
