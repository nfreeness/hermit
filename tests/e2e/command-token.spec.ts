import { test, expect } from '@playwright/test';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;

test('a picked command is one token and Backspace removes it whole', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  const input = page.locator('.composer-input');
  await input.fill('/go');
  const option = page.getByRole('option', { name: /\/goal/ });
  await expect(option).toBeVisible();
  await option.click();

  const chip = page.locator('.composer-command-ref[data-command="goal"]');
  await expect(chip).toHaveCount(1);
  await expect(input).toContainText('/goal');
  await chip.hover();
  await expect(page.locator('.ui-tip')).toContainText('/goal');
  // The description is localized; any non-empty catalog copy will do.
  await expect(page.locator('.ui-tip .command-tip-desc')).toHaveText(/\S/);

  // The trailing space goes first; the command itself is one atom.
  await input.press('Backspace');
  await input.press('Backspace');
  await expect(chip).toHaveCount(0);
  await expect(input).toHaveText('');
});

test('typing a catalog command turns it into the same token', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  const input = page.locator('.composer-input');
  // Wait for the catalog, then type the command by hand.
  await input.fill('/go');
  await expect(page.getByRole('option', { name: /\/goal/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await input.press('ControlOrMeta+A');
  await input.press('Backspace');
  await input.pressSequentially('/goal');
  await page.keyboard.type(' ');

  await expect(page.locator('.composer-command-ref[data-command="goal"]')).toHaveCount(1);
  await expect(input).toContainText('/goal');
});

test('a sent prompt renders its leading command as a token', async ({ page }) => {
  const session = SESSION_IDS.short;
  // Give the real transcript one command-leading prompt; everything else is
  // the corpus the other specs use.
  await page.route(`**/api/sessions/${session}**`, async (route) => {
    const headers = { ...route.request().headers() };
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
    const response = await route.fetch({ headers });
    const detail = (await response.json()) as {
      items?: { kind?: string; text?: string }[];
    };
    const user = detail.items?.find((item) => item.kind === 'user' && typeof item.text === 'string');
    if (user) user.text = '/goal 全量测试通过';
    await route.fulfill({ response, json: detail });
  });

  await page.goto(`/session/${session}${TOKEN_QUERY}`);
  const chip = page.locator('.user-bubble .message-command-ref');
  await expect(chip).toHaveText('/goal');
  await chip.hover();
  await expect(page.locator('.ui-tip')).toContainText('/goal');
  await expect(page.locator('.ui-tip .command-tip-desc')).toHaveText(/\S/);
});
