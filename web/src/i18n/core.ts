import { i18n } from '@lingui/core';
import { LOCALES, type AppLocale } from '@hermit/protocol';
import { getDevicePrefsSnapshot, setLocalePreference } from '../prefs/store';

export type { AppLocale } from '@hermit/protocol';

function isLocale(value: unknown): value is AppLocale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/**
 * The interface follows the device by default: Chinese systems get Simplified
 * Chinese, or Taiwanese Chinese for zh-TW / zh-Hant / zh-HK; every other
 * system gets English. A stored choice wins on later visits.
 */
export function detectLocale(): AppLocale {
  // Unit tests and server-rendered export helpers have no window; keep the
  // source locale instead of reading Node's own navigator.language.
  if (typeof window === 'undefined') return 'zh-CN';
  // The store migrates the legacy locale key on first read.
  const stored = getDevicePrefsSnapshot().values.locale;
  if (isLocale(stored)) return stored;
  const tags =
    typeof navigator === 'undefined' ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const tag of tags) {
    const lower = tag.toLowerCase();
    if (!lower) continue;
    if (lower === 'zh' || lower.startsWith('zh-')) {
      // Script wins over region: zh-Hans-HK and zh-Hans-TW are Simplified.
      if (lower.includes('hans')) return 'zh-CN';
      return lower.includes('hant') || lower.includes('tw') || lower.includes('hk') ? 'zh-TW' : 'zh-CN';
    }
    // The first non-Chinese preference decides: every other language is English.
    return 'en';
  }
  return 'en';
}

export function getLocale(): AppLocale {
  return (i18n.locale as AppLocale) || 'zh-CN';
}

/**
 * Activate a locale in place. Module-level label tables subscribe to Lingui's
 * `change` event and rebuild themselves, and the provider re-renders React, so
 * the interface switches without reloading and keeps its view state.
 *
 * `persist: false` is used when another window (or the store) already wrote
 * the preference and this window only needs to follow it.
 */
export function applyLocale(locale: AppLocale, options: { persist?: boolean } = {}): void {
  if (options.persist !== false) setLocalePreference(locale);
  if (i18n.locale !== locale) i18n.activate(locale);
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
}

export function setLocale(locale: AppLocale): void {
  applyLocale(locale, { persist: true });
}

// Activate the source locale immediately: modules with labels at definition
// time (shortcut registry, settings groups) evaluate before the app mounts.
// The browser entry replaces this catalog with the full extracted one.
// Register every locale first: Lingui 6 warns when activating one it has never
// seen, and the stored/system locale can be en or zh-TW before that happens.
i18n.load(Object.fromEntries(LOCALES.map((locale) => [locale, {}])));
i18n.activate(detectLocale());

export { i18n };
