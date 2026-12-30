import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { baseURL, token } from './token';

/**
 * Shortcuts are a single registry shared by the settings page, the cheat sheet
 * and the live handlers. These cover the two places where that contract can
 * break: a rebind must take effect immediately, and a conflict must be refused
 * before it reaches preferences.
 */

const headers = { authorization: `Bearer ${token}` };
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function openShortcutSettings(page: Page) {
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await page.locator('.settings-nav-item').filter({ hasText: '快捷键' }).click();
  await expect(page.locator('.shortcut-row').first()).toBeVisible();
}

/**
 * These run against a developer's real profile, so they must not assume it is
 * untouched: start from the defaults and put the snapshot back afterwards.
 */
async function resetShortcuts(request: APIRequestContext) {
  await request.patch('/api/preferences', { headers, data: { shortcuts: {} } });
}

/**
 * Restore through `fetch`, not the Playwright request context: a test that
 * times out tears that context down, and a restore that fails with it leaves
 * the developer's preferences modified for every later run.
 *
 * The rebind a test just made is written by the app in the background, so a
 * single restore can lose the race and be overwritten a moment later. Re-read
 * after each attempt and retry until the stored table matches the snapshot.
 */
async function restorePreferences(before: { shortcuts?: unknown }) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await fetch(`${baseURL}/api/preferences`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      // Only the mutable key: the GET snapshot also carries read-only
      // bookkeeping, and echoing it back is rejected as a malformed patch.
      body: JSON.stringify({ shortcuts: before.shortcuts ?? {} }),
    });
    if (!response.ok) {
      console.error(`[e2e] 偏好恢复失败（${response.status}）`);
      return;
    }
    const current = (await (await fetch(`${baseURL}/api/preferences`, { headers })).json()) as { shortcuts?: unknown };
    if (JSON.stringify(current.shortcuts ?? {}) === JSON.stringify(before.shortcuts ?? {})) return;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  console.error('[e2e] 偏好恢复后仍与快照不一致：请检查 ~/.hermit-ai/config.json 的 shortcuts 字段');
}

