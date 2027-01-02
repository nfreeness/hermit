import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { AgentBackend, AttachmentUpload, Item, ServerMsg, SessionSummary } from '@hermit/protocol';
import { SESSION_IDS } from './corpus';
import { readToken } from './token';

/**
 * Web-only in-flight delivery state, driven by synthetic websocket frames.
 * `run` frames are swallowed instead of reaching the sandbox server, so no
 * model turn is spent and no formal runtime state is written.
 */

const token = readToken();
const AUTH_HEADERS = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const SESSION_ID = SESSION_IDS.short;
const OTHER_SESSION_ID = SESSION_IDS.duplicate;
const DRAFT_PREFIX = 'hermit.draft.v1.';

function parseMessage(message: string | Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(typeof message === 'string' ? message : message.toString('utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface SocketMock {
  send(frame: ServerMsg | Record<string, unknown>): void;
  close(): Promise<void>;
  /** Refuse new sockets until set back to false, keeping the page offline. */
  setOffline(offline: boolean): void;
  /** Page sockets opened so far (reconnects increment it). */
  connections: number;
  sent: Record<string, unknown>[];
}

interface CapturedClientLogEvent {
  msg?: string;
  level?: string;
  data?: Record<string, unknown>;
}

type ClientLogWatcher = ((msg: string) => Promise<CapturedClientLogEvent>) & {
  all(msg: string): CapturedClientLogEvent[];
};

function watchClientLog(page: Page): ClientLogWatcher {
  const bodies: Array<{ events?: CapturedClientLogEvent[] }> = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' || !request.url().endsWith('/api/diagnostics/client-log')) return;
    bodies.push(request.postDataJSON() as { events?: CapturedClientLogEvent[] });
  });
  const all = (msg: string) => bodies.flatMap((body) => body.events ?? []).filter((event) => event.msg === msg);
  const wait = async (msg: string) => {
    await expect.poll(() => all(msg).length, { timeout: 8_000 }).toBeGreaterThan(0);
    const found = all(msg)[0];
    if (!found) throw new Error(`missing client log event ${msg}`);
    return found;
  };
  return Object.assign(wait, { all });
}

async function installSocket(
  page: Page,
  options: {
    helloRuns?: () => Record<string, unknown>[] | Record<string, unknown>[];
    omitCapabilities?: string[];
  } = {},
): Promise<SocketMock> {
  let sendRaw: ((payload: string) => void) | null = null;
  let closeRaw: (() => Promise<void>) | null = null;
  let offline = false;
  const sent: Record<string, unknown>[] = [];
  const mock: SocketMock = {
    connections: 0,
    sent,
    send(frame) {
      if (!sendRaw) throw new Error('websocket mock is not connected');
      sendRaw(JSON.stringify(frame));
    },
    close() {
      if (!closeRaw) throw new Error('websocket mock is not connected');
      return closeRaw();
    },
    setOffline(value) {
      offline = value;
    },
  };
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    if (offline) {
      void ws.close();
      return;
    }
    mock.connections += 1;
    sendRaw = (payload) => ws.send(payload);
    closeRaw = () => ws.close();
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed) {
        sent.push(parsed);
        // No runtime exists for the synthetic turn: never let its `run`
        // request reach the sandbox server.
        if (parsed.type === 'run') return;
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed?.type === 'hello') {
        let changed = false;
        const extra = typeof options.helloRuns === 'function' ? options.helloRuns() : (options.helloRuns ?? []);
        if (extra.length > 0) {
          parsed.runs = [...(Array.isArray(parsed.runs) ? (parsed.runs as unknown[]) : []), ...extra];
          changed = true;
        }
        if (options.omitCapabilities && Array.isArray(parsed.capabilities)) {
          const omitted = new Set(options.omitCapabilities);
          parsed.capabilities = (parsed.capabilities as unknown[]).filter(
            (capability) => typeof capability !== 'string' || !omitted.has(capability),
          );
          changed = true;
        }
        if (changed) {
          ws.send(JSON.stringify(parsed));
          return;
        }
      }
      ws.send(message);
    });
  });
  return mock;
}

interface CapturedRun {
  runId: string;
  uuid: string;
  sessionId: string | null;
  cwd?: string;
  text?: string;
  backend?: AgentBackend;
}

async function waitForRun(mock: SocketMock, index = 0): Promise<CapturedRun> {
  await expect
    .poll(() => mock.sent.filter((frame) => frame.type === 'run').length, { timeout: 8_000 })
    .toBeGreaterThan(index);
  return mock.sent.filter((frame) => frame.type === 'run')[index] as unknown as CapturedRun;
}

async function openSession(page: Page, sessionId: string): Promise<void> {
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.composer-input')).toBeVisible();
}

async function sendFromComposer(page: Page, text: string): Promise<void> {
  const input = page.locator('.composer-input');
  await input.click();
  await input.fill(text);
  const send = page.locator('.composer-right .send-btn:not(.stop)');
  await expect(send).toBeEnabled();
  await send.click();
}

async function openNewChat(page: Page): Promise<void> {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await page.locator('.new-chat-controls .project-pill').click();
  await expect(page.locator('.project-popover-item').first()).toBeVisible();
  await page.locator('.project-popover-item:not([disabled])').first().click();
  await expect(page.locator('.project-popover')).toHaveCount(0);
  await expect(page.locator('.composer-input')).toBeVisible();
}

async function uploadImage(page: Page): Promise<void> {
  await page
    .locator('.composer input[type="file"]')
    .setInputFiles([{ name: 'draft.png', mimeType: 'image/png', buffer: PNG }]);
  await expect(page.locator('.attachment-strip .image-chip:not(.uploading)')).toHaveCount(1);
}

async function reconnect(page: Page, mock: SocketMock): Promise<void> {
  const before = mock.connections;
  await mock.close();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => mock.connections, { timeout: 8_000 }).toBeGreaterThan(before);
  await expect(page.locator('.connection-status')).toHaveCount(0);
}

/** Report the browser itself as offline (what a phone does when the network drops). */
async function markBrowserOffline(page: Page): Promise<void> {
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    window.dispatchEvent(new Event('offline'));
  });
}

function draftSnapshot(run: CapturedRun, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: run.runId,
    sessionId: null,
    cwd: run.cwd ?? '',
    startedAt: new Date().toISOString(),
    status: 'idle',
    events: [],
    seq: 1,
    ...extra,
  };
}

