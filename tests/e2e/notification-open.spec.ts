import { test, expect, type Page } from '@playwright/test';
import { SESSION_IDS } from './corpus';
import { readToken } from './token';

/**
 * A notification click is an explicit "show me the newest row" request. It
 * must land at the bottom and follow the tail even when the conversation has a
 * remembered reading position, while ordinary sidebar switches, search jumps
 * and history restores keep restoring that position.
 */

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const LONG_SESSION = SESSION_IDS.scroll;
/** The last reply in the generated scroll transcript. */
const NEWEST_TEXT = '第 30 轮补充说明。';
const OTHER_SESSION = SESSION_IDS.short;

interface ScrollState {
  top: number;
  floor: number;
}

function scrollState(page: Page): Promise<ScrollState> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    return {
      top: Math.round(element.scrollTop),
      floor: Math.round(element.scrollHeight - element.clientHeight),
    };
  });
}

function distanceToBottom(page: Page): Promise<number> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    return Math.round(element.scrollHeight - element.clientHeight - element.scrollTop);
  });
}

async function settleScroll(page: Page, timeout = 8_000): Promise<void> {
  let previous = '';
  let still = 0;
  await expect
    .poll(
      async () => {
        const { top, floor } = await scrollState(page);
        const sample = `${top}:${floor}`;
        still = sample === previous ? still + 1 : 0;
        previous = sample;
        return still;
      },
      { timeout, intervals: [100] },
    )
    .toBeGreaterThanOrEqual(3);
}

interface VisibleRow {
  key: string;
  top: number;
}

function visibleRows(page: Page): Promise<VisibleRow[]> {
  return page.locator('.messages').evaluate((node) => {
    const scroller = node as HTMLElement;
    const viewport = scroller.getBoundingClientRect();
    return [...scroller.querySelectorAll<HTMLElement>('.message-list [data-timeline-key]')]
      .filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > viewport.top && rect.top < viewport.bottom;
      })
      .slice(0, 8)
      .flatMap((row) => {
        const key = row.dataset.timelineKey;
        return key ? [{ key, top: row.getBoundingClientRect().top - viewport.top }] : [];
      });
  });
}

function rowTops(page: Page, keys: string[]): Promise<Array<number | null>> {
  return page.locator('.messages').evaluate((node, wanted) => {
    const scroller = node as HTMLElement;
    const top = scroller.getBoundingClientRect().top;
    return wanted.map((key) => {
      const row = scroller.querySelector<HTMLElement>(`[data-timeline-key="${CSS.escape(key)}"]`);
      return row ? row.getBoundingClientRect().top - top : null;
    });
  }, keys);
}

async function settleVisibleRows(page: Page): Promise<void> {
  let previous = '';
  await expect
    .poll(
      async () => {
        const rows = await visibleRows(page);
        const sample = JSON.stringify(rows.map((row) => [row.key, Math.round(row.top * 100)]));
        const settled = sample === previous;
        previous = sample;
        return settled;
      },
      { timeout: 5_000, intervals: [80, 120, 160, 200] },
    )
    .toBe(true);
}

async function expectReadingPositionSettles(page: Page, anchor: VisibleRow[], timeout = 10_000): Promise<void> {
  expect(anchor.length).toBeGreaterThan(0);
  let still = 0;
  await expect
    .poll(
      async () => {
        const tops = await rowTops(
          page,
          anchor.map((row) => row.key),
        );
        const index = tops.findIndex((top) => top !== null);
        const current = index < 0 ? null : tops[index];
        const expected = index < 0 ? undefined : anchor[index];
        if (current === null || expected === undefined) {
          still = 0;
          return still;
        }
        still = Math.abs(Math.round(current - expected.top)) <= 2 ? still + 1 : 0;
        return still;
      },
      { timeout, intervals: [100] },
    )
    .toBeGreaterThanOrEqual(3);
}

