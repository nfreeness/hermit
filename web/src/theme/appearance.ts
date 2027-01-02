import { APPEARANCE_LIMITS, normalizeAppearance, type AppearancePreferences } from '@hermit/protocol';
import { loadFamilyCss } from './familyCss';
import { surfaceTone, type ResolvedTheme } from './tone';

export { normalizeAppearance };
export type { ResolvedTheme } from './tone';

export interface AppliedAppearance {
  mode: AppearancePreferences['themeMode'];
  family: AppearancePreferences['themeFamily'];
  resolved: ResolvedTheme;
  surface?: string;
  tone?: 'light' | 'dark';
}

export const UI_FONT_MIN = APPEARANCE_LIMITS.uiFontSize.min;
export const UI_FONT_MAX = APPEARANCE_LIMITS.uiFontSize.max;
export const CODE_FONT_MIN = APPEARANCE_LIMITS.codeFontSize.min;
export const CODE_FONT_MAX = APPEARANCE_LIMITS.codeFontSize.max;

function resolvedTheme(mode: AppearancePreferences['themeMode']): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode;
  if (typeof window === 'undefined') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function syncThemeColor(root: HTMLElement): { surface: string; tone: 'light' | 'dark' } | null {
  // The address-bar / status-bar colour, color-scheme and the logo colourway
  // follow the resolved family surface, not the mode setting: a dark-only
  // family in light mode still sits on a dark surface.
  const surface = getComputedStyle(root).getPropertyValue('--surface').trim();
  if (!surface) return null;
  const meta = document.querySelector('meta[name="theme-color"]');
  meta?.setAttribute('content', surface);
  const tone = surfaceTone(surface);
  if (tone) {
    root.dataset.themeTone = tone;
    root.style.colorScheme = tone;
  }
  if (!tone || !/^#[0-9a-f]{6}$/i.test(surface)) return null;
  return { surface: surface.toLowerCase(), tone };
}

/**
 * Applies theme + font scale. The text scale is derived from the UI size so
 * every component that uses `--text-*` follows the setting without local
 * rem math. Also broadcasts a DOM event consumed by xterm/code widgets.
 * `onSynced` runs once the family CSS is in place, so callers (the desktop
 * startup cache) get the actual surface and tone rather than the mode guess.
 */
export function applyAppearance(
  value: AppearancePreferences,
  onSynced?: (appearance: AppliedAppearance) => void,
): 'light' | 'dark' {
  const normalized = normalizeAppearance(value);
  const resolved = resolvedTheme(normalized.themeMode);
  if (typeof document === 'undefined') {
    onSynced?.({ mode: normalized.themeMode, family: normalized.themeFamily, resolved });
    return resolved;
  }
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themeFamily = normalized.themeFamily;
  root.dataset.themeMode = normalized.themeMode;
  root.style.setProperty('--app-ui-font-size', `${normalized.uiFontSize}px`);
  root.style.setProperty('--app-code-font-size', `${normalized.codeFontSize}px`);
  root.style.setProperty('--ui-scale', String(normalized.uiFontSize / 14));
  root.style.setProperty('--code-scale', String(normalized.codeFontSize / 14));
  const family = normalized.themeFamily;
  syncThemeColor(root);
  const dispatch = (): void => {
    window.dispatchEvent(
      new CustomEvent('hermit:appearance', {
        detail: { ...normalized, resolved },
      }),
    );
  };
  const notify = (withSurface: boolean): void => {
    // A newer switch may have landed while this family's CSS loaded.
    if (root.dataset.themeFamily !== family) return;
    const synced = withSurface ? syncThemeColor(root) : null;
    onSynced?.({
      mode: normalized.themeMode,
      family,
      resolved: root.dataset.theme === 'dark' ? 'dark' : 'light',
      ...(synced ?? {}),
    });
    // Consumers read computed colours (status bar, xterm, title bar), so tell
    // them again once the family rules are actually in the cascade.
    dispatch();
  };
  dispatch();
  void loadFamilyCss(family)
    .then(() => notify(true))
    .catch(() => notify(false));
  return resolved;
}
