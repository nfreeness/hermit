import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { readToken } from './token';

const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

/**
 * A phone can report `(hover: hover)` while its primary pointer is still
 * coarse: the digitizer advertises hover. The desktop sidebar rules that
 * reserve the trailing pin/archive strip on hover are gated by `hover:
 * hover`, so on such a phone they run inside the mobile shell too, where the
 * buttons are not rendered; tapping a row then leaves its time or count
 * shifted left until the next tap.
 *
 * Playwright cannot emulate the hover/pointer media features, so the browser
 * is launched with the same input profile Blink sees on the phone.
 */

const token = readToken();
const headers = { authorization: `Bearer ${token}` };

test.use({
  viewport: { width: 390, height: 844 },
  launchOptions: {
    args: ['--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=2,availableHoverTypes=2'],
  },
});

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.mobile-sessions-page .sidebar')).toBeVisible();
}

async function expandProjects(page: Page) {
  await expect(page.locator('.project-row').first()).toBeVisible();
  // The phone sidebar is an accordion: only one project stays open. Open the
  // one that actually holds conversations (the empty fixture projects exist
  // only for the empty-state spec).
  const group = page.locator('.project-group:has(.project-count)').first();
  const toggle = group.locator('.project-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.project-sessions .session-row').first()).toBeVisible();
}

function css(locator: Locator, property: string) {
  return locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);
}

function right(locator: Locator) {
  return locator.evaluate((element) => element.getBoundingClientRect().right);
}

test('hiding runtime icons collapses the phone icon column', async ({ page }) => {
  await openApp(page);
  await page.evaluate(() => {
    localStorage.setItem(
      'hermit.prefs.v1',
      JSON.stringify({
        version: 1,
        revision: Date.now(),
        source: 'e2e',
        values: {
          display: {
            timeline: 'standard',
            foldedReplies: 'final',
            showInternalEvents: false,
            sidebarRuntimeIcons: false,
          },
        },
      }),
    );
  });
  await page.reload();
  await expandProjects(page);

  const row = page.locator('.project-sessions .session-row').first();
  await expect(row.locator('.session-mark')).toHaveCount(0);
  const measure = await row.evaluate((element) => {
    const title = element.querySelector('.session-title-text')?.getBoundingClientRect();
    const preview = element.querySelector('.session-preview')?.getBoundingClientRect();
    if (!title || !preview) return null;
    const style = getComputedStyle(element);
    return {
      titleLeft: title.left,
      previewLeft: preview.left,
      contentLeft:
        element.getBoundingClientRect().left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
    };
  });
  if (!measure) throw new Error('phone row has no title or preview');
  expect(Math.abs(measure.titleLeft - measure.previewLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(measure.titleLeft - measure.contentLeft)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: path.join(artifacts, 'mobile-session-list-icons-hidden.png') });
});

