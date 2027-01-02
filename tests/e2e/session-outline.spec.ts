import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { SessionOutlinePage } from '@hermit/protocol';
import { readToken } from './token';
import { setCompact, withCompact } from './display';
import { SESSION_IDS } from './corpus';
import { disableTailCapability } from './tail';

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const auth = { authorization: `Bearer ${token}` };
const OUTLINE_SESSION = SESSION_IDS.outline;
const OUTLINE_TOTAL = 600;
const OUTLINE_PROMPT = '大纲问题 1：用于全会话导航的稳定条目。';

async function expandProjects(page: Page): Promise<void> {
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

/**
 * Arm page-lifetime probes for chat connection readiness. `session_watch` is
 * sent only after the socket's `hello` has been applied (including the
 * connection-backed tail state); when the tail capability is hidden the app
 * sends no watch frame, so the processed `hello` itself is the readiness
 * signal. Opening a session after either point keeps the active-session reset
 * from racing the outline fetch.
 */
async function armConnectionProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const target = window as typeof window & {
      __hermitE2eConnectionProbe?: boolean;
      __hermitE2eWatchSent?: boolean;
      __hermitE2eHelloReady?: boolean;
    };
    if (target.__hermitE2eConnectionProbe) return;
    target.__hermitE2eConnectionProbe = true;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function patchedSend(
      this: WebSocket,
      data: string | ArrayBufferLike | Blob | ArrayBufferView,
    ) {
      if (typeof data === 'string' && data.includes('"type":"session_watch"')) {
        target.__hermitE2eWatchSent = true;
      }
      return send.call(this, data);
    };
    const descriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
    if (!descriptor?.set) return;
    const setOnMessage = descriptor.set;
    const markHelloAfterRender = () => {
      window.setTimeout(() => {
        target.__hermitE2eHelloReady = true;
      }, 0);
    };
    Object.defineProperty(WebSocket.prototype, 'onmessage', {
      configurable: descriptor.configurable,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set(this: WebSocket, handler: ((this: WebSocket, event: MessageEvent) => unknown) | null) {
        if (typeof handler !== 'function') {
          setOnMessage.call(this, handler);
          return;
        }
        setOnMessage.call(this, function (this: WebSocket, event: MessageEvent) {
          const result = handler.call(this, event);
          if (typeof event.data === 'string' && event.data.includes('"type":"hello"')) {
            markHelloAfterRender();
          }
          return result;
        });
      },
    });
  });
}

async function waitConnectionReady(page: Page, mode: 'watch' | 'hello' = 'watch'): Promise<void> {
  await page.waitForFunction(
    (expected) => {
      const target = window as typeof window & {
        __hermitE2eWatchSent?: boolean;
        __hermitE2eHelloReady?: boolean;
      };
      return expected === 'watch' ? target.__hermitE2eWatchSent === true : target.__hermitE2eHelloReady === true;
    },
    mode,
    { timeout: 15_000 },
  );
}

async function openSession(page: Page, sessionId: string, readiness: 'watch' | 'hello' = 'watch'): Promise<void> {
  await armConnectionProbe(page);
  await page.goto(`/${TOKEN_QUERY}`);
  await waitConnectionReady(page, readiness);
  await expandProjects(page);
  const row = page.locator(`.session-row[data-session-id="${sessionId}"]`).first();
  await row.waitFor({ state: 'visible', timeout: 15_000 });
  await row.click();
  await page.locator('.messages').waitFor();
}

async function openOutlineSession(page: Page, readiness: 'watch' | 'hello' = 'watch'): Promise<void> {
  await openSession(page, OUTLINE_SESSION, readiness);
  await expect(page.locator('.head-title')).toHaveText(OUTLINE_PROMPT);
}

async function tickLabels(page: Page): Promise<string[]> {
  return page
    .locator('.message-nav .message-tick')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label') ?? ''));
}

async function promptVisible(page: Page, text: string): Promise<boolean> {
  const prompt = page.locator('.user-bubble').filter({ hasText: text }).first();
  if ((await prompt.count()) === 0) return false;
  return prompt
    .evaluate((element) => {
      const scroller = element.closest('.messages');
      if (!scroller) return false;
      const rect = element.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      return element.getClientRects().length > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
    })
    .catch(() => false);
}

async function fetchPage(
  request: APIRequestContext,
  query: string,
  headers: Record<string, string> = auth,
): Promise<{ status: number; body: SessionOutlinePage; bytes: number; etag: string | null }> {
  const response = await request.get(`/api/sessions/${OUTLINE_SESSION}/outline${query}`, { headers });
  const text = await response.text();
  return {
    status: response.status(),
    body: (text ? JSON.parse(text) : null) as SessionOutlinePage,
    bytes: Buffer.byteLength(text, 'utf8'),
    etag: response.headers().etag ?? null,
  };
}

function outlineFixtureItems(
  realItems: SessionOutlinePage['items'],
  total: number,
  itemIdPrefix: string,
  previewPrefix: string,
): SessionOutlinePage['items'] {
  const syntheticCount = total - realItems.length;
  return Array.from({ length: total }, (_, index) => {
    if (index < syntheticCount) {
      return {
        index,
        itemId: `${itemIdPrefix}-${index + 1}`,
        turnId: `${itemIdPrefix}-turn-${index + 1}`,
        preview: `${previewPrefix}问题 ${index + 1}`,
      };
    }
    return { ...realItems[index - syntheticCount]!, index };
  });
}

interface SocketMock {
  send(frame: Record<string, unknown>): void;
  sent: Record<string, unknown>[];
}

function parseMessage(message: string | Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(typeof message === 'string' ? message : message.toString('utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Swallow `run` frames so synthetic turns never reach a real runtime. */
async function installSocket(page: Page): Promise<SocketMock> {
  let sendRaw: ((payload: string) => void) | null = null;
  const sent: Record<string, unknown>[] = [];
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    sendRaw = (payload) => ws.send(payload);
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed) {
        sent.push(parsed);
        if (parsed.type === 'run') return;
      }
      server.send(message);
    });
    server.onMessage((message) => ws.send(message));
  });
  return {
    sent,
    send(frame) {
      if (!sendRaw) throw new Error('websocket mock is not connected');
      sendRaw(JSON.stringify(frame));
    },
  };
}

