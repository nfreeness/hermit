import { test, expect, type Page } from '@playwright/test';
import { SESSION_IDS } from './corpus';
import { disableTailCapability } from './tail';
import { readToken } from './token';

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SESSION = SESSION_IDS.short;

interface RecoveryProbe {
  error: boolean;
  errorText: string;
  welcome: boolean;
}

async function installRecoveryProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state: RecoveryProbe = { error: false, errorText: '', welcome: false };
    (window as unknown as { __recoveryProbe?: RecoveryProbe }).__recoveryProbe = state;
    const scan = () => {
      const errorHint = document.querySelector('.center-hint.is-error');
      if (errorHint) {
        state.error = true;
        if (!state.errorText) state.errorText = errorHint.textContent ?? '';
      }
      if (document.querySelector('.welcome')) state.welcome = true;
    };
    const start = () => {
      scan();
      new MutationObserver(scan).observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  });
}

function readProbe(page: Page): Promise<RecoveryProbe | null> {
  return page.evaluate(() => (window as unknown as { __recoveryProbe?: RecoveryProbe }).__recoveryProbe ?? null);
}

test('a stalled open request times out and retries automatically without switching sessions', async ({ page }) => {
  test.setTimeout(40_000);
  await installRecoveryProbe(page);
  await disableTailCapability(page);
  let detailRequests = 0;
  const started = Date.now();
  await page.route('**/api/sessions/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      request.method() === 'GET' &&
      url.pathname === `/api/sessions/${SESSION}` &&
      !url.searchParams.has('tail') &&
      !url.searchParams.has('after') &&
      !url.searchParams.has('metadata')
    ) {
      detailRequests += 1;
      // Stall every detail request for longer than the client's deadline so
      // duplicate cold-open requests cannot mask the outage with a later one.
      const remaining = 11_000 - (Date.now() - started);
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
      await route.continue().catch(() => {});
      return;
    }
    await route.continue();
  });

  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.getByText('这是一条很短的回答。')).toBeVisible({ timeout: 25_000 });
  expect(Date.now() - started).toBeGreaterThanOrEqual(11_000);
  expect(detailRequests).toBeGreaterThanOrEqual(2);
  const probe = await readProbe(page);
  expect(probe).not.toBeNull();
  expect(probe!, JSON.stringify(probe)).toMatchObject({ error: false, welcome: false });
});

test('an open stalled on a dropped socket recovers after reconnect without user action', async ({ page }) => {
  test.setTimeout(30_000);
  await installRecoveryProbe(page);
  let sockets = 0;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    sockets += 1;
    const index = sockets;
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (index === 1) return;
      ws.send(message);
    });
    if (index === 1) {
      setTimeout(() => {
        void ws.close();
      }, 800);
    }
  });
  // No HTTP detail for this session: the only route to content is the tail
  // confirmation delivered on the replacement socket.
  await page.route('**/api/sessions/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === `/api/sessions/${SESSION}`) {
      await route.abort('connectionreset');
      return;
    }
    await route.continue();
  });

  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.getByText('这是一条很短的回答。')).toBeVisible({ timeout: 20_000 });
  expect(sockets).toBeGreaterThanOrEqual(2);
  const probe = await readProbe(page);
  expect(probe).not.toBeNull();
  expect(probe!.error).toBe(false);
  expect(probe!.welcome).toBe(false);
});