test('hiding runtime icons keeps a phone draft row aligned', async ({ page }) => {
  await openApp(page);
  await expandProjects(page);
  const first = page.locator('.project-sessions .session-row').first();
  const id = await first.getAttribute('data-session-id');
  if (!id) throw new Error('phone row has no session id');
  await first.click();
  await expect(page.locator('.mobile-chat-page')).toBeVisible();
  await page.locator('.composer-input').fill('未发送的草稿');
  await page.getByRole('button', { name: '返回会话' }).click();
  await expect(page.locator('.mobile-chat-page')).toHaveCount(0);

  await page.evaluate(() => {
    localStorage.setItem(
      'hermit.prefs.v1',
      JSON.stringify({
        version: 1,
        revision: Date.now(),
        source: 'e2e',
        values: {
          display: {
            timeline: 'standard',
            foldedReplies: 'final',
            showInternalEvents: false,
            sidebarRuntimeIcons: false,
          },
        },
      }),
    );
  });
  await page.reload();
  await expandProjects(page);

  const row = page.locator(`.session-row[data-session-id="${id}"]`);
  await expect(row.locator('.session-draft-icon')).toBeVisible();
  const measure = await row.evaluate((element) => {
    const title = element.querySelector('.session-title-text')?.getBoundingClientRect();
    const preview = element.querySelector('.session-preview')?.getBoundingClientRect();
    const draft = element.querySelector('.session-draft-icon')?.getBoundingClientRect();
    if (!title || !preview || !draft) return null;
    const style = getComputedStyle(element);
    return {
      titleLeft: title.left,
      previewLeft: preview.left,
      draftRight: draft.right,
      contentLeft:
        element.getBoundingClientRect().left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
    };
  });
  if (!measure) throw new Error('phone draft row is missing its title, preview or mark');
  expect(Math.abs(measure.titleLeft - measure.previewLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(measure.titleLeft - measure.contentLeft)).toBeLessThanOrEqual(1);
  expect(measure.draftRight).toBeLessThanOrEqual(measure.contentLeft);
  await page.screenshot({ path: path.join(artifacts, 'mobile-session-list-draft-hidden.png') });

  const box = await row.boundingBox();
  if (!box) throw new Error('phone draft row has no box');
  const point = {
    pointerId: 1,
    pointerType: 'touch',
    isPrimary: true,
    button: 0,
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height / 2,
  };
  await row.dispatchEvent('pointerdown', point);
  await page.waitForTimeout(560);
  await row.dispatchEvent('pointerup', point);
  await expect(page.locator('.session-sheet')).toBeVisible();
  await page.getByRole('menuitem', { name: '重命名' }).click();

  const renaming = page.locator('.session-row-wrap.renaming');
  await expect(renaming).toBeVisible();
  const editing = await renaming.evaluate((element) => {
    const input = element.querySelector('.rename-input')?.getBoundingClientRect();
    const preview = element.querySelector('.session-preview')?.getBoundingClientRect();
    const draft = element.querySelector('.session-draft-icon')?.getBoundingClientRect();
    if (!input || !preview || !draft) return null;
    const style = getComputedStyle(element);
    return {
      inputLeft: input.left,
      previewLeft: preview.left,
      draftRight: draft.right,
      contentLeft:
        element.getBoundingClientRect().left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth),
    };
  });
  if (!editing) throw new Error('phone rename row is missing its input, preview or mark');
  expect(Math.abs(editing.inputLeft - editing.previewLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(editing.inputLeft - editing.contentLeft)).toBeLessThanOrEqual(1);
  expect(editing.draftRight).toBeLessThanOrEqual(editing.contentLeft);
});

test('phone settings names the icon switch under the session list', async ({ page }) => {
  await openApp(page);
  await page.locator('.mobile-tab').filter({ hasText: '设置' }).click();
  await page.locator('.mobile-settings-row').filter({ hasText: '通用' }).click();
  await expect(page.locator('.settings-subhead').filter({ hasText: '会话列表' })).toBeVisible();
  await expect(page.getByRole('switch', { name: '显示运行时图标' })).toHaveAttribute('aria-checked', 'true');
  await page.screenshot({ path: path.join(artifacts, 'mobile-settings-session-list.png') });
});

test('hovering a phone row keeps the desktop action strip out of the layout', async ({ page }) => {
  await openApp(page);
  await expandProjects(page);

  const projectRow = page.locator('.project-row').first();
  const toggle = projectRow.locator('.project-toggle');
  const count = toggle.locator('.project-count');
  const countRight = await right(count);

  await projectRow.hover();
  await expect.poll(() => css(toggle, 'padding-right')).toBe('0px');
  expect(Math.abs((await right(count)) - countRight)).toBeLessThanOrEqual(1);

  const sessionRow = page.locator('.project-sessions .session-row').first();
  const time = sessionRow.locator('.session-time');
  const timeRight = await right(time);

  await sessionRow.hover();
  await expect.poll(() => css(sessionRow, 'padding-right')).toBe('18px');
  expect(Math.abs((await right(time)) - timeRight)).toBeLessThanOrEqual(1);
});

test('an unread mark keeps the hover strip out of both the row and its project', async ({ page, request }) => {
  await openApp(page);
  await expandProjects(page);

  const sessionRow = page.locator('.project-sessions .session-row').first();
  const id = await sessionRow.getAttribute('data-session-id');
  if (!id) throw new Error('the first project conversation has no id');
  // The row unmounts when the project collapses, so the group is pinned by
  // its position instead of by a descendant that disappears.
  const groupIndex = await sessionRow.evaluate((row) => {
    const group = row.closest('.project-group');
    return [...document.querySelectorAll('.project-group')].indexOf(group as Element);
  });
  const project = page.locator('.project-group').nth(groupIndex);
  const toggle = project.locator('.project-toggle');

  await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: true } });
  try {
    const slot = sessionRow.locator('.session-sub .session-slot');
    await expect(slot.locator('.session-unread')).toBeVisible();

    await sessionRow.hover();
    await expect.poll(() => css(sessionRow, 'padding-right')).toBe('18px');
    await expect.poll(() => css(slot, 'position')).toBe('static');

    // Collapsing moves the unread conversation into the project row as the
    // attention dot; the desktop rule reserves a two-cell strip for it.
    await toggle.click();
    await expect(sessionRow).toHaveCount(0);
    const projectSlot = toggle.locator('.session-slot');
    await expect(projectSlot.locator('.session-unread')).toBeVisible();

    await toggle.hover();
    await expect.poll(() => css(toggle, 'padding-right')).toBe('0px');
    await expect.poll(() => css(projectSlot, 'position')).toBe('static');
  } finally {
    await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: false } });
  }
});
