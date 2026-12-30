import { test, expect, type Page } from '@playwright/test';
import { baseURL, token } from './token';

/**
 * Preferences are scoped by what changes, not by where they are stored:
 * account preferences belong to the server, device preferences belong to this
 * browser (or app install). These tests use two contexts as two devices and
 * two pages in one context as two windows of the same device.
 */

const headers = { authorization: `Bearer ${token}` };
const DEVICE_PREFS_KEY = 'hermit.prefs.v1';

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function openSettings(page: Page, section: string) {
  // Settings is full screen and has no main sidebar, so a call made while it
  // is already open only switches sections.
  if ((await page.locator('.settings-topbar').count()) === 0) {
    await page.locator('.sidebar [data-nav-id="settings"]').click();
  }
  await expect(page.locator('.settings-topbar')).toBeVisible();
  await page.locator('.settings-nav-item').filter({ hasText: section }).click();
}

/** Every PATCH the page sends to the account preferences endpoint. */
function trackPreferenceWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes('/api/preferences')) {
      writes.push(request.url());
    }
  });
  return writes;
}

async function restorePreferences(before: unknown): Promise<void> {
  await fetch(`${baseURL}/api/preferences`, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(before),
  });
}

async function deviceDisplay(page: Page): Promise<string | null> {
  return page.evaluate((key) => {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as {
        values?: { display?: { timeline?: string } };
      } | null;
      return parsed?.values?.display?.timeline ?? null;
    } catch {
      return null;
    }
  }, DEVICE_PREFS_KEY);
}

test('detail level is per device and never reaches the account', async ({ page, browser, request }) => {
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    display?: { timeline: string };
  };
  const serverTimeline = before.display?.timeline ?? 'standard';
  // Pick a level the server does not already hold, so the two devices must
  // disagree for the test to pass.
  const target = serverTimeline === 'detailed' ? '简洁' : '详细';
  const targetValue = target === '详细' ? 'detailed' : 'concise';
  const writes = trackPreferenceWrites(page);

  await openApp(page);
  await openSettings(page, '通用');
  await page.getByRole('tab', { name: target }).click();
  await expect(page.getByRole('tab', { name: target })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => deviceDisplay(page)).toBe(targetValue);

  // A second browser context is another device: it keeps the server default.
  const other = await browser.newContext();
  const otherPage = await other.newPage();
  try {
    await openApp(otherPage);
    await openSettings(otherPage, '通用');
    await expect(
      otherPage.getByRole('tab', {
        name: serverTimeline === 'detailed' ? '详细' : serverTimeline === 'concise' ? '简洁' : '标准',
      }),
    ).toHaveAttribute('aria-selected', 'true');
  } finally {
    await other.close();
  }

  // Nothing about a device preference belongs in an account write.
  expect(writes).toEqual([]);
  const after = await (await request.get('/api/preferences', { headers })).json();
  expect(after.display).toEqual(before.display);
});

test('appearance and locale stay local while account writes leave them alone', async ({
  page,
  context,
  browser,
  request,
}) => {
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    appearance?: { themeMode: 'light' | 'dark' | 'system' };
    projectVisibility?: 'all' | 'manual';
  };
  const serverMode = before.appearance?.themeMode ?? 'light';
  // Stronger than "the other device also chose this": pick the opposite of
  // what the server would seed, so isolation is observable.
  const modeLabel = serverMode === 'dark' ? '浅色' : '深色';
  const modeValue = serverMode === 'dark' ? 'light' : 'dark';

  try {
    await openApp(page);
    // A second page in the same context is a second window of this device.
    const second = await context.newPage();
    await openApp(second);

    await openSettings(page, '外观');
    await page.getByRole('radio', { name: modeLabel }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', modeValue);
    // Cross-window: the other window follows without a reload.
    await expect(second.locator('html')).toHaveAttribute('data-theme', modeValue);

    const writes = trackPreferenceWrites(page);
    await openSettings(page, '通用');
    await page.getByRole('switch', { name: '显示自动发现的项目' }).click();
    await expect.poll(() => writes.length).toBe(1);

    // The account broadcast comes back with appearance still in it; this
    // device must keep its own value instead of being reset.
    await expect(page.locator('html')).toHaveAttribute('data-theme', modeValue);
    await expect(second.locator('html')).toHaveAttribute('data-theme', modeValue);
    await second.close();

    // Another device, with its own storage, still resolves the server value.
    const other = await browser.newContext();
    const otherPage = await other.newPage();
    try {
      await openApp(otherPage);
      await expect(otherPage.locator('html')).toHaveAttribute('data-theme', serverMode === 'dark' ? 'dark' : 'light');
    } finally {
      await other.close();
    }

    // Locale is per device too: a browser reporting an English system locale
    // and a window explicitly set to Chinese must not converge.
    await openSettings(page, '通用');
    await page.getByRole('combobox', { name: '界面语言' }).click();
    await page.getByRole('option', { name: '简体中文' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');

    const english = await browser.newContext({ locale: 'en-US' });
    const englishPage = await english.newPage();
    try {
      await openApp(englishPage);
      await expect(englishPage.locator('html')).toHaveAttribute('lang', 'en');
    } finally {
      await english.close();
    }
  } finally {
    await restorePreferences(before);
  }
});

test('a client without a notification channel explains the limit instead of asking for permission', async ({
  page,
}) => {
  await page.addInitScript(() => {
    // A phone shell from before notifications existed: the bridge is there,
    // but it has no `notify`.
    Object.defineProperty(window, 'hermitMobile', {
      configurable: true,
      value: {
        bridgeVersion: 1,
        platform: 'ios',
        appVersion: '0.1.0',
        loadToken: async () => null,
        saveToken: async () => undefined,
        clearToken: async () => undefined,
        listServers: async () => [],
        setActiveServer: async () => undefined,
        removeServer: async () => undefined,
        openConnect: async () => undefined,
        openExternal: async () => undefined,
        scanPairingCode: async () => null,
      },
    });
    const state = { permissionRequests: 0 };
    Object.defineProperty(window, '__permissionRequests', { value: state });
    if (typeof Notification !== 'undefined') {
      Notification.requestPermission = async () => {
        state.permissionRequests += 1;
        return 'default';
      };
    }
  });

  await openApp(page);
  await openSettings(page, '通知');
  // No system channel: the switch would be a promise the client cannot keep.
  await expect(page.getByRole('switch', { name: '系统通知' })).toHaveCount(0);
  await expect(page.getByRole('switch', { name: '提示音' })).toBeVisible();

  const testButton = page.getByRole('button', { name: '测试提示音' });
  await expect(testButton).toBeVisible();
  await testButton.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __permissionRequests: { permissionRequests: number } }).__permissionRequests
            .permissionRequests,
      ),
    )
    .toBe(0);

  const hint = page.locator('.settings-hint').last();
  await expect(hint).toContainText('当前平台没有系统通知');
  await expect(hint).not.toContainText('已拒绝');
  await expect(hint).not.toContainText('已尝试浏览器通知');
});
