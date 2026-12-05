import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { SessionSummary } from '@hermit/protocol';
import { NEW_CHAT_PROJECT_KEY } from '../../web/src/state/newChatProject';
import { SESSION_IDS } from './corpus';
import { readToken } from './token';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;

async function openApp(page: Page) {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function openNewChat(page: Page) {
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
}

async function readSessions(request: APIRequestContext): Promise<SessionSummary[]> {
  return (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
}

async function sidebarSession(page: Page, id: string) {
  const row = page.locator(`.session-row[data-session-id="${id}"]`);
  // Projects start collapsed, and an open project previews only five rows;
  // expand groups and then reveal the rest until the target is on screen.
  const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
  while ((await row.count()) === 0 && (await collapsed.count()) > 0) await collapsed.first().click();
  const showAll = page.locator('.session-show-all');
  while ((await row.count()) === 0 && (await showAll.count()) > 0) await showAll.first().click();
  await expect(row).toBeVisible();
  return row;
}

test('a new chat starts where the last draft did, not in the conversation cwd', async ({ page, request }) => {
  const sessions = await readSessions(request);
  // One corpus conversation runs through a member spelling of the checkout, so
  // its cwd is not the project root while the read model still groups it under
  // the Hermit project.
  const memberSession = sessions.find((session) => session.id === SESSION_IDS.member);
  expect(memberSession).toBeTruthy();

  await openApp(page);
  await openNewChat(page);
  // A new chat with no memory starts in the project root, named plainly.
  await expect(page.locator('.project-pill-name')).toHaveText('Hermit');

  // Opening that conversation moves the window into the member spelling. The
  // next draft must keep the root instead of inheriting the conversation's cwd.
  await page.goto(`/session/${memberSession!.id}${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await openNewChat(page);
  await expect(page.locator('.project-pill-name')).toHaveText('Hermit');
  await expect(page.locator('.new-chat-note')).toHaveCount(0);
});

test('browser back to a draft keeps the new-chat memory', async ({ page, request }) => {
  const sessions = await readSessions(request);
  const memberSession = sessions.find((session) => session.id === SESSION_IDS.member);
  expect(memberSession).toBeTruthy();

  await openApp(page);
  await openNewChat(page);
  await expect(page.locator('.project-pill-name')).toHaveText('Hermit');

  // A same-document step into the member-spelling conversation, then the
  // browser's own Back. That popstate path restores the draft from the memory,
  // not from the conversation it just left.
  (await sidebarSession(page, memberSession!.id)).click();
  await expect(page).toHaveURL(new RegExp(`/session/${memberSession!.id}`));
  await page.goBack();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await expect(page.locator('.project-pill-name')).toHaveText('Hermit');
});

test('a remembered directory no project claims falls back and says why', async ({ page }) => {
  const gone = '/nonexistent/hermit-new-chat-draft';
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, JSON.stringify(value)),
    [NEW_CHAT_PROJECT_KEY, gone],
  );

  await openApp(page);
  // The landing page is the draft page: resolving the stale memory both moves
  // the draft and reports why, before any explicit "new chat" click.
  const note = page.locator('.new-chat-note');
  await expect(note).toContainText(gone);
  // The folder may still exist; only the project list lost it. Say that
  // instead of claiming it is gone.
  await expect(note).toContainText('已不在项目列表中');
  await expect(page.locator('.project-pill-name')).not.toHaveText('选择项目');

  // The landing write-back corrects the memory. A new draft then starts there
  // quietly instead of warning again.
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), NEW_CHAT_PROJECT_KEY))
    .not.toBe(JSON.stringify(gone));
  await openNewChat(page);
  await expect(note).toHaveCount(0);
});