async function waitForRun(
  mock: SocketMock,
  index = 0,
): Promise<{ runId: string; uuid: string; sessionId: string | null; text: string }> {
  await expect
    .poll(() => mock.sent.filter((frame) => frame.type === 'run').length, { timeout: 8_000 })
    .toBeGreaterThan(index);
  return mock.sent.filter((frame) => frame.type === 'run')[index] as unknown as {
    runId: string;
    uuid: string;
    sessionId: string | null;
    text: string;
  };
}

async function sendFromComposer(page: Page, text: string): Promise<void> {
  const input = page.locator('.composer-input');
  await input.click();
  await input.fill(text);
  const send = page.locator('.composer-right .send-btn:not(.stop)');
  await expect(send).toBeEnabled();
  await send.click();
}

test.describe('session outline API', () => {
  test('authenticates, pages within 64 KiB, revalidates with ETag and validates query', async ({ request }) => {
    const unauthorized = await request.get(`/api/sessions/${OUTLINE_SESSION}/outline`);
    expect(unauthorized.status()).toBe(401);

    const first = await fetchPage(request, '');
    expect(first.status).toBe(200);
    expect(first.bytes).toBeLessThanOrEqual(65_536);
    expect(first.body.total).toBe(OUTLINE_TOTAL);
    expect(first.body.items.length).toBeGreaterThan(0);
    expect(first.body.items.length).toBeLessThanOrEqual(200);
    expect(first.body.olderCursor).toBeTruthy();
    expect(first.body.items[first.body.items.length - 1]!.index).toBe(OUTLINE_TOTAL - 1);
    expect(first.etag).toBe(`"${first.body.outlineVersion}"`);

    const notModified = await request.get(`/api/sessions/${OUTLINE_SESSION}/outline`, {
      headers: { ...auth, 'if-none-match': first.etag! },
    });
    expect(notModified.status()).toBe(304);
    expect(await notModified.text()).toBe('');

    const pages = [first.body.items];
    let cursor = first.body.olderCursor;
    while (cursor) {
      const page = await fetchPage(request, `?limit=200&cursor=${encodeURIComponent(cursor)}`);
      expect(page.status).toBe(200);
      expect(page.bytes).toBeLessThanOrEqual(65_536);
      expect(page.body.total).toBe(OUTLINE_TOTAL);
      expect(page.body.outlineVersion).toBe(first.body.outlineVersion);
      pages.unshift(page.body.items);
      cursor = page.body.olderCursor;
    }
    const ordered = pages.flat();
    expect(ordered.map((entry) => entry.index)).toEqual(Array.from({ length: OUTLINE_TOTAL }, (_, index) => index));

    const reset = await fetchPage(request, '?limit=20&cursor=bogus');
    expect(reset.status).toBe(200);
    expect(reset.body.reset).toBe(true);
    expect(reset.body.items.map((entry) => entry.index)).toEqual(
      Array.from({ length: 20 }, (_, index) => OUTLINE_TOTAL - 20 + index),
    );

    for (const query of ['?limit=abc', '?limit=0', '?limit=-1', '?limit=1&limit=2', '?cursor=a&cursor=b']) {
      const bad = await fetchPage(request, query);
      expect(bad.status, query).toBe(400);
      expect((bad.body as unknown as { code?: string }).code).toBe('request_malformed');
    }

    const missing = await request.get(`/api/sessions/00000000-0000-4000-8000-000000000000/outline`, { headers: auth });
    expect(missing.status()).toBe(404);
    expect(((await missing.json()) as { code?: string }).code).toBe('session_missing');
  });
});