async function apiSessions(request: APIRequestContext): Promise<SessionSummary[]> {
  const response = await request.get('/api/sessions', { headers: AUTH_HEADERS });
  return (await response.json()) as SessionSummary[];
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

async function clickSidebarSession(page: Page, sessionId: string): Promise<void> {
  await showAllSessions(page);
  await page.locator(`.session-row[data-session-id="${sessionId}"]`).click();
  await expect(page.locator(`.session-row.active[data-session-id="${sessionId}"]`)).toHaveCount(1);
}

function runCount(mock: SocketMock): number {
  return mock.sent.filter((frame) => frame.type === 'run').length;
}

interface ListPlan {
  sessions?: SessionSummary[];
  building?: boolean;
  /** Non-200 status for a list request failure. */
  status?: number;
  hold?: Promise<void>;
}

interface DetailPlan {
  status?: number;
  summary?: SessionSummary;
  items?: Item[];
  hold?: Promise<void>;
}

interface SessionRoutes {
  list?: (call: number) => ListPlan | null;
  detail?: (id: string, call: number) => DetailPlan | null;
  listCalls: number;
  detailCalls: string[];
}

async function installSessionRoutes(page: Page): Promise<SessionRoutes> {
  const state: SessionRoutes = { listCalls: 0, detailCalls: [] };
  await page.route('**/api/sessions**', async (route) => {
    const request = route.request();
    if (request.method() !== 'GET') {
      await route.continue();
      return;
    }
    const url = new URL(request.url());
    if (url.pathname === '/api/sessions' && url.searchParams.get('compact') === '1') {
      state.listCalls += 1;
      const call = state.listCalls;
      const plan = state.list?.(call) ?? null;
      if (!plan) {
        await route.continue();
        return;
      }
      if (plan.hold) await plan.hold;
      if (plan.status && plan.status !== 200) {
        await route
          .fulfill({ status: plan.status, json: { code: 'test_failure', error: 'list failed' } })
          .catch(() => {});
        return;
      }
      const response = await route.fetch().catch(() => null);
      if (!response) return;
      const real = (await response.json().catch(() => [])) as SessionSummary[];
      const headers = { ...response.headers() };
      delete headers['content-length'];
      delete headers['content-encoding'];
      delete headers['etag'];
      headers['x-hermit-index'] =
        plan.building === undefined
          ? (headers['x-hermit-index'] ?? 'epoch=1;building=0;phase=idle;ready=1')
          : `epoch=1;building=${plan.building ? 1 : 0};phase=${plan.building ? 'text' : 'idle'};ready=${
              plan.building ? 0 : 1
            }`;
      await route.fulfill({ response, json: plan.sessions ?? real, headers }).catch(() => {});
      return;
    }
    const detailMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (detailMatch && url.search === '') {
      const id = decodeURIComponent(detailMatch[1]!);
      state.detailCalls.push(id);
      const call = state.detailCalls.filter((entry) => entry === id).length;
      const plan = state.detail?.(id, call) ?? null;
      if (!plan) {
        await route.continue();
        return;
      }
      if (plan.hold) await plan.hold;
      if (plan.status && plan.status !== 200) {
        await route
          .fulfill({ status: plan.status, json: { code: 'test_failure', error: 'detail failed' } })
          .catch(() => {});
        return;
      }
      await route.fulfill({ json: { summary: plan.summary, items: plan.items ?? [] } }).catch(() => {});
      return;
    }
    await route.continue();
  });
  return state;
}

function fakeSummary(
  base: SessionSummary,
  run: CapturedRun,
  overrides: Partial<SessionSummary> & { id: string },
): SessionSummary {
  const now = new Date().toISOString();
  return {
    ...base,
    title: '合成会话',
    projectPath: run.cwd ?? base.projectPath,
    backend: run.backend ?? 'claude-code',
    createdAt: now,
    updatedAt: now,
    messageCount: 1,
    running: false,
    held: false,
    originRunId: undefined,
    ...overrides,
  };
}

function userRow(id: string, text: string): Item {
  return { kind: 'user', id, turnId: id, text, timestamp: new Date().toISOString() };
}

/**
 * The sandbox's short session is shared across specs, and another spec may
 * leave it in plan mode, where the composer shows the plan chip instead of the
 * permission chip. Enter the non-plan state through the UI so the test does
 * not rely on spec order.
 */
async function ensurePermissionMode(page: Page): Promise<void> {
  const planChip = page.locator('.plan-chip');
  await expect(page.locator('.plan-chip, .permission-chip')).toBeVisible();
  if ((await planChip.count()) > 0) await planChip.click();
  await expect(page.locator('.permission-chip .permission-label')).toBeVisible();
}

/** Every waiting label currently rendered on the live turn, in DOM order. */
async function liveWaitLabels(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const labels: string[] = [];
    for (const group of document.querySelectorAll('.focus-group.live')) {
      for (const el of group.querySelectorAll('.turn-running-label')) {
        if (el.closest('.turn-head-layer')?.getAttribute('aria-hidden') === 'true') continue;
        const text = (el.textContent ?? '').trim();
        if (text) labels.push(text);
      }
      for (const head of group.querySelectorAll('.turn-segment-head')) {
        const line = [...head.querySelectorAll('.swap-line')].find(
          (item) => item.getAttribute('aria-hidden') !== 'true',
        );
        const text = (line?.querySelector('.swap-label')?.textContent ?? '').trim();
        if (text) labels.push(text);
      }
    }
    return labels;
  });
}

test('an in-flight send shows 发送中 with the clock and hands off to 工作中 on confirmation', async ({ page }) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  const text = '发送中全页检查';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  expect(run.text).toBe(text);

  const live = page.locator('.focus-group.live');
  await expect(live).toBeVisible();
  await expect.poll(() => liveWaitLabels(page)).toEqual(['发送中']);
  await expect(live).not.toContainText('工作中');
  await expect(live).not.toContainText('等待模型响应');
  await expect(live.locator('.message-worked')).toBeVisible();

  mock.send({
    type: 'user_item',
    runId: run.runId,
    item: {
      kind: 'user',
      id: run.uuid,
      turnId: run.uuid,
      text,
      timestamp: new Date().toISOString(),
    },
    currentTurnId: run.uuid,
  });
  mock.send({
    type: 'run_status',
    runId: run.runId,
    sessionId: SESSION_ID,
    state: 'running',
    stage: 'starting',
  });
  await expect.poll(() => liveWaitLabels(page)).toEqual(['工作中']);
  await expect(live).not.toContainText('发送中');
  await expect(live).not.toContainText('正在启动运行时');

  mock.send({
    type: 'run_status',
    runId: run.runId,
    sessionId: SESSION_ID,
    state: 'running',
    stage: 'preparing',
  });
  await expect.poll(() => liveWaitLabels(page)).toEqual(['工作中']);
  await expect(live).not.toContainText('正在准备消息');

  mock.send({
    type: 'run_status',
    runId: run.runId,
    sessionId: SESSION_ID,
    state: 'running',
    stage: 'running',
  });
  await expect.poll(() => liveWaitLabels(page)).toEqual(['工作中']);
  await expect(live).not.toContainText('已交给运行时，等待输出');

  mock.send({ type: 'turn_end', runId: run.runId, sessionId: SESSION_ID });
  await expect.poll(() => liveWaitLabels(page)).toEqual([]);
});

test('normal send is confirmed by a matching user_item and run_status, so a later disconnect restores nothing', async ({
  page,
}) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  const text = '正常确认路径';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  expect(run.text).toBe(text);
  expect(run.sessionId).toBe(SESSION_ID);
  await expect(page.locator('.composer-input')).toHaveText('');

  mock.send({
    type: 'user_item',
    runId: run.runId,
    item: {
      kind: 'user',
      id: run.uuid,
      turnId: run.uuid,
      text,
      timestamp: new Date().toISOString(),
    },
    currentTurnId: run.uuid,
  });
  mock.send({ type: 'run_status', runId: run.runId, sessionId: SESSION_ID, state: 'running' });
  mock.send({ type: 'local_output', runId: run.runId, sessionId: SESSION_ID, output: '确认标记' });
  await expect(page.locator('.message-list')).toContainText('确认标记');

  await mock.close();
  await page.waitForTimeout(800);
  await expect(page.locator('.hm-toast')).toHaveCount(0);
  await expect(page.locator('.composer-input')).toHaveText('');
  expect(runCount(mock)).toBe(1);
});

test('a rejected send restores its text through the existing path and clears the in-flight record', async ({
  page,
}) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  const text = '服务端拒绝路径';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  await expect(page.locator('.composer-input')).toHaveText('');

  mock.send({
    type: 'error',
    runId: run.runId,
    sessionId: SESSION_ID,
    rejected: true,
    message: '服务端拒绝',
  });
  await expect(page.locator('.hm-toast')).toContainText('服务端拒绝');
  await expect(page.locator('.hm-toast')).toHaveClass(/is-error/);
  await expect(page.locator('.hm-toast .hm-notice-close')).toBeVisible();
  await expect(page.locator('.composer-input')).toContainText(text);

  await mock.close();
  await page.waitForTimeout(800);
  await expect(page.locator('.hm-toast')).not.toContainText('连接断开');
  await expect(page.locator('.composer-input')).toContainText(text);
  expect(runCount(mock)).toBe(1);
});

test('a disconnect with an empty composer restores the unconfirmed text and does not resend it', async ({ page }) => {
  const mock = await installSocket(page);
  const waitForLog = watchClientLog(page);
  await openSession(page, SESSION_ID);
  const text = '断线恢复空输入';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  expect(run.text).toBe(text);
  await expect(page.locator('.composer-input')).toHaveText('');

  await mock.close();
  await expect(page.locator('.hm-toast')).toContainText('连接正在恢复，上一条消息尚未确认，已放回输入框');
  await expect(page.locator('.composer-input')).toContainText(text);
  const logged = await waitForLog('delivery_disconnected');
  expect(logged).toMatchObject({
    level: 'info',
    data: { runIds: run.runId, draft: 0, restoredToComposer: 1 },
  });
  expect(JSON.stringify(logged)).not.toContain(text);
  await page.waitForTimeout(1200);
  expect(runCount(mock)).toBe(1);
});

