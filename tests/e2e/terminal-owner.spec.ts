import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';
import { E2E_SANDBOX_DIR } from './sandbox';

/**
 * A terminal belongs to the window that opened it.
 *
 * These specs use two pages of one browser context: localStorage (drafts and
 * the one-time warning) is shared; unread marks are server-side and shared by
 * every client. sessionStorage (per-window layout, tab list, view id) is not —
 * exactly the split the owner model relies on. The sandbox server runs with a
 * 10s owner grace (see scripts/e2e-server.mjs), so a reload can reclaim its
 * shells and a closed page's shells are reaped inside the test timeout.
 */

const token = readToken();
const GRACE_MS = 20_000;
/**
 * Reaping is `ps`-driven and the process table can take seconds to read on a
 * loaded machine, so the lease plus the kill plus the registry write do not
 * finish right at the grace boundary.
 */
const REAP_TIMEOUT = GRACE_MS + 25_000;
/**
 * A reload opens a new terminal socket. Through the Vite dev server that
 * handshake can wait behind the page's module requests for several seconds, so
 * the re-attach is not instant even though the shell is alive.
 */
const ATTACH_TIMEOUT = 25_000;

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

/**
 * Wait until no scroll event has reached the window for a moment.
 *
 * The terminal menu dismisses on any scroll (it must not float over content
 * that moved), and closing a maximized panel hands the window back to the
 * transcript, which then fires a short burst of scroll events. Opening the
 * menu during that burst closes it before the item can be clicked.
 */
async function waitForScrollToSettle(page: Page): Promise<void> {
  await page.evaluate(
    ({ quietMs, capMs }) =>
      new Promise<void>((resolve) => {
        let quiet = window.setTimeout(done, quietMs);
        const cap = window.setTimeout(done, capMs);
        function done() {
          window.clearTimeout(quiet);
          window.clearTimeout(cap);
          window.removeEventListener('scroll', onScroll, true);
          resolve();
        }
        function onScroll() {
          window.clearTimeout(quiet);
          quiet = window.setTimeout(done, quietMs);
        }
        window.addEventListener('scroll', onScroll, true);
      }),
    { quietMs: 250, capMs: 5_000 },
  );
}

/**
 * Bring this window's bottom terminal to a state with at least one tab, and
 * return its id. The tool card opens the workbench terminal; the row's
 * options menu is the bottom-panel entry.
 */
async function openTerminalPanel(page: Page): Promise<void> {
  const shell = page.locator('.terminal-shell');
  if (await shell.evaluate((element) => element.classList.contains('open'))) return;
  const right = page.locator('.right-shell');
  if (!(await right.evaluate((element) => element.classList.contains('open')))) {
    await page.getByRole('button', { name: '展开辅助侧栏' }).click();
    await expect(right).toHaveClass(/open/);
  }
  // Use DOM clicks: the menu closes on scroll, and Playwright's actionability
  // scroll would dismiss it before the click lands.
  await waitForScrollToSettle(page);
  await page.locator('.rsb-tool-more').evaluate((element) => (element as HTMLElement).click());
  await expect(page.locator('.rsb-terminal-menu')).toBeVisible();
  await page
    .locator('.rsb-terminal-menu')
    .getByRole('menuitem')
    .evaluate((element) => (element as HTMLElement).click());
  await expect(shell).toHaveClass(/open/);
}

async function ensureTerminalOpen(page: Page): Promise<string> {
  await openTerminalPanel(page);

  const tabs = page.locator('.terminal-tabs [data-terminal-id]');
  // The menu entry creates a shell; the empty state is the fallback when a
  // restored panel opened without one.
  await tabs
    .first()
    .waitFor({ state: 'visible', timeout: 1_500 })
    .catch(() => {});
  if ((await tabs.count()) === 0) {
    await page.locator('.terminal-empty button', { hasText: '新建终端' }).click();
  }
  await expect(tabs.first()).toBeVisible();
  const id = await tabs.first().getAttribute('data-terminal-id');
  if (!id) throw new Error('terminal tab has no data-terminal-id');
  return id;
}

