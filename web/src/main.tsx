// Consume `?focus=1` before App and its stores evaluate: a new window must not
// inherit cloned panel state or the opener's terminal view id.
import './state/focusedWindow';
// Read the device preference copy before i18n evaluates `detectLocale`.
import './prefs/store';
import { i18n, initialLocale } from './i18n';
import { LocaleProvider } from './i18n/LocaleProvider';
import { I18nProvider } from '@lingui/react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import App from './App';
import { ClientStoreProvider } from './state/clientStoreProvider';
import { PairPage } from './PairPage';
import { setToken } from './api';
import {
  desktopBridge,
  installDesktopResumeBridge,
  isDesktopShell,
  isMacDesktopShell,
  isWindowsDesktopShell,
} from './desktop';
import {
  chooseToken,
  getMobileBridge,
  isNativeShell,
  installMobileThemeSync,
  loadNativeToken,
  waitForMobileBridge,
} from './mobile';
import { installVisualViewportMetrics } from './utils/viewport';
import './focus-modality';
import { installPerfObserver } from './perf/observe';
import { installClientLog, logClientEvent } from './diagnostics/clientLog';
import { installServerCapabilities } from './serverCapabilities';
import { serverOrigin, setServerBaseInvalidReporter } from './serverBase';
import { isThemeFamily } from '@hermit/protocol';
import { loadFamilyCss } from './theme/familyCss';
import './styles/index.css';

// Keep the shell sized to the visible area while a phone keyboard is open.
installVisualViewportMetrics();
installClientLog();
setServerBaseInvalidReporter((source) => {
  logClientEvent('warn', 'server_base_invalid', { source, reason: 'invalid_origin' });
});
installServerCapabilities();
installDesktopResumeBridge();

if (__HERMIT_PERF_OBSERVE__) installPerfObserver();

// The window has no title bar in the desktop shell: `desktop-shell` turns the
// header strip into the drag region, `desktop-mac` reserves the traffic lights.
if (isDesktopShell) {
  document.documentElement.classList.add('desktop-shell');
  desktopBridge?.setLocale?.(initialLocale);
  if (isMacDesktopShell) document.documentElement.classList.add('desktop-mac');
  if (isWindowsDesktopShell) document.documentElement.classList.add('desktop-win');
}

// One-time token handoff for phones: /?token=xxx. Strip it before any await so
// it cannot survive in the address bar or history; the value is applied in
// `start`, where a native copy (old shell / Keystore failure) can lose to it.
const params = new URLSearchParams(location.search);
const urlToken = params.get('token');
if (urlToken) {
  params.delete('token');
  const next = `${location.pathname}${params.toString() ? `?${params}` : ''}`;
  history.replaceState(null, '', next);
}

// `/pair` is the phone's entry point and has no session of its own: render it
// instead of the app, so nothing tries to open a socket before a key exists.
const pairing = location.pathname.replace(/\/+$/, '') === '/pair';

/**
 * A native shell keeps the device token in Keychain/Keystore, and that copy is
 * authoritative: re-pairing the same origin mints a new key while the WebView's
 * localStorage still holds the old one, so restore the native copy on every
 * load instead of only when localStorage is empty. An old shell may still hand
 * over `?token=` after a Keystore failure, and that key is the newest one, so
 * it wins. Browsers resolve immediately: there is no bridge.
 */
async function start() {
  let nativeToken: string | null = null;
  if (!urlToken && isNativeShell()) {
    // The bridge may be injected a moment after the document starts; wait for
    // it once, then reuse it for the token call instead of waiting twice.
    const bridge = await waitForMobileBridge();
    nativeToken = bridge ? await loadNativeToken(serverOrigin(), bridge) : null;
  }
  const token = chooseToken(urlToken, nativeToken);
  if (token) setToken(token);
  installMobileThemeSync();
  // The boot script already put the chosen family on <html>; load its colour
  // rules before the first React commit so the first content frame is themed.
  // A failed stylesheet request must not block the app or the native splash:
  // render with the base palette and let the next appearance sync retry.
  const bootFamily = document.documentElement.dataset.themeFamily;
  if (isThemeFamily(bootFamily)) await loadFamilyCss(bootFamily).catch(() => undefined);
  const root = createRoot(document.getElementById('root')!);
  // Commit the first React tree synchronously: the double rAF below must land
  // after real content exists, or the native splash hides over a blank page.
  flushSync(() =>
    root.render(
      <I18nProvider i18n={i18n}>
        <LocaleProvider>
          {pairing ? (
            <PairPage />
          ) : (
            <ClientStoreProvider>
              <App />
            </ClientStoreProvider>
          )}
        </LocaleProvider>
      </I18nProvider>,
    ),
  );
  // Let the native splash go only after the first painted frame, not merely
  // after the HTML finished parsing.
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      void getMobileBridge()
        ?.pageReady?.()
        .catch(() => undefined);
    });
  });
}

void start();
