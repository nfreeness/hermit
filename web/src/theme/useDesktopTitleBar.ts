import { useEffect } from 'react';
import type { AppearancePreferences } from '@hermit/protocol';
import { desktopBridge, isWindowsDesktopShell } from '../desktop';

/**
 * The Windows caption buttons are native, so their surface and glyphs cannot
 * read CSS. Mirror the current page surface into the title-bar overlay
 * whenever the theme changes; the main process applies it with
 * `setTitleBarOverlay`. A browser, macOS and Linux are no-ops.
 */
function readHeaderColors(): { color: string; symbolColor: string } | null {
  // The app title bar paints the shell surface, so the overlay must match the
  // shell, not the pane that happens to sit under it.
  const target =
    document.querySelector<HTMLElement>('.app-shell') ??
    document.querySelector<HTMLElement>('.app-empty') ??
    document.querySelector<HTMLElement>('.gate') ??
    document.body;
  if (!target) return null;
  const style = getComputedStyle(target);
  const color = style.backgroundColor;
  const symbolColor = style.color;
  if (!color || !symbolColor || color === 'rgba(0, 0, 0, 0)') return null;
  return { color, symbolColor };
}

export function useDesktopTitleBar(appearance: AppearancePreferences, resolved: 'light' | 'dark'): void {
  useEffect(() => {
    if (!isWindowsDesktopShell) return;
    const sync = () => {
      const colors = readHeaderColors();
      if (colors) void desktopBridge?.setTitleBarOverlay?.(colors);
    };
    // applyAppearance writes the theme in an effect of its own and the family
    // CSS arrives asynchronously; wait one frame for the initial paint and
    // re-read after `hermit:appearance` announces the settled stylesheet.
    const frame = window.requestAnimationFrame(sync);
    window.addEventListener('hermit:appearance', sync);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('hermit:appearance', sync);
    };
  }, [appearance, resolved]);
}
