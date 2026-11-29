import { request } from '@playwright/test';
import { E2E_API_URL } from './sandbox.ts';
import { waitForIndexReady } from './index.ts';

/**
 * Wait for the sandbox read model before any spec takes `sessions[0]`. Kept as
 * a named function so the unit suite can exercise the same path against a
 * local server.
 */
export async function waitForSandboxIndex(baseURL: string, timeoutMs = 180_000): Promise<void> {
  const context = await request.newContext({ baseURL });
  try {
    await waitForIndexReady(context, timeoutMs);
  } finally {
    await context.dispose();
  }
}

/**
 * Runs after Playwright's webServers are up. The readiness endpoint is
 * authenticated, so the webServer URL check cannot use it; this is the one
 * place that waits with the sandbox token before any spec takes `sessions[0]`.
 */
export default async function globalSetup(): Promise<void> {
  if (process.env.HERMIT_URL) return;
  await waitForSandboxIndex(E2E_API_URL);
}
