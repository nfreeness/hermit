import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import { E2E_SANDBOX_DIR } from './sandbox';
import { readToken } from './token';

/**
 * A loaded older window must survive list-only broadcasts and capability
 * skips, and later content deltas must append without replacing the pages the
 * reader loaded above the tail.
 */
const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const repoRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/+$/, '');
const PROJECT_DIR = path.join(
  E2E_SANDBOX_DIR,
  'claude',
  'projects',
  `-${repoRoot.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'root'}`,
);

type Row = Record<string, unknown>;

interface Fixture {
  id: string;
  file: string;
  cwd: string;
  rows: Row[];
  parent: string | null;
  clock: number;
  counter: number;
}

function nextTimestamp(fixture: Fixture): string {
  fixture.clock += 1000;
  return new Date(fixture.clock).toISOString();
}

function baseRow(fixture: Fixture, type: string, uuid: string): Row {
  return {
    sessionId: fixture.id,
    cwd: fixture.cwd,
    isSidechain: false,
    isMeta: false,
    type,
    uuid,
    ...(fixture.parent ? { parentUuid: fixture.parent } : {}),
    timestamp: nextTimestamp(fixture),
  };
}

function appendUser(fixture: Fixture, text: string): string {
  fixture.counter += 1;
  const uuid = `${fixture.id}-u-${fixture.counter}`;
  fixture.rows.push({
    ...baseRow(fixture, 'user', uuid),
    promptId: uuid,
    permissionMode: 'default',
    message: { role: 'user', content: text },
  });
  fixture.parent = uuid;
  writeFixture(fixture);
  return uuid;
}

function appendAssistant(fixture: Fixture, text: string): string {
  fixture.counter += 1;
  const uuid = `${fixture.id}-a-${fixture.counter}`;
  fixture.rows.push({
    ...baseRow(fixture, 'assistant', uuid),
    message: {
      id: `${fixture.id}-msg-${fixture.counter}`,
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text }],
    },
  });
  fixture.parent = uuid;
  writeFixture(fixture);
  return uuid;
}

