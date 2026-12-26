import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';

/**
 * The lazy views must never show a spinner while their chunk is in flight:
 * their fallback is the page's own skeleton. Delay the module itself and
 * assert the first frame after the click, before the chunk can land.
 *
 * `route` is installed before `goto` so the idle warmup (loopback in e2e)
 * cannot slip in ahead of it. The pattern accepts both the Vite dev module
 * path and a built chunk, because `HERMIT_URL` may point the suite at a
 * packaged build.
 */
const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;

const MODULE = {
  costs: /CostsView\.tsx|assets\/CostsView-[^/]+\.js/,
  settings: /SettingsView\.tsx|assets\/SettingsView-[^/]+\.js/,
  extensions: /ExtensionsView\.tsx|assets\/ExtensionsView-[^/]+\.js/,
};

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

async function openApp(page: Page): Promise<void> {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function delayModule(page: Page, pattern: RegExp, ms = 2_500): Promise<void> {
  await page.route(pattern, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await route.continue();
  });
}

function unexpected(errors: string[]): string[] {
  return errors.filter((line) => !/Failed to load resource/.test(line));
}

test('desktop usage paints its skeleton, not a loading hint, while the chunk is delayed', async ({ page }) => {
  const errors = watchErrors(page);
  await delayModule(page, MODULE.costs);
  await openApp(page);

  await page.locator('.app-rail button[aria-label="用量"]').click();
  await expect(page.locator('.costs-page-skeleton')).toBeVisible();
  await expect(page.getByText('正在加载…', { exact: true })).toHaveCount(0);

  await expect(page.locator('.costs-title')).toHaveText('用量', { timeout: 20_000 });
  await expect(page.locator('.costs-page-skeleton')).toHaveCount(0);
  expect(unexpected(errors)).toEqual([]);
});

test('desktop settings paints its skeleton while the chunk is delayed', async ({ page }) => {
  const errors = watchErrors(page);
  await delayModule(page, MODULE.settings);
  await openApp(page);

  await page.locator('.app-rail button[aria-label="设置"]').click();
  await expect(page.locator('.settings-skeleton')).toBeVisible();
  await expect(page.getByText('正在加载…', { exact: true })).toHaveCount(0);
  await expect(page.locator('.settings-skeleton')).toHaveCount(0, { timeout: 20_000 });
  await expect(page.locator('.settings-view')).toBeVisible();
  expect(unexpected(errors)).toEqual([]);
});

test('Escape leaves a desktop settings skeleton before the chunk lands', async ({ page }) => {
  const errors = watchErrors(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(MODULE.settings, async (route) => {
    await gate;
    await route.continue();
  });
  await openApp(page);

  const settingsChunk = page.waitForResponse((response) => MODULE.settings.test(response.url()));
  await page.locator('.app-rail button[aria-label="设置"]').click();
  await expect(page.locator('.settings-skeleton')).toBeVisible();
  await expect(page.locator('.settings-view:not(.settings-skeleton)')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(page.locator('.settings-skeleton')).toHaveCount(0);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.settings-view')).toHaveCount(0);

  // Let the delayed chunk finish before the test tears down the route.
  release();
  await settingsChunk;
  expect(unexpected(errors)).toEqual([]);
});

test('a cold settings open keeps the same mounted view after the chunk lands', async ({ page }) => {
  const errors = watchErrors(page);
  await delayModule(page, MODULE.settings, 1_000);
  await page.goto(`/settings${TOKEN_QUERY}`);
  await expect(page.locator('.settings-skeleton')).toBeVisible();
  await expect(page.locator('.settings-view:not(.settings-skeleton)')).toBeVisible({ timeout: 20_000 });
  await page.waitForLoadState('networkidle');

  await page.evaluate(() => document.querySelector('.settings-view')?.setAttribute('data-e2e-probe', 'same'));
  await page.locator('.settings-nav-item', { hasText: '外观' }).click();
  await expect(page.locator('.settings-view[data-e2e-probe="same"]')).toHaveCount(1);
  expect(unexpected(errors)).toEqual([]);
});

test('desktop warms settings at idle so opening it paints the real page directly', async ({ page }) => {
  const errors = watchErrors(page);
  const settingsChunk = page.waitForResponse((response) => MODULE.settings.test(response.url()));
  await openApp(page);
  await settingsChunk;
  await page.waitForLoadState('networkidle');

  await page.evaluate(() => {
    const seen = { value: false };
    (window as Window & { __settingsSkeletonSeen?: { value: boolean } }).__settingsSkeletonSeen = seen;
    const observer = new MutationObserver(() => {
      if (document.querySelector('.settings-skeleton')) seen.value = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });

  await page.locator('.app-rail button[aria-label="设置"]').click();
  await expect(page.locator('.settings-view:not(.settings-skeleton)')).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as Window & { __settingsSkeletonSeen?: { value: boolean } }).__settingsSkeletonSeen?.value,
    ),
  ).toBe(false);
  expect(unexpected(errors)).toEqual([]);
});

test.describe('phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('the usage tab paints its skeleton while the chunk is delayed', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = watchErrors(page);
    await delayModule(page, /MobileCostsView\.tsx|assets\/MobileCostsView-[^/]+\.js/);
    await page.goto(`/${TOKEN_QUERY}`);
    await expect(page.locator('.mobile-tabbar')).toBeVisible();

    await page.locator('.mobile-tab', { hasText: '用量' }).click();
    await expect(page.locator('.mobile-costs-page-skeleton')).toBeVisible();
    await expect(page.getByText('正在加载…', { exact: true })).toHaveCount(0);

    await expect(page.locator('.mobile-costs-page-skeleton')).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByText('总费用', { exact: true })).toBeVisible();
    expect(unexpected(errors)).toEqual([]);
  });
});
