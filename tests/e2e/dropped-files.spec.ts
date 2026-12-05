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

/** Dispatch an OS-style drop carrying the given files. */
async function dropFiles(page: Page, files: { name: string; type?: string; body?: string }[]) {
  await page.locator('.composer-box').evaluate((element, specs) => {
    const transfer = new DataTransfer();
    for (const spec of specs) {
      transfer.items.add(new File([spec.body ?? 'x'], spec.name, { type: spec.type ?? '' }));
    }
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, files);
}

test('dropping an OS file inserts the same reference the @ panel makes', async ({ page }) => {
  await openSession(page);
  await dropFiles(page, [{ name: 'note.md', type: 'text/markdown' }]);
  await expect(page.locator('.composer-file-ref')).toHaveCount(1);
  await expect(page.locator('.composer-file-ref')).toContainText('note.md');
  await expect(page.locator('.composer-session-ref')).toHaveCount(0);
  await page.screenshot({ path: 'artifacts/verify-dropped-file.png' });
});

test('a folder dropped in a browser is refused instead of inserted by name', async ({ page }) => {
  await openSession(page);
  // Synthetic DataTransfer items expose no filesystem entry; mark them as
  // directories the way Chromium does for a Finder drop.
  await page.evaluate(() => {
    DataTransferItem.prototype.webkitGetAsEntry = function webkitGetAsEntry() {
      return { isDirectory: true } as FileSystemEntry;
    };
  });
  await dropFiles(page, [{ name: 'src' }]);
  await expect(page.locator('.hm-toast-message').last()).toHaveText('浏览器无法读取文件夹路径，请在桌面 App 中拖入');
  await expect(page.locator('.composer-file-ref')).toHaveCount(0);
  await page.screenshot({ path: 'artifacts/verify-dropped-folder.png' });
});
