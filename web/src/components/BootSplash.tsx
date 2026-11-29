import { useEffect, useRef, useState } from 'react';
import { LogoMark } from './LogoMark';
import { t } from '@lingui/core/macro';

/** A splash that flashes is worse than none; ignore loads that finish in a blink. */
const SHOW_DELAY_MS = 120;
/** Keep the mark on screen long enough to read, even if rows land immediately. */
const MIN_VISIBLE_MS = 450;
/** Keep in sync with the opacity transition in boot.css (`--motion-base`). */
const FADE_MS = 200;

interface Props {
  /** The first list is still loading; the shell is already on screen. */
  active: boolean;
  /** The server is building the read model, not just answering the first request. */
  building: boolean;
}

/**
 * Startup placeholder: the shell renders immediately and the product mark
 * breathes in the conversation pane until the first sidebar rows arrive.
 *
 * Tied to the first list, not the whole index build: once rows exist the app
 * is usable, and covering them for the rest of Pass 2 would be a regression.
 * The caller only activates this when there was no cached list to paint, so a
 * warm start never flashes it.
 */
export function BootSplash({ active, building }: Props) {
  const [mounted, setMounted] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const shownAt = useRef(0);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    const clear = () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    };
    clear();

    if (active) {
      if (mounted) {
        setLeaving(false);
        return clear;
      }
      timer.current = window.setTimeout(() => {
        shownAt.current = Date.now();
        setMounted(true);
      }, SHOW_DELAY_MS);
      return clear;
    }

    if (!mounted) return clear;
    const wait = Math.max(0, MIN_VISIBLE_MS - (Date.now() - shownAt.current));
    timer.current = window.setTimeout(() => {
      setLeaving(true);
      timer.current = window.setTimeout(() => {
        setMounted(false);
        setLeaving(false);
      }, FADE_MS);
    }, wait);
    return clear;
  }, [active, mounted]);

  if (!mounted) return null;

  return (
    <div className={`boot-splash${leaving ? ' leaving' : ''}`} role="status" aria-live="polite">
      <div className="boot-splash-inner">
        <div className="boot-splash-mark">
          <LogoMark className="boot-splash-logo" />
        </div>
        <p className="boot-splash-text">{building ? t`正在整理会话…` : t`正在加载…`}</p>
      </div>
    </div>
  );
}
