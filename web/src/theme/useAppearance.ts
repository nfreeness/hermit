import { useCallback, useEffect, useMemo, useState } from 'react';
import { DEFAULT_APPEARANCE, normalizeAppearance, type AppearancePreferences } from '@hermit/protocol';
import { desktopBridge } from '../desktop';
import { setAppearance } from '../prefs/store';
import { useDevicePrefs } from '../prefs/useDevicePrefs';
import { applyAppearance, type ResolvedTheme } from './appearance';

/**
 * Theme and font scale are device preferences. The store is the only writer;
 * the server value is a first-run fallback for a device that has never chosen.
 */
export function useAppearance(server: AppearancePreferences | null | undefined) {
  const prefs = useDevicePrefs();
  const stored = prefs.values.appearance;
  const appearance = useMemo(
    () => stored ?? (server ? normalizeAppearance(server) : DEFAULT_APPEARANCE),
    [stored, server],
  );
  const [resolved, setResolved] = useState<ResolvedTheme>('light');

  // The sessions layer seeds the store synchronously when preferences arrive;
  // this component only applies and edits, so a late arrival can never be
  // mistaken for a local choice.
  useEffect(() => {
    const next = applyAppearance(appearance);
    setResolved(next);
    desktopBridge?.reportAppearance?.({
      mode: appearance.themeMode,
      family: appearance.themeFamily,
      resolved: next,
    });
  }, [appearance]);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (appearance.themeMode !== 'system') return;
      const next = applyAppearance(appearance);
      setResolved(next);
      desktopBridge?.reportAppearance?.({
        mode: appearance.themeMode,
        family: appearance.themeFamily,
        resolved: next,
      });
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [appearance]);

  const update = useCallback(
    (patch: Partial<AppearancePreferences>) => {
      // Write the effective value, not the store default: a device that has
      // only changed the mode keeps the server-seeded font sizes.
      setAppearance({ ...appearance, ...patch });
    },
    [appearance],
  );

  const setFamily = useCallback(
    (themeFamily: AppearancePreferences['themeFamily']) => update({ themeFamily }),
    [update],
  );
  const setMode = useCallback((themeMode: AppearancePreferences['themeMode']) => update({ themeMode }), [update]);
  const setUiFontSize = useCallback((uiFontSize: number) => update({ uiFontSize }), [update]);
  const setCodeFontSize = useCallback((codeFontSize: number) => update({ codeFontSize }), [update]);

  return {
    appearance,
    resolved,
    setFamily,
    setMode,
    setUiFontSize,
    setCodeFontSize,
    update,
  };
}
