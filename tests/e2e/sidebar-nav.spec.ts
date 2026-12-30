import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { SESSION_IDS } from './corpus';
import { readToken } from './token';

const token = readToken();
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const headers = { authorization: `Bearer ${token}` };
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function resetNav(request: APIRequestContext) {
  await request.post('/api/preferences/sidebar', {
    headers,
    data: {
      command: {
        type: 'set-nav',
        order: ['extensions', 'costs', 'remote'],
        hidden: ['remote'],
      },
    },
  });
}

async function openCustomize(page: Page) {
  const more = page.locator('.sidebar [data-nav-id="more"]');
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.sidebar-more-menu')).toBeVisible();
  await page.locator('.sidebar-more-menu [aria-label="自定义侧栏"]').click();
  await expect(page.locator('.sidebar-nav-customize')).toBeVisible();
}

async function customizeOrder(page: Page): Promise<string[]> {
  return page
    .locator('.sidebar-nav-customize-row')
    .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.navId ?? ''));
}

test.beforeEach(async ({ page, request }) => {
  await resetNav(request);
  await openApp(page);
  await page.reload();
  await expect(page.locator('.sidebar')).toBeVisible();
});

test.afterEach(async ({ request }) => {
  await resetNav(request);
});

test('new chat stays fixed, destinations default to extensions and costs, and More hovers open', async ({ page }) => {
  const views = page.locator('.sidebar-views');
  await expect(views.locator('.new-chat-btn')).toBeVisible();
  await expect(page.locator('.sidebar [data-nav-id="extensions"]')).toBeVisible();
  await expect(page.locator('.sidebar [data-nav-id="costs"]')).toBeVisible();
  await expect(page.locator('.sidebar [data-nav-id="remote"]')).toHaveCount(0);
  await expect(page.locator('.sidebar [data-nav-id="more"]')).toBeVisible();
  await expect(page.locator('.sidebar [data-nav-id="settings"]')).toBeVisible();
  await expect(page.locator('.sidebar [data-nav-id="settings"]')).toHaveClass(/settings-entry/);
  await expect(page.locator('.sidebar-foot .settings-entry svg')).toHaveCount(1);

  // First row is still 新会话 even after the configurable group.
  const firstView = await views.evaluate((node) => node.firstElementChild?.className ?? '');
  expect(firstView).toContain('new-chat-btn');

  const more = page.locator('.sidebar [data-nav-id="more"]');
  await more.hover();
  await expect(page.locator('.sidebar-more-menu')).toBeVisible();
  await expect(page.locator('.sidebar-more-menu [data-nav-id="remote"]')).toBeVisible();
  await page.mouse.move(700, 300);
  await expect(page.locator('.sidebar-more-menu')).toHaveCount(0, { timeout: 1500 });

  // Reopening by click and navigating through the overflow menu works.
  await more.click();
  await expect(page.locator('.sidebar-more-menu')).toBeVisible();
  await page.locator('.sidebar-more-menu [data-nav-id="remote"]').click();
  await expect(page.locator('.remote-layout')).toBeVisible();
  await expect(page.locator('.sidebar')).toBeVisible();
  // The hidden current destination marks More as active.
  await expect(page.locator('.sidebar [data-nav-id="more"]')).toHaveClass(/active/);
  await page.screenshot({ path: path.join(artifacts, 'sidebar-nav-remote-more.png') });
});

