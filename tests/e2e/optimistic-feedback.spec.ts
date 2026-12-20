import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { token } from './token';

const headers = { authorization: `Bearer ${token}` };

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function expandProjects(page: Page) {
  await expect(page.locator('.project-row').first()).toBeVisible();
  const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  // Compact projects hide the tail behind "显示全部".
  for (let round = 0; round < 5; round += 1) {
    const buttons = page.locator('.session-show-all');
    const count = await buttons.count();
    if (count === 0) break;
    for (let index = 0; index < count; index += 1) {
      const button = buttons.nth(index);
      if (await button.isVisible().catch(() => false)) await button.click();
    }
  }
}

/**
 * Pick only from non-pinned blocks: the sandbox seeds two pinned samples and
 * later specs expect the pinned section to exist, so these tests must not
 * unpin the seed rows permanently.
 */
function unpinnedIdleRows(page: Page) {
  return page.locator('.sidebar-section:not([data-block-id="@pinned"]) .session-row:not(:has(.session-spinner))');
}

function row(page: Page, id: string) {
  return page.locator(`.session-row[data-session-id="${id}"]`);
}

function rowWrap(page: Page, id: string) {
  return page.locator(`.session-row-wrap:has(.session-row[data-session-id="${id}"])`);
}

function pinnedRow(page: Page, id: string) {
  return page.locator(`[data-block-id="@pinned"] .session-row[data-session-id="${id}"]`);
}

async function unpin(page: Page, request: APIRequestContext, id: string) {
  await request.post(`/api/sessions/${id}/pin`, { headers, data: { pinned: false } });
  await expect(pinnedRow(page, id)).toHaveCount(0);
}

test('pin is optimistic, shows pending on slow writes, and rolls back on failure', async ({ page, request }) => {
  await openApp(page);
  await expandProjects(page);
  await expect(unpinnedIdleRows(page).first()).toBeVisible();
  const target = await unpinnedIdleRows(page).first().getAttribute('data-session-id');
  test.skip(!target, '没有可见且空闲的会话');
  if (!target) return;

  await unpin(page, request, target);
  await expect(row(page, target)).toBeVisible();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let intercepted = 0;
  await page.route(`**/api/sessions/${target}/pin`, async (route) => {
    intercepted += 1;
    await gate;
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'pin failed for test' }),
    });
  });

  try {
    await row(page, target).hover();
    await rowWrap(page, target).locator('button[aria-label^="置顶："]').click();
    // The row moves into 置顶 before the request answers.
    await expect(pinnedRow(page, target)).toBeVisible();
    await expect.poll(() => intercepted).toBe(1);
    await expect(row(page, target)).toHaveAttribute('aria-busy', 'true');

    release();
    // Failure rolls pinnedAt back and clears the pending marker.
    await expect(pinnedRow(page, target)).toHaveCount(0);
    await expect(row(page, target)).not.toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('.hm-toast-message')).toContainText('pin failed for test');
  } finally {
    release();
    await page.unroute(`**/api/sessions/${target}/pin`);
    await request.post(`/api/sessions/${target}/pin`, { headers, data: { pinned: false } }).catch(() => {});
  }
});

test('a pin in one window reaches another window', async ({ page, context, request }) => {
  await openApp(page);
  await expandProjects(page);
  await expect(unpinnedIdleRows(page).first()).toBeVisible();
  const target = await unpinnedIdleRows(page).first().getAttribute('data-session-id');
  test.skip(!target, '没有可见且空闲的会话');
  if (!target) return;

  const second = await context.newPage();
  try {
    await openApp(second);
    await expandProjects(second);
    await expect(unpinnedIdleRows(second).first()).toBeVisible();
    await unpin(page, request, target);
    await expect(row(page, target)).toBeVisible();
    await expect(row(second, target)).toBeVisible();

    await row(page, target).hover();
    await rowWrap(page, target).locator('button[aria-label^="置顶："]').click();

    await expect(pinnedRow(page, target)).toBeVisible();
    await expect(pinnedRow(second, target)).toBeVisible();
  } finally {
    await request.post(`/api/sessions/${target}/pin`, { headers, data: { pinned: false } }).catch(() => {});
    await second.close();
  }
});

test('a sidebar command rolls back when the write and preference refetch both fail', async ({ page, request }) => {
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    sessionSortMode?: string;
  };
  const wasManual = before.sessionSortMode === 'manual';
  const targetLabel = wasManual ? '最近更新' : '手动排序';
  const originalLabel = wasManual ? '手动排序' : '最近更新';

  await openApp(page);
  await expect(page.locator('.project-row').first()).toBeVisible();

  await page.route('**/api/preferences/sidebar', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'sidebar command failed for test', code: 'internal' }),
    }),
  );
  let failGet = false;
  await page.route('**/api/preferences', (route) => {
    if (failGet && route.request().method() === 'GET') {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'preferences refetch failed for test', code: 'internal' }),
      });
    }
    return route.continue();
  });

  try {
    failGet = true;
    const menuHead = page.locator('.section-head:has(button[aria-label="排序与分区"])');
    const menuButton = page.locator('button[aria-label="排序与分区"]');
    await menuHead.hover();
    await menuButton.click();
    await page.getByRole('menuitem', { name: '会话排序方式' }).click();
    const targetItem = page.getByRole('menuitem', { name: targetLabel });
    await targetItem.waitFor({ state: 'visible' });
    await targetItem.click();
    await expect(page.locator('.hm-toast-message')).toContainText('sidebar command failed for test');

    // The optimistic choice must be gone even though the refetch failed too.
    await menuHead.hover();
    await menuButton.click();
    await page.getByRole('menuitem', { name: '会话排序方式' }).hover();
    const originalItem = page.getByRole('menuitem', { name: originalLabel });
    await originalItem.waitFor({ state: 'visible' });
    expect(await targetItem.locator('svg').count()).toBe(1);
    expect(await originalItem.locator('svg').count()).toBe(2);
  } finally {
    await page.unroute('**/api/preferences/sidebar').catch(() => {});
    await page.unroute('**/api/preferences').catch(() => {});
  }
});