test('edit resend confirm clears the in-flight record, while an unconfirmed edit is restored on disconnect', async ({
  page,
}) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  mock.send({
    type: 'user_item',
    runId: 'edit-seed-run',
    item: {
      kind: 'user',
      id: 'edit-seed-item',
      turnId: 'edit-seed-turn',
      parentId: 'edit-seed-parent',
      text: '原始消息',
      timestamp: new Date().toISOString(),
    },
    currentTurnId: 'edit-seed-turn',
  });
  mock.send({ type: 'run_status', runId: 'edit-seed-run', sessionId: SESSION_ID, state: 'idle' });
  await expect(page.locator('.message-user').filter({ hasText: '原始消息' })).toBeVisible();

  async function startEditResend(text: string) {
    const editable = page
      .locator('.message-user')
      .filter({ has: page.locator('.message-action[aria-label="编辑"]:not([disabled])') })
      .last();
    await editable.scrollIntoViewIfNeeded();
    await editable.hover();
    await editable.locator('.message-action[aria-label="编辑"]').click();
    const editor = page.locator('.user-edit textarea');
    await expect(editor).toBeVisible();
    await editor.fill(text);
    await page.locator('.user-edit-btn.cta').click();
  }

  await startEditResend('编辑后确认');
  const first = await waitForRun(mock);
  expect(first.text).toBe('编辑后确认');
  expect(typeof (first as unknown as { editFrom?: string }).editFrom).toBe('string');
  mock.send({
    type: 'user_item',
    runId: first.runId,
    item: {
      kind: 'user',
      id: first.uuid,
      turnId: first.uuid,
      parentId: 'edit-seed-parent',
      text: '编辑后确认',
      timestamp: new Date().toISOString(),
    },
    currentTurnId: first.uuid,
  });
  mock.send({ type: 'run_status', runId: first.runId, sessionId: SESSION_ID, state: 'running' });
  mock.send({ type: 'local_output', runId: first.runId, sessionId: SESSION_ID, output: '编辑确认标记' });
  await expect(page.locator('.message-list')).toContainText('编辑确认标记');
  mock.send({
    type: 'user_item',
    runId: first.runId,
    item: {
      kind: 'user',
      id: 'second-editable-item',
      turnId: first.uuid,
      parentId: 'edit-seed-parent',
      text: '可再次编辑',
      timestamp: new Date().toISOString(),
    },
    currentTurnId: first.uuid,
  });
  await expect(page.locator('.message-user').filter({ hasText: '可再次编辑' })).toBeVisible();

  await startEditResend('编辑后断线');
  const second = await waitForRun(mock, 1);
  expect(second.text).toBe('编辑后断线');
  await mock.close();
  await expect(page.locator('.hm-toast')).toContainText('连接正在恢复，上一条消息尚未确认，已放回输入框');
  await expect(page.locator('.composer-input')).toContainText('编辑后断线');
  await expect(page.locator('.composer-input')).not.toContainText('编辑后确认');
  expect(runCount(mock)).toBe(2);
});

test('a command turn is not recorded as in flight and a disconnect does not restore or toast it', async ({ page }) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  await sendFromComposer(page, '/compact');
  const run = await waitForRun(mock);
  expect(run.text).toBe('/compact');
  await expect(page.locator('.composer-input')).toHaveText('');
  await mock.close();
  await page.waitForTimeout(800);
  await expect(page.locator('.hm-toast')).toHaveCount(0);
  await expect(page.locator('.composer-input')).toHaveText('');
  expect(runCount(mock)).toBe(1);
});

test('a disconnect with a non-empty composer appends the unconfirmed text on a new line', async ({ page }) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  const pending = '未确认原文';
  const typed = '新的草稿';
  await sendFromComposer(page, pending);
  await waitForRun(mock);
  await expect(page.locator('.composer-input')).toHaveText('');

  const input = page.locator('.composer-input');
  await input.click();
  await input.fill(typed);
  await mock.close();
  await expect(page.locator('.hm-toast')).toContainText('连接正在恢复，上一条消息尚未确认，已放回输入框');
  await expect(input).toContainText(typed);
  await expect(input).toContainText(pending);
  const lines = await input.evaluate((element) => (element as HTMLElement).innerText.trim().split('\n'));
  expect(lines.map((line) => line.trim()).filter(Boolean)).toEqual([typed, pending]);
  expect(runCount(mock)).toBe(1);
});

test('a disconnect while viewing another conversation writes the unconfirmed text to the target draft and leaves the current composer alone', async ({
  page,
}) => {
  const mock = await installSocket(page);
  const waitForLog = watchClientLog(page);
  await openSession(page, SESSION_ID);
  const pending = '目标会话未确认';
  await sendFromComposer(page, pending);
  const run = await waitForRun(mock);
  await expect(page.locator('.composer-input')).toHaveText('');

  // Seed a draft for the conversation we switch to: loading it must stay the
  // clean composer state, so an erroneous dirty flag would rewrite it later.
  const otherDraft = '另一个会话的原草稿';
  await page.evaluate(
    ([key, text]) => {
      localStorage.setItem(key, JSON.stringify({ text, images: [], imageKeys: [] }));
    },
    [`${DRAFT_PREFIX}${OTHER_SESSION_ID}`, otherDraft],
  );
  await clickSidebarSession(page, OTHER_SESSION_ID);
  await expect(page.locator('.composer-input')).toContainText(otherDraft);
  await page.evaluate((key) => localStorage.removeItem(key), `${DRAFT_PREFIX}${OTHER_SESSION_ID}`);

  await mock.close();
  await expect(page.locator('.hm-toast')).toContainText('连接正在恢复，上一条消息尚未确认，已放回输入框');
  await expect(page.locator('.composer-input')).toContainText(otherDraft);
  await expect(page.locator('.composer-input')).not.toContainText(pending);
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), `${DRAFT_PREFIX}${SESSION_ID}`))
    .toContain(pending);
  expect(runCount(mock)).toBe(1);
  const logged = await waitForLog('delivery_disconnected');
  expect(logged).toMatchObject({
    level: 'info',
    data: { runIds: run.runId, draft: 1, restoredToComposer: 0 },
  });
  expect(JSON.stringify(logged)).not.toContain(pending);

  await clickSidebarSession(page, SESSION_ID);
  await expect(page.locator('.composer-input')).toContainText(pending);
  // Leaving the clean other conversation must not have written its loaded
  // draft back over the key another window removed.
  expect(await page.evaluate((key) => localStorage.getItem(key), `${DRAFT_PREFIX}${OTHER_SESSION_ID}`)).toBeNull();
  await page.screenshot({ path: path.join(artifacts, 'message-delivery-state-restored.png') });
});

test('offline keeps the composer editable, shows the reconnect row, and gates sends with feedback', async ({
  page,
}) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  await expect(page.locator('.connection-status')).toHaveCount(0);

  mock.setOffline(true);
  await markBrowserOffline(page);
  await mock.close();
  const status = page.locator('.connection-status');
  await expect(status).toBeVisible();
  await expect(page.locator('.transcript-notices .connection-status')).toBeVisible();
  await expect(status).toContainText('连接已断开，正在重连…');
  await expect(status).toHaveAttribute('role', 'status');
  await expect(status).toHaveAttribute('aria-live', 'polite');
  await expect(status.getByRole('button', { name: '重试' })).toBeVisible();

  const input = page.locator('.composer-input');
  const text = '离线保留的草稿';
  await input.click();
  await input.fill(text);
  const send = page.locator('.composer-right .send-btn:not(.stop)');
  await expect(send).toBeEnabled();
  const before = runCount(mock);
  await send.click();
  const toast = page.locator('.hm-toast.is-floating');
  await expect(toast).toContainText('连接已断开，正在重连，输入已保留');
  await expect(toast.locator('.hm-notice-close')).toHaveCount(0);
  await expect
    .poll(async () => {
      const [statusBox, toastBox] = await Promise.all([status.boundingBox(), toast.boundingBox()]);
      if (!statusBox || !toastBox) return false;
      const centerDelta = Math.abs(statusBox.x + statusBox.width / 2 - (toastBox.x + toastBox.width / 2));
      return toastBox.y >= statusBox.y + statusBox.height && centerDelta <= 2;
    })
    .toBe(true);
  await expect(input).toHaveText(text);
  expect(runCount(mock)).toBe(before);
  // The one connection row keeps its manual retry even while the browser
  // reports offline; a send failure must not add a second row or action.
  await expect(status).toHaveCount(1);
  await expect(status.locator('button')).toHaveCount(1);
  await expect(status.getByRole('button', { name: '重试' })).toBeVisible();
});

test('a send during the brief recovery window keeps the input without claiming a disconnect', async ({ page }) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  await page.waitForLoadState('networkidle');
  const text = '恢复窗口内发送';
  // Hold off a successful auto-reconnect so the send below always lands in
  // the silent recovery window instead of racing the replacement socket.
  mock.setOffline(true);
  await mock.close();
  // The browser is still online, so the transient recovery row stays quiet.
  await expect(page.locator('.connection-status')).toHaveCount(0);

  const input = page.locator('.composer-input');
  await input.click();
  await input.fill(text);
  const send = page.locator('.composer-right .send-btn:not(.stop)');
  await expect(send).toBeEnabled();
  const before = runCount(mock);
  await send.click();
  await expect(page.locator('.hm-toast')).toContainText('连接正在恢复，刚才的内容未发送，稍后重试');
  await expect(input).toHaveText(text);
  expect(runCount(mock)).toBe(before);
  await expect(page.locator('.connection-status')).toHaveCount(0);

  mock.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => mock.connections, { timeout: 8_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.locator('.connection-status')).toHaveCount(0);
  await expect(input).toHaveText(text);
});

