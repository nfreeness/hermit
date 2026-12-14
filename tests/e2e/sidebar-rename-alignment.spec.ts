import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';

/**
 * Renaming a conversation replaces the row button with an editable field, so
 * the desktop hover/focus rules that lay out `.session-row` no longer match.
 * In a project group the row is indented and the runtime mark is pulled back
 * into the project's icon column by negative margins on the mark; the rename
 * state has to keep that same geometry or the icon and text jump right while
 * the user edits.
 */

const token = readToken();

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function expandProjects(page: Page) {
  await expect(page.locator('.project-row').first()).toBeVisible();
  const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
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

test('renaming a project conversation keeps the mark and text on the project column', async ({ page }) => {
  await openApp(page);
  await expandProjects(page);

  const row = page
    .locator('.project-sessions .session-row-wrap:not(.renaming)')
    .filter({ has: page.locator('.session-engine-slot') })
    .first();
  await expect(row).toBeVisible();

  const normal = await row.evaluate((wrap) => {
    const mark = wrap.querySelector('.session-engine-slot');
    const title = wrap.querySelector('.session-title-text');
    if (!mark || !title) throw new Error('normal row is missing its mark or title');
    return {
      markLeft: mark.getBoundingClientRect().left,
      titleLeft: title.getBoundingClientRect().left,
    };
  });

  await row.locator('.session-row').dblclick();

  const renaming = page.locator('.project-sessions .session-row-wrap.renaming').first();
  await expect(renaming).toBeVisible();
  const input = renaming.locator('.rename-input');
  await expect(input).toBeFocused();

  const editing = await renaming.evaluate((wrap) => {
    const mark = wrap.querySelector('.session-engine-slot');
    const field = wrap.querySelector('.rename-input');
    if (!mark || !field) throw new Error('rename row is missing its mark or input');
    return {
      markLeft: mark.getBoundingClientRect().left,
      inputLeft: field.getBoundingClientRect().left,
    };
  });

  // The mark stays in the project icon column, and the editable text starts
  // where the title started before the row became a field.
  expect(Math.abs(editing.markLeft - normal.markLeft)).toBeLessThanOrEqual(1);
  expect(Math.abs(editing.inputLeft - normal.titleLeft)).toBeLessThanOrEqual(1);

  await page.keyboard.press('Escape');
  await expect(renaming).toHaveCount(0);
});
