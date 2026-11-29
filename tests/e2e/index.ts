import type { APIRequestContext } from '@playwright/test';
import type { IndexStatus } from '@hermit/protocol';
import { readToken } from './token.ts';

/**
 * Wait until the read model's summary and text passes are both done.
 *
 * Playwright's webServer URL check cannot see `/api/index/status` (it returns
 * 401 without a token, which Playwright treats as reachable), so the suite's
 * globalSetup calls this with the sandbox token before any spec runs. Specs
 * that mutate the corpus (fork/delete) can call it again to let the projection
 * catch up before asserting.
 */
export async function waitForIndexReady(request: APIRequestContext, timeoutMs = 120_000): Promise<IndexStatus> {
  const headers = { authorization: `Bearer ${readToken()}` };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await request.get('/api/index/status', { headers });
    if (response.ok()) {
      const status = (await response.json()) as IndexStatus;
      if (status.ready && !status.building && !status.textBuilding) return status;
    }
    if (Date.now() > deadline) {
      throw new Error('read model did not become ready in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