function terminalPid(terminalId: string): number | null {
  try {
    const raw = fs.readFileSync(path.join(E2E_SANDBOX_DIR, 'processes.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      processes?: Array<{ kind?: string; terminalId?: string; pid?: number }>;
    };
    const record = (parsed.processes ?? []).find((item) => item.kind === 'terminal' && item.terminalId === terminalId);
    return typeof record?.pid === 'number' ? record.pid : null;
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForPid(terminalId: string): Promise<number> {
  let pid: number | null = null;
  await expect
    .poll(
      () => {
        pid = terminalPid(terminalId);
        return pid !== null;
      },
      // The sandbox server warms the model list for every configured project
      // at boot; on a busy machine the first create can sit behind that for
      // several seconds before the PTY is recorded.
      { timeout: 30_000 },
    )
    .toBe(true);
  return pid!;
}

/**
 * Read this window's server-side terminal sizes over a second socket. The
 * second connection uses the same view id, so it sees the same list without
 * attaching anything; closing it leaves the window's own lease untouched.
 */
async function windowTerminals(page: Page): Promise<Array<{ terminalId: string; cols: number; rows: number }>> {
  return page.evaluate(async () => {
    const view = sessionStorage.getItem('hermit.view.id') ?? '';
    const token = localStorage.getItem('hermit.token') ?? '';
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ticketResponse = await fetch('/api/ws-ticket', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const { ticket } = (await ticketResponse.json()) as { ticket: string };
    const ws = new WebSocket(
      `${scheme}://${location.host}/ws/term?view=${encodeURIComponent(view)}&ticket=${encodeURIComponent(ticket)}`,
    );
    return new Promise<Array<{ terminalId: string; cols: number; rows: number }>>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('no hello from a second terminal socket'));
      }, 5_000);
      ws.addEventListener('message', (event) => {
        const message = JSON.parse(String(event.data)) as {
          type?: string;
          terminals?: Array<{ terminalId: string; cols: number; rows: number }>;
        };
        if (message.type !== 'hello' || !message.terminals) return;
        clearTimeout(timer);
        ws.close();
        resolve(
          message.terminals.map((info) => ({
            terminalId: info.terminalId,
            cols: info.cols,
            rows: info.rows,
          })),
        );
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('second terminal socket failed'));
      });
    });
  });
}

test('two windows do not see each other’s terminals', async ({ context }) => {
  const a = await context.newPage();
  await openApp(a);
  await openFirstSession(a);
  const idA = await ensureTerminalOpen(a);

  const b = await context.newPage();
  await openApp(b);
  await openFirstSession(b);
  const idB = await ensureTerminalOpen(b);

  expect(idB).not.toBe(idA);
  await expect(a.locator(`[data-terminal-id="${idB}"]`)).toHaveCount(0);
  await expect(b.locator(`[data-terminal-id="${idA}"]`)).toHaveCount(0);
  // Each window keeps its own tab after the other one acts.
  await expect(a.locator(`[data-terminal-id="${idA}"]`)).toBeVisible();
  await expect(b.locator(`[data-terminal-id="${idB}"]`)).toBeVisible();

  await a.close();
  await b.close();
});

test('closing a tab terminates its shell', async ({ page }) => {
  await openApp(page);
  await openFirstSession(page);
  const id = await ensureTerminalOpen(page);
  const pid = await waitForPid(id);
  expect(alive(pid)).toBe(true);

  await page.locator(`[data-terminal-id="${id}"] .hm-tab-close`).click();
  await expect(page.locator(`[data-terminal-id="${id}"]`)).toHaveCount(0);

  await expect.poll(() => alive(pid), { timeout: REAP_TIMEOUT }).toBe(false);
  // `processes.json` is a best-effort breadcrumb: a failed `ps` read keeps the
  // record for the next boot on purpose, so its removal is not an invariant
  // here. The shell being gone is.
});

test('closing the last tab collapses the panel, and reopening creates a terminal', async ({ page }) => {
  await openApp(page);
  await openFirstSession(page);
  const id = await ensureTerminalOpen(page);
  await waitForPid(id);

  await page.locator(`[data-terminal-id="${id}"] .hm-tab-close`).click();
  await expect(page.locator(`[data-terminal-id="${id}"]`)).toHaveCount(0);
  await expect(page.locator('.terminal-shell')).not.toHaveClass(/open/);

  // Reopening is the user's own closed → open edge: the panel must ask for a
  // fresh terminal instead of showing the empty state.
  await openTerminalPanel(page);
  const reopened = page.locator('.terminal-tabs [data-terminal-id]').first();
  await expect(reopened).toBeVisible();
  const newId = await reopened.getAttribute('data-terminal-id');
  expect(newId).not.toBe(id);
  await waitForPid(newId!);
});

test('closing the last tab closes the panel and reopening starts fresh', async ({ page }) => {
  await openApp(page);
  await openFirstSession(page);
  const id = await ensureTerminalOpen(page);
  await waitForPid(id);

  await page.locator(`[data-terminal-id="${id}"] .hm-tab-close`).click();
  await expect(page.locator('.terminal-shell')).not.toHaveClass(/open/);
  // A closed bottom panel must release the window chrome instead of leaving a
  // zero-height shell over it.
  await expect(page.locator('.workspace-header')).toBeVisible();

  // It reopens as a normal bottom panel, with a fresh terminal.
  await openTerminalPanel(page);
  await expect(page.locator('.terminal-shell')).toHaveClass(/open/);
  await expect(page.locator('.right-sidebar')).not.toHaveClass(/maximized/);
  await expect(page.locator('.terminal-tabs [data-terminal-id]').first()).toBeVisible();
});

