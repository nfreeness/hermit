import { test, expect, type Page } from '@playwright/test';
import { token } from './token';

/**
 * Two windows of one browser profile. `localStorage` is shared (drafts, token);
 * unread lives on the server and every client sees the same mark.
 * `sessionStorage` is not shared (active conversation, panel state, terminal
 * tabs). These specs use two pages of one context to exercise that split
 * without a real Electron shell.
 */

const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;

async function openApp(page: Page) {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.session-row').first()).toBeVisible();
}

function row(page: Page, id: string) {
  return page.locator(`.session-row[data-session-id="${id}"]`);
}

/** Idle conversations, in sidebar order; a running one shows a spinner. */
async function idleSessionIds(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.session-row:not(:has(.session-spinner))')]
      .map((element) => element.dataset.sessionId ?? '')
      .filter(Boolean),
  );
}

function activeSessionId(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const raw = sessionStorage.getItem('hermit.active.v1');
    if (!raw) return null;
    try {
      return (JSON.parse(raw) as { sessionId?: string }).sessionId ?? null;
    } catch {
      return null;
    }
  });
}

test('each window keeps its own conversation', async ({ context }) => {
  const first = await context.newPage();
  await openApp(first);
  const ids = await idleSessionIds(first);
  test.skip(ids.length < 2, '需要两个空闲会话');
  const [one, two] = ids as [string, string];

  const second = await context.newPage();
  await openApp(second);

  await row(first, one).click();
  await expect(first.locator('.messages')).toBeVisible();
  await row(second, two).click();
  await expect(second.locator('.messages')).toBeVisible();

  await expect.poll(() => activeSessionId(first)).toBe(one);
  await expect.poll(() => activeSessionId(second)).toBe(two);
  const titleTwo = await second.locator('.head-title').innerText();

  // Switching in one window must not navigate the other.
  await row(first, two).click();
  await expect.poll(() => activeSessionId(first)).toBe(two);
  await expect(second.locator('.head-title')).toHaveText(titleTwo);
  await expect.poll(() => activeSessionId(second)).toBe(two);
});

test('panel state is per window and per conversation', async ({ context }) => {
  const first = await context.newPage();
  await openApp(first);
  const ids = await idleSessionIds(first);
  test.skip(ids.length < 2, '需要两个空闲会话');
  const [target, other] = ids as [string, string];

  await row(first, target).click();
  await expect(first.locator('.messages')).toBeVisible();
  await first.getByRole('button', { name: '展开辅助侧栏' }).click();
  await expect(first.locator('.right-shell')).toHaveClass(/open/);

  // Panel state is this window's view state, kept in sessionStorage; it is
  // never promoted to a shared default.
  await expect
    .poll(() => first.evaluate((sessionId) => localStorage.getItem(`session-layout.v1.${sessionId}`) ?? '', target))
    .toBe('');

  const second = await context.newPage();
  await openApp(second);
  await row(second, other).click();
  await expect(second.locator('.messages')).toBeVisible();
  await expect(second.locator('.right-shell')).not.toHaveClass(/open/);

  // A new window on the same conversation starts from the conversation alone,
  // even though the first window is still open.
  const third = await context.newPage();
  await openApp(third);
  await row(third, target).click();
  await expect(third.locator('.messages')).toBeVisible();
  await expect(third.locator('.right-shell')).not.toHaveClass(/open/);
  // The first window keeps its own panel.
  await expect(first.locator('.right-shell')).toHaveClass(/open/);
});

test('a focused window drops cloned session state and gets its own view id', async ({ page }) => {
  await openApp(page);
  await page.evaluate(() => {
    sessionStorage.setItem('hermit.view.id', 'cloned-view');
    sessionStorage.setItem(
      'hermit.term.tabs',
      JSON.stringify({
        sessions: {
          fake: {
            tabs: [{ id: 'x', title: '终端 1', cwd: '/tmp', panel: 'right' }],
            activeIds: { bottom: null, right: 'x' },
          },
        },
      }),
    );
    sessionStorage.setItem('hermit.layout.v1', JSON.stringify({ rightOpen: true, terminalOpen: true }));
  });

  // A browser may copy the opener's session storage into a new window. The
  // focus entry point must clear it before any store reads it, or the copy
  // would also share the terminal owner's view id with the source window.
  await page.goto('/?focus=1');
  await expect(page.locator('.app-shell')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('hermit.term.tabs'))).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem('hermit.view.id'))).not.toBe('cloned-view');
  await expect(page.locator('.right-shell')).not.toHaveClass(/open/);
  await expect(page.locator('.terminal-shell')).not.toHaveClass(/open/);
});

test('the session menu opens a conversation in a browser tab', async ({ context, page }) => {
  await openApp(page);
  const ids = await idleSessionIds(page);
  test.skip(ids.length === 0, '需要一个空闲会话');
  const target = ids[0]!;

  const opened = context.waitForEvent('page');
  await row(page, target).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '在新窗口打开' }).click();
  const popup = await opened;
  await expect(popup).toHaveURL(new RegExp(`/session/${target}(\\?|$)`));
});

test('a window opened from the session menu shows the conversation alone', async ({ context, page }) => {
  await openApp(page);
  const ids = await idleSessionIds(page);
  test.skip(ids.length === 0, '需要一个空闲会话');
  const target = ids[0]!;

  // Give the source window an open workbench. The new window must not copy
  // this window's panel state.
  await row(page, target).click();
  await expect(page.locator('.messages')).toBeVisible();
  await page.getByRole('button', { name: '展开辅助侧栏' }).click();
  await expect(page.locator('.right-shell')).toHaveClass(/open/);

  const opened = context.waitForEvent('page');
  await row(page, target).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '在新窗口打开' }).click();
  const popup = await opened;
  await expect(popup.locator('.app-shell')).toBeVisible();

  const shell = popup.locator('.app-shell');
  await expect(shell).toHaveClass(/sidebar-collapsed/);
  await expect(shell).not.toHaveClass(/right-open/);
  await expect(shell).not.toHaveClass(/terminal-open/);
  // The source window keeps its own layout.
  await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-collapsed/);
  await expect(page.locator('.right-shell')).toHaveClass(/open/);
});
