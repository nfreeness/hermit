import { isLoopbackHost, shouldPreloadViewChunks } from './viewPreloadPolicy';

/**
 * The full-page views that are not part of the first screen. Keeping their
 * loaders here lets `lazy()` and the preloaders share one import: whichever
 * asks first fetches the chunk, and the other reuses the module.
 *
 * Preloading is only an optimisation. The lazy fallbacks are the views' own
 * skeletons, so a chunk that is still in flight never shows a spinner.
 */

export const viewChunks = {
  settings: () => import('./components/settings/SettingsView').then((module) => ({ default: module.SettingsView })),
  costs: () => import('./components/costs/CostsView').then((module) => ({ default: module.CostsView })),
  mobileCosts: () =>
    import('./components/mobile/MobileCostsView').then((module) => ({ default: module.MobileCostsView })),
  extensions: () =>
    import('./components/extensions/ExtensionsView').then((module) => ({ default: module.ExtensionsView })),
  remote: () => import('./components/remote/RemoteView').then((module) => ({ default: module.RemoteView })),
} as const;

export type LazyViewId = keyof typeof viewChunks;

const preloaded = new Set<LazyViewId>();

/**
 * Start one chunk. The module map and `Set` both dedupe, so a repeated hover
 * or a shell that crosses the mobile breakpoint does not ask twice. A failed
 * preload stays silent: the real render goes through `lazy` and `LazyBoundary`
 * owns the failure.
 */
export function preloadView(id: LazyViewId): void {
  if (preloaded.has(id)) return;
  preloaded.add(id);
  void viewChunks[id]().catch(() => undefined);
}

/** An explicit user gesture: honour saveData and 2G, but allow any host. */
export function preloadViewOnIntent(id: LazyViewId): void {
  if (!shouldPreloadViewChunks()) return;
  preloadView(id);
}

/**
 * The boot-time warmup. It only runs on loopback: on a phone over Funnel,
 * Tailscale or the LAN the lazy split exists precisely so a cold start does
 * not pay for views the user may never open. The same rule also keeps the
 * warmup away from metered and 2G connections.
 */
export function preloadIdleViews(ids: readonly LazyViewId[]): () => void {
  if (typeof window === 'undefined' || !shouldPreloadViewChunks() || !isLoopbackHost()) return () => {};

  const run = () => {
    for (const id of ids) preloadView(id);
  };
  const idle = (
    window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    }
  ).requestIdleCallback;
  if (idle) {
    const handle = idle(run, { timeout: 3_000 });
    return () => (window as Window & { cancelIdleCallback?: (handle: number) => void }).cancelIdleCallback?.(handle);
  }
  const timer = window.setTimeout(run, 1_500);
  return () => window.clearTimeout(timer);
}
