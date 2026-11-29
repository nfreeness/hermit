import { APPEARANCE_LIMITS, normalizeAppearance, type AppearancePreferences } from '@hermit/protocol';

export { normalizeAppearance };

export type ResolvedTheme = 'light' | 'dark';

export const UI_FONT_MIN = APPEARANCE_LIMITS.uiFontSize.min;
export const UI_FONT_MAX = APPEARANCE_LIMITS.uiFontSize.max;
export const CODE_FONT_MIN = APPEARANCE_LIMITS.codeFontSize.min;
export const CODE_FONT_MAX = APPEARANCE_LIMITS.codeFontSize.max;

function resolvedTheme(mode: AppearancePreferences['themeMode']): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode;
  if (typeof window === 'undefined') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/**
 * Applies theme + font scale. The text scale is derived from the UI size so
 * every component that uses `--text-*` follows the setting without local
 * rem math. Also broadcasts a DOM event consumed by xterm/code widgets.
 */
export function applyAppearance(value: AppearancePreferences): 'light' | 'dark' {
  const normalized = normalizeAppearance(value);
  const resolved = resolvedTheme(normalized.themeMode);
  if (typeof document === 'undefined') return resolved;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themeFamily = normalized.themeFamily;
  root.dataset.themeMode = normalized.themeMode;
  root.style.colorScheme = resolved;
  root.style.setProperty('--app-ui-font-size', `${normalized.uiFontSize}px`);
  root.style.setProperty('--app-code-font-size', `${normalized.codeFontSize}px`);
  root.style.setProperty('--ui-scale', String(normalized.uiFontSize / 14));
  root.style.setProperty('--code-scale', String(normalized.codeFontSize / 14));
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    // The address-bar / status-bar colour follows the selected family, so read
    // the resolved token instead of hardcoding the values.
    const surface = getComputedStyle(root).getPropertyValue('--surface').trim();
    if (surface) meta.setAttribute('content', surface);
  }
  window.dispatchEvent(
    new CustomEvent('hermit:appearance', {
      detail: { ...normalized, resolved },
    }),
  );
  return resolved;
}
