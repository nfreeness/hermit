import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';

const token = readToken();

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

async function openSession(page: Page, id: string) {
  await page.locator(`.session-row[data-session-id="${id}"]`).first().click();
  await expect(page).toHaveURL(/\/session\//);
}

async function sidebarIds(page: Page): Promise<string[]> {
  return page
    .locator('.sidebar-scroll .session-row:visible')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-session-id')).filter((id): id is string => !!id));
}

test('dragging a conversation into the composer inserts and validates a reference', async ({ page }) => {
  await openApp(page);
  await expandProjects(page);
  const ids = await sidebarIds(page);
  test.skip(ids.length < 6, 'the corpus needs six visible conversations');
  const [current, second, third, fourth, fifth] = ids;
  await openSession(page, current);
  await expect(page.locator('.composer-box')).toBeVisible();

  const chip = (id: string) => page.locator(`.composer-session-ref[data-session-id="${id}"]`);
  const dragToComposer = (id: string) =>
    page.locator(`.session-row[data-session-id="${id}"]`).dragTo(page.locator('.composer-box'));

  await dragToComposer(second);
  await expect(chip(second)).toHaveCount(1);
  await expect(page.locator('.hm-toast-message')).toHaveCount(0);

  await dragToComposer(second);
  await expect(page.locator('.hm-toast-message').last()).toHaveText('该会话已在引用中');
  await expect(chip(second)).toHaveCount(1);

  await dragToComposer(current);
  await expect(page.locator('.hm-toast-message').last()).toHaveText('不能引用当前会话');
  await expect(chip(current)).toHaveCount(0);

  await dragToComposer(third);
  await dragToComposer(fourth);
  await expect(page.locator('.composer-session-ref')).toHaveCount(3);

  await dragToComposer(fifth);
  await expect(page.locator('.hm-toast-message').last()).toHaveText('一条消息最多引用 3 个会话');
  await expect(page.locator('.composer-session-ref')).toHaveCount(3);
  await expect(chip(third)).toHaveCount(1);
  await expect(chip(fourth)).toHaveCount(1);
  await expect(chip(fifth)).toHaveCount(0);

  await page.screenshot({ path: 'artifacts/verify-session-drag-composer.png' });
});

test('the drop outline follows the composer card', async ({ page }) => {
  await openApp(page);
  await expandProjects(page);
  const [current] = await sidebarIds(page);
  await openSession(page, current);

  const card = page.locator('.composer-box');
  await card.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.setData('application/x-hermit-session', JSON.stringify({ sessionId: 'probe', label: 'probe' }));
    element.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });

  const outline = page.locator('.composer-drop');
  await expect(outline).toBeVisible();
  const cardBox = await card.boundingBox();
  const outlineBox = await outline.boundingBox();
  if (!cardBox || !outlineBox) throw new Error('missing composer geometry');
  expect(outlineBox.x).toBeCloseTo(cardBox.x, 0);
  expect(outlineBox.y).toBeCloseTo(cardBox.y, 0);
  expect(outlineBox.width).toBeCloseTo(cardBox.width, 0);
  expect(outlineBox.height).toBeCloseTo(cardBox.height, 0);

  const radius = (locator: typeof card) => locator.evaluate((element) => getComputedStyle(element).borderTopLeftRadius);
  expect(await radius(outline)).toBe(await radius(card));

  await page.screenshot({ path: 'artifacts/verify-session-drag-outline.png' });
});

test('dragging an activity row inserts a reference without reordering', async ({ page }) => {
  // The corpus dates are fixed while the activity view only lists the last
  // seven days; shift the list's timestamps so its rows land in that window.
  const newest = Date.parse('2026-11-15T09:00:00.000Z');
  const shift = Date.now() - newest;
  await page.route(
    (url) => url.pathname === '/api/sessions',
    async (route) => {
      // The client may already hold an etag from an earlier list request; a
      // 304 would leave no body to shift.
      const headers = { ...route.request().headers() };
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
      const response = await route.fetch({ headers });
      const raw = await response.text();
      const rows = JSON.parse(raw) as { updatedAt: string }[];
      const body = rows.map((row) => ({
        ...row,
        updatedAt: new Date(Date.parse(row.updatedAt) + shift).toISOString(),
      }));
      await route.fulfill({ response, body: JSON.stringify(body) });
    },
  );
  await openApp(page);
  await expandProjects(page);
  const [current] = await sidebarIds(page);
  await openSession(page, current);

  await page.locator('.view-toggle').click();
  await expect(page.locator('.sidebar-section').first()).toBeVisible();
  // The project name lives in the hover card; activity rows stay single-line.
  await expect(page.locator('.sidebar-scroll .session-project')).toHaveCount(0);
  const collapsed = page.locator('.section-toggle[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();

  const rows = page.locator('.sidebar-scroll .session-row:visible');
  const ids = await rows.evaluateAll((items) =>
    items.map((item) => item.getAttribute('data-session-id')).filter((id): id is string => !!id),
  );
  test.skip(ids.length < 2, 'the activity view needs another conversation');
  const source = ids.find((id) => id !== current);
  if (!source) throw new Error('no activity row to drag');

  await page.locator(`.sidebar-scroll .session-row[data-session-id="${source}"]`).dragTo(page.locator('.composer-box'));
  await expect(page.locator(`.composer-session-ref[data-session-id="${source}"]`)).toHaveCount(1);
  await expect(page.locator('.sidebar.dragging')).toHaveCount(0);

  await page.screenshot({ path: 'artifacts/verify-session-drag-activity.png' });
});
