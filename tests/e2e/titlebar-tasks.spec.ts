import fs from 'node:fs';
import path from 'node:path';
import { test, expect, chromium, type Page } from '@playwright/test';
import { SESSION_IDS } from './corpus';
import { readToken } from './token';
import { disableTailCapability } from './tail';

const token = readToken();
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

let injected: Record<string, unknown>[] = [];

function liveTask(): Record<string, unknown> {
  return {
    taskId: 'task-e2e-1',
    taskType: 'local_bash',
    description: 'pnpm --filter server test',
    command: 'pnpm --filter server test',
    status: 'running',
    startedAt: new Date().toISOString(),
    durationMs: null,
  };
}

async function injectTasks(page: Page) {
  await page.route('**/api/sessions/*', async (route) => {
    try {
      const url = new URL(route.request().url());
      if (route.request().method() !== 'GET' || !/^\/api\/sessions\/[^/]+$/.test(url.pathname)) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const json = await response.json();
      json.tasks = injected;
      await route.fulfill({ response, json });
    } catch (error) {
      // A late background poll can still be in flight when the test finishes
      // and Playwright tears the page down; the response is disposed then.
      const message = error instanceof Error ? error.message : String(error);
      if (
        !page.isClosed() &&
        !message.includes('Response has been disposed') &&
        !message.includes('Target page, context or browser has been closed')
      ) {
        throw error;
      }
    }
  });
}

async function watchErrors(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

test('desktop title bar count opens the tasks tab', async ({ page }) => {
  injected = [liveTask()];
  const errors = await watchErrors(page);
  await injectTasks(page);
  await disableTailCapability(page);
  await page.goto(`/session/${SESSION_IDS.group}?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.messages')).toBeVisible();

  const pill = page.locator('.task-pill');
  await expect(pill).toBeVisible();
  await expect(pill).toHaveText('1');
  await expect(pill).toHaveAttribute('aria-label', '1 个后台任务运行中，打开后台任务面板');
  await expect(page.locator('.background-tasks-dock')).toHaveCount(0);
  // The pill hugs the title on the left rather than the trailing controls.
  const titleBox = await page.locator('.head-title').boundingBox();
  const pillBox = await pill.boundingBox();
  if (!titleBox || !pillBox) throw new Error('title or task pill has no layout box');
  const gap = pillBox.x - (titleBox.x + titleBox.width);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThan(24);
  await page.screenshot({ path: path.join(artifacts, 'titlebar-tasks-desktop-idle.png') });

  await pill.click();
  const sidebar = page.locator('.right-sidebar');
  await expect(sidebar).toBeVisible();
  const tabStrip = page.locator('.app-titlebar-panel .rsb-tabbar');
  await expect(tabStrip.locator('.rsb-tab.active')).toContainText('后台任务');
  await expect(sidebar).toContainText('pnpm --filter server test');
  // The trigger stays put even with only the tasks tab in the panel.
  await expect(page.locator('.task-pill')).toBeVisible();
  await page.screenshot({ path: path.join(artifacts, 'titlebar-tasks-desktop-open.png') });

  // Clicking again with only the tasks tab toggles the panel closed, and the
  // trigger still stays visible to reopen it.
  await pill.click();
  await expect(page.locator('.right-shell')).toHaveAttribute('aria-hidden', 'true');
  await expect(page.locator('.task-pill')).toBeVisible();
  await pill.click();
  await expect(page.locator('.right-shell')).toHaveAttribute('aria-hidden', 'false');
  await expect(tabStrip.locator('.rsb-tab.active')).toContainText('后台任务');

  // Another tab takes the body; the header keeps the count and no tab dot.
  await tabStrip.getByRole('button', { name: '新建标签页' }).click();
  await page.locator('.rsb-new-item').filter({ hasText: '变更' }).click();
  await expect(tabStrip.locator('.rsb-tab.active')).toContainText('变更');
  await expect(page.locator('.task-pill')).toBeVisible();
  await page.screenshot({ path: path.join(artifacts, 'titlebar-tasks-desktop-other-tab.png') });

  // Zero running tasks removes the count and the tab mark.
  injected = [];
  await page.reload();
  await expect(page.locator('.messages')).toBeVisible();
  await expect(page.locator('.task-pill')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('phone badge rides the workbench toggle', async () => {
  injected = [liveTask()];
  const browser = await chromium.launch({
    args: ['--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=2,availableHoverTypes=2'],
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  const errors = await watchErrors(page);
  await injectTasks(page);
  await disableTailCapability(page);
  await page.goto(`/session/${SESSION_IDS.group}?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.mobile-chat-page')).toBeVisible();

  const badge = page.locator('.mobile-head-badge');
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText('1');
  const toggle = page.locator('.mobile-head-btn[aria-label*="后台任务运行中"]');
  await expect(toggle).toHaveAttribute('aria-label', '辅助侧栏，1 个后台任务运行中');
  await page.screenshot({ path: path.join(artifacts, 'titlebar-tasks-mobile-idle.png') });

  await toggle.click();
  const sheet = page.locator('.mobile-right-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('.rsb-tab.active')).toContainText('后台任务');
  await expect(sheet).toContainText('pnpm --filter server test');

  // Opening another tool tab leaves the tasks tab unmarked.
  await sheet.getByRole('button', { name: '新建标签页' }).click();
  await page.locator('.rsb-new-item').filter({ hasText: '变更' }).click();
  await expect(sheet.locator('.rsb-tab.active')).toContainText('变更');
  await page.screenshot({ path: path.join(artifacts, 'titlebar-tasks-mobile-other-tab.png') });

  await sheet.getByRole('button', { name: '收起辅助侧栏' }).click();
  await expect(page.locator('.mobile-head-badge')).toBeVisible();
  await expect(page.locator('.mobile-head-badge')).toHaveText('1');
  expect(errors).toEqual([]);
  await context.close();
  await browser.close();
});