test.describe('shortcuts', () => {
  test('explicit patches merge per id, and mixing shapes is refused', async ({ request }) => {
    const before = await (await request.get('/api/preferences', { headers })).json();
    const combo = (code: string, key: string) => ({
      code,
      key,
      meta: false,
      ctrl: false,
      alt: true,
      shift: true,
    });
    try {
      // Two clients, one id each: neither may lose the other's binding.
      const first = await request.patch('/api/preferences', {
        headers,
        data: { shortcutsPatch: { set: { 'new-chat': combo('KeyJ', 'j') } } },
      });
      expect(first.ok()).toBe(true);
      const second = await request.patch('/api/preferences', {
        headers,
        data: { shortcutsPatch: { set: { 'search-conversations': combo('KeyK', 'k') } } },
      });
      expect(second.ok()).toBe(true);
      const saved = await (await request.get('/api/preferences', { headers })).json();
      expect(saved.shortcuts['new-chat'].code).toBe('KeyJ');
      expect(saved.shortcuts['search-conversations'].code).toBe('KeyK');

      // Whole-table and patch semantics in one request would depend on merge
      // order, so it is rejected before anything is written.
      const mixed = await request.patch('/api/preferences', {
        headers,
        data: { shortcuts: {}, shortcutsPatch: { clearAll: true } },
      });
      expect(mixed.status()).toBe(400);
      const ambiguous = await request.patch('/api/preferences', {
        headers,
        data: { shortcutsPatch: { set: {}, clearAll: true } },
      });
      expect(ambiguous.status()).toBe(400);
      // remove next to replaceAll would be silently ignored by the merge.
      const ignoredRemove = await request.patch('/api/preferences', {
        headers,
        data: {
          shortcutsPatch: { replaceAll: {}, remove: ['new-chat'] },
        },
      });
      expect(ignoredRemove.status()).toBe(400);
      // `clearAll: false` is a no-op, not a second operation.
      const noop = await request.patch('/api/preferences', {
        headers,
        data: { shortcutsPatch: { set: {}, clearAll: false } },
      });
      expect(noop.ok()).toBe(true);
    } finally {
      await request.patch('/api/preferences', {
        headers,
        data: { shortcuts: before.shortcuts ?? {} },
      });
    }
  });

  test('the cheat sheet lists the live registry', async ({ page }) => {
    await openApp(page);
    await page.keyboard.press('Meta+/');
    const dialog = page.getByRole('dialog', { name: '键盘快捷键' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('主侧栏', { exact: true })).toBeVisible();
    await expect(dialog.getByText('聚焦输入框', { exact: true })).toBeVisible();
    await expect(dialog.getByText('切换会话', { exact: true })).toBeVisible();
    await expect(dialog.getByText('切换标签页', { exact: true })).toBeVisible();
    await page.screenshot({ path: 'artifacts/shortcuts-cheatsheet.png' });
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('a rebind works on the next press and can be reset', async ({ page, request }) => {
    const before = await (await request.get('/api/preferences', { headers })).json();
    await resetShortcuts(request);
    try {
      await openApp(page);
      await openShortcutSettings(page);
      await page.waitForTimeout(400);
      await page.screenshot({ path: 'artifacts/shortcuts-settings.png' });

      const row = page.locator('.shortcut-row').filter({ hasText: '主侧栏' }).first();
      const keyButton = row.locator('.shortcut-key').first();
      await expect(keyButton).toHaveText('⌘B');

      await keyButton.click();
      await expect(row.locator('.shortcut-capture-input')).toBeVisible();
      await page.keyboard.press('Meta+Y');
      await expect(keyButton).toHaveText('⌘Y');

      // The live handler reads the same table: no reload needed. Leave through
      // the top-left back control, not Escape: this test is about the binding,
      // and the Escape path out of settings is covered by settings-robustness.spec.ts.
      await page.locator('.settings-topbar button[aria-label="返回"]').click();
      await expect(page.locator('.app-shell')).toBeVisible();
      const shell = page.locator('.app-shell');
      const collapsed = await shell.evaluate((node) => node.classList.contains('sidebar-collapsed'));
      await page.keyboard.press('Meta+Y');
      await expect.poll(() => shell.evaluate((node) => node.classList.contains('sidebar-collapsed'))).toBe(!collapsed);

      // The old key no longer owns the action.
      await page.keyboard.press('Meta+B');
      await expect.poll(() => shell.evaluate((node) => node.classList.contains('sidebar-collapsed'))).toBe(!collapsed);

      await page.keyboard.press('Meta+,');
      await page.locator('.settings-nav-item').filter({ hasText: '快捷键' }).click();
      // A rebound row swaps the pencil for restore, but keeps the trash.
      const sidebarRow = page.locator('.shortcut-row').filter({ hasText: '主侧栏' }).first();
      await expect(sidebarRow.getByRole('button', { name: '清除“主侧栏”的快捷键' })).toBeVisible();
      await expect(sidebarRow.getByRole('button', { name: '更改“主侧栏”的快捷键' })).toHaveCount(0);
      await sidebarRow.getByRole('button', { name: '恢复“主侧栏”的默认快捷键' }).click();
      await expect(sidebarRow.locator('.shortcut-key').first()).toHaveText('⌘B');
      await expect(sidebarRow.getByRole('button', { name: '更改“主侧栏”的快捷键' })).toBeVisible();
    } finally {
      await restorePreferences(before);
    }
  });

  test('a binding that is already taken is refused with the owner named', async ({ page, request }) => {
    const before = await (await request.get('/api/preferences', { headers })).json();
    await resetShortcuts(request);
    try {
      await openApp(page);
      await openShortcutSettings(page);
      const row = page.locator('.shortcut-row').filter({ hasText: '主侧栏' }).first();
      await row.locator('.shortcut-key').first().click();
      await page.keyboard.press('Meta+N');
      await expect(page.locator('.shortcut-error[role="alert"]')).toContainText('已绑定给“新会话”');
      await page.keyboard.press('Escape');
      await expect(row.locator('.shortcut-key').first()).toHaveText('⌘B');
    } finally {
      await restorePreferences(before);
    }
  });

  test('a rebind is persisted and reaches another client', async ({ page, request, browser }) => {
    const before = await (await request.get('/api/preferences', { headers })).json();
    await resetShortcuts(request);
    let second: import('@playwright/test').BrowserContext | null = null;
    try {
      await openApp(page);
      await openShortcutSettings(page);
      const row = page.locator('.shortcut-row').filter({ hasText: '主侧栏' }).first();
      await row.locator('.shortcut-key').first().click();
      await page.keyboard.press('Meta+Y');
      await expect(row.locator('.shortcut-key').first()).toHaveText('⌘Y');

      // The optimistic store must have reached the server before a reload can
      // prove anything.
      await expect
        .poll(
          async () =>
            (await (await request.get('/api/preferences', { headers })).json()).shortcuts?.['toggle-sidebar']?.code,
        )
        .toBe('KeyY');

      await page.reload();
      // Settings is a URL destination now, so a reload lands back on it; the
      // conversation — and the sidebar this shortcut toggles — is one Escape
      // away.
      // The lazy-load skeleton shares `.settings-view`; wait for the real page
      // so Escape lands after the settled view has registered its listener.
      await expect(page.locator('.settings-view:not(.settings-skeleton)')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.sidebar')).toBeVisible();
      const shell = page.locator('.app-shell');
      const collapsed = await shell.evaluate((node) => node.classList.contains('sidebar-collapsed'));
      await page.keyboard.press('Meta+Y');
      await expect.poll(() => shell.evaluate((node) => node.classList.contains('sidebar-collapsed'))).toBe(!collapsed);

      // A second client reads the same preference table.
      second = await browser.newContext({ baseURL });
      const other = await second.newPage();
      await other.goto(`/?token=${encodeURIComponent(token)}`);
      await expect(other.locator('.sidebar')).toBeVisible();
      await other.locator('.sidebar [data-nav-id="settings"]').click();
      await other.locator('.settings-nav-item').filter({ hasText: '快捷键' }).click();
      await expect(
        other.locator('.shortcut-row').filter({ hasText: '主侧栏' }).first().locator('.shortcut-key').first(),
      ).toHaveText('⌘Y');
    } finally {
      await second?.close();
      await restorePreferences(before);
    }
  });

  test('a combo owned by the app menu is refused', async ({ page, request }) => {
    const before = await (await request.get('/api/preferences', { headers })).json();
    await resetShortcuts(request);
    try {
      await openApp(page);
      await openShortcutSettings(page);
      const row = page.locator('.shortcut-row').filter({ hasText: '主侧栏' }).first();
      await row.locator('.shortcut-key').first().click();
      // ⌘C belongs to the Edit menu; binding it would copy and act at once.
      await page.keyboard.press('Meta+C');
      await expect(page.locator('.shortcut-error[role="alert"]')).toContainText('占用');
      await page.keyboard.press('Escape');
      await expect(row.locator('.shortcut-key').first()).toHaveText('⌘B');
    } finally {
      await restorePreferences(before);
    }
  });

  test('Backspace unbinds, and the key stops working until reset', async ({ page, request }) => {
    const before = await (await request.get('/api/preferences', { headers })).json();
    await resetShortcuts(request);
    try {
      await openApp(page);
      await openShortcutSettings(page);
      const row = page.locator('.shortcut-row').filter({ hasText: '主侧栏' }).first();
      // Backspace leaves the action explicitly unbound; reset brings ⌘B back.
      await row.locator('.shortcut-key').first().click();
      await page.keyboard.press('Backspace');
      await expect(row.locator('.shortcut-key').first()).toHaveText('未绑定');
      await page.locator('.settings-topbar button[aria-label="返回"]').click();
      await expect(page.locator('.app-shell')).toBeVisible();

      const shell = page.locator('.app-shell');
      const collapsed = await shell.evaluate((node) => node.classList.contains('sidebar-collapsed'));
      await page.keyboard.press('Meta+B');
      await page.waitForTimeout(150);
      await expect.poll(() => shell.evaluate((node) => node.classList.contains('sidebar-collapsed'))).toBe(collapsed);

      await page.keyboard.press('Meta+,');
      await page.locator('.settings-nav-item').filter({ hasText: '快捷键' }).click();
      const again = page.locator('.shortcut-row').filter({ hasText: '主侧栏' }).first();
      await again.getByRole('button', { name: '恢复“主侧栏”的默认快捷键' }).click();
      await expect(again.locator('.shortcut-key')).toHaveCount(1);
      await expect(again.locator('.shortcut-key').first()).toHaveText('⌘B');
    } finally {
      await restorePreferences(before);
    }
  });

  test('Shift+mod+U marks the open conversation unread', async ({ page, request }) => {
    const list = (await (await request.get('/api/sessions', { headers })).json()) as {
      id: string;
      title: string;
      archivedAt?: string;
      running?: boolean;
    }[];
    // A running row shows the spinner in the one status slot, which outranks
    // the unread dot; pick an idle conversation so the dot is what we assert.
    const session = list.find((entry) => !entry.archivedAt && entry.running !== true);
    test.skip(!session, 'no idle session on this machine');

    const setUnread = (unread: boolean) =>
      request.post(`/api/sessions/${encodeURIComponent(session!.id)}/unread`, { headers, data: { unread } });

    await setUnread(false);
    try {
      await page.goto(`/session/${encodeURIComponent(session!.id)}?token=${encodeURIComponent(token)}`);
      await expect(page.locator('.sidebar')).toBeVisible();
      await expect(page.locator('.head-title')).toHaveText(session!.title);
      const row = page.locator('.session-row').filter({ hasText: session!.title }).first();
      await expect(row).toHaveClass(/active/);
      // Runs started after the list snapshot can still put a badge in the same
      // slot; this test is only meaningful while the dot is the visible status.
      test.skip((await row.locator('.session-spinner, .session-pending').count()) > 0, 'session started running');
      await expect(row.locator('.session-unread')).toHaveCount(0);

      await page.keyboard.press(`Shift+${MOD}+KeyU`);
      await expect
        .poll(async () => {
          const after = (await (await request.get('/api/sessions', { headers })).json()) as {
            id: string;
            unreadAt?: string;
          }[];
          return Boolean(after.find((entry) => entry.id === session!.id)?.unreadAt);
        })
        .toBe(true);
      await expect(row.locator('.session-unread')).toBeVisible();
    } finally {
      await setUnread(false);
    }
  });
});

test.describe('notifications', () => {
  test('a denied notification permission is explained instead of silently reverting', async ({ page, request }) => {
    const before = await (await request.get('/api/preferences', { headers })).json();
    // Browsers cannot be told "deny" from Playwright, so stand in for the one
    // API the page reads: the permission is refused on the user's click.
    await page.addInitScript(() => {
      let permission: NotificationPermission = 'default';
      Object.defineProperty(Notification, 'permission', {
        configurable: true,
        get: () => permission,
      });
      Notification.requestPermission = async () => {
        permission = 'denied';
        return permission;
      };
    });
    try {
      await request.patch('/api/preferences', {
        headers,
        data: { notifications: { ...before.notifications, system: false } },
      });
      await openApp(page);
      await page.locator('.sidebar [data-nav-id="settings"]').click();
      await page.locator('.settings-nav-item').filter({ hasText: '通知' }).click();
      const toggle = page.getByRole('switch', { name: '系统通知' });
      await expect(toggle).toHaveAttribute('aria-checked', 'false');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-checked', 'false');
      await expect(page.locator('.settings-hint')).toContainText('浏览器已拒绝通知权限');
    } finally {
      await restorePreferences(before);
    }
  });

  test('the notification page exposes every event switch', async ({ page }) => {
    await openApp(page);
    await page.locator('.sidebar [data-nav-id="settings"]').click();
    await page.locator('.settings-nav-item').filter({ hasText: '通知' }).click();
    await expect(page.getByRole('switch', { name: '提示音' })).toBeVisible();
    await expect(page.getByRole('switch', { name: '系统通知' })).toBeVisible();
    await expect(page.getByRole('switch', { name: '待处理' })).toBeVisible();
    await expect(page.getByRole('switch', { name: '运行失败' })).toBeVisible();
    await expect(page.getByRole('button', { name: /发送测试通知|允许并测试/ })).toBeVisible();
    await page.waitForTimeout(400);
    await page.screenshot({ path: 'artifacts/notifications-settings.png' });
  });
});
