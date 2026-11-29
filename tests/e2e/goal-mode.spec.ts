import { test, expect } from '@playwright/test';
import type { SessionDetail, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;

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

test('the goal dialog mirrors the native 4000-character limit', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  await page.locator('.composer-plus').click();
  await page.getByText('新建目标', { exact: true }).click();

  const dialog = page.locator('.goal-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#goal-dialog-title')).toHaveText('新建目标');
  await expect(dialog.locator('.goal-desc')).toContainText('4000');
  await expect(dialog.locator('.goal-input')).toHaveAttribute('maxlength', '4000');
  // The dialog starts disabled and Enter submits once there is a condition.
  const start = dialog.getByRole('button', { name: '开始' });
  await expect(start).toBeDisabled();
  await dialog.locator('.goal-input').fill('所有测试通过');
  await expect(start).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});
