import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import type { ServerMsg } from '@hermit/protocol';
import { SESSION_IDS } from './corpus';
import { readToken } from './token';

/**
 * Web-only in-flight delivery state, driven by synthetic websocket frames.
 * `run` frames are swallowed instead of reaching the sandbox server, so no
 * model turn is spent and no formal runtime state is written.
 */

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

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

function watchClientLog(page: Page): (msg: string) => Promise<CapturedClientLogEvent> {
  const bodies: Array<{ events?: CapturedClientLogEvent[] }> = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' || !request.url().endsWith('/api/diagnostics/client-log')) return;
    bodies.push(request.postDataJSON() as { events?: CapturedClientLogEvent[] });
  });
  return async (msg: string) => {
    const find = () => bodies.flatMap((body) => body.events ?? []).find((event) => event.msg === msg) ?? null;
    await expect.poll(find, { timeout: 8_000 }).not.toBeNull();
    const found = find();
    if (!found) throw new Error(`missing client log event ${msg}`);
    return found;
  };
}

async function installSocket(page: Page): Promise<SocketMock> {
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
    mock.connections += 1;
    if (offline) {
      void ws.close();
      return;
    }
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
    server.onMessage((message) => ws.send(message));
  });
  return mock;
}

interface CapturedRun {
  runId: string;
  uuid: string;
  sessionId: string | null;
  text?: string;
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
  await expect(page.locator('.hm-toast')).toContainText('连接断开，上一条消息状态未确认，已放回输入框');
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
  await expect(page.locator('.hm-toast')).toContainText('连接断开，上一条消息状态未确认，已放回输入框');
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
  await expect(page.locator('.hm-toast')).toContainText('连接断开，上一条消息状态未确认，已放回输入框');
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
  await expect(page.locator('.hm-toast')).toContainText('连接断开，上一条消息状态未确认，已放回输入框');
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
  await mock.close();
  const status = page.locator('.connection-status');
  await expect(status).toBeVisible();
  await expect(status).toContainText('连接已断开，正在重连');
  await expect(status).toHaveAttribute('role', 'status');
  await expect(status).toHaveAttribute('aria-live', 'polite');
  await expect(status.locator('.connection-status-retry')).toBeVisible();

  const input = page.locator('.composer-input');
  const text = '离线保留的草稿';
  await input.click();
  await input.fill(text);
  const send = page.locator('.composer-right .send-btn:not(.stop)');
  await expect(send).toBeEnabled();
  const before = runCount(mock);
  await send.click();
  await expect(page.locator('.hm-toast')).toContainText('连接已断开，正在重连，输入已保留');
  await expect(input).toHaveText(text);
  expect(runCount(mock)).toBe(before);

  // The offline browser state only changes the copy, not the state machine.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    window.dispatchEvent(new Event('offline'));
  });
  await expect(status).toContainText('网络不可用，恢复后会自动重连');
  await expect(status.locator('.connection-status-retry')).toBeVisible();
});

test('offline permission and plan controls give feedback without changing local state', async ({ page }) => {
  const mock = await installSocket(page);
  await openSession(page, SESSION_ID);
  await ensurePermissionMode(page);
  // Leaving plan mode talks to the live server above; only frames sent after
  // going offline belong to this assertion.
  mock.sent.length = 0;
  mock.setOffline(true);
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
  await expect(page.locator('.connection-status')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => mock.connections, { timeout: 8_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.locator('.connection-status')).toHaveCount(0);
  await expect(page.locator('.composer-input')).toContainText(text);
  await page.waitForTimeout(300);
  expect(runCount(mock)).toBe(1);
});