test('offline permission and plan controls give feedback without changing local state', async ({ page }) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  await ensurePermissionMode(page);
  // Leaving plan mode talks to the live server above; only frames sent after
  // going offline belong to this assertion.
  mock.sent.length = 0;
  mock.setOffline(true);
  await markBrowserOffline(page);
  await mock.close();
  await expect(page.locator('.connection-status')).toBeVisible();

  const permissionLabel = page.locator('.permission-chip .permission-label');
  const before = (await permissionLabel.textContent())?.trim();
  await page.locator('.permission-chip').click();
  await page.locator('.permission-popover .popover-row:not(.selected)').first().click();
  await expect(page.locator('.hm-toast')).toContainText('连接已断开，正在重连');
  await expect(permissionLabel).toHaveText(before ?? '');
  expect(mock.sent.some((frame) => frame.type === 'set_session_mode' || frame.type === 'set_permission_mode')).toBe(
    false,
  );

  await page.locator('.composer-plus').click();
  await page.locator('.plus-menu [role="menuitemcheckbox"]').click();
  await expect(page.locator('.plan-chip')).toHaveCount(0);
  expect(mock.sent.some((frame) => frame.type === 'set_session_mode' || frame.type === 'exit_plan')).toBe(false);
});

test('a fast reconnect restores unconfirmed text before the new hello clears in-flight records', async ({ page }) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  const text = '重连前未确认';
  await sendFromComposer(page, text);
  await waitForRun(mock);
  await expect(page.locator('.composer-input')).toHaveText('');

  mock.setOffline(false);
  await mock.close();
  // A quick reconnect stays silent: no connection row during the grace window.
  await expect(page.locator('.connection-status')).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => mock.connections, { timeout: 8_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.locator('.connection-status')).toHaveCount(0);
  await expect(page.locator('.composer-input')).toContainText(text);
  await page.waitForTimeout(300);
  expect(runCount(mock)).toBe(1);
});

test('a new conversation send enters the optimistic detail at once and promotes once on session_started', async ({
  page,
}) => {
  const mock = await installSocket(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '乐观新会话立即进入详情';
  await uploadImage(page);
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  expect(run.sessionId).toBeNull();
  expect(run.text).toBe(text);

  await expect(page.locator('.new-chat-view')).toHaveCount(0);
  await expect(page.locator('.messages')).toBeVisible();
  const user = page.locator('.message-list .message-user').filter({ hasText: text });
  await expect(user).toHaveCount(1);
  await expect(user.locator('.user-images img')).toHaveCount(1);
  await expect(page.locator('.composer-right .send-btn.stop')).toBeVisible();
  await expect(page.locator('.composer-input')).toHaveText('');
  expect(new URL(page.url()).pathname).toBe('/');

  mock.send({ type: 'session_started', runId: run.runId, sessionId: SESSION_ID });
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${SESSION_ID}`);
  await showAllSessions(page);
  await expect(page.locator(`.session-row.active[data-session-id="${SESSION_ID}"]`)).toBeVisible();
  expect(runCount(mock)).toBe(1);

  // Repeated authoritative evidence and the following turn end must not
  // promote twice, roll the draft back, or abort a run that now has a session.
  mock.send({ type: 'session_started', runId: run.runId, sessionId: SESSION_ID });
  mock.send({
    type: 'run_snapshot',
    runs: [
      {
        runId: run.runId,
        sessionId: SESSION_ID,
        cwd: run.cwd ?? '',
        startedAt: new Date().toISOString(),
        status: 'running',
        events: [],
        seq: 1,
      },
    ],
  });
  mock.send({ type: 'turn_end', runId: run.runId, sessionId: SESSION_ID });
  await expect(page.locator('.composer-input')).toHaveText('');
  await expect(page.locator('.hm-toast')).toHaveCount(0);
  await clickSidebarSession(page, OTHER_SESSION_ID);
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${OTHER_SESSION_ID}`);
  await expect(page.locator('.composer-input')).not.toContainText(text);

  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'session_started' } });
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('promoting a draft with an image keeps the optimistic message list and image mounted', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);

  const uploadResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/attachments' && response.request().method() === 'POST',
  );
  await uploadImage(page);
  const { image } = (await (await uploadResponse).json()) as AttachmentUpload;
  const text = '新会话图片不闪动';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  await expect(page.locator('.message-list .message-user')).toContainText(text);
  await expect(page.locator('.message-list .user-images img')).toHaveCount(1);

  const baseSessions = await apiSessions(request);
  const base = baseSessions[0];
  test.skip(!base, 'the corpus needs a session to clone');
  const detailId = 'draft-image-mounted-e2e';
  const summary = fakeSummary(base!, run, { id: detailId });
  routes.list = () => ({ sessions: [...baseSessions, summary], building: false });
  let releaseDetail!: () => void;
  const detailHold = new Promise<void>((resolve) => {
    releaseDetail = resolve;
  });
  let detailRequested = false;
  await page.route(
    (url) => url.pathname === `/api/sessions/${detailId}`,
    async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue();
        return;
      }
      detailRequested = true;
      await detailHold;
      await route.fulfill({
        json: {
          summary,
          items: [
            {
              kind: 'user',
              id: run.uuid,
              turnId: run.uuid,
              text,
              timestamp: new Date().toISOString(),
              images: [image],
            },
            {
              kind: 'assistant',
              id: 'promotion-detail-assistant',
              turnId: run.uuid,
              timestamp: new Date().toISOString(),
              blocks: [{ kind: 'text', text: '详情已落地' }],
            },
          ],
        },
      });
    },
  );

  await page.evaluate(() => {
    const list = document.querySelector('.message-list');
    const img = document.querySelector('.message-list .user-images img');
    if (!list || !img) throw new Error('optimistic message is not mounted');
    const removed: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (node instanceof Element && (node === img || node.contains(img))) {
            removed.push(node.className || node.nodeName);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    (window as unknown as Record<string, unknown>).__promotionProbe = { list, img, removed, observer };
  });

  mock.send({ type: 'session_started', runId: run.runId, sessionId: detailId });
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${detailId}`);
  await expect.poll(() => detailRequested).toBe(true);
  await waitForLog('draft_promoted');

  const probeState = () =>
    page.evaluate(() => {
      const probe = (
        window as unknown as {
          __promotionProbe: { list: Element; img: Element; removed: string[]; observer: MutationObserver };
        }
      ).__promotionProbe;
      return {
        removed: [...probe.removed],
        sameList: document.querySelector('.message-list') === probe.list,
        sameImg: document.querySelector('.message-list .user-images img') === probe.img,
        imgConnected: probe.img.isConnected,
        users: document.querySelectorAll('.message-list .message-user').length,
        images: document.querySelectorAll('.message-list .user-images img').length,
      };
    });

  expect(await probeState()).toEqual({
    removed: [],
    sameList: true,
    sameImg: true,
    imgConnected: true,
    users: 1,
    images: 1,
  });

  releaseDetail();
  await expect(page.locator('.message-list')).toContainText('详情已落地');
  expect(await probeState()).toEqual({
    removed: [],
    sameList: true,
    sameImg: true,
    imgConnected: true,
    users: 1,
    images: 1,
  });
  await page.evaluate(() => {
    (window as unknown as { __promotionProbe: { observer: MutationObserver } }).__promotionProbe.observer.disconnect();
  });
  expect(runCount(mock)).toBe(1);
});

test('a reconnect hello with an idle snapshot and no session rolls back the owned draft', async ({ page }) => {
  let helloRuns: Record<string, unknown>[] = [];
  const mock = await installSocket(page, { helloRuns: () => helloRuns });
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '无会话空闲快照回滚';
  await uploadImage(page);
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  expect(run.sessionId).toBeNull();
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  helloRuns = [draftSnapshot(run, { error: '运行超时' })];
  await reconnect(page, mock);

  await expect(page.locator('.new-chat-view')).toBeVisible();
  await expect(page.locator('.hm-toast')).toContainText('运行超时');
  await expect(page.locator('.composer-input')).toContainText(text);
  await expect(page.locator('.attachment-strip .image-chip:not(.uploading)')).toHaveCount(1);
  expect(new URL(page.url()).pathname).toBe('/');
  const rolledBack = await waitForLog('draft_rollback');
  expect(rolledBack).toMatchObject({ level: 'info', data: { reason: 'turn_end_error' } });
  expect(JSON.stringify(rolledBack)).not.toContain(text);
  expect(runCount(mock)).toBe(1);
});

test('a reconnect hello that lost the draft run promotes the session whose originRunId matches', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '重连丢 run 但会话已记录来源';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  expect(run.sessionId).toBeNull();
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const base = baseSessions[0];
  test.skip(!base, 'the corpus needs a session to clone');
  const fake = fakeSummary(base!, run, {
    id: 'draft-origin-e2e',
    title: '被自动改写后的标题',
    updatedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
    originRunId: run.runId,
  });
  const decoy = fakeSummary(base!, run, { id: 'draft-decoy-e2e', title: text });
  routes.list = () => ({ sessions: [...baseSessions, fake, decoy], building: false });

  await reconnect(page, mock);
  await expect.poll(() => new URL(page.url()).pathname).toBe('/session/draft-origin-e2e');
  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'session_list' } });
  await expect(page.locator('.new-chat-view')).toHaveCount(0);
  await expect(page.locator('.composer-input')).toHaveText('');
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(waitForLog.all('draft_unconfirmed')).toHaveLength(0);
  expect(routes.detailCalls).not.toContain(decoy.id);
  expect(JSON.stringify(promoted)).not.toContain(text);
  expect(runCount(mock)).toBe(1);
});

test('a native goal draft with no user row promotes on originRunId despite rename, paused goal and stale time', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await page.route('**/api/backends', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { backends: Array<Record<string, unknown>> };
    for (const backend of body.backends) backend.goalControl = 'native';
    await route.fulfill({ response, json: body });
  });
  await openNewChat(page);
  const text = '/goal 完成全部测试';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const base = baseSessions[0];
  test.skip(!base, 'the corpus needs a session to clone');
  const fake = fakeSummary(base!, run, {
    id: 'draft-native-goal-origin',
    title: '自动命名后的会话',
    updatedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    goal: { condition: '完成全部测试', active: true, paused: true },
    originRunId: run.runId,
  });
  const decoy = fakeSummary(base!, run, { id: 'draft-native-goal-decoy', title: '待测目标' });
  routes.list = () => ({ sessions: [...baseSessions, fake, decoy], building: false });

  await reconnect(page, mock);
  await expect.poll(() => new URL(page.url()).pathname).toBe('/session/draft-native-goal-origin');
  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'session_list' } });
  await expect(page.locator('.composer-input')).toHaveText('');
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(waitForLog.all('draft_unconfirmed')).toHaveLength(0);
  expect(routes.detailCalls).not.toContain(decoy.id);
  expect(runCount(mock)).toBe(1);
});

test('a partial fresh list still promotes when an originRunId matches', async ({ page, request }) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '部分列表来源命中提升';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const base = baseSessions[0];
  test.skip(!base, 'the corpus needs a session to clone');
  const fake = fakeSummary(base!, run, { id: 'draft-partial-origin', originRunId: run.runId });
  routes.list = () => ({ sessions: [...baseSessions, fake], building: true });

  await reconnect(page, mock);
  await expect.poll(() => new URL(page.url()).pathname).toBe('/session/draft-partial-origin');
  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'session_list' } });
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('a partial list without a match retries and promotes once the origin arrives', async ({ page, request }) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '部分列表重试后来源命中';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const base = baseSessions[0];
  test.skip(!base, 'the corpus needs a session to clone');
  const fake = fakeSummary(base!, run, { id: 'draft-partial-retry', originRunId: run.runId });
  routes.list = (call) => ({ sessions: call === 1 ? [] : [...baseSessions, fake], building: call === 1 });

  await reconnect(page, mock);
  await expect.poll(() => new URL(page.url()).pathname).toBe('/session/draft-partial-retry');
  await waitForLog('draft_promoted');
  expect(routes.listCalls).toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('a persistent partial list leaves the draft unconfirmed without rolling back or restoring input', async ({
  page,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '持续部分列表保持未确认';
  await uploadImage(page);
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');
  routes.list = () => ({ sessions: [], building: true });

  await reconnect(page, mock);
  const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="partial_timeout"]');
  await expect(bar).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.new-chat-view')).toHaveCount(0);
  await expect(page.locator('.message-list .message-user')).toContainText(text);
  await expect(page.locator('.message-list .user-images img')).toHaveCount(1);
  await expect(page.locator('.composer-input')).toHaveText('');
  const logged = await waitForLog('draft_unconfirmed');
  expect(logged).toMatchObject({
    level: 'warn',
    data: { reason: 'partial_timeout', source: 'hello' },
  });
  expect(JSON.stringify(logged)).not.toContain(text);
  expect(JSON.stringify(logged)).not.toContain('draft.png');
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_unconfirmed')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('missing origin evidence promotes on the unique itemId hit even with other user rows', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '缺来源但用户行命中提升';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const base = baseSessions[0];
  test.skip(!base, 'the corpus needs a session to clone');
  const candidate = fakeSummary(base!, run, { id: 'draft-evidence-hit' });
  const wrongProject = fakeSummary(base!, run, {
    id: 'draft-evidence-wrong-project',
    projectPath: '/tmp/other-project',
  });
  const wrongBackend = fakeSummary(base!, run, {
    id: 'draft-evidence-wrong-backend',
    backend: run.backend === 'codex' ? 'claude-code' : 'codex',
  });
  routes.list = () => ({ sessions: [...baseSessions, candidate, wrongProject, wrongBackend], building: false });
  routes.detail = (id) =>
    id === candidate.id
      ? { summary: candidate, items: [userRow('other-window-row', '其他窗口追加'), userRow(run.uuid, text)] }
      : null;

  await reconnect(page, mock);
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${candidate.id}`);
  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'session_list' } });
  expect(routes.detailCalls).toContain(candidate.id);
  expect(routes.detailCalls).not.toContain(wrongProject.id);
  expect(routes.detailCalls).not.toContain(wrongBackend.id);
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

