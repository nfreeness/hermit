import { t } from '@lingui/core/macro';
import { useEffect, useRef } from 'react';
import type { SlashEntry } from '../utils/slashCommands';
import { PaletteRow } from './ui/PaletteRow';
import { PopoverLayer } from './ui/PopoverLayer';

function normalize(name: string): string {
  return name.replace(/^\/+/, '');
}

export function SlashPalette({
  entries,
  activeIndex,
  onPick,
  onHover,
  anchor,
}: {
  entries: SlashEntry[];
  activeIndex: number;
  onPick: (entry: SlashEntry) => void;
  /**
   * Pointer motion moves the same highlight the arrow keys move. Left out
   * until the pointer has really moved, so the panel cannot steal the
   * highlight from whichever row landed under a resting cursor.
   */
  onHover?: (index: number) => void;
  /** The composer card the palette spans. */
  anchor: HTMLElement | null;
}) {
  const activeRef = useRef<HTMLButtonElement | null>(null);
  // The list holds every available command, so arrow keys must carry the
  // highlight past the fold instead of leaving it off screen.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, entries]);

  if (entries.length === 0) return null;
  return (
    <PopoverLayer
      anchor={anchor}
      placement="top-start"
      matchAnchorWidth
      maxHeight={292}
      className="slash-palette hm-scroll-auto"
      role="listbox"
      aria-label={t`命令与技能`}
    >
      <div className="menu-head">{t`命令与技能`}</div>
      {entries.map((entry, index) => (
        <PaletteRow
          key={`${entry.kind}:${entry.name}`}
          ref={index === activeIndex ? activeRef : undefined}
          active={index === activeIndex}
          name={`/${normalize(entry.name)}`}
          alias={entry.argumentHint}
          detail={entry.description}
          onHover={onHover ? () => onHover(index) : undefined}
          onPick={() => onPick(entry)}
        />
      ))}
    </PopoverLayer>
  );
}
