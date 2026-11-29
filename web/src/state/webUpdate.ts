import { useEffect, useRef, useState } from 'react';
import { getToken } from '../api';
import { isMobileApp } from '../mobile';

/**
 * This page's build is the set of hashed files its shell loaded. Comparing the
 * whole set (not just the entry script) catches a CSS-only rebuild, where the
 * JS chunk hash does not change.
 */
const ASSET_SELECTOR = 'script[src^="/assets/"], link[rel="stylesheet"][href^="/assets/"]';
/** A resume and a visibilitychange usually arrive together; one request is enough. */
const MIN_CHECK_MS = 3_000;
/** A hung request must not disable every later foreground check. */
const REQUEST_TIMEOUT_MS = 5_000;

export function assetsFromHtml(html: string): string[] {
  return assetsFromDom(new DOMParser().parseFromString(html, 'text/html'));
}

export function assetsFromDom(root: ParentNode = document): string[] {
  const assets = new Set<string>();
  for (const element of root.querySelectorAll(ASSET_SELECTOR)) {
    const value = element.getAttribute('src') ?? element.getAttribute('href');
    if (value) assets.add(value);
  }
  return [...assets].sort();
}

function differs(left: string[], right: string[]): boolean {
  return left.length !== right.length || left.some((value, index) => value !== right[index]);
}

/**
 * The build currently served by the server, when it differs from this page.
 *
 * Only native shells use it: a browser has its own reload affordance, and the
 * packaged desktop app ships its web bundle inside the app. Checks are
 * event-driven (mount, foreground, reconnect, online) rather than on a timer,
 * so an idle page does not keep a timer or the radio awake.
 */
export function useWebUpdate(connected: boolean): string | null {
  const [pending, setPending] = useState<string | null>(null);
  const lastCheckRef = useRef(0);
  const checkRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!isMobileApp()) return;
    const own = assetsFromDom();
    if (own.length === 0) return;
    let disposed = false;
    let inFlight = false;
    let controller: AbortController | null = null;

    const check = async () => {
      if (disposed || inFlight || !getToken()) return;
      // Only a completed comparison throttles the next one. A failed request
      // leaves the slot open so the following foreground event can retry.
      if (Date.now() - lastCheckRef.current < MIN_CHECK_MS) return;
      inFlight = true;
      const current = new AbortController();
      controller = current;
      const timeout = window.setTimeout(() => current.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch('/index.html', {
          cache: 'no-store',
          signal: current.signal,
        });
        if (!response.ok) return;
        const html = await response.text();
        if (disposed) return;
        const served = assetsFromHtml(html);
        if (served.length === 0) return;
        lastCheckRef.current = Date.now();
        setPending(differs(served, own) ? served.join('\n') : null);
      } catch {
        /* Offline, timeout, or a server restart: the next event retries. */
      } finally {
        window.clearTimeout(timeout);
        inFlight = false;
        controller = null;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') void check();
    };
    const onResume = () => void check();

    checkRef.current = onResume;
    void check();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('hermit:resume', onResume);
    window.addEventListener('pageshow', onResume);
    window.addEventListener('online', onResume);
    return () => {
      disposed = true;
      controller?.abort();
      checkRef.current = null;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('hermit:resume', onResume);
      window.removeEventListener('pageshow', onResume);
      window.removeEventListener('online', onResume);
    };
  }, []);

  // A reconnect is the cheapest signal that the server may have restarted. It
  // is a separate effect so a transition does not tear down the check above.
  useEffect(() => {
    if (connected) checkRef.current?.();
  }, [connected]);

  return pending;
}