test.describe('session outline navigation', () => {
  test('long outline auto-fills, samples bounded ticks and survives session switches', async ({ page }) => {
    await withCompact(page, false);
    await openOutlineSession(page);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-total', '600');
    await expect(nav).toHaveAttribute('data-outline-loaded', '600', { timeout: 20_000 });
    await expect(page.locator('.message-rail')).toHaveAttribute('data-outline-total', '600');
    await expect(page.locator('.message-rail')).toHaveAttribute('data-outline-loaded', '600');

    const ticks = page.locator('.message-nav .message-tick');
    await expect(ticks.first()).toBeVisible();
    const firstCount = await ticks.count();
    expect(firstCount).toBeGreaterThan(0);
    expect(firstCount).toBeLessThanOrEqual(80);
    expect((await tickLabels(page))[0]).toContain('大纲问题 1：');
    await expect(page.locator('.message-nav .message-tick.active')).toHaveCount(1);

    // Hovering a loaded tail tick previews both the question and its answer;
    // the answer preview only exists for entries in the loaded window.
    await ticks.last().hover();
    const preview = page.locator('.message-nav-preview');
    await expect(preview.locator('.preview-question')).toContainText('大纲问题 600：');
    await expect(preview.locator('.preview-answer')).toContainText('大纲回答 600。');

    const beforeSwitch = await tickLabels(page);

    await expandProjects(page);
    const shortRow = page.locator(`.session-row[data-session-id="${SESSION_IDS.short}"]`).first();
    await shortRow.waitFor({ state: 'visible', timeout: 15_000 });
    await shortRow.click();
    await expect(page.locator('.head-title')).toHaveText('短会话样本');
    await expect(page.locator(`.session-row.active[data-session-id="${SESSION_IDS.short}"]`)).toHaveCount(1);

    const outlineRow = page.locator(`.session-row[data-session-id="${OUTLINE_SESSION}"]`).first();
    await outlineRow.waitFor({ state: 'visible', timeout: 15_000 });
    await outlineRow.click();
    await expect(page.locator('.head-title')).toHaveText(OUTLINE_PROMPT);
    await expect(nav).toHaveAttribute('data-outline-loaded', '600');
    await expect.poll(() => tickLabels(page), { timeout: 10_000 }).toEqual(beforeSwitch);
    expect(await ticks.count()).toBeLessThanOrEqual(80);
  });

  test('jumping to unloaded top and bottom entries lands the target and keeps bounded ticks', async ({ page }) => {
    await withCompact(page, false);
    await openOutlineSession(page);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-loaded', '600', { timeout: 20_000 });
    const ticks = page.locator('.message-nav .message-tick');
    await expect(ticks.first()).toBeVisible();
    const sampled = await ticks.count();
    expect(sampled).toBeGreaterThan(0);
    expect(sampled).toBeLessThanOrEqual(80);

    await ticks.first().click();
    let sawBudgetRetry = false;
    const retry = page.locator('[data-jump-status="budget"] button').first();
    const firstPrompt = page.locator('.user-bubble').filter({ hasText: OUTLINE_PROMPT }).first();
    await expect
      .poll(
        async () => {
          if (await retry.isVisible().catch(() => false)) {
            sawBudgetRetry = true;
            await retry.click().catch(() => {});
          }
          return promptVisible(page, OUTLINE_PROMPT);
        },
        { timeout: 30_000, intervals: [100, 200, 300, 400] },
      )
      .toBe(true);
    expect(sawBudgetRetry).toBe(true);
    await expect(nav).toHaveAttribute('data-outline-loaded', '600');
    await expect(nav).toHaveAttribute('data-outline-total', '600');
    expect(await ticks.count()).toBeLessThanOrEqual(80);
    await expect(page.locator('.message-nav .message-tick.active')).toHaveAttribute('aria-label', /^大纲问题 1：/);
    await expect(firstPrompt).toBeInViewport();

    await ticks.last().click();
    await expect(page.locator('.message-nav .message-tick.active')).toHaveAttribute('aria-label', /^大纲问题 600：/, {
      timeout: 30_000,
    });
    await expect(nav).toHaveAttribute('data-outline-loaded', '600');
    expect(await ticks.count()).toBeLessThanOrEqual(80);
    const lastPrompt = page
      .locator('.user-bubble')
      .filter({ hasText: '大纲问题 600：用于全会话导航的稳定条目。' })
      .first();
    await expect(lastPrompt).toBeInViewport();
  });

  test('outline fetch failure keeps the transcript and retries non-blockingly', async ({ page }) => {
    const clientLogs: Array<{ events?: Array<{ msg?: string; data?: Record<string, unknown> }> }> = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/diagnostics/client-log') {
        clientLogs.push(request.postDataJSON() as { events?: Array<{ msg?: string; data?: Record<string, unknown> }> });
      }
    });
    let failuresRemaining = 2;
    let releaseSecondFailure!: () => void;
    const secondFailureGate = new Promise<void>((resolve) => {
      releaseSecondFailure = resolve;
    });
    let outlineRequests = 0;
    await page.route(
      (url) => url.pathname === `/api/sessions/${OUTLINE_SESSION}/outline`,
      async (route) => {
        outlineRequests += 1;
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          if (failuresRemaining === 0) await secondFailureGate;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'outline failed', code: 'transcript_read_failed' }),
          });
          return;
        }
        await route.continue();
      },
    );
    await withCompact(page, false);
    await openOutlineSession(page);
    const error = page.locator('[data-outline-status="error"]');
    await expect(error).toContainText('会话更新失败，已显示的内容仍可阅读');
    await expect(page.locator('.messages')).toBeVisible();
    await expect(page.locator('.head-title')).toHaveText(OUTLINE_PROMPT);
    await error.getByRole('button', { name: '重试' }).click();
    await expect.poll(() => outlineRequests).toBe(2);
    await expect(error).toHaveCount(0);
    releaseSecondFailure();
    await expect(error).toContainText('会话更新失败，已显示的内容仍可阅读');
    await expect(page.locator('.messages')).toBeVisible();
    await error.getByRole('button', { name: '重试' }).click();
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-loaded', '600', { timeout: 20_000 });
    await expect(nav).toHaveAttribute('data-outline-total', '600');
    await expect(error).toHaveCount(0);
    await expect
      .poll(
        () =>
          clientLogs
            .flatMap((body) => body.events ?? [])
            .filter((event) => event.msg === 'outline_fetch_failed')
            .map((event) => ({ msg: event.msg, data: event.data })),
        { timeout: 10_000 },
      )
      .toEqual([{ msg: 'outline_fetch_failed', data: { reason: 'http', code: 'http_500' } }]);
  });

  test('reader wheel cancels an in-flight outline jump without changing the window', async ({ page }) => {
    await withCompact(page, false);
    let firstBefore: (() => void) | null = null;
    let release: (() => void) | null = null;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      (url) => url.pathname === `/api/sessions/${OUTLINE_SESSION}` && url.searchParams.has('before'),
      async (route) => {
        if (!firstBefore) {
          firstBefore = () => {};
          await hold;
          await route.continue().catch(() => {});
          return;
        }
        await route.continue();
      },
    );
    await openOutlineSession(page);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-loaded', '600', { timeout: 20_000 });
    const ticks = page.locator('.message-nav .message-tick');
    await ticks.first().click();
    await expect.poll(() => firstBefore !== null).toBe(true);
    await page.locator('.messages').evaluate((node) => {
      node.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
    });
    await expect(page.locator('.message-nav .message-tick.active')).toHaveAttribute('aria-label', /^大纲问题 600：/);
    await expect(page.locator('[data-jump-status]')).toHaveCount(0);
    await expect(page.locator('.messages')).toBeVisible();
    release!();
  });

  test('failed jump load keeps the transcript and retries to the target', async ({ page }) => {
    await withCompact(page, false);
    let failNext = true;
    await page.route(
      (url) => url.pathname === `/api/sessions/${OUTLINE_SESSION}` && url.searchParams.has('before'),
      async (route) => {
        if (failNext) {
          failNext = false;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'page failed', code: 'transcript_read_failed' }),
          });
          return;
        }
        await route.continue();
      },
    );
    await openOutlineSession(page);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-loaded', '600', { timeout: 20_000 });
    await page.locator('.message-nav .message-tick').first().click();
    const failed = page.locator('[data-jump-status="failed"]');
    await expect(failed).toContainText('无法跳转到该消息');
    await expect(page.locator('.messages')).toBeVisible();
    await expect(page.locator('.head-title')).toHaveText(OUTLINE_PROMPT);
    await failed.getByRole('button', { name: '重试' }).click();
    const budgetRetry = page.locator('[data-jump-status="budget"] button').first();
    await expect
      .poll(
        async () => {
          if (await budgetRetry.isVisible().catch(() => false)) await budgetRetry.click().catch(() => {});
          return promptVisible(page, OUTLINE_PROMPT);
        },
        { timeout: 30_000, intervals: [100, 200, 300, 400] },
      )
      .toBe(true);
    await expect(page.locator('.message-nav .message-tick.active')).toHaveAttribute('aria-label', /^大纲问题 1：/);
    await expect(nav).toHaveAttribute('data-outline-loaded', '600');
    expect(await page.locator('.message-nav .message-tick').count()).toBeLessThanOrEqual(80);
  });

  test('explicit load earlier appends past the 4000 auto budget without dropping ticks', async ({ page, request }) => {
    const navId = SESSION_IDS.nav;
    const realResponse = await request.get(`/api/sessions/${navId}/outline?limit=400`, { headers: auth });
    expect(realResponse.status()).toBe(200);
    const real = (await realResponse.json()) as SessionOutlinePage;
    expect(real.items.length).toBeGreaterThan(0);
    const total = 4010;
    const syntheticCount = total - real.items.length;
    const items = Array.from({ length: total }, (_, index) => {
      if (index < syntheticCount) {
        return {
          index,
          itemId: `synthetic-${index + 1}`,
          turnId: `synthetic-turn-${index + 1}`,
          preview: `合成问题 ${index + 1}`,
        };
      }
      return { ...real.items[index - syntheticCount]!, index };
    });
    const version = 'outline-synthetic-v1';
    await page.route(
      (url) => url.pathname === `/api/sessions/${navId}/outline`,
      async (route) => {
        const url = new URL(route.request().url());
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Number(limitParam) : 200;
        const cursor = url.searchParams.get('cursor');
        const validCursor = cursor && /^c-\d+$/.test(cursor);
        const reset = Boolean(cursor && !validCursor);
        const end = validCursor ? Number(cursor.slice(2)) : total;
        const start = Math.max(0, end - limit);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessionId: navId,
            outlineVersion: version,
            total,
            items: items.slice(start, end),
            olderCursor: start > 0 ? `c-${start}` : null,
            ...(reset ? { reset: true } : {}),
          }),
        });
      },
    );
    await withCompact(page, false);
    await openSession(page, navId);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-total', String(total), { timeout: 20_000 });
    await expect(nav).toHaveAttribute('data-outline-loaded', '4000', { timeout: 20_000 });
    const more = page.locator('[data-outline-more]');
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-label', '加载更早用户消息（还有 10 条）');
    const ticks = page.locator('.message-nav .message-tick');
    await expect(ticks.first()).toHaveAttribute('aria-label', '合成问题 11');
    await more.click();
    await expect(nav).toHaveAttribute('data-outline-loaded', String(total), { timeout: 10_000 });
    await expect(more).toHaveCount(0);
    await expect(ticks.first()).toHaveAttribute('aria-label', '合成问题 1');
    expect(await ticks.count()).toBeLessThanOrEqual(80);
  });

  test('explicit load earlier reset adopts the new version and resumes auto-fill', async ({ page, request }) => {
    const navId = SESSION_IDS.nav;
    const realResponse = await request.get(`/api/sessions/${navId}/outline?limit=400`, { headers: auth });
    expect(realResponse.status()).toBe(200);
    const real = (await realResponse.json()) as SessionOutlinePage;
    const total = 4010;
    const v1 = outlineFixtureItems(real.items, total, 'synthetic', '合成');
    const v2 = outlineFixtureItems(real.items, total, 'v2', '新版本');
    const cursors: string[] = [];
    let v2Active = false;
    await page.route(
      (url) => url.pathname === `/api/sessions/${navId}/outline`,
      async (route) => {
        const url = new URL(route.request().url());
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Number(limitParam) : 200;
        const cursor = url.searchParams.get('cursor');
        if (cursor) cursors.push(cursor);
        const version = v2Active ? 'outline-synthetic-v2' : 'outline-synthetic-v1';
        const items = v2Active ? v2 : v1;
        const prefix = v2Active ? 'v2-c-' : 'c-';
        if (!cursor) {
          const start = Math.max(0, total - limit);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              sessionId: navId,
              outlineVersion: version,
              total,
              items: items.slice(start, total),
              olderCursor: start > 0 ? `${prefix}${start}` : null,
            }),
          });
          return;
        }
        if (!v2Active && cursor === 'c-10') {
          v2Active = true;
          const start = Math.max(0, total - limit);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              sessionId: navId,
              outlineVersion: 'outline-synthetic-v2',
              total,
              items: v2.slice(start, total),
              olderCursor: `v2-c-${start}`,
              reset: true,
            }),
          });
          return;
        }
        const match = /^(?:v2-)?c-(\d+)$/.exec(cursor);
        const end = match ? Number(match[1]) : 0;
        const start = Math.max(0, end - limit);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessionId: navId,
            outlineVersion: version,
            total,
            items: items.slice(start, end),
            olderCursor: start > 0 ? `${prefix}${start}` : null,
          }),
        });
      },
    );
    await withCompact(page, false);
    await openSession(page, navId);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-total', String(total), { timeout: 20_000 });
    await expect(nav).toHaveAttribute('data-outline-loaded', '4000', { timeout: 20_000 });
    const more = page.locator('[data-outline-more]');
    await expect(more).toBeVisible();
    const ticks = page.locator('.message-nav .message-tick');
    await expect(ticks.first()).toHaveAttribute('aria-label', '合成问题 11');
    await more.click();
    await expect(ticks.first()).toHaveAttribute('aria-label', '新版本问题 11', { timeout: 20_000 });
    await expect(nav).toHaveAttribute('data-outline-loaded', '4000');
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-label', '加载更早用户消息（还有 10 条）');
    const labels = await tickLabels(page);
    expect(labels.some((label) => label.includes('合成问题'))).toBe(false);
    expect(labels.some((label) => label.startsWith('新版本问题'))).toBe(true);
    const resetIndex = cursors.indexOf('c-10');
    expect(resetIndex).toBeGreaterThanOrEqual(0);
    expect(cursors.slice(resetIndex + 1).every((cursor) => cursor.startsWith('v2-c-'))).toBe(true);
    await more.click();
    await expect(nav).toHaveAttribute('data-outline-loaded', String(total), { timeout: 10_000 });
    await expect(more).toHaveCount(0);
    await expect(ticks.first()).toHaveAttribute('aria-label', '新版本问题 1');
  });

  test('explicit load earlier after a partial auto-fill failure resumes auto-fill to budget', async ({
    page,
    request,
  }) => {
    const navId = SESSION_IDS.nav;
    const realResponse = await request.get(`/api/sessions/${navId}/outline?limit=400`, { headers: auth });
    expect(realResponse.status()).toBe(200);
    const real = (await realResponse.json()) as SessionOutlinePage;
    const total = 4010;
    const items = outlineFixtureItems(real.items, total, 'synthetic', '合成');
    let failuresRemaining = 1;
    let cursorRequests = 0;
    await page.route(
      (url) => url.pathname === `/api/sessions/${navId}/outline`,
      async (route) => {
        const url = new URL(route.request().url());
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Number(limitParam) : 200;
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          const start = Math.max(0, total - limit);
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              sessionId: navId,
              outlineVersion: 'outline-synthetic-v1',
              total,
              items: items.slice(start, total),
              olderCursor: start > 0 ? `c-${start}` : null,
            }),
          });
          return;
        }
        cursorRequests += 1;
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'outline failed', code: 'transcript_read_failed' }),
          });
          return;
        }
        const match = /^c-(\d+)$/.exec(cursor);
        const end = match ? Number(match[1]) : 0;
        const start = Math.max(0, end - limit);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessionId: navId,
            outlineVersion: 'outline-synthetic-v1',
            total,
            items: items.slice(start, end),
            olderCursor: start > 0 ? `c-${start}` : null,
          }),
        });
      },
    );
    await withCompact(page, false);
    await openSession(page, navId);
    const nav = page.locator('.message-nav');
    const error = page.locator('[data-outline-status="error"]');
    const more = page.locator('[data-outline-more]');
    await expect(nav).toHaveAttribute('data-outline-total', String(total), { timeout: 20_000 });
    await expect(error).toContainText('会话更新失败，已显示的内容仍可阅读', { timeout: 10_000 });
    await expect(nav).toHaveAttribute('data-outline-loaded', '200');
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-label', '加载更早用户消息（还有 3810 条）');
    await more.click();
    // The explicit page recovers from the error; auto-fill must then continue
    // to the 4000-entry budget instead of hiding the control with no loop.
    await expect(nav).toHaveAttribute('data-outline-loaded', '4000', { timeout: 20_000 });
    await expect(error).toHaveCount(0);
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-label', '加载更早用户消息（还有 10 条）');
    await expect(page.locator('.message-nav .message-tick').first()).toHaveAttribute('aria-label', '合成问题 11');
    expect(cursorRequests).toBeGreaterThanOrEqual(18);
  });

  test('repeated outline resets pause auto-fill but keep the load-earlier control usable', async ({
    page,
    request,
  }) => {
    const navId = SESSION_IDS.nav;
    const realResponse = await request.get(`/api/sessions/${navId}/outline?limit=400`, { headers: auth });
    expect(realResponse.status()).toBe(200);
    const real = (await realResponse.json()) as SessionOutlinePage;
    const total = 4010;
    const v1 = outlineFixtureItems(real.items, total, 'synthetic', '合成');
    const loopItems = outlineFixtureItems(real.items, total, 'loop', '循环');
    let chainFinished = false;
    await page.route(
      (url) => url.pathname === `/api/sessions/${navId}/outline`,
      async (route) => {
        const url = new URL(route.request().url());
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam ? Number(limitParam) : 200;
        const cursor = url.searchParams.get('cursor');
        const respond = (
          outlineVersion: string,
          items: SessionOutlinePage['items'],
          start: number,
          end: number,
          olderCursor: string | null,
          reset = false,
        ) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              sessionId: navId,
              outlineVersion,
              total,
              items: items.slice(start, end),
              olderCursor,
              ...(reset ? { reset: true } : {}),
            }),
          });
        const latestStart = Math.max(0, total - limit);
        if (!cursor) {
          await respond('loop-v1', v1, latestStart, total, latestStart > 0 ? `c-${latestStart}` : null);
          return;
        }
        if (cursor === 'c-10') {
          await respond('loop-v2', loopItems, latestStart, total, 'loop-1', true);
          return;
        }
        if (/^c-\d+$/.test(cursor)) {
          const end = Number(cursor.slice(2));
          const start = Math.max(0, end - limit);
          await respond('loop-v1', v1, start, end, start > 0 ? `c-${start}` : null);
          return;
        }
        if (cursor === 'loop-1') {
          await respond('loop-v3', loopItems, latestStart, total, 'loop-2', true);
          return;
        }
        if (cursor === 'loop-2') {
          await respond('loop-v4', loopItems, latestStart, total, 'loop-3', true);
          return;
        }
        if (cursor === 'loop-3' && !chainFinished) {
          chainFinished = true;
          await respond('loop-v5', loopItems, latestStart, total, 'loop-4', true);
          return;
        }
        await respond('loop-v4', loopItems, Math.max(0, 3810 - limit), 3810, 'loop-3610');
      },
    );
    await withCompact(page, false);
    await openSession(page, navId);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-loaded', '4000', { timeout: 20_000 });
    const more = page.locator('[data-outline-more]');
    await expect(more).toBeVisible();
    await more.click();
    await expect(nav).toHaveAttribute('data-outline-loaded', '200', { timeout: 10_000 });
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-label', '加载更早用户消息（还有 3810 条）');
    await expect(page.locator('[data-outline-status="error"]')).toHaveCount(0);
    await more.click();
    await expect(nav).toHaveAttribute('data-outline-loaded', '400', { timeout: 10_000 });
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute('aria-label', '加载更早用户消息（还有 3610 条）');
    await expect(page.locator('.message-nav .message-tick').first()).toHaveAttribute('aria-label', '循环问题 3611');
  });

  test('live sends appear immediately, streaming never refetches and turn_end refreshes once', async ({ page }) => {
    const sessionId = SESSION_IDS.nav;
    const mock = await installSocket(page);
    const outlineRequests: string[] = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET') return;
      if (new URL(request.url()).pathname === `/api/sessions/${sessionId}/outline`) {
        outlineRequests.push(request.url());
      }
    });
    await withCompact(page, false);
    await openSession(page, sessionId);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-total', '6');
    await expect.poll(() => outlineRequests.length).toBeGreaterThan(0);
    const text = '实时大纲新消息';
    await sendFromComposer(page, text);
    const run = await waitForRun(mock);
    await expect
      .poll(async () => (await tickLabels(page)).some((label) => label.includes(text)), { timeout: 5000 })
      .toBe(true);
    await page.waitForTimeout(700);
    const afterLive = outlineRequests.length;
    const now = new Date().toISOString();
    mock.send({
      type: 'user_item',
      runId: run.runId,
      item: { kind: 'user', id: run.uuid, turnId: run.uuid, text, timestamp: now },
      currentTurnId: run.uuid,
    });
    mock.send({ type: 'run_status', runId: run.runId, sessionId, state: 'running' });
    mock.send({
      type: 'assistant_started',
      runId: run.runId,
      itemId: 'outline-stream-a1',
      timestamp: now,
      turnId: run.uuid,
      currentTurnId: run.uuid,
    });
    mock.send({
      type: 'block_started',
      runId: run.runId,
      itemId: 'outline-stream-a1',
      blockId: 'outline-stream-a1:0',
      block: { kind: 'text', text: '', done: false },
    });
    for (let index = 0; index < 5; index += 1) {
      mock.send({
        type: 'block_delta',
        runId: run.runId,
        itemId: 'outline-stream-a1',
        blockId: 'outline-stream-a1:0',
        channel: 'text',
        text: `流式片段${index}`,
      });
      await page.waitForTimeout(120);
    }
    await page.waitForTimeout(500);
    expect(outlineRequests.length).toBe(afterLive);
    mock.send({ type: 'turn_end', runId: run.runId, sessionId });
    await expect.poll(() => outlineRequests.length, { timeout: 5000 }).toBe(afterLive + 1);
    await page.waitForTimeout(500);
    expect(outlineRequests.length).toBe(afterLive + 1);
    const labels = await tickLabels(page);
    expect(labels.filter((label) => label.includes(text))).toHaveLength(1);
  });

  test('edit resend drops old branch ticks and refetches a fresh outline', async ({ page, request }) => {
    const navId = SESSION_IDS.nav;
    const realResponse = await request.get(`/api/sessions/${navId}/outline?limit=400`, { headers: auth });
    const real = (await realResponse.json()) as SessionOutlinePage;
    expect(real.items[real.items.length - 1]?.preview).toContain('导航问题 6：');
    let runUuid: string | null = null;
    let switched = false;
    let outlineRequests = 0;
    await page.route(
      (url) => url.pathname === `/api/sessions/${navId}/outline`,
      async (route) => {
        outlineRequests += 1;
        if (switched && !runUuid) {
          const deadline = Date.now() + 3000;
          while (!runUuid && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        const v2Items = runUuid
          ? [
              real.items[0]!,
              {
                index: 1,
                itemId: runUuid,
                turnId: runUuid,
                preview: '编辑新分支问题',
              },
            ]
          : real.items;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            switched
              ? {
                  sessionId: navId,
                  outlineVersion: 'outline-v2',
                  total: v2Items.length,
                  items: v2Items,
                  olderCursor: null,
                }
              : real,
          ),
        });
      },
    );
    const mock = await installSocket(page);
    await withCompact(page, false);
    await openSession(page, navId);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-loaded', '6');
    await expect.poll(() => outlineRequests).toBeGreaterThan(0);
    const editable = page
      .locator('.message-user')
      .filter({ has: page.locator('.message-action[aria-label="编辑"]:not([disabled])') })
      .last();
    await editable.scrollIntoViewIfNeeded();
    await editable.hover();
    await editable.locator('.message-action[aria-label="编辑"]').click();
    const editor = page.locator('.user-edit textarea');
    await expect(editor).toBeVisible();
    await editor.fill('编辑新分支问题');
    switched = true;
    await page.locator('.user-edit-btn.cta').click();
    const run = await waitForRun(mock);
    expect(run.text).toBe('编辑新分支问题');
    runUuid = run.uuid;
    await expect.poll(() => outlineRequests, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
    await expect
      .poll(async () => (await tickLabels(page)).filter((label) => label === '编辑新分支问题').length, {
        timeout: 5000,
      })
      .toBe(1);
    await expect
      .poll(async () => (await tickLabels(page)).some((label) => label.includes('导航问题 6')), {
        timeout: 5000,
      })
      .toBe(false);
  });

  test('optimistic new session keeps live ticks with an empty outline and dedupes after persistence', async ({
    page,
    request,
  }) => {
    const fakeId = '00000000-0000-4000-8000-0000000091a1';
    const mock = await installSocket(page);
    const shortDetailResponse = await request.get(`/api/sessions/${SESSION_IDS.short}`, { headers: auth });
    const shortDetail = (await shortDetailResponse.json()) as {
      summary: Record<string, unknown>;
    };
    const fakeSummary = {
      ...shortDetail.summary,
      id: fakeId,
      title: '乐观新会话',
      messageCount: 0,
      size: 0,
      costUsd: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const clientLogs: Array<{ events?: Array<{ msg?: string }> }> = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/diagnostics/client-log') {
        clientLogs.push(request.postDataJSON() as { events?: Array<{ msg?: string }> });
      }
    });
    let persisted = false;
    let outlineRequests = 0;
    let firstUuid = '';
    let secondUuid = '';
    let detailItems: Array<Record<string, unknown>> = [];
    await page.route(
      (url) => url.pathname === `/api/sessions/${fakeId}/outline`,
      async (route) => {
        outlineRequests += 1;
        const items = persisted
          ? [
              {
                index: 0,
                itemId: firstUuid,
                turnId: firstUuid,
                preview: '乐观第一条消息',
              },
              {
                index: 1,
                itemId: secondUuid,
                turnId: secondUuid,
                preview: '乐观第二条消息',
              },
            ]
          : [];
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessionId: fakeId,
            outlineVersion: persisted ? 'outline-persisted-v1' : 'outline-empty-v1',
            total: items.length,
            items,
            olderCursor: null,
          }),
        });
      },
    );
    await page.route(
      (url) => url.pathname === `/api/sessions/${fakeId}/subagents`,
      async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      },
    );
    await page.route(
      (url) => url.pathname === `/api/sessions/${fakeId}`,
      async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            summary: fakeSummary,
            items: detailItems,
            turns: [],
            hasMoreBefore: false,
            before: null,
            metaVersion: persisted ? 'fake-v2' : 'fake-v1',
            metadataComplete: true,
          }),
        });
      },
    );
    await armConnectionProbe(page);
    await withCompact(page, false);
    await page.goto(`/${TOKEN_QUERY}`);
    await expect(page.locator('.sidebar')).toBeVisible();
    await waitConnectionReady(page);
    await page.locator('.new-chat-btn').click();
    await expect(page.locator('.new-chat-view')).toBeVisible();
    await page.locator('.new-chat-controls .project-pill').click();
    await expect(page.locator('.project-popover-item').first()).toBeVisible();
    await page.locator('.project-popover-item:not([disabled])').first().click();
    await expect(page.locator('.project-popover')).toHaveCount(0);
    await sendFromComposer(page, '乐观第一条消息');
    const first = await waitForRun(mock, 0);
    firstUuid = first.uuid;
    mock.send({ type: 'session_started', runId: first.runId, sessionId: fakeId });
    await expect(page.locator('.composer-input')).toBeVisible();
    await expect.poll(() => outlineRequests, { timeout: 8000 }).toBeGreaterThan(0);
    await expect(page.locator('[data-outline-status="error"]')).toHaveCount(0);
    detailItems = [
      {
        kind: 'user',
        id: first.uuid,
        turnId: first.uuid,
        text: '乐观第一条消息',
        timestamp: new Date().toISOString(),
      },
    ];
    mock.send({ type: 'turn_end', runId: first.runId, sessionId: fakeId });
    await expect(page.locator('.composer-input')).toBeEnabled();
    await expect(page.locator('.message-user').filter({ hasText: '乐观第一条消息' })).toBeVisible({
      timeout: 8000,
    });
    await sendFromComposer(page, '乐观第二条消息');
    const second = await waitForRun(mock, 1);
    secondUuid = second.uuid;
    const ticks = page.locator('.message-nav .message-tick');
    await expect.poll(async () => (await tickLabels(page)).includes('乐观第一条消息'), { timeout: 8000 }).toBe(true);
    await expect.poll(async () => (await tickLabels(page)).includes('乐观第二条消息'), { timeout: 8000 }).toBe(true);
    await expect(page.locator('[data-outline-status="error"]')).toHaveCount(0);
    const beforePersist = await tickLabels(page);
    expect(beforePersist.filter((label) => label === '乐观第一条消息')).toHaveLength(1);
    expect(beforePersist.filter((label) => label === '乐观第二条消息')).toHaveLength(1);
    persisted = true;
    const refreshCount = outlineRequests;
    mock.send({ type: 'turn_end', runId: second.runId, sessionId: fakeId });
    await expect.poll(() => outlineRequests, { timeout: 8000 }).toBeGreaterThan(refreshCount);
    await expect.poll(() => ticks.count()).toBe(2);
    const afterPersist = await tickLabels(page);
    expect(afterPersist.filter((label) => label === '乐观第一条消息')).toHaveLength(1);
    expect(afterPersist.filter((label) => label === '乐观第二条消息')).toHaveLength(1);
    await expect(page.locator('[data-outline-status="error"]')).toHaveCount(0);
    const failedLogs = clientLogs
      .flatMap((body) => body.events ?? [])
      .filter((event) => event.msg === 'outline_fetch_failed');
    expect(failedLogs).toEqual([]);
  });

  test('around reset keeps the window and reports the missing target before retrying', async ({ page, request }) => {
    await withCompact(page, false);
    const lastPage = await fetchPage(request, '?limit=1');
    const lastItemId = lastPage.body.items[0]!.itemId;
    let resetOnce = true;
    let aroundRequests = 0;
    await page.route(
      (url) => url.pathname === `/api/sessions/${OUTLINE_SESSION}` && url.searchParams.get('around') === lastItemId,
      async (route) => {
        aroundRequests += 1;
        if (resetOnce) {
          resetOnce = false;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ reset: true, items: [], turns: [] }),
          });
          return;
        }
        await route.continue();
      },
    );
    await openOutlineSession(page);
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-loaded', '600', { timeout: 20_000 });
    const ticks = page.locator('.message-nav .message-tick');
    await expect(ticks.first()).toBeVisible();
    await ticks.first().click();
    const budgetRetry = page.locator('[data-jump-status="budget"] button').first();
    await expect
      .poll(
        async () => {
          if (await budgetRetry.isVisible().catch(() => false)) await budgetRetry.click().catch(() => {});
          return promptVisible(page, OUTLINE_PROMPT);
        },
        { timeout: 30_000, intervals: [100, 200, 300, 400] },
      )
      .toBe(true);
    await ticks.last().click();
    const resetNotice = page.locator('[data-jump-status="reset"]');
    await expect(resetNotice).toContainText('该消息已不存在');
    expect(aroundRequests).toBe(1);
    await expect(page.locator('.user-bubble').filter({ hasText: OUTLINE_PROMPT }).first()).toBeInViewport();
    await expect(nav).toHaveAttribute('data-outline-loaded', '600', { timeout: 20_000 });
    await ticks.last().click();
    await expect(page.locator('.message-nav .message-tick.active')).toHaveAttribute('aria-label', /^大纲问题 600：/, {
      timeout: 30_000,
    });
    const lastPrompt = page
      .locator('.user-bubble')
      .filter({ hasText: '大纲问题 600：用于全会话导航的稳定条目。' })
      .first();
    await expect(lastPrompt).toBeInViewport();
    expect(aroundRequests).toBeGreaterThanOrEqual(2);
  });

  test('exhausted jump returns to the tail and is not compensated back later', async ({ page, request }) => {
    await withCompact(page, false);
    const realPage = await fetchPage(request, '?limit=200');
    const ghost = { index: 0, itemId: 'ghost-old-branch-item', turnId: 'ghost-old-branch-turn', preview: '旧分支问题' };
    const items = [ghost, ...realPage.body.items.map((item, index) => ({ ...item, index: index + 1 }))];
    await page.route(
      (url) => url.pathname === `/api/sessions/${OUTLINE_SESSION}/outline`,
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            sessionId: OUTLINE_SESSION,
            outlineVersion: 'outline-ghost-v1',
            total: items.length,
            items,
            olderCursor: null,
          }),
        });
      },
    );
    let beforeRequests = 0;
    await page.route(
      (url) => url.pathname === `/api/sessions/${OUTLINE_SESSION}` && url.searchParams.has('before'),
      async (route) => {
        beforeRequests += 1;
        const response = await route.fetch();
        const body = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, json: { ...body, items: [], hasMoreBefore: false, before: null } });
      },
    );
    await armConnectionProbe(page);
    // Cover the HTTP detail jump path here; tail-enabled sessions are covered
    // by the session-tail specs and keep their own watch-driven window.
    await disableTailCapability(page);
    await openOutlineSession(page, 'hello');
    const nav = page.locator('.message-nav');
    await expect(nav).toHaveAttribute('data-outline-total', String(items.length), { timeout: 20_000 });
    const ticks = page.locator('.message-nav .message-tick');
    await expect(ticks.first()).toHaveAttribute('aria-label', '旧分支问题');
    const scroller = page.locator('.messages');
    // Leave the tail so the exhausted jump has a remembered place to clear.
    await scroller.evaluate((element) => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
      element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) / 2);
      element.dispatchEvent(new Event('scroll'));
    });
    const viewportState = () =>
      scroller.evaluate((element) => {
        const max = element.scrollHeight - element.clientHeight;
        return { top: element.scrollTop, max, gap: Math.max(0, max - element.scrollTop) };
      });
    await expect.poll(async () => (await viewportState()).gap).toBeGreaterThan(200);
    const beforeJumpGap = (await viewportState()).gap;
    await ticks.first().click();
    await expect(page.locator('[data-jump-status="exhausted"]')).toContainText('该消息已不存在');
    expect(beforeRequests).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => (await viewportState()).gap).toBeLessThanOrEqual(2);
    // Later layout measurement changes must not pull the view back to the
    // anchor captured before the jump.
    const startGapMonitor = () =>
      scroller.evaluate((element) => {
        const state = { max: 0, running: true };
        (window as unknown as { __gapMonitor?: typeof state }).__gapMonitor = state;
        const tick = () => {
          if (!state.running) return;
          state.max = Math.max(state.max, Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop));
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    const stopGapMonitor = () =>
      scroller.evaluate(() => {
        const state = (window as unknown as { __gapMonitor?: { max: number; running: boolean } }).__gapMonitor;
        if (!state) return 0;
        state.running = false;
        return state.max;
      });
    const preJumpGap = beforeJumpGap;
    const nearTail = Math.max(800, Math.floor(preJumpGap * 0.25));
    await startGapMonitor();
    await setCompact(page, true);
    await page.waitForTimeout(600);
    let worstGap = await stopGapMonitor();
    let state = await viewportState();
    expect(worstGap).toBeLessThanOrEqual(nearTail);
    expect(state.gap).toBeLessThanOrEqual(2);
    await startGapMonitor();
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.waitForTimeout(600);
    worstGap = await stopGapMonitor();
    state = await viewportState();
    expect(state.max).toBeGreaterThan(200);
    expect(worstGap).toBeLessThanOrEqual(nearTail);
    expect(state.gap).toBeLessThanOrEqual(2);
    await startGapMonitor();
    await setCompact(page, false);
    await page.waitForTimeout(600);
    worstGap = await stopGapMonitor();
    state = await viewportState();
    expect(worstGap).toBeLessThanOrEqual(nearTail);
    expect(state.gap).toBeLessThanOrEqual(2);
  });

  test('narrow viewport hides the outline rail', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/session/${OUTLINE_SESSION}${TOKEN_QUERY}`);
    await page.locator('.messages').waitFor();
    const nav = page.locator('.message-nav');
    await expect
      .poll(async () => {
        const node = nav.first();
        if ((await node.count()) === 0) return 'hidden';
        return node.evaluate((element) => getComputedStyle(element).display);
      })
      .toBe('none');
  });
});

test.describe('session outline load budget', () => {
  test('concurrent outline pages stay within the page budget and leave the tail open responsive', async ({
    request,
  }) => {
    const budgets = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'tests/perf/perf-budgets.json'), 'utf8'),
    ) as {
      outline: {
        pageMaxBytes: number;
        concurrentRequests: number;
        concurrentOutlineMaxMs: number;
        concurrentTailFirstOpenMaxMs: number;
      };
    };
    const outlineStart = performance.now();
    const outlineRequests = Array.from({ length: budgets.outline.concurrentRequests }, (_, index) =>
      fetchPage(request, `?limit=${index % 2 === 0 ? 200 : 400}`).then((page) => ({
        page,
        ms: performance.now() - outlineStart,
      })),
    );
    const tailStart = performance.now();
    const tailRequest = request
      .get(`/api/sessions/${OUTLINE_SESSION}?tail=1&limit=80&maxBytes=131072`, { headers: auth })
      .then((response) => ({ response, ms: performance.now() - tailStart }));
    const [outlineResults, tailResult] = await Promise.all([Promise.all(outlineRequests), tailRequest]);
    for (const { page, ms } of outlineResults) {
      expect(page.status).toBe(200);
      expect(page.bytes).toBeLessThanOrEqual(budgets.outline.pageMaxBytes);
      expect(ms).toBeLessThanOrEqual(budgets.outline.concurrentOutlineMaxMs);
    }
    expect(tailResult.response.status()).toBe(200);
    expect(tailResult.ms).toBeLessThanOrEqual(budgets.outline.concurrentTailFirstOpenMaxMs);
  });
});