async function openLongSession(page: Page): Promise<void> {
  await page.goto(`/session/${LONG_SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible();
  await expect.poll(async () => (await scrollState(page)).floor, { timeout: 30_000 }).toBeGreaterThan(200);
  await expect.poll(() => distanceToBottom(page), { timeout: 15_000 }).toBeLessThanOrEqual(2);
  await expect(page.locator('.scroll-bottom')).toHaveCount(0);
  await settleScroll(page);
}

async function scrollUpFromBottom(page: Page): Promise<void> {
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = Math.max(0, element.scrollTop - 360);
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  });
  await expect(page.locator('.scroll-bottom')).toBeVisible();
  await expect.poll(() => distanceToBottom(page), { timeout: 5_000 }).toBeGreaterThan(100);
  // Let the deferred capture write the remembered row before another path can
  // read it.
  await page.waitForTimeout(250);
}

async function ensureSidebarRow(page: Page, id: string): Promise<void> {
  const selector = `.session-row[data-session-id="${id}"]:visible`;
  if ((await page.locator(selector).count()) === 0) {
    const project = page.locator('.project-row', { hasText: 'Hermit' }).first();
    if ((await project.count()) > 0) {
      const toggle = project.locator('.project-toggle').first();
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const showAll = page.locator('.project-group', { hasText: 'Hermit' }).locator('.session-show-all:visible');
      if ((await showAll.count()) === 0) break;
      await showAll.first().click();
      await page.waitForTimeout(60);
    }
  }
  await expect(page.locator(selector).first()).toBeVisible();
}

async function selectFromSidebar(page: Page, id: string): Promise<void> {
  await ensureSidebarRow(page, id);
  await page.locator(`.session-row[data-session-id="${id}"]:visible`).first().click();
  await expect(page).toHaveURL(new RegExp(`/session/${id}`));
}

async function expectNewestRowInView(page: Page, text: string): Promise<void> {
  await expect.poll(() => distanceToBottom(page), { timeout: 15_000 }).toBeLessThanOrEqual(2);
  await expect(page.locator('.scroll-bottom')).toHaveCount(0);
  await expect
    .poll(
      () =>
        page.locator('.messages').evaluate((node, marker) => {
          const scroller = node as HTMLElement;
          const viewport = scroller.getBoundingClientRect();
          const rows = [...scroller.querySelectorAll<HTMLElement>('.message-list [data-timeline-key]')];
          return rows.some((row) => {
            if (!row.textContent?.includes(marker)) return false;
            const rect = row.getBoundingClientRect();
            return rect.bottom > viewport.top + 1 && rect.top < viewport.bottom - 1;
          });
        }, text),
      { timeout: 15_000 },
    )
    .toBe(true);
}

/** Shrinking the viewport raises the floor; only a following transcript re-pins. */
async function expectFollowsResize(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 720 });
  await expect.poll(() => distanceToBottom(page), { timeout: 5_000 }).toBeLessThanOrEqual(2);
}

/** Stand in for the desktop shell's notification-click bridge in a browser. */
async function installDesktopBridge(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const bridge = {
      platform: 'darwin',
      isPrimaryWindow: true,
      notify: async () => ({
        sound: false,
        system: false,
        fallback: false,
        supported: true,
        showed: false,
        packaged: false,
        appId: 'e2e',
        platform: 'darwin',
      }),
      openNotificationSettings: async () => false,
      openWindow: async () => true,
      reportSession: () => {},
      ready: () => {},
      setBadge: async () => true,
      setTitleBarOverlay: async () => true,
      pickDirectory: async () => null,
      onOpenSession: (listener: (id: string, intent?: { revealLatest?: boolean }) => void) => {
        (window as unknown as { __openSession?: typeof listener }).__openSession = listener;
        return () => {};
      },
      onCommand: () => () => {},
    };
    Object.defineProperty(window, 'hermitDesktop', { configurable: true, value: bridge });
  });
}

async function clickDesktopNotification(
  page: Page,
  sessionId: string,
  intent?: { revealLatest?: boolean },
): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => typeof (window as unknown as { __openSession?: unknown }).__openSession))
    .toBe('function');
  await page.evaluate(
    ({ id, options }) => {
      const open = (window as unknown as { __openSession?: (id: string, intent?: { revealLatest?: boolean }) => void })
        .__openSession;
      if (!open) throw new Error('desktop open-session listener not registered');
      open(id, options);
    },
    { id: sessionId, options: intent },
  );
}

/** Stand in for the browser's Notification API and keep each toast for clicking. */
async function installWebNotification(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const store = window as unknown as {
      __notifications: Array<{ onclick: (() => void) | null }>;
    };
    store.__notifications = [];
    class FakeNotification {
      static permission: NotificationPermission = 'granted';
      static requestPermission = async (): Promise<NotificationPermission> => 'granted';
      onclick: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;

      constructor(_title?: string, _options?: NotificationOptions) {
        store.__notifications.push(this);
      }

      close(): void {}
    }
    Object.defineProperty(window, 'Notification', { configurable: true, value: FakeNotification });
  });
}

async function clickWebNotification(page: Page, sessionId: string): Promise<void> {
  await page.evaluate(async (id) => {
    const moduleUrl = '/src/notify.ts';
    const mod = (await import(/* @vite-ignore */ moduleUrl)) as {
      notifyEvent: (options: Record<string, unknown>) => void;
    };
    mod.notifyEvent({
      key: `e2e:${Date.now()}:${Math.random()}`,
      kind: 'done',
      title: 'Hermit',
      body: '任务已完成',
      sessionId: id,
      preferences: { sound: false, system: true, needsReply: true, done: true, errors: true },
      system: true,
      sound: false,
      force: true,
    });
    const store = window as unknown as {
      __notifications: Array<{ onclick: (() => void) | null }>;
    };
    const notification = store.__notifications[store.__notifications.length - 1];
    if (!notification?.onclick) throw new Error('web notification was not created');
    notification.onclick();
  }, sessionId);
}

test('a sidebar switch still restores the saved reading position', async ({ page }) => {
  await openLongSession(page);
  await scrollUpFromBottom(page);
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);
  expect(anchor.length).toBeGreaterThan(0);

  await selectFromSidebar(page, OTHER_SESSION);
  await expect(page.locator('.messages')).toBeVisible();
  await selectFromSidebar(page, LONG_SESSION);
  await expect(page.locator('.messages')).toBeVisible();

  await expectReadingPositionSettles(page, anchor, 15_000);
  expect(await distanceToBottom(page)).toBeGreaterThan(100);
  await expect(page.locator('.scroll-bottom')).toBeVisible();
});

test('a non-notification open-session request keeps the saved reading position', async ({ page }) => {
  await installDesktopBridge(page);
  await openLongSession(page);
  await scrollUpFromBottom(page);
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);
  expect(anchor.length).toBeGreaterThan(0);

  await selectFromSidebar(page, OTHER_SESSION);
  await expect(page.locator('.messages')).toBeVisible();
  await clickDesktopNotification(page, LONG_SESSION, { revealLatest: false });
  await expect(page).toHaveURL(new RegExp(`/session/${LONG_SESSION}`));
  await expect(page.locator('.messages')).toBeVisible();

  await expectReadingPositionSettles(page, anchor, 15_000);
  expect(await distanceToBottom(page)).toBeGreaterThan(100);
  await expect(page.locator('.scroll-bottom')).toBeVisible();
});

test('a notification for another conversation opens at the newest row instead of its saved position', async ({
  page,
}) => {
  await installDesktopBridge(page);
  await openLongSession(page);
  await scrollUpFromBottom(page);
  await settleVisibleRows(page);

  await selectFromSidebar(page, OTHER_SESSION);
  await expect(page.locator('.messages')).toBeVisible();
  await clickDesktopNotification(page, LONG_SESSION);
  await expect(page).toHaveURL(new RegExp(`/session/${LONG_SESSION}`));
  await expect(page.locator('.messages')).toBeVisible();

  await expectNewestRowInView(page, NEWEST_TEXT);
  await expectFollowsResize(page);
  // A delayed restore pass must not drag the viewport back to the old row.
  await page.waitForTimeout(600);
  expect(await distanceToBottom(page)).toBeLessThanOrEqual(2);
});

test('a notification on the open conversation reveals the newest row without touching the draft or history', async ({
  page,
}) => {
  await installDesktopBridge(page);
  await openLongSession(page);
  const draft = '保留的草稿';
  await page.locator('.composer-input').fill(draft);

  await page.evaluate(() => {
    const state = window as unknown as { __pushes: number };
    state.__pushes = 0;
    const original = history.pushState.bind(history);
    history.pushState = (...args: Parameters<History['pushState']>) => {
      state.__pushes += 1;
      return original(...args);
    };
  });
  await scrollUpFromBottom(page);
  await expect(page.locator('.composer-input')).toHaveText(draft);

  await clickDesktopNotification(page, LONG_SESSION);
  await expectNewestRowInView(page, NEWEST_TEXT);
  expect(await page.locator('.composer-input').textContent()).toBe(draft);
  expect(await page.evaluate(() => (window as unknown as { __pushes: number }).__pushes)).toBe(0);
  await expectFollowsResize(page);
});

test('a web notification brings the conversation back from settings at the newest row', async ({ page }) => {
  await installWebNotification(page);
  await openLongSession(page);
  await scrollUpFromBottom(page);

  await page.locator('.app-rail button[aria-label="设置"]').click();
  await expect(page.locator('.settings-view')).toBeVisible();
  await expect(page.locator('.messages')).toHaveCount(0);

  await clickWebNotification(page, LONG_SESSION);
  await expect(page.locator('.settings-view')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/session/${LONG_SESSION}`));
  await expect(page.locator('.messages')).toBeVisible();
  await expectNewestRowInView(page, NEWEST_TEXT);
});

