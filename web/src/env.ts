/**
 * True while Vite serves the app in development, or when the dev supervisor
 * serves the production bundle. `pnpm dev` sets HERMIT_OWNER=dev and injects
 * `__HERMIT_DEV__` into index.html so the web page and the desktop dev shell
 * agree on dev-only behavior (for example the sidebar DEV marker); the
 * packaged app and a plain `pnpm start` report false.
 */
export const isDevBuild =
  import.meta.env.DEV ||
  (typeof window !== 'undefined' && (window as unknown as { __HERMIT_DEV__?: boolean }).__HERMIT_DEV__ === true);