test('customize toggles visibility, reorders with drag and keyboard, persists and resets', async ({ page }) => {
  await openCustomize(page);
  await expect(page.locator('.sidebar-views > .new-chat-btn')).toBeVisible();
  expect(await customizeOrder(page)).toEqual(['extensions', 'costs', 'remote']);
  await expect(page.locator('.sidebar-nav-customize-row[data-nav-id="extensions"]')).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(page.locator('.sidebar-nav-customize-row[data-nav-id="costs"]')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.sidebar-nav-customize-row[data-nav-id="remote"]')).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await page.screenshot({ path: path.join(artifacts, 'sidebar-nav-customize.png') });

  // Toggling remote applies immediately, including the sidebar underneath.
  const remoteRow = page.locator('.sidebar-nav-customize-row[data-nav-id="remote"]');
  await remoteRow.click();
  await expect(remoteRow).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.sidebar [data-nav-id="remote"]')).toBeVisible();
  await expect
    .poll(async () => {
      const saved = (await (await page.request.get('/api/preferences', { headers })).json()) as {
        sidebarNavHidden?: string[];
      };
      return saved.sidebarNavHidden;
    })
    .toEqual([]);

  // Drag remote above extensions; the order is saved on drop.
  const row = (id: string) => page.locator(`.sidebar-nav-customize-row[data-nav-id="${id}"]`);
  await row('remote').dragTo(row('extensions'), { targetPosition: { x: 40, y: 4 } });
  await expect.poll(() => customizeOrder(page)).toEqual(['remote', 'extensions', 'costs']);
  await expect
    .poll(async () => {
      const saved = (await (await page.request.get('/api/preferences', { headers })).json()) as {
        sidebarNavOrder?: string[];
      };
      return saved.sidebarNavOrder;
    })
    .toEqual(['remote', 'extensions', 'costs']);

  // Keyboard moves on the drag handle also apply immediately.
  const grip = row('costs').locator('.sidebar-nav-grip');
  await grip.focus();
  await grip.press('ArrowUp');
  await expect.poll(() => customizeOrder(page)).toEqual(['remote', 'costs', 'extensions']);
  await expect
    .poll(async () => {
      const saved = (await (await page.request.get('/api/preferences', { headers })).json()) as {
        sidebarNavOrder?: string[];
      };
      return saved.sidebarNavOrder;
    })
    .toEqual(['remote', 'costs', 'extensions']);

  // Done only closes the customizer; the saved order is already live.
  await page.getByRole('button', { name: '完成' }).click();
  await expect(page.locator('.sidebar-nav-customize')).toHaveCount(0);
  const visible = await page
    .locator('.sidebar-views [data-nav-id]')
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.navId));
  expect(visible).toEqual(['remote', 'costs', 'extensions', 'more']);
  await expect(page.locator('.sidebar [data-nav-id="costs"]')).toBeVisible();
  await expect(page.locator('.sidebar [data-nav-id="remote"]')).toBeVisible();

  // Preferences are shared: reload keeps the custom order and visibility.
  await page.reload();
  await expect(page.locator('.sidebar')).toBeVisible();
  const afterReload = await page
    .locator('.sidebar-views [data-nav-id]')
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.navId));
  expect(afterReload).toEqual(['remote', 'costs', 'extensions', 'more']);

  // Reset applies immediately too: default order, remote hidden under More.
  await openCustomize(page);
  const reset = page.locator('.sidebar-nav-reset');
  await reset.hover();
  await expect(page.locator('.ui-tip')).toHaveCount(0);
  await reset.click();
  await expect.poll(() => customizeOrder(page)).toEqual(['extensions', 'costs', 'remote']);
  await expect(row('remote')).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('.sidebar [data-nav-id="remote"]')).toHaveCount(0);
  await expect
    .poll(async () => {
      const saved = (await (await page.request.get('/api/preferences', { headers })).json()) as {
        sidebarNavOrder?: string[];
        sidebarNavHidden?: string[];
      };
      return [saved.sidebarNavOrder, saved.sidebarNavHidden];
    })
    .toEqual([['extensions', 'costs', 'remote'], ['remote']]);
  await page.getByRole('button', { name: '完成' }).click();
  await expect(page.locator('.sidebar-nav-customize')).toHaveCount(0);
  await expect(page.locator('.sidebar [data-nav-id="more"]')).toBeVisible();
});

test('More pins on the first click, then closes and reopens on later clicks', async ({ page }) => {
  const more = page.locator('.sidebar [data-nav-id="more"]');
  const menu = page.locator('.sidebar-more-menu');
  await more.hover();
  await expect(menu).toBeVisible();

  // Clicking a hover-opened menu keeps it open instead of toggling shut.
  await more.click();
  await expect(menu).toBeVisible();
  await page.mouse.move(700, 300);
  await page.waitForTimeout(300);
  await expect(menu).toBeVisible();

  await more.click();
  await expect(menu).toHaveCount(0);
  await page.mouse.move(700, 300);
  await page.waitForTimeout(300);
  await expect(menu).toHaveCount(0);

  await more.click();
  await expect(menu).toBeVisible();
  await page.mouse.move(700, 300);
  await page.waitForTimeout(300);
  await expect(menu).toBeVisible();
  await more.click();
  await expect(menu).toHaveCount(0);
});