for (const scenario of [
  { status: 409, code: 'http_409' },
  { status: 503, code: 'http_503' },
] as const) {
  test(`missing origin detail ${scenario.status} leaves the draft unconfirmed with a stable code`, async ({
    page,
    request,
  }) => {
    const mock = await installSocket(page);
    const routes = await installSessionRoutes(page);
    const waitForLog = watchClientLog(page);
    await openNewChat(page);
    const text = `详情失败不自动回滚 ${scenario.status}`;
    await sendFromComposer(page, text);
    const run = await waitForRun(mock);
    mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
    await expect(page.locator('.composer-input')).toHaveText('');

    const baseSessions = await apiSessions(request);
    const candidate = fakeSummary(baseSessions[0]!, run, { id: `draft-detail-fail-${scenario.status}` });
    routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
    routes.detail = (id) => (id === candidate.id ? { status: scenario.status } : null);

    await reconnect(page, mock);
    const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="detail_failed"]');
    await expect(bar).toBeVisible();
    await expect(page.locator('.message-list .message-user')).toContainText(text);
    await expect(page.locator('.composer-input')).toHaveText('');
    const logged = await waitForLog('draft_unconfirmed');
    expect(logged).toMatchObject({
      level: 'warn',
      data: { reason: 'detail_failed', code: scenario.code, source: 'hello' },
    });
    expect(JSON.stringify(logged)).not.toContain(text);
    await page.waitForTimeout(1_200);
    expect(waitForLog.all('draft_rollback')).toHaveLength(0);
    expect(waitForLog.all('draft_promoted')).toHaveLength(0);
    expect(runCount(mock)).toBe(1);
  });
}

