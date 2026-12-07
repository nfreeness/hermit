/** Chromium's Network Information API; absent on iOS/WKWebView. */
export interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

function readConnection(): NetworkInformationLike | null {
  if (typeof navigator === 'undefined') return null;
  return (navigator as Navigator & { connection?: NetworkInformationLike }).connection ?? null;
}

/**
 * Preloading is optional, so a connection that asks to stay cheap wins over
 * the warmup and over an explicit hover. Pure so it can be tested without a
 * browser.
 */
export function shouldPreloadViewChunks(connection: NetworkInformationLike | null = readConnection()): boolean {
  if (!connection) return true;
  if (connection.saveData === true) return false;
  return connection.effectiveType !== 'slow-2g' && connection.effectiveType !== '2g';
}

/**
 * The idle warmup only runs on loopback. On a phone over Funnel, Tailscale or
 * the LAN the lazy split exists precisely so a cold start does not pay for
 * views the user may never open. Pure for the same reason as above.
 */
export function isLoopbackHost(hostname?: string): boolean {
  const host = hostname ?? (typeof location === 'undefined' ? '' : location.hostname);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}