test('the customizer blocks the rest of the app and closes from the backdrop, Done or Escape', async ({ page }) => {
  await openCustomize(page);
  const dialog = page.locator('.sidebar-nav-customize');
  await expect(dialog).toHaveAttribute('aria-modal', 'true');

  // The scrim owns the workspace area while the card sits over the sidebar.
  const blocked = await page.evaluate(() => {
    const card = document.querySelector<HTMLElement>('.sidebar-nav-customize');
    if (!card) return false;
    const rect = card.getBoundingClientRect();
    const hit = document.elementFromPoint(
      Math.min(window.innerWidth - 12, rect.right + 80),
      Math.min(window.innerHeight - 12, rect.top + 20),
    );
    return Boolean(hit?.closest('.sidebar-nav-customize-scrim'));
  });
  expect(blocked).toBe(true);

  // Clicking outside the card dismisses the customizer.
  const box = await dialog.boundingBox();
  const size = page.viewportSize();
  if (!box || !size) throw new Error('customizer and viewport must be measurable');
  await page.mouse.click(Math.min(size.width - 12, box.x + box.width + 80), Math.min(size.height - 12, box.y + 24));
  await expect(page.locator('.sidebar-nav-customize')).toHaveCount(0);

  // Escape dismisses it as well.
  await openCustomize(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('.sidebar-nav-customize')).toHaveCount(0);

  // Done closes without changing the already-saved preferences.
  await openCustomize(page);
  await page.getByRole('button', { name: '完成' }).click();
  await expect(page.locator('.sidebar-nav-customize')).toHaveCount(0);
});

test('a rejected immediate save rolls the sidebar back, reports the error and keeps the customizer open', async ({
  page,
}) => {
  await openCustomize(page);
  await page.route('**/api/preferences/sidebar', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'nav write failed for test', code: 'internal' }),
    }),
  );
  try {
    const remote = page.locator('.sidebar-nav-customize-row[data-nav-id="remote"]');
    await remote.click();
    await expect(page.locator('.hm-toast-message')).toContainText('nav write failed for test');
    await expect(remote).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('.sidebar-nav-customize')).toBeVisible();
    await expect(page.locator('.sidebar [data-nav-id="remote"]')).toHaveCount(0);
    await expect(page.locator('.sidebar [data-nav-id="extensions"]')).toBeVisible();
    await page.getByRole('button', { name: '完成' }).click();
    await expect(page.locator('.sidebar-nav-customize')).toHaveCount(0);
  } finally {
    await page.unroute('**/api/preferences/sidebar').catch(() => {});
  }
});

test('the docked sidebar top bar carries sidebar toggle and chat history, not the content header', async ({ page }) => {
  await expect(page.locator('.sidebar-topbar .sidebar-toggle')).toBeVisible();
  await expect(page.locator('.sidebar-topbar .titlebar-history')).toBeVisible();
  await expect(page.locator('.workspace-header .sidebar-toggle')).toHaveCount(0);
  await expect(page.locator('.workspace-header .titlebar-history')).toHaveCount(0);
  await expect(page.locator('.workspace-header')).toBeVisible();

  // Collapsing from the sidebar's own top bar hands those controls to the
  // content header; expanding hands them back.
  await page.locator('.sidebar-topbar .sidebar-toggle').click();
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-collapsed/);
  await expect(page.locator('.sidebar-topbar')).toHaveCount(0);
  await expect(page.locator('.workspace-header .sidebar-toggle')).toBeVisible();
  await expect(page.locator('.workspace-header .titlebar-history')).toBeVisible();
  await expect(page.locator('.workspace-header button[aria-label="新会话"]')).toBeVisible();

  await page.locator('.workspace-header .sidebar-toggle').click();
  await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-collapsed/);
  await expect(page.locator('.sidebar-topbar .sidebar-toggle')).toBeVisible();
  await expect(page.locator('.workspace-header .sidebar-toggle')).toHaveCount(0);

  // Full-page destinations share the trail. While the sidebar is docked its top
  // bar keeps the history buttons; collapsed, the page header receives both the
  // sidebar toggle and the history pair.
  await page.locator('.sidebar [data-nav-id="extensions"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  await expect(page.locator('.workspace-header.page-header')).toBeVisible();
  await expect(page.locator('.workspace-header.page-header .sidebar-toggle')).toHaveCount(0);
  await expect(page.locator('.sidebar-topbar .sidebar-toggle')).toBeVisible();
  await expect(page.locator('.sidebar-topbar .titlebar-history')).toBeVisible();

  await page.locator('.sidebar-topbar .sidebar-toggle').click();
  await expect(page.locator('.workspace-header.page-header .sidebar-toggle')).toBeVisible();
  await expect(page.locator('.workspace-header.page-header .titlebar-history')).toBeVisible();
});