function writeFixture(fixture: Fixture): void {
  fs.writeFileSync(fixture.file, `${fixture.rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function makeLongFixture(): Fixture {
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  const id = randomUUID();
  const fixture: Fixture = {
    id,
    file: path.join(PROJECT_DIR, `${id}.jsonl`),
    cwd: repoRoot,
    rows: [],
    parent: null,
    clock: Date.UTC(2026, 11, 20, 8, 0),
    counter: 0,
  };
  for (let index = 0; index < 230; index += 1) {
    appendUser(fixture, index === 0 ? '早期定位词 窗口外首条' : `第 ${index + 1} 轮提问`);
    appendAssistant(fixture, index === 0 ? '首轮早期回答 窗口外' : `第 ${index + 1} 轮回答`);
  }
  return fixture;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function installSocket(page: Page): Promise<{
  send(frame: unknown): void;
  epoch(): string;
  setDropTail(drop: boolean): void;
  setTailUnavailable(sessionId: string | null): void;
}> {
  let sendRaw: ((payload: string) => void) | null = null;
  let orderEpoch = '';
  let dropTail = false;
  let unavailableSessionId: string | null = null;
  const skipFrame = (sessionId: string, epoch: unknown, order: unknown): Record<string, unknown> => ({
    type: 'session_tail_skip',
    sessionId,
    epoch,
    reason: 'oversized',
    detail: 'latest-unit-over-limit',
    stateOrder: order,
    releaseOrder: order,
  });
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    sendRaw = (payload) => ws.send(payload);
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      let parsed: Record<string, unknown> | null = null;
      try {
        const text = typeof message === 'string' ? message : message.toString('utf8');
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        /* forward raw */
      }
      if (parsed?.type === 'abort') return;
      server.send(message);
    });
    server.onMessage((message) => {
      let parsed: Record<string, unknown> | null = null;
      try {
        const text = typeof message === 'string' ? message : message.toString('utf8');
        parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed?.type === 'hello' && typeof parsed.orderEpoch === 'string') orderEpoch = parsed.orderEpoch;
        if (dropTail && parsed?.type === 'session_tail') return;
        if (unavailableSessionId && parsed) {
          if (parsed.type === 'session_tail' && parsed.sessionId === unavailableSessionId) {
            ws.send(JSON.stringify(skipFrame(unavailableSessionId, parsed.epoch, parsed.contentOrder)));
            return;
          }
          if (
            parsed.type === 'session_tail_ack' &&
            Array.isArray(parsed.entries) &&
            parsed.entries.some((entry) => (entry as { id?: unknown })?.id === unavailableSessionId)
          ) {
            const entries = (parsed.entries as Array<Record<string, unknown>>).map((entry) =>
              entry?.id === unavailableSessionId ? { ...entry, status: 'skipped', reason: 'oversized' } : entry,
            );
            ws.send(JSON.stringify({ ...parsed, entries }));
            const entry = entries.find((candidate) => candidate?.id === unavailableSessionId);
            if (entry?.releaseOrder) {
              ws.send(JSON.stringify(skipFrame(unavailableSessionId, parsed.epoch, entry.releaseOrder)));
            }
            return;
          }
        }
      } catch {
        /* forward raw */
      }
      ws.send(message);
    });
  });
  return {
    send(frame) {
      if (!sendRaw) throw new Error('websocket mock is not connected');
      sendRaw(JSON.stringify(frame));
    },
    epoch: () => orderEpoch,
    setDropTail(drop) {
      dropTail = drop;
    },
    setTailUnavailable(sessionId) {
      unavailableSessionId = sessionId;
    },
  };
}

/** Whether the newest tail segment for `sessionId` is persisted in IndexedDB. */
function hasCachedTail(page: Page, sessionId: string): Promise<boolean> {
  return page.evaluate(async (id) => {
    const list = await indexedDB.databases();
    for (const info of list) {
      if (!info.name || !info.name.startsWith('hermit.cache.v1.')) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(info.name!);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        if (!db.objectStoreNames.contains('tail-segments')) continue;
        const record = await new Promise<unknown>((resolve, reject) => {
          const transaction = db.transaction('tail-segments', 'readonly');
          const request = transaction.objectStore('tail-segments').get(id);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        if (record) return true;
      } finally {
        db.close();
      }
    }
    return false;
  }, sessionId);
}

async function scrollToTop(page: Page): Promise<void> {
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  });
}

test('empty broadcasts and a tail skip keep the loaded older window through a content delta', async ({
  page,
  request,
}) => {
  const fixture = makeLongFixture();
  try {
    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/sessions/${fixture.id}`, { headers });
          return response.status();
        },
        { timeout: 25_000 },
      )
      .toBe(200);
    const mock = await installSocket(page);
    const detailRequests: string[] = [];
    page.on('request', (outgoing) => {
      const url = new URL(outgoing.url());
      if (outgoing.method() === 'GET' && url.pathname === `/api/sessions/${fixture.id}`) {
        detailRequests.push(`${url.pathname}${url.search}`);
      }
    });

    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.markdown', { hasText: '第 230 轮回答' })).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => mock.epoch().length, { timeout: 10_000 }).toBeGreaterThan(0);

    // Near the top, the position-driven loader pulls the earlier page that
    // holds the first user message; prepending keeps the reader's anchor, so
    // scroll to the new top to see the first row.
    await scrollToTop(page);
    await expect
      .poll(async () => detailRequests.some((url) => url.includes('before=')), { timeout: 25_000 })
      .toBe(true);
    await expect(page.locator('.message-list')).toHaveAttribute('data-has-more-before', 'false', {
      timeout: 25_000,
    });
    await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });
    // Let the prepend's reading-position compensation and its settle window
    // expire before scrolling to the new top; otherwise it holds the old row.
    await page.waitForTimeout(800);
    const firstPrompt = page.locator('.message-list').getByText('早期定位词 窗口外首条', { exact: false }).first();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await scrollToTop(page);
      if (await firstPrompt.isVisible().catch(() => false)) {
        break;
      }
      await page.waitForTimeout(600);
    }
    await expect(firstPrompt).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(500);

    const rowCount = () => page.locator('.message-list [data-timeline-key]').count();
    const scrollTop = () => page.locator('.messages').evaluate((node) => Math.round((node as HTMLElement).scrollTop));
    const rowsBefore = await rowCount();
    const topBefore = await scrollTop();
    detailRequests.length = 0;

    const epoch = mock.epoch();
    const order = { epoch, ms: Date.now(), seq: 0 };
    mock.send({ type: 'sessions_changed', revision: 9_000_000, ids: [] });
    mock.send({
      type: 'session_tail_skip',
      sessionId: fixture.id,
      epoch,
      reason: 'oversized',
      detail: 'latest-unit-over-limit',
      stateOrder: order,
      releaseOrder: order,
    });

    await sleep(600);
    expect(await rowCount()).toBe(rowsBefore);
    expect(await scrollTop()).toBe(topBefore);
    expect(detailRequests).toEqual([]);
    await expect(
      page.locator('.message-list').getByText('早期定位词 窗口外首条', { exact: false }).first(),
    ).toBeVisible();
    expect(await page.locator('.scroll-bottom').count()).toBe(1);

    // Real transcript content change: append and broadcast the session id.
    // Tail pushes are dropped so the session stays on the legacy delta path.
    mock.setDropTail(true);
    appendUser(fixture, '窗口外更新提问');
    appendAssistant(fixture, '窗口外更新回复');
    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/sessions/${fixture.id}?limit=10`, { headers });
          if (!response.ok()) return false;
          return (await response.text()).includes('窗口外更新回复');
        },
        { timeout: 25_000 },
      )
      .toBe(true);
    mock.send({ type: 'sessions_changed', revision: 9_000_001, ids: [fixture.id] });

    // The update merges while the reader stays off the bottom; old pages stay.
    await expect.poll(async () => detailRequests.some((url) => url.includes('after=')), { timeout: 10_000 }).toBe(true);
    await sleep(500);
    expect(await scrollTop()).toBe(topBefore);
    await expect(
      page.locator('.message-list').getByText('早期定位词 窗口外首条', { exact: false }).first(),
    ).toBeVisible();

    // Jump to the bottom: the new reply is there, and the old page is still in
    // the window when the reader scrolls back up without another before load.
    await page.locator('.scroll-bottom').click();
    await expect(page.locator('.markdown', { hasText: '窗口外更新回复' })).toBeVisible({ timeout: 10_000 });
    expect(detailRequests.filter((url) => url.includes('before=')).length).toBe(0);
    await scrollToTop(page);
    await expect(
      page.locator('.message-list').getByText('早期定位词 窗口外首条', { exact: false }).first(),
    ).toBeVisible({ timeout: 10_000 });
    expect(detailRequests.filter((url) => url.includes('before=')).length).toBe(0);
  } finally {
    await page.close().catch(() => {});
    fs.rmSync(fixture.file, { force: true });
    await expect
      .poll(
        async () => {
          const response = await request.get('/api/sessions?compact=1', { headers });
          if (!response.ok()) return -1;
          const listed = (await response.json()) as Array<{ id: string }>;
          return listed.some((session) => session.id === fixture.id) ? 1 : 0;
        },
        { timeout: 20_000 },
      )
      .toBe(0);
  }
});

test('a tail-unavailable revisit confirms cached content for unread and older pages', async ({ page, request }) => {
  const fixture = makeLongFixture();
  try {
    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/sessions/${fixture.id}`, { headers });
          return response.status();
        },
        { timeout: 25_000 },
      )
      .toBe(200);
    await expect
      .poll(
        async () => {
          const response = await request.get('/api/sessions?compact=1', { headers });
          if (!response.ok()) return false;
          const listed = (await response.json()) as Array<{ id: string }>;
          return listed.some((session) => session.id === fixture.id);
        },
        { timeout: 25_000 },
      )
      .toBe(true);

    const mock = await installSocket(page);
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.markdown', { hasText: '第 230 轮回答' })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => hasCachedTail(page, fixture.id), { timeout: 10_000 }).toBe(true);

    // Leave the conversation before marking it unread so it cannot auto-read.
    await page.goto(`/${TOKEN_QUERY}`);
    const marked = await request.post(`/api/sessions/${fixture.id}/unread`, {
      headers,
      data: { unread: true },
    });
    expect(marked.ok()).toBe(true);
    const readUnread = async (): Promise<string | null> => {
      const response = await request.get('/api/sessions?compact=1', { headers });
      const listed = (await response.json()) as Array<{ id: string; unreadAt?: string }>;
      return listed.find((session) => session.id === fixture.id)?.unreadAt ?? null;
    };
    await expect.poll(readUnread, { timeout: 10_000 }).not.toBeNull();

    // Revisit cold while the server says this session's tail lane is unavailable.
    mock.setTailUnavailable(fixture.id);
    const detailRequests: string[] = [];
    page.on('request', (outgoing) => {
      const url = new URL(outgoing.url());
      if (outgoing.method() === 'GET' && url.pathname === `/api/sessions/${fixture.id}`) {
        detailRequests.push(`${url.pathname}${url.search}`);
      }
    });
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.markdown', { hasText: '第 230 轮回答' })).toBeVisible({ timeout: 20_000 });

    // The HTTP refresh confirms the cached window, clearing the unread mark.
    await expect.poll(readUnread, { timeout: 15_000 }).toBeNull();

    // And the same confirmed window can page older history again.
    await scrollToTop(page);
    await expect.poll(() => detailRequests.some((url) => url.includes('before=')), { timeout: 15_000 }).toBe(true);
    await expect(page.locator('.message-list')).toHaveAttribute('data-has-more-before', 'false', {
      timeout: 15_000,
    });
    await page.waitForTimeout(800);
    const firstPrompt = page.locator('.message-list').getByText('早期定位词 窗口外首条', { exact: false }).first();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await scrollToTop(page);
      if (await firstPrompt.isVisible().catch(() => false)) break;
      await page.waitForTimeout(600);
    }
    await expect(firstPrompt).toBeVisible({ timeout: 10_000 });
  } finally {
    await page.close().catch(() => {});
    fs.rmSync(fixture.file, { force: true });
    await expect
      .poll(
        async () => {
          const response = await request.get('/api/sessions?compact=1', { headers });
          if (!response.ok()) return -1;
          const listed = (await response.json()) as Array<{ id: string }>;
          return listed.some((session) => session.id === fixture.id) ? 1 : 0;
        },
        { timeout: 20_000 },
      )
      .toBe(0);
  }
});
