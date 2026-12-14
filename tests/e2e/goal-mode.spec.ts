import { test, expect } from '@playwright/test';
import type { SessionDetail, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** The transcript that recorded a goal the CLI already marked as met. */
const MET_GOAL_SESSION = SESSION_IDS.compact;

test('a goal the CLI already achieved is not shown as active', async ({ page, request }) => {
  const response = await request.get('/api/sessions', { headers });
  const sessions = (await response.json()) as SessionSummary[];
  const summary = sessions.find((session) => session.id === MET_GOAL_SESSION);
  test.skip(!summary, 'met-goal session not present');

  const detailResponse = await request.get(`/api/sessions/${MET_GOAL_SESSION}`, { headers });
  const detail = (await detailResponse.json()) as SessionDetail;
  // The API reads the transcript: `met: true` means the native goal cleared.
  expect(detail.summary.goal?.met).toBe(true);
  expect(detail.summary.goal?.active).toBe(false);

  await page.goto(`/session/${MET_GOAL_SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible();
  await expect(page.locator('.notice-success', { hasText: '目标已达成' })).toHaveCount(1);
  // An achieved goal is cleared in Claude Code, so the goal bar may not keep
  // showing it as running.
  await expect(page.locator('.goal-bar')).toHaveCount(0);
});

test('a new goal is written as the native /goal command in the composer', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  await page.locator('.composer-plus').click();
  await page.getByText('新建目标', { exact: true }).click();

  // A goal is the runtime's command, not a second input surface.
  const input = page.locator('.composer-input');
  await expect(input).toContainText('/goal');
  await expect(input).toBeFocused();
  await page.keyboard.type('所有测试通过');
  await expect(input).toContainText('/goal 所有测试通过');
});

test('text already in the composer becomes the goal condition', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  const input = page.locator('.composer-input');
  await input.fill('让所有测试通过');
  await page.locator('.composer-plus').click();
  await page.getByText('新建目标', { exact: true }).click();

  await expect(input).toContainText('/goal 让所有测试通过');
});

test('the command palette lists /goal again', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  await page.locator('.composer-input').fill('/go');
  await expect(page.locator('.slash-palette')).toContainText('/goal');
});

test('a goal refuses images before sending', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  await page
    .locator('.composer input[type="file"]')
    .setInputFiles([{ name: 'goal.png', mimeType: 'image/png', buffer: PNG }]);
  await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(1);

  const input = page.locator('.composer-input');
  await input.fill('/goal 所有测试通过');
  await input.press('Enter');

  await expect(page.getByText('目标是完成条件，只接受文字；请先移除图片')).toBeVisible();
  // The refused command stays in the composer; nothing was sent.
  await expect(input).toContainText('/goal 所有测试通过');
  await expect(page.locator('.goal-bar')).toHaveCount(0);
});

test('a goal refuses session references before sending', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  const row = page.locator('.sidebar .session-row[data-session-id]').first();
  test.skip((await row.count()) === 0, 'the corpus needs a conversation to reference');
  const sessionId = await row.getAttribute('data-session-id');
  const input = page.locator('.composer-input');
  await input.fill('/goal ');
  // A real chip carries the canonical mention, and the condition is text.
  await row.dragTo(page.locator('.composer-box'));
  await expect(page.locator(`.composer-session-ref[data-session-id="${sessionId}"]`)).toHaveCount(1);
  await input.press('Enter');

  await expect(page.getByText('目标条件不能引用其他会话，请改为文字描述')).toBeVisible();
  await expect(input).toContainText('/goal');
  await expect(page.locator('.goal-bar')).toHaveCount(0);
});
