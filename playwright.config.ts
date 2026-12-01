import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@playwright/test';
import { E2E_API_PORT, E2E_API_URL, E2E_SANDBOX_DIR, E2E_WEB_PORT, E2E_WEB_URL } from './tests/e2e/sandbox';

/**
 * `HERMIT_URL` points the suite at an instance that is already running (CI, or
 * a deliberate check against a packaged build). Without it the suite starts
 * its own isolated server + Vite, so preference and project writes never touch
 * the developer's real `~/.hermit-ai`.
 */
const externalUrl = process.env.HERMIT_URL;

if (!externalUrl) {
  // `playwright test --list` loads the specs without starting a webServer, and
  // `token.ts` reads at import time. A placeholder keeps discovery working on a
  // clean checkout; a real run replaces it when the sandbox server starts.
  // A read-only checkout still lists fine — `readToken()` reports the missing
  // token with its own message when a real run starts.
  try {
    mkdirSync(E2E_SANDBOX_DIR, { recursive: true, mode: 0o700 });
    const tokenFile = path.join(E2E_SANDBOX_DIR, 'token');
    if (!existsSync(tokenFile)) writeFileSync(tokenFile, 'list-mode\n', { mode: 0o600 });
  } catch {
    /* listing only; a real run fails later in readToken() with a clear error */
  }
}

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  // CI retries a failed test once so a single timing race does not turn the
  // run red. A test that passes on retry is reported by the flaky reporter
  // (and counted as "flaky" by the list reporter), not silently accepted as a
  // pass. Local runs keep retries off: a red test there is real feedback.
  retries: process.env.CI ? 1 : 0,
  // `/api/index/status` sits behind auth, so Playwright's webServer URL check
  // cannot tell 401 from ready. The server only has to accept connections
  // here; the read model is awaited in globalSetup with the sandbox token.
  globalSetup: externalUrl ? undefined : './tests/e2e/global-setup.ts',
  reporter: [['list'], ['./tests/e2e/flaky-reporter.ts']],
  use: {
    baseURL: externalUrl || E2E_WEB_URL,
    // Bundled Chromium, not the machine's Google Chrome: the browser build is
    // pinned by the lockfile, so a local run and CI run the same engine. The
    // suite only relies on macOS interaction semantics (modifier labels,
    // app-menu ownership), which come from the OS, not the browser build.
    //
    // Zeroing the motion tokens removes the animation windows that make layout
    // assertions race with a transition. The one test that proves the smooth
    // branch asks for `no-preference` itself.
    reducedMotion: 'reduce',
    // The suite asserts the source copy. Without this the browser's en-US
    // navigator language makes the app start in English.
    locale: 'zh-CN',
    // CI runners are UTC; pin it locally too so date labels match.
    timezoneId: 'UTC',
    viewport: { width: 1440, height: 900 },
    // Headless Chromium defaults to 1; pin it so a retina local run does not
    // measure different line heights than CI.
    deviceScaleFactor: 1,
    trace: 'retain-on-failure',
    permissions: ['clipboard-read', 'clipboard-write'],
    screenshot: 'only-on-failure',
  },
  // Playwright merges `webServer.env` over `process.env`; the explicit values
  // below are the ones the sandbox must not inherit from the shell.
  webServer: externalUrl
    ? undefined
    : [
        {
          // Seeds tmp/e2e-sandbox with the generated corpus and starts the
          // server there; the token lands in the sandbox for the specs.
          // `tsx` comes from the server package, which already runs it; the
          // wrapper imports the corpus module (TypeScript).
          command: 'pnpm -C server exec tsx ../scripts/e2e-server.mjs',
          // The readiness route is authenticated: Playwright treats its 401 as
          // reachable, which is enough to prove the listener is up. globalSetup
          // then waits with the sandbox token. `/` would 404 on a clean checkout
          // without web/dist and never satisfy this check.
          url: `${E2E_API_URL}/api/index/ready`,
          reuseExistingServer: false,
          timeout: 180_000,
          env: {
            HERMIT_E2E_SANDBOX_DIR: E2E_SANDBOX_DIR,
            HERMIT_E2E_API_PORT: String(E2E_API_PORT),
            HERMIT_E2E_WEB_PORT: String(E2E_WEB_PORT),
          },
        },
        {
          // Vite is the page under test: specs assert the "Hermit Dev" wordmark
          // and rely on the dev bundle, not the packaged one. `strictPort`
          // makes a taken port fail the run instead of drifting to a port the
          // server's Origin allow-list does not know.
          command: 'pnpm -C web dev',
          url: E2E_WEB_URL,
          reuseExistingServer: false,
          timeout: 120_000,
          env: {
            HERMIT_API_PORT: String(E2E_API_PORT),
            HERMIT_WEB_PORT: String(E2E_WEB_PORT),
            HERMIT_STRICT_PORT: '1',
          },
        },
      ],
});