test('back and forward walk across destinations and conversations, excluding settings', async ({ page }) => {
  const pathname = () => new URL(page.url()).pathname;
  const history = page.locator('.sidebar-topbar .titlebar-history');
  await page.goto(`/session/${SESSION_IDS.short}?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.messages')).toBeVisible();
  await expect(history.locator('button[aria-label="后退"]')).toBeDisabled();

  await page.locator('.sidebar [data-nav-id="extensions"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  await expect.poll(pathname).toBe('/extensions');
  await expect(history.locator('button[aria-label="后退"]')).toBeEnabled();

  await page.locator('.sidebar [data-nav-id="costs"]').click();
  await expect(page.locator('.costs-view')).toBeVisible();
  await page.locator('.sidebar [data-nav-id="more"]').hover();
  await page.locator('.sidebar-more-menu [data-nav-id="remote"]').click();
  await expect(page.locator('.remote-view')).toBeVisible();
  await expect.poll(pathname).toBe('/remote');

  // Settings is full-screen and outside the trail: entering and returning does
  // not add a step or move the cursor.
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-page')).toBeVisible();
  await expect(page.locator('.titlebar-history')).toHaveCount(0);
  // The history keys also feed the settings page (mice that map their side
  // buttons to Cmd/Ctrl+[ / ]): forward does nothing, back returns.
  await page.keyboard.press(`${MOD}+BracketRight`);
  await expect(page.locator('.settings-page')).toBeVisible();
  await page.keyboard.press(`${MOD}+BracketLeft`);
  await expect(page.locator('.remote-view')).toBeVisible();
  await expect.poll(pathname).toBe('/remote');
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-page')).toBeVisible();
  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.remote-view')).toBeVisible();
  await expect.poll(pathname).toBe('/remote');

  await history.locator('button[aria-label="后退"]').click();
  await expect(page.locator('.costs-view')).toBeVisible();
  await expect.poll(pathname).toBe('/costs');
  await history.locator('button[aria-label="后退"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  await expect.poll(pathname).toBe('/extensions');
  await history.locator('button[aria-label="后退"]').click();
  await expect(page.locator('.messages')).toBeVisible();
  await expect.poll(pathname).toBe(`/session/${SESSION_IDS.short}`);
  await expect(history.locator('button[aria-label="后退"]')).toBeDisabled();

  await history.locator('button[aria-label="前进"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  await expect.poll(pathname).toBe('/extensions');
  await history.locator('button[aria-label="前进"]').click();
  await expect(page.locator('.costs-view')).toBeVisible();
  await expect.poll(pathname).toBe('/costs');
  await history.locator('button[aria-label="前进"]').click();
  await expect(page.locator('.remote-view')).toBeVisible();
  await expect.poll(pathname).toBe('/remote');
  await expect(history.locator('button[aria-label="前进"]')).toBeDisabled();
});

test('back from a destination to a new-chat draft restores the draft URL', async ({ page }) => {
  const pathname = () => new URL(page.url()).pathname;
  await expect(page.locator('.composer-input')).toBeVisible();
  const history = page.locator('.sidebar-topbar .titlebar-history');
  await page.locator('.sidebar [data-nav-id="extensions"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  await expect.poll(pathname).toBe('/extensions');

  await history.locator('button[aria-label="后退"]').click();
  await expect(page.locator('.extensions-view')).toHaveCount(0);
  await expect(page.locator('.composer-input')).toBeVisible();
  await expect.poll(pathname).toBe('/');
  // Reloading the draft keeps it on the draft page instead of reopening the view.
  await page.reload();
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.composer-input')).toBeVisible();
  await expect(page.locator('.extensions-view')).toHaveCount(0);
  await expect.poll(pathname).toBe('/');
});

test('a full-page destination keeps the trail usable while the workbench is maximized', async ({ page }) => {
  const pathname = () => new URL(page.url()).pathname;
  await page.goto(`/session/${SESSION_IDS.short}?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.messages')).toBeVisible();
  await page.getByRole('button', { name: '展开辅助侧栏' }).click();
  await expect(page.locator('.right-shell')).toHaveClass(/open/);
  await page.locator('.rsb-maximize').click();
  await expect(page.locator('.right-sidebar')).toHaveClass(/maximized/);

  await page.locator('.sidebar [data-nav-id="extensions"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  const back = page.locator('.sidebar-topbar .titlebar-history button[aria-label="后退"]');
  await expect(back).toBeVisible();
  await expect(back).toBeEnabled();
  await back.click();
  await expect(page.locator('.extensions-view')).toHaveCount(0);
  await expect.poll(pathname).toBe(`/session/${SESSION_IDS.short}`);

  await page.locator('.sidebar [data-nav-id="extensions"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  await page.keyboard.press(`${MOD}+BracketLeft`);
  await expect(page.locator('.extensions-view')).toHaveCount(0);
  await expect.poll(pathname).toBe(`/session/${SESSION_IDS.short}`);
});

test('forking from a destination records the fork on the shared trail', async ({ page, request }) => {
  const pathname = () => new URL(page.url()).pathname;
  await page.goto(`/session/${SESSION_IDS.pinnedOne}?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.messages')).toBeVisible();
  await page.locator('.sidebar [data-nav-id="extensions"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();

  await page.locator(`.session-row[data-session-id="${SESSION_IDS.pinnedOne}"]`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '分叉会话' }).click();
  await expect(page.locator('.extensions-view')).toHaveCount(0);
  await expect(page.locator('.messages')).toBeVisible();
  await expect.poll(pathname).not.toBe('/extensions');
  const forkedPath = pathname();
  const forkedId = decodeURIComponent(forkedPath.split('/').filter(Boolean).pop() ?? '');
  const history = page.locator('.sidebar-topbar .titlebar-history');
  try {
    await history.locator('button[aria-label="后退"]').click();
    await expect(page.locator('.extensions-view')).toBeVisible();
    await expect.poll(pathname).toBe('/extensions');
    await history.locator('button[aria-label="前进"]').click();
    await expect(page.locator('.messages')).toBeVisible();
    await expect.poll(pathname).toBe(forkedPath);
  } finally {
    if (forkedId) await request.delete(`/api/sessions/${encodeURIComponent(forkedId)}`, { headers });
  }
});

test('the More menu stays above a maximized workbench', async ({ page }) => {
  await page.goto(`/session/${SESSION_IDS.short}?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.messages')).toBeVisible();

  await page.getByRole('button', { name: '展开辅助侧栏' }).click();
  await expect(page.locator('.right-shell')).toHaveClass(/open/);
  await page.locator('.rsb-maximize').click();
  await expect(page.locator('.right-sidebar')).toHaveClass(/maximized/);

  const more = page.locator('.sidebar [data-nav-id="more"]');
  await more.hover();
  const menu = page.locator('.sidebar-more-menu');
  await expect(menu).toBeVisible();
  // The menu opens into the area the maximized workbench now owns; a hit test
  // proves it paints above that pane rather than underneath it.
  const paintedOnTop = await menu.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(24, rect.height / 2));
    return Boolean(hit && node.contains(hit));
  });
  expect(paintedOnTop).toBe(true);
  await page.screenshot({ path: path.join(artifacts, 'sidebar-more-maximized.png') });
});

test('a sidebar destination owns the highlight and settings returns to it', async ({ page }) => {
  const pathname = () => new URL(page.url()).pathname;
  const row = page.locator(`.session-row[data-session-id="${SESSION_IDS.pinnedOne}"]`);
  await page.goto(`/session/${SESSION_IDS.pinnedOne}?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.messages')).toBeVisible();
  await expect(row).toHaveClass(/active/);

  // Leaving the conversation for a destination clears the stale conversation
  // highlight; the destination row is the one active entry.
  await page.locator('.sidebar [data-nav-id="extensions"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  await expect(page.locator('.sidebar [data-nav-id="extensions"]')).toHaveClass(/active/);
  await expect(page.locator('.session-row.active')).toHaveCount(0);

  // Settings returns to the view it was opened from, not to the old session.
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-page')).toBeVisible();
  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  await expect(page.locator('.messages')).toHaveCount(0);
  await expect.poll(pathname).toBe('/extensions');
  await expect(page.locator('.session-row.active')).toHaveCount(0);

  // The same rule holds for another destination, including the address bar.
  await page.locator('.sidebar [data-nav-id="costs"]').click();
  await expect(page.locator('.costs-view')).toBeVisible();
  await expect(page.locator('.session-row.active')).toHaveCount(0);
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-page')).toBeVisible();
  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.costs-view')).toBeVisible();
  await expect.poll(pathname).toBe('/costs');

  // Opening settings from the conversation still returns to that conversation.
  await page.goto(`/session/${SESSION_IDS.pinnedOne}?token=${encodeURIComponent(token)}`);
  await expect(row).toHaveClass(/active/);
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.messages')).toBeVisible();
  await expect(row).toHaveClass(/active/);
  await expect.poll(pathname).toBe(`/session/${SESSION_IDS.pinnedOne}`);
});

test('the settings nav runs full height and its back control sits below the titlebar strip', async ({ page }) => {
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-view:not(.settings-skeleton)')).toBeVisible();
  const layout = await page.evaluate(() => {
    const nav = document.querySelector<HTMLElement>('.settings-nav');
    const topbar = document.querySelector<HTMLElement>('.settings-topbar');
    const back = topbar?.querySelector<HTMLElement>('button[aria-label="返回"]') ?? null;
    const title = topbar?.querySelector<HTMLElement>('.settings-topbar-title') ?? null;
    const content = document.querySelector<HTMLElement>('.settings-content');
    if (!nav || !topbar || !back || !title || !content) throw new Error('missing settings layout nodes');
    const navRect = nav.getBoundingClientRect();
    const backRect = back.getBoundingClientRect();
    const titleRect = title.getBoundingClientRect();
    const contentRect = content.getBoundingClientRect();
    return {
      navTop: navRect.top,
      navBottom: navRect.bottom,
      backTop: backRect.top,
      titleTop: titleRect.top,
      contentTop: contentRect.top,
      viewportHeight: window.innerHeight,
      navBackground: getComputedStyle(nav).backgroundColor,
    };
  });
  expect(layout.navTop).toBe(0);
  expect(Math.abs(layout.navBottom - layout.viewportHeight)).toBeLessThan(1);
  expect(layout.navBackground).not.toBe('rgba(0, 0, 0, 0)');
  expect(layout.contentTop).toBe(0);
  // The 44px window title strip stays empty above the controls.
  expect(layout.backTop).toBeGreaterThanOrEqual(44);
  expect(layout.titleTop).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: path.join(artifacts, 'settings-nav-full-height.png') });

  // The back row has no tooltip and the whole row dismisses settings.
  const backButton = page.locator('.settings-topbar-back');
  await backButton.hover();
  await expect(page.locator('.ui-tip')).toHaveCount(0);
  const row = await backButton.boundingBox();
  if (!row) throw new Error('missing settings back row');
  await page.mouse.click(row.x + row.width - 12, row.y + row.height / 2);
  await expect(page.locator('.settings-page')).toHaveCount(0);
});

test('the footer settings row has no divider and the list fades above it', async ({ page }) => {
  const foot = page.locator('.sidebar-foot');
  await expect(foot).toBeVisible();
  await expect(foot).toHaveCSS('border-top-width', '0px');
  await expect(foot).toHaveCSS('border-top-style', 'none');

  // A short window makes the list overflow; its bottom edge dissolves with the
  // same mask the top edge uses once scrolled, instead of meeting a divider.
  await page.setViewportSize({ width: 1440, height: 420 });
  const list = page.locator('.sidebar-scroll');
  await expect(list).toHaveClass(/more-below/);
  const mask = await list.evaluate((node) => getComputedStyle(node).maskImage);
  expect(mask).toContain('calc(100% - 24px)');
  expect(mask).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
});
