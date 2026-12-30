import { test, expect, type Page, type Route } from '@playwright/test';
import { readToken } from './token';

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const REMOTE_API = /\/api\/(?:remote|devices|devices\/self)(?:\?|$)/;

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

function unexpected(errors: string[]): string[] {
  return errors.filter((line) => !/Failed to load resource/.test(line));
}

/** Keep every remote read pending until the test releases it. */
async function holdRemoteApi(page: Page): Promise<() => Promise<void>> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handler = async (route: Route) => {
    await gate;
    await route.continue().catch(() => undefined);
  };
  await page.route(REMOTE_API, handler);
  return async () => {
    release();
    await page.unroute(REMOTE_API, handler);
  };
}

async function openRemote(page: Page): Promise<void> {
  const direct = page.locator('.sidebar [data-nav-id="remote"]');
  if ((await direct.count()) > 0) {
    await direct.first().click();
    return;
  }
  await page.locator('.sidebar [data-nav-id="more"]').click();
  await page.locator('.sidebar-more-menu [data-nav-id="remote"]').click();
}

test('desktop remote re-entry paints the last layout while fresh reads are pending', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();

  await openRemote(page);
  await expect(page.locator('.remote-layout')).toBeVisible();
  await expect(page.locator('.remote-skeleton, .remote-page-skeleton')).toHaveCount(0);

  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.chat-pane')).toBeVisible();

  const release = await holdRemoteApi(page);
  try {
    await openRemote(page);
    await expect(page.locator('.remote-layout')).toBeVisible({ timeout: 1_000 });
    await expect(page.locator('.remote-skeleton, .remote-page-skeleton')).toHaveCount(0);
  } finally {
    await release();
  }
  expect(unexpected(errors)).toEqual([]);
});

test.describe('phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('the remote page paints its phone cards before identity reads land', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = watchErrors(page);
    const release = await holdRemoteApi(page);
    try {
      await page.goto(`/${TOKEN_QUERY}`);
      await expect(page.locator('.mobile-tabbar')).toBeVisible();

      await page.locator('.mobile-tab', { hasText: '设置' }).click();
      await expect(page.locator('.mobile-settings')).toBeVisible();
      await page.locator('.mobile-settings-row', { hasText: '远程连接' }).click();

      await expect(page.locator('.remote-phone')).toBeVisible();
      await expect(page.locator('.remote-skeleton, .remote-page-skeleton')).toHaveCount(0);
    } finally {
      await release();
    }
    expect(unexpected(errors)).toEqual([]);
  });
});