test('missing origin detail timeout leaves the draft unconfirmed with code timeout', async ({ page, request }) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '详情超时不自动回滚';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-detail-timeout' });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  routes.detail = (id) => (id === candidate.id ? { summary: candidate, items: [], hold } : null);

  await reconnect(page, mock);
  const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="detail_failed"]');
  await expect(bar).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.composer-input')).toHaveText('');
  const logged = await waitForLog('draft_unconfirmed');
  expect(logged).toMatchObject({
    level: 'warn',
    data: { reason: 'detail_failed', code: 'timeout', source: 'hello' },
  });
  release();
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('new server missing origin with all successful detail reads and no hit rolls back connection_lost', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '证据无命中回滚恢复输入';
  await uploadImage(page);
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-evidence-miss' });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  routes.detail = (id) =>
    id === candidate.id ? { summary: candidate, items: [userRow('other-row', '别人的消息')] } : null;

  await reconnect(page, mock);
  await expect(page.locator('.hm-toast')).toContainText('连接正在恢复，上一条消息尚未确认，已放回输入框');
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await expect(page.locator('.composer-input')).toContainText(text);
  await expect(page.locator('.attachment-strip .image-chip:not(.uploading)')).toHaveCount(1);
  const rolledBack = await waitForLog('draft_rollback');
  expect(rolledBack).toMatchObject({ level: 'info', data: { reason: 'connection_lost' } });
  expect(JSON.stringify(rolledBack)).not.toContain(text);
  expect(JSON.stringify(rolledBack)).not.toContain('draft.png');
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_rollback')).toHaveLength(1);
  expect(waitForLog.all('draft_unconfirmed')).toHaveLength(0);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('evidence rows matching the itemId in multiple candidates leave the draft unconfirmed', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '多个候选命中保持未确认';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const base = baseSessions[0]!;
  const first = fakeSummary(base, run, { id: 'draft-multi-first' });
  const second = fakeSummary(base, run, { id: 'draft-multi-second' });
  routes.list = () => ({ sessions: [...baseSessions, first, second], building: false });
  routes.detail = (id) =>
    id === first.id || id === second.id
      ? { summary: id === first.id ? first : second, items: [userRow(run.uuid, text)] }
      : null;

  await reconnect(page, mock);
  const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="multiple_items"]');
  await expect(bar).toBeVisible();
  await expect(page.locator('.composer-input')).toHaveText('');
  const logged = await waitForLog('draft_unconfirmed');
  expect(logged).toMatchObject({ level: 'warn', data: { reason: 'multiple_items', source: 'hello' } });
  expect(routes.detailCalls).not.toContain('unrelated');
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('more than five evidence candidates leaves the draft unconfirmed without reading details', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '证据候选超限保持未确认';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidates = Array.from({ length: 6 }, (_, index) =>
    fakeSummary(baseSessions[0]!, run, { id: `draft-evidence-overflow-${index}` }),
  );
  routes.list = () => ({ sessions: [...baseSessions, ...candidates], building: false });
  routes.detail = (id) => {
    const found = candidates.find((candidate) => candidate.id === id);
    return found ? { summary: found, items: [userRow(run.uuid, text)] } : null;
  };

  await reconnect(page, mock);
  const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="evidence_incomplete"]');
  await expect(bar).toBeVisible();
  await expect(page.locator('.composer-input')).toHaveText('');
  const logged = await waitForLog('draft_unconfirmed');
  expect(logged).toMatchObject({ level: 'warn', data: { reason: 'evidence_incomplete', source: 'hello' } });
  expect(routes.detailCalls).toHaveLength(0);
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('a native goal draft without origin is unconfirmed no_provable_item and never reads details', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await page.route('**/api/backends', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { backends: Array<Record<string, unknown>> };
    for (const backend of body.backends) backend.goalControl = 'native';
    await route.fulfill({ response, json: body });
  });
  await openNewChat(page);
  const text = '/goal 无来源不证明';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-native-goal-no-origin' });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  routes.detail = () => ({ summary: candidate, items: [userRow(run.uuid, text)] });

  await reconnect(page, mock);
  const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="no_provable_item"]');
  await expect(bar).toBeVisible();
  await expect(page.locator('.message-list .message-user')).toContainText('无来源不证明');
  await expect(page.locator('.composer-input')).toHaveText('');
  const logged = await waitForLog('draft_unconfirmed');
  expect(logged).toMatchObject({ level: 'warn', data: { reason: 'no_provable_item', source: 'hello' } });
  expect(routes.detailCalls).toHaveLength(0);
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('an old server keeps the draft unconfirmed and user restore puts it back once', async ({ page, request }) => {
  const mock = await installSocket(page, { omitCapabilities: ['session_origin_run'] });
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '旧服务端未确认后手动放回';
  await uploadImage(page);
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-legacy-candidate' });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  routes.detail = (id) => (id === candidate.id ? { summary: candidate, items: [] } : null);

  await reconnect(page, mock);
  const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="legacy_no_evidence"]');
  await expect(bar).toBeVisible();
  await expect(page.locator('.composer-input')).toHaveText('');
  const unconfirmed = await waitForLog('draft_unconfirmed');
  expect(unconfirmed).toMatchObject({
    level: 'warn',
    data: { reason: 'legacy_no_evidence', source: 'hello' },
  });
  expect(routes.detailCalls).toContain(candidate.id);
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);

  await bar.getByRole('button', { name: '放回输入框' }).click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await expect(page.locator('.composer-input')).toContainText(text);
  await expect(page.locator('.attachment-strip .image-chip:not(.uploading)')).toHaveCount(1);
  await expect(page.locator('.draft-unconfirmed')).toHaveCount(0);
  const rolledBack = await waitForLog('draft_rollback');
  expect(rolledBack).toMatchObject({ level: 'info', data: { reason: 'user_restore' } });
  expect(JSON.stringify(rolledBack)).not.toContain(text);
  expect(JSON.stringify(rolledBack)).not.toContain('draft.png');
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_rollback')).toHaveLength(1);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('an old server promotes on the exact itemId hit with unrelated user rows present', async ({ page, request }) => {
  const mock = await installSocket(page, { omitCapabilities: ['session_origin_run'] });
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '旧服务端用户行命中提升';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-legacy-hit' });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  routes.detail = (id) =>
    id === candidate.id
      ? { summary: candidate, items: [userRow('unrelated-row', '另一个窗口'), userRow(run.uuid, text)] }
      : null;

  await reconnect(page, mock);
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${candidate.id}`);
  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'session_list' } });
  expect(routes.detailCalls).toContain(candidate.id);
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(waitForLog.all('draft_unconfirmed')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('recheck after legacy unconfirmed logs result promoted when the itemId hit arrives', async ({ page, request }) => {
  const mock = await installSocket(page, { omitCapabilities: ['session_origin_run'] });
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '重新检查旧服务端命中';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-recheck-legacy' });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  let hit = false;
  routes.detail = (id) =>
    id === candidate.id ? { summary: candidate, items: hit ? [userRow(run.uuid, text)] : [] } : null;

  await reconnect(page, mock);
  const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="legacy_no_evidence"]');
  await expect(bar).toBeVisible();
  hit = true;
  await bar.getByRole('button', { name: '重新检查' }).click();
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${candidate.id}`);
  const recheck = await waitForLog('draft_recheck');
  expect(recheck).toMatchObject({ level: 'info', data: { result: 'promoted' } });
  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'session_list' } });
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_recheck')).toHaveLength(1);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('recheck logs unconfirmed failure and rolled_back when evidence completes with no hit', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '重新检查先失败后回滚';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-recheck-new' });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  let failDetail = true;
  routes.detail = (id) =>
    id === candidate.id ? (failDetail ? { status: 503 } : { summary: candidate, items: [] }) : null;

  await reconnect(page, mock);
  const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="detail_failed"]');
  await expect(bar).toBeVisible();
  const initial = await waitForLog('draft_unconfirmed');
  expect(initial).toMatchObject({
    level: 'warn',
    data: { reason: 'detail_failed', code: 'http_503', source: 'hello' },
  });

  routes.list = () => ({ status: 500 });
  await bar.getByRole('button', { name: '重新检查' }).click();
  await expect.poll(() => waitForLog.all('draft_recheck').length).toBe(1);
  expect(waitForLog.all('draft_recheck')[0]).toMatchObject({
    level: 'info',
    data: { result: 'unconfirmed', reason: 'list_failed' },
  });
  await expect(page.locator('.draft-unconfirmed[data-draft-unconfirmed="list_failed"]')).toBeVisible();

  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  failDetail = false;
  await page.locator('.draft-unconfirmed').getByRole('button', { name: '重新检查' }).click();
  await expect.poll(() => waitForLog.all('draft_recheck').length).toBe(2);
  expect(waitForLog.all('draft_recheck')[1]).toMatchObject({
    level: 'info',
    data: { result: 'rolled_back' },
  });
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await expect(page.locator('.composer-input')).toContainText(text);
  const rolledBack = await waitForLog('draft_rollback');
  expect(rolledBack).toMatchObject({ level: 'info', data: { reason: 'connection_lost' } });
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_rollback')).toHaveLength(1);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('fresh hello reconciliation ignores an older in-flight list and the late response does not overwrite the store', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '新 hello 不复用旧列表请求';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const fake = fakeSummary(baseSessions[0]!, run, { id: 'draft-fresh-e2e', originRunId: run.runId });
  let releaseOld!: () => void;
  const oldHold = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  const start = routes.listCalls;
  routes.list = (call) => {
    if (call === start + 1) return { sessions: baseSessions, building: false, hold: oldHold };
    return { sessions: [...baseSessions, fake], building: false };
  };

  mock.send({ type: 'sessions_changed', revision: 1, ids: [] });
  await expect.poll(() => routes.listCalls).toBe(start + 1);
  await reconnect(page, mock);
  await expect.poll(() => routes.listCalls).toBeGreaterThanOrEqual(start + 2);
  await expect.poll(() => new URL(page.url()).pathname).toBe('/session/draft-fresh-e2e');
  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'session_list' } });

  releaseOld();
  await page.waitForTimeout(600);
  await showAllSessions(page);
  await expect(page.locator('.session-row[data-session-id="draft-fresh-e2e"]')).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/session/draft-fresh-e2e');
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('typing after an unconfirmed draft discards a late recheck result and hides the notice', async ({
  page,
  request,
}) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '迟到对账不覆盖新输入';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-invalidate-candidate' });
  const lateOrigin = fakeSummary(baseSessions[0]!, run, {
    id: 'draft-invalidate-origin',
    originRunId: run.runId,
  });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  routes.detail = (id) => (id === candidate.id ? { status: 503 } : null);

  await reconnect(page, mock);
  const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="detail_failed"]');
  await expect(bar).toBeVisible();
  await waitForLog('draft_unconfirmed');

  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const before = routes.listCalls;
  routes.list = () => ({ sessions: [...baseSessions, lateOrigin], building: false, hold });
  await bar.getByRole('button', { name: '重新检查' }).click();
  await expect.poll(() => routes.listCalls).toBeGreaterThan(before);

  const input = page.locator('.composer-input');
  await input.fill('期间新输入');
  await expect(page.locator('.draft-unconfirmed')).toHaveCount(0);
  release();
  await page.waitForTimeout(600);
  await expect(input).toContainText('期间新输入');
  expect(new URL(page.url()).pathname).toBe('/');
  await expect(page.locator('.new-chat-view')).toHaveCount(0);
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(waitForLog.all('draft_recheck')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test.describe('mobile draft reconciliation', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('clicking a mobile candidate abandons the unconfirmed draft without restoring input or stealing focus', async ({
    page,
    request,
  }) => {
    const mock = await installSocket(page);
    const routes = await installSessionRoutes(page);
    const waitForLog = watchClientLog(page);
    await page.goto(`/${TOKEN_QUERY}`);
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();
    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    await page.getByRole('menuitem', { name: '新会话' }).click();
    await expect(page.locator('.mobile-chat-page .new-chat-view')).toBeVisible();
    await page.locator('.new-chat-controls .project-pill').click();
    await page.locator('.project-popover-item:not([disabled])').first().click();
    const text = '手机候选放弃草稿';
    await sendFromComposer(page, text);
    const run = await waitForRun(mock);
    mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
    await expect(page.locator('.composer-input')).toHaveText('');

    const baseSessions = await apiSessions(request);
    const candidate = fakeSummary(baseSessions[0]!, run, {
      id: 'draft-mobile-candidate',
      title: '同项目候选会话',
    });
    routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
    routes.detail = (id) => (id === candidate.id ? { status: 503 } : null);

    await reconnect(page, mock);
    const bar = page.locator('.draft-unconfirmed[data-draft-unconfirmed="detail_failed"]');
    await expect(bar).toBeVisible();
    await expect(page.locator('.draft-unconfirmed-candidates')).toBeVisible();
    await expect(page.locator('.draft-unconfirmed-candidate-list button')).toHaveCount(1);
    await bar.getByRole('button', { name: '同项目候选会话' }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${candidate.id}`);
    await expect(page.locator('.composer-input')).not.toContainText(text);
    const abandoned = await waitForLog('draft_abandoned');
    expect(abandoned).toMatchObject({ level: 'info', data: { source: 'candidate' } });
    await expect(page.locator('.draft-unconfirmed')).toHaveCount(0);
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.composer')))).toBe(false);
    await page.waitForTimeout(1_200);
    expect(waitForLog.all('draft_abandoned')).toHaveLength(1);
    expect(waitForLog.all('draft_promoted')).toHaveLength(0);
    expect(waitForLog.all('draft_rollback')).toHaveLength(0);
    expect(runCount(mock)).toBe(1);
  });
});

test('opening a sidebar session abandons the unconfirmed draft without restoring input', async ({ page, request }) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '侧栏会话放弃未确认草稿';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-sidebar-candidate' });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  routes.detail = (id) => (id === candidate.id ? { status: 503 } : null);

  await reconnect(page, mock);
  await expect(page.locator('.draft-unconfirmed[data-draft-unconfirmed="detail_failed"]')).toBeVisible();
  await clickSidebarSession(page, OTHER_SESSION_ID);
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${OTHER_SESSION_ID}`);
  await expect(page.locator('.composer-input')).not.toContainText(text);
  await expect(page.locator('.draft-unconfirmed')).toHaveCount(0);
  const abandoned = await waitForLog('draft_abandoned');
  expect(abandoned).toMatchObject({ level: 'info', data: { source: 'sidebar' } });
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_abandoned')).toHaveLength(1);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('starting a new chat abandons the unconfirmed draft without restoring input', async ({ page, request }) => {
  const mock = await installSocket(page);
  const routes = await installSessionRoutes(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '新建会话放弃未确认草稿';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  const baseSessions = await apiSessions(request);
  const candidate = fakeSummary(baseSessions[0]!, run, { id: 'draft-newchat-candidate' });
  routes.list = () => ({ sessions: [...baseSessions, candidate], building: false });
  routes.detail = (id) => (id === candidate.id ? { status: 503 } : null);

  await reconnect(page, mock);
  await expect(page.locator('.draft-unconfirmed[data-draft-unconfirmed="detail_failed"]')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await expect(page.locator('.composer-input')).not.toContainText(text);
  await expect(page.locator('.draft-unconfirmed')).toHaveCount(0);
  const abandoned = await waitForLog('draft_abandoned');
  expect(abandoned).toMatchObject({ level: 'info', data: { source: 'new_chat' } });
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_abandoned')).toHaveLength(1);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('rejected, failed and aborted draft turns restore the prompt and log each rollback reason', async ({ page }) => {
  const mock = await installSocket(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const input = page.locator('.composer-input');

  await sendFromComposer(page, '拒绝回滚正文');
  const rejected = await waitForRun(mock, 0);
  mock.send({ type: 'error', runId: rejected.runId, rejected: true, message: '服务端拒绝草稿' });
  await expect(page.locator('.hm-toast')).toContainText('服务端拒绝草稿');
  await expect(input).toContainText('拒绝回滚正文');
  await expect(page.locator('.new-chat-view')).toBeVisible();

  await sendFromComposer(page, '失败回合回滚正文');
  const failed = await waitForRun(mock, 1);
  mock.send({ type: 'turn_end', runId: failed.runId, sessionId: null, error: '回合失败' });
  await expect(page.locator('.hm-toast')).toContainText('回合失败');
  await expect(input).toContainText('失败回合回滚正文');
  await expect(page.locator('.new-chat-view')).toBeVisible();

  await sendFromComposer(page, '停止前回滚正文');
  const aborted = await waitForRun(mock, 2);
  mock.send({ type: 'turn_end', runId: aborted.runId, sessionId: null, aborted: true });
  await expect(input).toContainText('停止前回滚正文');
  await expect(page.locator('.new-chat-view')).toBeVisible();

  await expect.poll(() => waitForLog.all('draft_rollback').length, { timeout: 8_000 }).toBe(3);
  expect(waitForLog.all('draft_rollback').map((event) => event.data?.reason)).toEqual([
    'rejected',
    'turn_end_error',
    'aborted',
  ]);
  expect(waitForLog.all('draft_promoted')).toHaveLength(0);
  expect(runCount(mock)).toBe(3);
});

test('a draft refuses /compact and native goal controls without sending or dropping the draft', async ({ page }) => {
  const mock = await installSocket(page);
  await page.route('**/api/backends', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { backends: Array<Record<string, unknown>> };
    for (const backend of body.backends) backend.goalControl = 'native';
    await route.fulfill({ response, json: body });
  });
  await openNewChat(page);
  await uploadImage(page);
  const input = page.locator('.composer-input');

  for (const command of ['/compact', '/goal clear', '/goal resume']) {
    await sendFromComposer(page, command);
    await expect(page.locator('.hm-toast')).toContainText('先打开一个会话');
    await expect(input).toContainText(command);
    await expect(page.locator('.attachment-strip .image-chip:not(.uploading)')).toHaveCount(1);
    expect(runCount(mock)).toBe(0);
  }
});

test('a reconnect hello with a session id snapshot promotes without waiting for turn_end', async ({ page }) => {
  let helloRuns: Record<string, unknown>[] = [];
  const mock = await installSocket(page, { helloRuns: () => helloRuns });
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '重连快照带会话提升';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  mock.send({ type: 'run_status', runId: run.runId, sessionId: null, state: 'running' });
  await expect(page.locator('.composer-input')).toHaveText('');

  helloRuns = [draftSnapshot(run, { sessionId: SESSION_ID, status: 'running' })];
  await reconnect(page, mock);
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${SESSION_ID}`);
  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'hello' } });
  await expect(page.locator('.composer-input')).toHaveText('');
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('a run_snapshot carrying a session id promotes the optimistic draft synchronously', async ({ page }) => {
  const mock = await installSocket(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '快照帧提升草稿';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);

  mock.send({
    type: 'run_snapshot',
    runs: [
      {
        runId: run.runId,
        sessionId: SESSION_ID,
        cwd: run.cwd ?? '',
        startedAt: new Date().toISOString(),
        status: 'running',
        events: [],
        seq: 1,
      },
    ],
  });
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${SESSION_ID}`);
  const promoted = await waitForLog('draft_promoted');
  expect(promoted).toMatchObject({ level: 'info', data: { source: 'run_snapshot' } });
  await expect(page.locator('.composer-input')).toHaveText('');
  await page.waitForTimeout(1_200);
  expect(waitForLog.all('draft_promoted')).toHaveLength(1);
  expect(waitForLog.all('draft_rollback')).toHaveLength(0);
  expect(runCount(mock)).toBe(1);
});

test('an image-only new conversation enters the optimistic detail', async ({ page }) => {
  const mock = await installSocket(page);
  await openNewChat(page);
  await uploadImage(page);
  const send = page.locator('.composer-right .send-btn:not(.stop)');
  await expect(send).toBeEnabled();
  await send.click();
  const run = await waitForRun(mock);
  expect(run.sessionId).toBeNull();
  expect(run.text).toBe('');
  await expect(page.locator('.new-chat-view')).toHaveCount(0);
  const user = page.locator('.message-list .message-user');
  await expect(user).toHaveCount(1);
  await expect(user.locator('.user-images img')).toHaveCount(1);
  await expect(page.locator('.composer-right .send-btn.stop')).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/');
});

test('a native goal condition draft enters the optimistic detail', async ({ page }) => {
  const mock = await installSocket(page);
  await page.route('**/api/backends', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { backends: Array<Record<string, unknown>> };
    for (const backend of body.backends) backend.goalControl = 'native';
    await route.fulfill({ response, json: body });
  });
  await openNewChat(page);
  const text = '/goal 完成全部测试';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  expect(run.sessionId).toBeNull();
  expect(run.text).toBe(text);
  await expect(page.locator('.new-chat-view')).toHaveCount(0);
  await expect(page.locator('.message-list .message-user').filter({ hasText: '完成全部测试' })).toBeVisible();
  await expect(page.locator('.composer-right .send-btn.stop')).toBeVisible();
});

test('an unconfirmed draft send on disconnect restores the prompt to the new-chat composer', async ({ page }) => {
  const mock = await installSocket(page);
  const waitForLog = watchClientLog(page);
  await openNewChat(page);
  const text = '草稿未确认断线恢复';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);

  await mock.close();
  await expect(page.locator('.hm-toast')).toContainText('连接正在恢复，上一条消息尚未确认，已放回输入框');
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await expect(page.locator('.composer-input')).toContainText(text);
  const logged = await waitForLog('delivery_disconnected');
  expect(logged).toMatchObject({
    level: 'info',
    data: { runIds: run.runId, draft: 0, restoredToComposer: 1 },
  });
  expect(JSON.stringify(logged)).not.toContain(text);
  expect(runCount(mock)).toBe(1);
});

test('browser back after promotion returns to the previous conversation, not the sent draft page', async ({ page }) => {
  const mock = await installSocket(page);
  await openSession(page, OTHER_SESSION_ID);
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await page.locator('.new-chat-controls .project-pill').click();
  await page.locator('.project-popover-item:not([disabled])').first().click();
  const text = '提升后历史返回不回到草稿';
  await sendFromComposer(page, text);
  const run = await waitForRun(mock);
  await expect(page.locator('.new-chat-view')).toHaveCount(0);

  mock.send({ type: 'session_started', runId: run.runId, sessionId: SESSION_ID });
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${SESSION_ID}`);
  await page.goBack();
  await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${OTHER_SESSION_ID}`);
  await expect(page.locator('.new-chat-view')).toHaveCount(0);
  await expect(page.locator('.composer-input')).not.toContainText(text);
});

