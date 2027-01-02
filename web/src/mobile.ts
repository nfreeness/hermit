/**
 * The narrow bridge a native shell injects before the page starts.
 *
 * The web app stays a normal browser app: every helper here is a no-op when
 * `window.hermitMobile` is absent. Native owns server profiles and device
 * tokens; the page mirrors the current origin's token into localStorage so the
 * existing API and socket code keep working unchanged.
 */
interface MobileServer {
  origin: string;
  label?: string;
  paired: boolean;
}

interface HermitMobileBridge {
  bridgeVersion: number;
  platform: 'ios' | 'android';
  appVersion: string;
  loadToken(origin: string): Promise<string | null>;
  saveToken(origin: string, token: string): Promise<void>;
  clearToken(origin: string): Promise<void>;
  listServers(): Promise<MobileServer[]>;
  setActiveServer(origin: string): Promise<void>;
  removeServer(origin: string): Promise<void>;
  openConnect(): Promise<void>;
  openExternal(url: string): Promise<void>;
  scanPairingCode(): Promise<{ text: string } | null>;
  setTheme?(dark: boolean, background?: string): Promise<void>;
  pageReady?(): Promise<void>;
  onResume?(listener: () => void): () => void;
  ping?(): Promise<{ ok: boolean }>;
}

declare global {
  interface Window {
    hermitMobile?: HermitMobileBridge;
  }
}

export function getMobileBridge(): HermitMobileBridge | null {
  if (typeof window === 'undefined') return null;
  return window.hermitMobile ?? null;
}

export function isMobileApp(): boolean {
  return getMobileBridge() !== null;
}

/** A URL token is minted last (old shells, Keystore failure) and must win. */
export function chooseToken(urlToken: string | null, nativeToken: string | null): string | null {
  return urlToken || nativeToken || null;
}

/**
 * The shell marks every request with the same UA suffix Android/iOS append.
 * This is available before the injected bridge is, which is what lets the page
 * wait for the bridge instead of deciding "no native token" too early.
 */
export function isNativeShell(): boolean {
  return typeof navigator !== 'undefined' && / HermitApp\//.test(navigator.userAgent);
}

/** Resolves as soon as the bridge exists, or null after [timeoutMs]. */
export function waitForMobileBridge(timeoutMs = 2000): Promise<HermitMobileBridge | null> {
  const current = getMobileBridge();
  if (current) return Promise.resolve(current);
  if (typeof window === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const bridge = getMobileBridge();
      if (bridge) {
        resolve(bridge);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        resolve(null);
        return;
      }
      window.setTimeout(tick, 25);
    };
    tick();
  });
}

/** Mirror a token the page just accepted; native failure never blocks pairing. */
export function saveTokenToNative(origin: string, token: string): void {
  const bridge = getMobileBridge();
  if (!bridge) return;
  void bridge.saveToken(origin, token).catch(() => undefined);
}

/**
 * Remove the shell's copy of a token. Callers that are about to leave the page
 * should await it: cold start restores this copy, so navigating first could
 * resurrect a token the server just revoked.
 */
export function clearTokenFromNative(origin: string): Promise<void> {
  const bridge = getMobileBridge();
  if (!bridge) return Promise.resolve();
  return bridge.clearToken(origin).catch(() => undefined);
}

export function openMobileConnect(): void {
  const bridge = getMobileBridge();
  if (!bridge) return;
  void bridge.openConnect().catch(() => undefined);
}

/**
 * Restore the device token from Keychain/Keystore when this WebView has no
 * token of its own (first launch, or site data was cleared). A native call
 * that hangs must not keep the app on a blank screen, so it races a timeout.
 */
export async function loadNativeToken(
  origin: string,
  bridge: HermitMobileBridge | null = getMobileBridge(),
): Promise<string | null> {
  if (!bridge) return null;
  const schedule = typeof window === 'undefined' ? setTimeout : window.setTimeout.bind(window);
  const timeout = new Promise<null>((resolve) => {
    schedule(() => resolve(null), 2000);
  });
  return Promise.race([bridge.loadToken(origin).catch(() => null), timeout]);
}

/**
 * Keep Android's status-bar icons readable over the web titlebar, which can be
 * light or dark. iOS handles this through the status-bar style itself.
 *
 * `background` is the resolved page colour: the Android shell paints it behind
 * the WebView, so the first frames after a navigation (when the document has
 * not painted yet) show the page's own paper instead of the dark window
 * background.
 */
export function installMobileThemeSync(): void {
  const bridge = getMobileBridge();
  if (!bridge?.setTheme) return;
  const sync = () => {
    const root = document.documentElement;
    // The status-bar icons follow the actual surface tone, not the mode
    // setting: a dark-only family in light mode still sits on a dark surface.
    const tone = root.dataset.themeTone;
    const dark = tone ? tone === 'dark' : root.dataset.theme === 'dark';
    const styles = getComputedStyle(root);
    const bg = styles.getPropertyValue('--bg').trim();
    // Custom properties normally resolve var() here; fall back to the source
    // token if this WebView hands back the raw `var(--surface)`.
    const background = bg.startsWith('var(') ? styles.getPropertyValue('--surface').trim() : bg;
    void bridge.setTheme?.(dark, background || undefined).catch(() => undefined);
  };
  window.addEventListener('hermit:appearance', sync);
  window.requestAnimationFrame(sync);
}