test('a refresh restores the same terminal', async ({ page }) => {
  await openApp(page);
  await openFirstSession(page);
  const id = await ensureTerminalOpen(page);
  const pid = await waitForPid(id);

  await page.reload();
  await expect(page.locator('.sidebar')).toBeVisible();
  // The tab comes back from sessionStorage; the dot turns on when the socket
  // re-attached to the same PTY.
  await expect(page.locator(`[data-terminal-id="${id}"]`)).toBeVisible();
  await expect(page.locator(`[data-terminal-id="${id}"] .term-dot`)).toHaveClass(/on/, {
    timeout: ATTACH_TIMEOUT,
  });
  expect(alive(pid)).toBe(true);
  expect(terminalPid(id)).toBe(pid);
});

test('leaving for settings does not end the terminal lease', async ({ page }) => {
  await openApp(page);
  await openFirstSession(page);
  const id = await ensureTerminalOpen(page);
  const pid = await waitForPid(id);

  // Settings takes over the window, so the terminal panel unmounts. The window
  // is still open, and the socket (and the shell) must survive it.
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-view')).toBeVisible();
  await page.waitForTimeout(GRACE_MS + 2_000);
  expect(alive(pid)).toBe(true);

  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator(`[data-terminal-id="${id}"]`)).toBeVisible();
  await expect(page.locator(`[data-terminal-id="${id}"] .term-dot`)).toHaveClass(/on/, {
    timeout: ATTACH_TIMEOUT,
  });
  expect(terminalPid(id)).toBe(pid);
  expect(alive(pid)).toBe(true);
});

test('closing the window reaps its terminals', async ({ context }) => {
  const page = await context.newPage();
  await openApp(page);
  await openFirstSession(page);
  const id = await ensureTerminalOpen(page);
  const pid = await waitForPid(id);

  await page.close();
  await expect.poll(() => alive(pid), { timeout: REAP_TIMEOUT }).toBe(false);
  // The breadcrumb may stay until a boot sweep can read the process table;
  // the shell being gone is what "reaped" means.
});

test('the close button says it terminates the terminal', async ({ page }) => {
  await openApp(page);
  await openFirstSession(page);
  const id = await ensureTerminalOpen(page);
  await expect(
    page.locator(`[data-terminal-id="${id}"]`).getByRole('button', {
      name: '关闭终端标签（终止终端）',
    }),
  ).toBeVisible();
});

/* ------------------------- per-conversation tabs ------------------------- */

function row(page: Page, id: string) {
  return page.locator(`.session-row[data-session-id="${id}"]`);
}

/** Idle conversations, in sidebar order; a running one shows a spinner. */
async function idleSessionIds(page: Page): Promise<string[]> {
  // The list is fetched after the shell renders, and the sandbox server is
  // still warming at this point; give it the same budget as a shell.
  await page
    .locator('.session-row')
    .first()
    .waitFor({ state: 'visible', timeout: 30_000 })
    .catch(() => {});
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.session-row:not(:has(.session-spinner))')]
      .map((element) => element.dataset.sessionId ?? '')
      .filter(Boolean),
  );
}

async function openSession(page: Page, id: string) {
  await expect(page.locator('.session-row').first()).toBeVisible();
  await row(page, id).click();
  await expect(page.locator('.messages')).toBeVisible();
}

/** The new-chat draft has no workbench entry; terminals need a conversation. */
async function openFirstSession(page: Page): Promise<void> {
  const ids = await idleSessionIds(page);
  test.skip(ids.length === 0, '需要一个空闲会话');
  await openSession(page, ids[0]!);
}

test('terminal tabs belong to the conversation that opened them', async ({ page }) => {
  await openApp(page);
  const ids = await idleSessionIds(page);
  test.skip(ids.length < 2, '需要两个空闲会话');
  const [first, second] = ids as [string, string];

  await openSession(page, first);
  const idA = await ensureTerminalOpen(page);
  const pidA = await waitForPid(idA);

  // The other conversation has its own panel state: opening it there must not
  // show the first conversation's tab.
  await openSession(page, second);
  await ensureTerminalOpen(page);
  await expect(page.locator(`[data-terminal-id="${idA}"]`)).toHaveCount(0);
  const idB = await page.locator('.terminal-tabs [data-terminal-id]').first().getAttribute('data-terminal-id');
  expect(idB).not.toBe(idA);

  // Switching back re-attaches the shell that kept running in the background.
  await openSession(page, first);
  await expect(page.locator(`[data-terminal-id="${idA}"]`)).toBeVisible();
  await expect(page.locator(`[data-terminal-id="${idA}"] .term-dot`)).toHaveClass(/on/, {
    timeout: ATTACH_TIMEOUT,
  });
  expect(terminalPid(idA)).toBe(pidA);
  expect(alive(pidA)).toBe(true);
});