test('a notification for a conversation the list has not loaded opens it at the newest row', async ({ page }) => {
  await installDesktopBridge(page);
  await page.route('**/api/sessions**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/sessions' || route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    try {
      const body = (await response.json()) as unknown;
      if (Array.isArray(body)) {
        const filtered = body.filter((item) => (item as { id?: string }).id !== LONG_SESSION);
        await route.fulfill({ response, json: filtered });
        return;
      }
    } catch {
      /* fall through and hand back the original response */
    }
    await route.fulfill({ response });
  });

  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.session-row').first()).toBeVisible();
  await expect(page.locator(`.session-row[data-session-id="${LONG_SESSION}"]`)).toHaveCount(0);

  await clickDesktopNotification(page, LONG_SESSION);
  await expect(page).toHaveURL(new RegExp(`/session/${LONG_SESSION}`));
  await expect(page.locator('.messages')).toBeVisible();
  await expect.poll(async () => (await scrollState(page)).floor, { timeout: 30_000 }).toBeGreaterThan(200);
  await expectNewestRowInView(page, NEWEST_TEXT);
});

test.describe('phone list', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a notification opens the conversation at the newest row while the chat is closed', async ({ page }) => {
    await installWebNotification(page);
    await page.goto(`/${TOKEN_QUERY}`);
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();

    await ensureSidebarRow(page, LONG_SESSION);
    await page.locator(`.session-row[data-session-id="${LONG_SESSION}"]:visible`).first().click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await expect(page.locator('.messages')).toBeVisible();
    await expect.poll(async () => (await scrollState(page)).floor, { timeout: 30_000 }).toBeGreaterThan(200);
    await expect.poll(() => distanceToBottom(page), { timeout: 15_000 }).toBeLessThanOrEqual(2);
    await settleScroll(page);

    await scrollUpFromBottom(page);
    await page.locator('.mobile-head-btn[aria-label="返回会话"]').click();
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();
    await expect(page.locator('.messages')).toHaveCount(0);

    await clickWebNotification(page, LONG_SESSION);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/session/${LONG_SESSION}`));
    await expect(page.locator('.messages')).toBeVisible();
    await expectNewestRowInView(page, NEWEST_TEXT);
  });
});
