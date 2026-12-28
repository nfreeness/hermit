import { test, expect, type Page } from '@playwright/test';
import { SESSION_IDS } from './corpus';
import { disableTailCapability } from './tail';
import { token } from './token';

const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SESSION = SESSION_IDS.short;
const OTHER = SESSION_IDS.duplicate;
const SHORT_ANSWER = '这是一条很短的回答。';
const CACHE_DB_PREFIX = 'hermit.cache.v1.';
const headers = { authorization: `Bearer ${token}` };

function parseMessage(message: string | Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(typeof message === 'string' ? message : message.toString('utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface SocketMock {
  send(frame: Record<string, unknown>): void;
  sent: Record<string, unknown>[];
}

/**
 * Synthetic run socket: keeps the real hello/list traffic so the page opens,
 * strips the tail capability so the HTTP open state is exercised, and swallows
 * the client's `run` request so no model turn reaches the sandbox runtime.
 */
async function installSocket(page: Page): Promise<SocketMock> {
  let sendRaw: ((payload: string) => void) | null = null;
  const sent: Record<string, unknown>[] = [];
  const mock: SocketMock = {
    sent,
    send(frame) {
      if (!sendRaw) throw new Error('websocket mock is not connected');
      sendRaw(JSON.stringify(frame));
    },
  };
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
    server.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed?.type === 'hello' && Array.isArray(parsed.capabilities)) {
        parsed.capabilities = parsed.capabilities.filter((capability: unknown) => capability !== 'session_tail');
        ws.send(JSON.stringify(parsed));
        return;
      }
      ws.send(message);
    });
  });
  return mock;
}

async function waitForRun(mock: SocketMock): Promise<{ runId: string; uuid: string }> {
  await expect
    .poll(() => mock.sent.filter((frame) => frame.type === 'run').length, { timeout: 8_000 })
    .toBeGreaterThan(0);
  return mock.sent.find((frame) => frame.type === 'run') as unknown as { runId: string; uuid: string };
}

async function sendFromComposer(page: Page, text: string): Promise<void> {
  const input = page.locator('.composer-input');
  await input.click();
  await input.fill(text);
  const send = page.locator('.composer-right .send-btn:not(.stop)');
  await expect(send).toBeEnabled({ timeout: 8_000 });
  await send.click();
}

async function showAllSessions(page: Page): Promise<void> {
  const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  const buttons = page.locator('.session-show-all');
  const count = await buttons.count();
  for (let index = 0; index < count; index += 1) {
    const button = buttons.nth(index);
    if (await button.isVisible().catch(() => false)) await button.click();
  }
}

function sessionRow(page: Page, id: string) {
  return page.locator(`.session-row[data-session-id="${id}"]`);
}

async function clickSidebarSession(page: Page, id: string): Promise<void> {
  await showAllSessions(page);
  await sessionRow(page, id).click();
  await expect(sessionRow(page, id)).toHaveClass(/active/);
}

function isDetailRequest(url: URL, method: string): boolean {
  return method === 'GET' && url.pathname === `/api/sessions/${SESSION}`;
}

function hasCachedTranscript(page: Page, sessionId: string): Promise<boolean> {
  return page.evaluate(
    async ({ prefix, sessionId }) => {
      const list = await indexedDB.databases();
      for (const info of list) {
        if (!info.name || !info.name.startsWith(prefix)) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(info.name!);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          if (!db.objectStoreNames.contains('transcripts')) continue;
          const record = await new Promise<unknown>((resolve, reject) => {
            const request = db.transaction('transcripts', 'readonly').objectStore('transcripts').get(sessionId);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          if (record) return true;
        } finally {
          db.close();
        }
      }
      return false;
    },
    { prefix: CACHE_DB_PREFIX, sessionId },
  );
}

test('live rows stay visible through two stalled opens and recover from the non-blocking retry', async ({ page }) => {
  test.setTimeout(50_000);
  const mock = await installSocket(page);
  let stall = true;
  const started = Date.now();
  let detailRequests = 0;
  await page.route('**/api/sessions/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (isDetailRequest(url, request.method())) {
      detailRequests += 1;
      if (stall) await new Promise((resolve) => setTimeout(resolve, 11_000));
      await route.continue().catch(() => {});
      return;
    }
    await route.continue();
  });

  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  const text = '流式中的提问要在等待中可见';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({
    type: 'user_item',
    runId: run.runId,
    item: { kind: 'user', id: run.uuid, turnId: run.uuid, text, timestamp: new Date().toISOString() },
    currentTurnId: run.uuid,
  });
  mock.send({ type: 'run_status', runId: run.runId, sessionId: SESSION, state: 'running', stage: 'running' });
  mock.send({ type: 'local_output', runId: run.runId, sessionId: SESSION, output: '正在流式输出' });
  await expect(page.getByText(text)).toBeVisible();
  await expect(page.getByText('正在流式输出')).toBeVisible();

  const status = page.locator('.transcript-status[data-open-status="failed"]');
  await expect(status).toBeVisible({ timeout: 35_000 });
  expect(Date.now() - started).toBeGreaterThanOrEqual(20_000);
  expect(detailRequests).toBeGreaterThanOrEqual(2);
  await expect(page.getByText(text)).toBeVisible();
  await expect(page.getByText('正在流式输出')).toBeVisible();
  await expect(page.locator('.center-hint.is-error')).toHaveCount(0);

  stall = false;
  await status.getByRole('button', { name: '重试' }).click();
  await expect(status).toHaveCount(0);
  await expect(page.getByText(SHORT_ANSWER)).toBeVisible();
  await expect(page.getByText(text)).toBeVisible();
});