test.describe('mobile draft', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('an optimistic draft survives back to the list and promotes there without stealing focus', async ({ page }) => {
    const mock = await installSocket(page);
    const waitForLog = watchClientLog(page);
    await page.goto(`/${TOKEN_QUERY}`);
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();
    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    await page.getByRole('menuitem', { name: '新会话' }).click();
    await expect(page.locator('.mobile-chat-page .new-chat-view')).toBeVisible();
    await page.locator('.new-chat-controls .project-pill').click();
    await page.locator('.project-popover-item:not([disabled])').first().click();
    const text = '手机乐观草稿返回列表';
    await sendFromComposer(page, text);
    const run = await waitForRun(mock);
    expect(run.sessionId).toBeNull();
    await expect(page.locator('.mobile-chat-page .message-list')).toContainText(text);
    await expect(page.locator('.mobile-chat-page .new-chat-view')).toHaveCount(0);

    await page.goBack();
    await expect(page.locator('.mobile-chat-page')).toHaveCount(0);
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();
    await expect(page).toHaveURL(/\/$/);

    mock.send({ type: 'session_started', runId: run.runId, sessionId: SESSION_ID });
    await waitForLog('draft_promoted');
    await page.waitForTimeout(300);
    await expect(page.locator('.mobile-chat-page')).toHaveCount(0);
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.composer')))).toBe(false);
    expect(runCount(mock)).toBe(1);
  });

  test('the list prefers live server activity over a stale local waiting step', async ({ page }) => {
    const mock = await installSocket(page);
    await page.route(
      (url) => url.pathname === '/api/sessions',
      async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const requestHeaders = { ...route.request().headers() };
        delete requestHeaders['if-none-match'];
        delete requestHeaders['if-modified-since'];
        const response = await route.fetch({ headers: requestHeaders });
        if (!response.ok()) return route.fulfill({ response });
        const sessions = (await response.json()) as SessionSummary[];
        const patched = sessions.map((session) =>
          session.id === SESSION_ID ? { ...session, running: true, turnEnded: false } : session,
        );
        const headers: Record<string, string> = { ...response.headers(), 'content-type': 'application/json' };
        delete headers['content-length'];
        delete headers.etag;
        delete headers['content-encoding'];
        await route.fulfill({ status: response.status(), headers, body: JSON.stringify(patched) });
      },
    );

    await page.goto(`/session/${SESSION_ID}${TOKEN_QUERY}`);
    await expect(page.locator('.mobile-chat-page')).toBeVisible({ timeout: 15_000 });
    await sendFromComposer(page, '手机列表活动摘要');
    const run = await waitForRun(mock);
    await page.getByRole('button', { name: '返回会话' }).click();
    await expect(page.locator('.mobile-chat-page')).toHaveCount(0);
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();

    const group = page.locator('.project-group:has(.project-count)').first();
    const toggle = group.locator('.project-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const row = page.locator(`.mobile-sessions-page .session-row[data-session-id="${SESSION_ID}"]`).first();
    await expect(row).toBeVisible({ timeout: 15_000 });
    const preview = row.locator('.session-sub .session-preview');

    mock.send({
      type: 'run_status',
      runId: run.runId,
      sessionId: SESSION_ID,
      state: 'running',
      stage: 'running',
    });
    await expect(preview).toHaveText('已交给运行时，等待输出');
    mock.send({
      type: 'session_activity',
      sessionId: SESSION_ID,
      activity: { kind: 'reply', text: '最终结果' },
    });
    await expect(preview).toHaveText('回复：最终结果');
  });
});