test('a new window starts without the previous window’s panels and tabs', async ({ context }) => {
  const first = await context.newPage();
  await openApp(first);
  const ids = await idleSessionIds(first);
  test.skip(ids.length === 0, '需要一个空闲会话');
  const sessionId = ids[0]!;

  await openSession(first, sessionId);
  await ensureTerminalOpen(first);
  // The card also opens the workbench terminal tab, not just the bottom panel.
  const right = first.locator('.right-shell');
  if (!(await right.evaluate((element) => element.classList.contains('open')))) {
    await first.getByRole('button', { name: '展开辅助侧栏' }).click();
  }
  await expect(right).toHaveClass(/open/);
  await first.locator('.rsb-tool-card[data-tool="terminal"]').click();
  await expect(first.locator('.rsb-tab')).toBeVisible();
  await first.close();

  // An app restart keeps localStorage but drops sessionStorage. Neither the
  // panels nor the terminal tabs are restored: the new window starts on the
  // conversation alone, like a fresh app launch.
  const second = await context.newPage();
  await openApp(second);
  await openSession(second, sessionId);
  await expect(second.locator('.right-shell')).not.toHaveClass(/open/);
  await expect(second.locator('.terminal-shell')).not.toHaveClass(/open/);
  await expect(second.locator('[data-terminal-id]')).toHaveCount(0);
  expect(await second.evaluate(() => sessionStorage.getItem('hermit.term.tabs'))).toBeNull();
});

test('a new window does not inherit another window’s inactive tabs', async ({ context }) => {
  const first = await context.newPage();
  await openApp(first);
  const ids = await idleSessionIds(first);
  test.skip(ids.length < 2, '需要两个空闲会话');
  const [sessionId, otherId] = ids as [string, string];

  await openSession(first, sessionId);
  await ensureTerminalOpen(first);
  // Leave a second, non-active tab in the conversation.
  await first.locator('button[aria-label="新建终端"]').click();
  await expect(first.locator('.terminal-tabs [data-terminal-id]')).toHaveCount(2);

  const second = await context.newPage();
  await openApp(second);
  // Leave the conversation first: opening the page may already land on it,
  // and an in-place render would mount a tab before the socket connects.
  await openSession(second, otherId);
  // Count toasts as they appear: a toast auto-dismisses after a few seconds,
  // so a later "not visible" check could miss the transient error entirely.
  await second.evaluate(() => {
    const holder = window as unknown as { __hmToastCount: number };
    holder.__hmToastCount = 0;
    new MutationObserver(() => {
      if (document.querySelector('.hm-toast')) holder.__hmToastCount += 1;
    }).observe(document.body, { childList: true, subtree: true });
  });
  await openSession(second, sessionId);
  // The tab list is per-window view state, never a shared template.
  await expect(second.locator('[data-terminal-id]')).toHaveCount(0);
  await expect(second.locator('.terminal-shell')).not.toHaveClass(/open/);
  await second.waitForTimeout(1_500);
  expect(await second.evaluate(() => (window as unknown as { __hmToastCount: number }).__hmToastCount)).toBe(0);
});

test('a conversation round trip keeps a hidden tab’s PTY size', async ({ page }) => {
  await openApp(page);
  const ids = await idleSessionIds(page);
  test.skip(ids.length < 2, '需要两个空闲会话');
  const [first, second] = ids as [string, string];

  await openSession(page, first);
  const visibleId = await ensureTerminalOpen(page);
  await waitForPid(visibleId);
  // Let the first tab's attach fit land before it becomes the hidden one.
  await page.waitForTimeout(300);

  // A second tab leaves the first one hidden while its shell keeps running.
  await page.locator('button[aria-label="新建终端"]').click();
  const tabs = page.locator('.terminal-tabs [data-terminal-id]');
  await expect(tabs).toHaveCount(2);
  const hiddenId = await page
    .locator('.terminal-tabs [data-terminal-id]:not(.active)')
    .getAttribute('data-terminal-id');
  if (!hiddenId) throw new Error('hidden tab has no id');
  await expect(page.locator('.terminal-tabs [data-terminal-id].active .term-dot')).toHaveClass(/on/, {
    timeout: ATTACH_TIMEOUT,
  });
  const before = (await windowTerminals(page)).find((info) => info.terminalId === hiddenId);
  expect(before).toBeDefined();

  // Leaving and returning remounts every tab. The hidden one has no visible
  // box, so it must not push a clamped size into its still-running PTY.
  await openSession(page, second);
  await openSession(page, first);
  await expect(tabs).toHaveCount(2);
  await page.waitForTimeout(500);

  const after = (await windowTerminals(page)).find((info) => info.terminalId === hiddenId);
  expect(after).toEqual(before);
});
