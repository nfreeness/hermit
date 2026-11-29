import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { desktopBridge } from '../desktop';
import { useDevicePrefs } from '../prefs/useDevicePrefs';
import { applyLocale, detectLocale, setLocale as persistLocale, type AppLocale } from './core';

interface LocaleContextValue {
  locale: AppLocale;
  setLocale: (next: AppLocale) => void;
}

const LocaleContext = createContext<LocaleContextValue | null>(null);

/**
 * Language is runtime state, like the theme. The device store is the source:
 * a switch here persists locally, and a switch in another window arrives
 * through the store subscription. Nothing reloads, so open dialogs, drafts and
 * the current view survive.
 */
export function LocaleProvider({ children }: { children: ReactNode }) {
  const prefs = useDevicePrefs();
  const locale = prefs.values.locale ?? detectLocale();

  useEffect(() => {
    // `persist: false`: the store already holds the value, including when it
    // arrived from another window. This only activates and updates the DOM.
    applyLocale(locale, { persist: false });
    desktopBridge?.setLocale?.(locale);
  }, [locale]);

  const setLocale = useCallback((next: AppLocale) => {
    // Activate immediately, then persist. The effect above sees the same
    // locale and does not re-activate.
    persistLocale(next);
    desktopBridge?.setLocale?.(next);
  }, []);

  const value = useMemo<LocaleContextValue>(() => ({ locale, setLocale }), [locale, setLocale]);

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

/**
 * For components that also render outside the provider. The HTML export builds
 * the transcript with `renderToStaticMarkup`, where no effects run and a locale
 * switch can never reach the output; reading the active catalog there is
 * correct, so a missing provider is not an error.
 */
export function useOptionalLocale(): LocaleContextValue | null {
  return useContext(LocaleContext);
}

export function useLocale(): LocaleContextValue {
  const value = useOptionalLocale();
  if (!value) throw new Error('useLocale must be used inside LocaleProvider');
  return value;
}