test.describe('mobile top notice stack', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'no-preference',
  });

  test('top notices and a toast keep the chat center and stack across the page slide', async ({ page }) => {
    const mock = await installSocket(page);
    await page.goto(`/${TOKEN_QUERY}`);
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();
    const group = page.locator('.mobile-sessions-page .project-group:has(.project-count)').first();
    await expect(group).toBeVisible();
    const toggle = group.locator('.project-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    const row = group.locator('.project-sessions .session-row').first();
    await expect(row).toBeVisible();
    if (!(await row.getAttribute('data-session-id'))) throw new Error('mobile session row has no id');

    // Warm the session detail cache so the second push mounts the chat page immediately.
    await row.click();
    await expect(page.locator('.mobile-chat-page .composer-input')).toBeVisible();
    await page.getByRole('button', { name: '返回会话' }).click();
    await expect(page.locator('.mobile-chat-page')).toHaveCount(0);

    mock.setOffline(true);
    await markBrowserOffline(page);
    await mock.close();
    await page.waitForTimeout(80);
    await row.click();
    const status = page.locator('.transcript-notices .connection-status');
    await expect(status).toBeVisible();
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const root = getComputedStyle(document.documentElement);
          const center = parseFloat(root.getPropertyValue('--top-notices-center'));
          const bottom = parseFloat(root.getPropertyValue('--top-notices-bottom'));
          const chat = document.querySelector('.chat-pane-inner')?.getBoundingClientRect();
          const notice = document.querySelector('.transcript-notices .connection-status')?.getBoundingClientRect();
          if (!chat || !notice) return false;
          const chatCenter = chat.left + chat.width / 2;
          return Math.abs(center - chatCenter) <= 1 && bottom >= notice.bottom - 1;
        }),
      )
      .toBe(true);

    const input = page.locator('.composer-input');
    await input.click();
    await input.fill('手机叠层避让');
    const send = page.locator('.composer-right .send-btn:not(.stop)');
    await expect(send).toBeEnabled();
    await send.click();
    const toast = page.locator('.hm-toast.is-floating');
    await expect(toast).toContainText('连接已断开，正在重连，输入已保留');
    await expect
      .poll(async () => {
        const [statusBox, toastBox] = await Promise.all([status.boundingBox(), toast.boundingBox()]);
        if (!statusBox || !toastBox) return false;
        const centerDelta = Math.abs(statusBox.x + statusBox.width / 2 - (toastBox.x + toastBox.width / 2));
        return toastBox.y >= statusBox.y + statusBox.height && centerDelta <= 2;
      })
      .toBe(true);
  });
});
