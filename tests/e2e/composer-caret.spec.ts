import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';

const token = readToken();

async function openSession(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  test.skip((await page.locator('.session-row').count()) === 0, 'no conversation to open');
  await page.locator('.session-row').first().click();
  await expect(page).toHaveURL(/\/session\//);
}

/** The caret's text node and offset, which is where arrow keys land. */
function readCaret(page: Page) {
  return page.evaluate(() => {
    const selection = window.getSelection();
    return {
      text: selection?.anchorNode?.textContent ?? null,
      offset: selection?.anchorOffset ?? null,
    };
  });
}

test('arrow keys walk across a reference chip instead of jumping to the start', async ({ page }) => {
  await openSession(page);
  const editor = page.locator('.composer-input');
  await editor.click();
  await page.keyboard.type('abc @');
  await expect(page.locator('.mention-panel')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.locator('.composer-session-ref')).toHaveCount(1);

  // The chip is followed by one trailing space. A chip that Lexical can select
  // as a node makes the next left arrow skip to offset 0 of `abc `; keeping the
  // caret in text makes each press move one position.
  await page.keyboard.press('ArrowLeft');
  expect(await readCaret(page)).toEqual({ text: ' ', offset: 0 });
  await page.keyboard.press('ArrowLeft');
  expect(await readCaret(page)).toEqual({ text: 'abc ', offset: 4 });

  await page.keyboard.press('ArrowRight');
  expect(await readCaret(page)).toEqual({ text: ' ', offset: 0 });
  await page.keyboard.press('ArrowRight');
  expect(await readCaret(page)).toEqual({ text: ' ', offset: 1 });
});