test('a cold open without content still fails to the full-page panel and retries', async ({ page }) => {
  test.setTimeout(50_000);
  await disableTailCapability(page);
  let stall = true;
  await page.route('**/api/sessions/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (isDetailRequest(url, request.method())) {
      if (stall) await new Promise((resolve) => setTimeout(resolve, 11_000));
      await route.continue().catch(() => {});
      return;
    }
    await route.continue();
  });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  const panel = page.locator('.center-hint.is-error');
  await expect(panel).toContainText('会话加载失败', { timeout: 35_000 });
  await expect(page.locator('.transcript-status')).toHaveCount(0);
  stall = false;
  await panel.getByRole('button', { name: '重试' }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByText(SHORT_ANSWER)).toBeVisible();
});

test('offline keeps painted transcript without a duplicate transcript notice and recovers online', async ({
  page,
  context,
}) => {
  test.setTimeout(40_000);
  await disableTailCapability(page);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.getByText(SHORT_ANSWER)).toBeVisible({ timeout: 15_000 });

  await clickSidebarSession(page, OTHER);
  await expect(page.getByText('重复行只应渲染一次。')).toBeVisible({ timeout: 15_000 });

  await context.setOffline(true);
  await clickSidebarSession(page, SESSION);
  await expect(page.getByText(SHORT_ANSWER)).toBeVisible();
  // The composer's connection bar owns the offline message; the transcript
  // overlay must not repeat it while cached content stays readable.
  await expect(page.locator('.connection-status')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.transcript-status[data-open-status="offline"]')).toHaveCount(0);
  await expect(page.locator('.center-hint.is-error')).toHaveCount(0);
  await expect(page.getByText(SHORT_ANSWER)).toBeVisible();

  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.connection-status')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByText(SHORT_ANSWER)).toBeVisible();
  await expect(page.locator('.center-hint.is-error')).toHaveCount(0);
});

test('an unconfirmed cache open keeps content on a background failure and never marks it read', async ({
  page,
  request,
}) => {
  test.setTimeout(40_000);
  await disableTailCapability(page);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.getByText(SHORT_ANSWER)).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => hasCachedTranscript(page, SESSION), { timeout: 10_000 }).toBe(true);

  await clickSidebarSession(page, OTHER);
  await expect(page.getByText('重复行只应渲染一次。')).toBeVisible({ timeout: 15_000 });
  await request.post(`/api/sessions/${SESSION}/unread`, { headers, data: { unread: true } });
  await showAllSessions(page);
  await expect(sessionRow(page, SESSION).locator('.session-unread')).toBeVisible({ timeout: 10_000 });

  await page.route('**/api/sessions/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (isDetailRequest(url, req.method())) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' });
      return;
    }
    await route.continue();
  });

  try {
    await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
    const status = page.locator('.transcript-status[data-open-status="failed"]');
    await expect(status).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(SHORT_ANSWER)).toBeVisible();
    await expect(page.locator('.center-hint.is-error')).toHaveCount(0);
    await showAllSessions(page);
    await expect(sessionRow(page, SESSION).locator('.session-unread')).toBeVisible();
  } finally {
    await request.post(`/api/sessions/${SESSION}/unread`, { headers, data: { unread: false } });
  }
});

test('live-only content survives a 404 until the run ends, then the full missing panel applies', async ({ page }) => {
  test.setTimeout(40_000);
  const mock = await installSocket(page);
  await page.route('**/api/sessions/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (isDetailRequest(url, request.method())) {
      await route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' });
      return;
    }
    await route.continue();
  });

  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  const text = '尚未落盘的会话提问';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({
    type: 'user_item',
    runId: run.runId,
    item: { kind: 'user', id: run.uuid, turnId: run.uuid, text, timestamp: new Date().toISOString() },
    currentTurnId: run.uuid,
  });
  mock.send({ type: 'run_status', runId: run.runId, sessionId: SESSION, state: 'running', stage: 'running' });
  mock.send({ type: 'local_output', runId: run.runId, sessionId: SESSION, output: '运行中的回答' });
  await expect(page.getByText(text)).toBeVisible();

  const status = page.locator('.transcript-status[data-open-status="missing"]');
  await expect(status).toBeVisible();
  await expect(page.getByText(text)).toBeVisible();
  await expect(page.getByText('运行中的回答')).toBeVisible();
  await expect(page.locator('.center-hint.is-error')).toHaveCount(0);

  mock.send({ type: 'turn_end', runId: run.runId, sessionId: SESSION });
  const panel = page.locator('.center-hint.is-error');
  await expect(panel).toContainText('会话不存在或已被删除', { timeout: 10_000 });
  await expect(status).toHaveCount(0);
  await expect(page.getByText(text)).toHaveCount(0);
});
