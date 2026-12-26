import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page, type Route } from '@playwright/test';
import type { SessionDetail } from '@hermit/protocol';
import { withCompact } from './display';
import { SESSION_IDS } from './corpus';
import { E2E_SANDBOX_DIR } from './sandbox';
import { token } from './token';

/**
 * Tail-mode switch-back and bounded history restore.
 *
 * The shared corpus keeps every other spec's session list stable, so these
 * scenarios write their own long fixture (400 turns, 800 items): the first
 * tail window is the newest 400 items and the earliest turn sits behind one
 * older page. No spec here strips the tail capability or runs a real model
 * turn; later pages are shaped through the real server response only when a
 * scenario needs a budget stop, a failure, or a confirmed end of history.
 */

const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const headers = { authorization: `Bearer ${token}` };
const repoRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/+$/, '');
const artifacts = repoRoot.includes('/.claude/worktrees/')
  ? path.resolve(repoRoot, '../../..', 'artifacts')
  : path.join(repoRoot, 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
// Claude encodes every non-alphanumeric character one-for-one (dots none),
// including the worktree's `.claude` segment.
const PROJECT_DIR = path.join(E2E_SANDBOX_DIR, 'claude', 'projects', repoRoot.replace(/[^A-Za-z0-9]/g, '-'));
const TURN_COUNT = 400;
const TAIL_ITEMS = 400;
/** The tail window aligns to whole turns, so its first turn is one before the limit boundary. */
const TAIL_FIRST_TURN = 199;
/** Eight other sessions fill MEMORY_SESSIONS and evict the long fixture's window. */
const EVICT_SESSIONS = [
  SESSION_IDS.short,
  SESSION_IDS.duplicate,
  SESSION_IDS.compact,
  SESSION_IDS.compactAlt,
  SESSION_IDS.nav,
  SESSION_IDS.group,
  SESSION_IDS.noTool,
  SESSION_IDS.toolEnd,
] as const;
const EVICT_TEXT: Partial<Record<(typeof EVICT_SESSIONS)[number], string>> = {
  [SESSION_IDS.short]: '这是一条很短的回答。',
  [SESSION_IDS.duplicate]: '重复行只应渲染一次。',
  [SESSION_IDS.compact]: '上下文压缩和目标状态都记录在 transcript 里。',
  [SESSION_IDS.compactAlt]: '第二个回答。',
  [SESSION_IDS.nav]: '导航回答 1：对应的正文。',
  [SESSION_IDS.group]: '检查完成：配置文件一致，目录结构完整，构建脚本没有遗漏，结论是可以继续。',
  [SESSION_IDS.noTool]: '结论：纯思考的轮次也要保留结论文本。',
  [SESSION_IDS.toolEnd]: '先说明处理步骤，然后调用工具收尾，不再追加结论文本。',
};

type Row = Record<string, unknown>;

interface Fixture {
  id: string;
  label: string;
  file: string;
  cwd: string;
  parent: string | null;
  clock: number;
  counter: number;
  nextTurn: number;
}

const fixtures = new Set<Fixture>();

function nextUuid(fixture: Fixture, prefix: string): string {
  fixture.counter += 1;
  return `${fixture.id}-${prefix}-${fixture.counter}`;
}

function nextTimestamp(fixture: Fixture): string {
  fixture.clock += 1_000;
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

function userRow(fixture: Fixture, text: string): Row {
  const uuid = nextUuid(fixture, 'u');
  const row = {
    ...baseRow(fixture, 'user', uuid),
    promptId: uuid,
    permissionMode: 'default',
    message: { role: 'user', content: text },
  };
  fixture.parent = uuid;
  return row;
}

function assistantRow(fixture: Fixture, text: string, messageId: string): Row {
  const uuid = nextUuid(fixture, 'a');
  const row = {
    ...baseRow(fixture, 'assistant', uuid),
    message: {
      id: messageId,
      model: 'claude-sonnet-4-5',
      usage: {
        input_tokens: 1_200,
        output_tokens: 180,
        cache_read_input_tokens: 400,
        cache_creation_input_tokens: 80,
        cache_creation: { ephemeral_5m_input_tokens: 80, ephemeral_1h_input_tokens: 0 },
      },
      content: [{ type: 'text', text }],
    },
  };
  fixture.parent = uuid;
  return row;
}

function titleRow(fixture: Fixture, title: string): Row {
  const uuid = nextUuid(fixture, 't');
  return {
    ...baseRow(fixture, 'custom-title', uuid),
    customTitle: title,
  };
}

function promptText(label: string, turn: number): string {
  return `恢复样本 ${label} 第 ${turn} 轮：这条问题用于验证历史恢复。`;
}

function answerText(label: string, turn: number): string {
  return `恢复样本回答 ${label} 第 ${turn} 轮：这段回答用于验证历史恢复。`;
}

function writeRows(fixture: Fixture, rows: Row[]): void {
  fs.writeFileSync(fixture.file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function appendTurnRows(fixture: Fixture, options?: { title?: string }): Row[] {
  const turn = fixture.nextTurn;
  fixture.nextTurn += 1;
  const rows = [
    userRow(fixture, promptText(fixture.label, turn)),
    assistantRow(fixture, answerText(fixture.label, turn), `${fixture.id}-msg-${turn}`),
  ];
  if (options?.title) rows.push(titleRow(fixture, options.title));
  fs.appendFileSync(fixture.file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return rows;
}

function makeLongFixture(label: string): Fixture {
  const id = randomUUID();
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  const fixture: Fixture = {
    id,
    label,
    file: path.join(PROJECT_DIR, `${id}.jsonl`),
    cwd: repoRoot,
    parent: null,
    clock: Date.UTC(2026, 11, 20, 8, 0),
    counter: 0,
    nextTurn: TURN_COUNT,
  };
  fixtures.add(fixture);
  const rows: Row[] = [titleRow(fixture, `历史恢复样本：${label}`)];
  for (let turn = 0; turn < TURN_COUNT; turn += 1) {
    rows.push(userRow(fixture, promptText(label, turn)));
    rows.push(assistantRow(fixture, answerText(label, turn), `${fixture.id}-msg-${turn}`));
  }
  writeRows(fixture, rows);
  return fixture;
}

test.afterEach(async ({ request }) => {
  const ids = [...fixtures].map((fixture) => fixture.id);
  for (const fixture of fixtures) fs.rmSync(fixture.file, { force: true });
  fixtures.clear();
  if (ids.length === 0) return;
  await expect
    .poll(
      async () => {
        const response = await request.get('/api/sessions?compact=1', { headers });
        if (!response.ok()) return -1;
        const listed = (await response.json()) as Array<{ id: string }>;
        const removed = new Set(ids);
        return listed.filter((session) => removed.has(session.id)).length;
      },
      { timeout: 20_000, intervals: [100, 200, 300] },
    )
    .toBe(0);
});

/** Wait until the index has the long fixture and its newest tail page is full. */
async function waitFixtureIndexed(request: APIRequestContext, id: string): Promise<void> {
  let last = '';
  await expect
    .poll(
      async () => {
        const response = await request.get(`/api/sessions/${id}?limit=${TAIL_ITEMS}&maxBytes=1048576`, { headers });
        if (!response.ok()) {
          last = `status ${response.status()}`;
          return null;
        }
        const detail = (await response.json()) as SessionDetail;
        last = `items=${detail.items.length} hasMore=${String(detail.hasMoreBefore)} before=${String(detail.before)}`;
        return detail.items.length >= TAIL_ITEMS && detail.hasMoreBefore === true ? (detail.before ?? true) : null;
      },
      { timeout: 30_000, intervals: [200, 300, 500] },
    )
    .toBeTruthy()
    .catch((error: unknown) => {
      throw new Error(`${String(error)}\nlast fixture detail: ${last}`);
    });
}

async function expandSidebar(page: Page): Promise<void> {
  await expect(page.locator('.project-row').first()).toBeVisible({ timeout: 20_000 });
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

function sessionRow(page: Page, id: string) {
  return page.locator(`.session-row[data-session-id="${id}"]`).first();
}

async function clickSidebarSession(page: Page, id: string): Promise<void> {
  await expandSidebar(page);
  await sessionRow(page, id).click();
  await expect(sessionRow(page, id)).toHaveClass(/active/, { timeout: 15_000 });
  await expect(page.locator('.messages')).toBeVisible();
}

/** The reader gesture that asks the app for the older page above the tail. */
function requestOlderPage(page: Page): Promise<void> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  });
}

function scrollToTop(page: Page): Promise<void> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  });
}

interface Anchor {
  key: string;
  offset: number;
}

/** The transcript row under the viewport top, keyed like `viewState.ts`. */
function captureAnchor(page: Page): Promise<Anchor | null> {
  return page.locator('.messages').evaluate((node) => {
    const scroller = node as HTMLElement;
    const top = scroller.getBoundingClientRect().top;
    const rows = [
      ...scroller.querySelectorAll<HTMLElement>(
        '.message-list > [data-turn-id], .message-list > [data-item-id], .message-list > [data-message-id]',
      ),
    ];
    const row = rows.find((candidate) => candidate.getBoundingClientRect().bottom > top);
    if (!row) return null;
    const key = row.dataset.turnId
      ? `t:${row.dataset.turnId}`
      : row.dataset.itemId
        ? `i:${row.dataset.itemId}`
        : row.dataset.messageId
          ? `m:${row.dataset.messageId}`
          : null;
    return key ? { key, offset: Math.round(row.getBoundingClientRect().top - top) } : null;
  });
}

function rowTop(page: Page, key: string): Promise<number | null> {
  return page.locator('.messages').evaluate((node, wanted) => {
    const scroller = node as HTMLElement;
    const kind = wanted.slice(0, 1);
    const raw = wanted.slice(2);
    const attribute = kind === 't' ? 'data-turn-id' : kind === 'i' ? 'data-item-id' : 'data-message-id';
    const row = scroller.querySelector<HTMLElement>(`.message-list [${attribute}="${CSS.escape(raw)}"]`);
    return row ? Math.round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null;
  }, key);
}

/** The anchor row returns to its remembered offset and holds there. */
async function expectAnchorRestored(page: Page, anchor: Anchor, timeout = 20_000): Promise<void> {
  let still = 0;
  await expect
    .poll(
      async () => {
        const top = await rowTop(page, anchor.key);
        if (top === null) {
          still = 0;
          return still;
        }
        still = Math.abs(top - anchor.offset) <= 2 ? still + 1 : 0;
        return still;
      },
      {
        timeout,
        intervals: [100],
        message: `anchor row ${anchor.key} did not return to offset ${anchor.offset}`,
      },
    )
    .toBeGreaterThanOrEqual(3);
}

function distanceToBottom(page: Page): Promise<number> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    return Math.round(element.scrollHeight - element.clientHeight - element.scrollTop);
  });
}

async function openLongFixture(page: Page, fixture: Fixture): Promise<void> {
  await withCompact(page, false);
  await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.messages').getByText(answerText(fixture.label, TURN_COUNT - 1))).toBeVisible({
    timeout: 25_000,
  });
  await expect(page.locator('.message-list')).toHaveAttribute('data-has-more-before', 'true', { timeout: 20_000 });
  // Let the tail page measure before the first older request.
  await page.waitForTimeout(300);
}

/**
 * Page back through the whole fixture, then park the reader on its earliest
 * turn: after the window is evicted, that row lives outside the tail window.
 */
async function loadOldPageAndParkAtStart(page: Page, fixture: Fixture): Promise<Anchor> {
  await requestOlderPage(page);
  await expect(page.locator('.message-list')).toHaveAttribute('data-has-more-before', 'false', { timeout: 20_000 });
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });
  // Let the prepend's reading-position compensation and its settle window
  // expire before scrolling to the new top; otherwise it holds the old row.
  await page.waitForTimeout(800);
  const firstPrompt = page.locator('.messages').getByText(promptText(fixture.label, 0));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await scrollToTop(page);
    if (
      await firstPrompt
        .first()
        .isVisible()
        .catch(() => false)
    )
      break;
    await page.waitForTimeout(600);
  }
  await expect(firstPrompt.first()).toBeVisible({ timeout: 15_000 });
  // The virtual list mounts the first rows a frame after the scroll; nudge
  // the scroller so the app records this position against the mounted DOM
  // instead of the stale rows from the programmatic jump.
  await page.waitForTimeout(300);
  await page.locator('.messages').evaluate((node) => {
    (node as HTMLElement).scrollTop = 3;
  });
  await page.waitForTimeout(80);
  await scrollToTop(page);
  await page.waitForTimeout(350);
  const anchor = await captureAnchor(page);
  expect(anchor, 'the earliest turn must be the top transcript row').not.toBeNull();
  await expectAnchorRestored(page, anchor!, 5_000);
  return anchor!;
}

/** Visit eight light sessions so MEMORY_SESSIONS evicts the long fixture's window. */
async function evictRememberedWindow(page: Page): Promise<void> {
  for (const id of EVICT_SESSIONS) {
    await clickSidebarSession(page, id);
    const expected = EVICT_TEXT[id];
    if (expected) await expect(page.locator('.messages').getByText(expected).first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(100);
  }
}

function isTargetPageRequest(route: Route, fixtureId: string): boolean {
  const url = new URL(route.request().url());
  return (
    route.request().method() === 'GET' &&
    url.pathname === `/api/sessions/${fixtureId}` &&
    url.searchParams.has('before')
  );
}

/** Rewrite a real older-page response so one restore page yields a few rows. */
async function sliceOlderPages(page: Page, fixtureId: string, rowsPerPage: number): Promise<void> {
  await page.route('**/api/sessions/**', async (route) => {
    if (!isTargetPageRequest(route, fixtureId)) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const body = (await response.json()) as SessionDetail;
    const items = body.items.slice(-rowsPerPage);
    body.items = items;
    if (items.length > 0) {
      body.before = items[0]!.id;
      // The real page reached the oldest rows; the sliced page still has older
      // rows behind its cursor, so the restore loop must keep paging.
      body.hasMoreBefore = true;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
}

function watchFrames(page: Page): string[] {
  const frames: string[] = [];
  page.on('websocket', (socket) => {
    socket.on('framereceived', (event) => {
      const payload = event.payload;
      frames.push(typeof payload === 'string' ? payload : Buffer.from(payload as Buffer).toString('utf8'));
    });
  });
  return frames;
}

function restoreStatus(page: Page) {
  return page.locator('.transcript-status[data-restore-status]');
}

test('switching back keeps the loaded older page, the anchor, and a newer tail frame', async ({ page, request }) => {
  test.setTimeout(70_000);
  const frames = watchFrames(page);
  const fixture = makeLongFixture('尾帧合并');
  await waitFixtureIndexed(request, fixture.id);
  await openLongFixture(page, fixture);
  const anchor = await loadOldPageAndParkAtStart(page, fixture);
  await expandSidebar(page);

  await clickSidebarSession(page, SESSION_IDS.short);
  await expect(page.locator('.messages').getByText('这是一条很短的回答。')).toBeVisible({ timeout: 15_000 });

  // A newer turn lands in the transcript while the long session is away.
  const turn = fixture.nextTurn;
  appendTurnRows(fixture);
  const appended = answerText(fixture.label, turn);
  await expect
    .poll(
      async () => {
        const response = await request.get(`/api/sessions/${fixture.id}?limit=${TAIL_ITEMS}&maxBytes=1048576`, {
          headers,
        });
        if (!response.ok()) return false;
        return JSON.stringify(await response.json()).includes(appended);
      },
      { timeout: 20_000, intervals: [200, 300, 500] },
    )
    .toBe(true);

  const tailBefore = frames.filter(
    (frame) => frame.includes('"type":"session_tail"') && frame.includes(fixture.id),
  ).length;
  await clickSidebarSession(page, fixture.id);
  await expect
    .poll(
      () => frames.filter((frame) => frame.includes('"type":"session_tail"') && frame.includes(fixture.id)).length,
      { timeout: 20_000, intervals: [100, 200, 300] },
    )
    .toBeGreaterThan(tailBefore);
  await expectAnchorRestored(page, anchor);
  // The prefix survived the tail frame: the whole fixture stays in one window.
  await expect(page.locator('.message-list')).toHaveAttribute('data-has-more-before', 'false', { timeout: 10_000 });
  await expect(restoreStatus(page)).toHaveCount(0);
  await page.screenshot({ path: path.join(artifacts, 'history-restore-switch-back.png') });
});

test('an evicted window stops on budget with a retry that pages to the saved anchor', async ({ page, request }) => {
  test.setTimeout(80_000);
  const fixture = makeLongFixture('预算重试');
  await waitFixtureIndexed(request, fixture.id);
  await openLongFixture(page, fixture);
  const anchor = await loadOldPageAndParkAtStart(page, fixture);
  await evictRememberedWindow(page);

  await sliceOlderPages(page, fixture.id, 10);
  await clickSidebarSession(page, fixture.id);
  const status = restoreStatus(page);
  await expect(status).toHaveAttribute('data-restore-status', 'budget', { timeout: 25_000 });
  await expect(status).toContainText('更早的消息尚未加载完');
  await page.screenshot({ path: path.join(artifacts, 'history-restore-budget-prompt.png') });
  // The current window (the tail's first turn) stays in place; the view is kept.
  await expect(page.locator('.messages').getByText(promptText(fixture.label, TAIL_FIRST_TURN)).first()).toBeVisible({
    timeout: 10_000,
  });
  await page.unroute('**/api/sessions/**');

  await status.getByRole('button', { name: '继续加载' }).click();
  await expect(status).toHaveCount(0, { timeout: 10_000 });
  await expectAnchorRestored(page, anchor, 25_000);
  await page.screenshot({ path: path.join(artifacts, 'history-restore-retry-restored.png') });
});

test('a failed restore page keeps the window and retries to the saved anchor', async ({ page, request }) => {
  test.setTimeout(80_000);
  const fixture = makeLongFixture('失败重试');
  await waitFixtureIndexed(request, fixture.id);
  await openLongFixture(page, fixture);
  const anchor = await loadOldPageAndParkAtStart(page, fixture);
  await evictRememberedWindow(page);

  let fail = true;
  await page.route('**/api/sessions/**', async (route) => {
    if (!isTargetPageRequest(route, fixture.id) || !fail) {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'temporary' }),
    });
  });
  await clickSidebarSession(page, fixture.id);
  const status = restoreStatus(page);
  await expect(status).toHaveAttribute('data-restore-status', 'failed', { timeout: 25_000 });
  await expect(status).toContainText('更早的消息加载失败');
  await expect(page.locator('.messages').getByText(promptText(fixture.label, TAIL_FIRST_TURN)).first()).toBeVisible({
    timeout: 10_000,
  });

  fail = false;
  await status.getByRole('button', { name: '继续加载' }).click();
  await expect(status).toHaveCount(0, { timeout: 10_000 });
  await expectAnchorRestored(page, anchor, 25_000);
});

test('a confirmed end of older history clears the saved view and lands at the newest row', async ({
  page,
  request,
}) => {
  test.setTimeout(80_000);
  const fixture = makeLongFixture('历史耗尽');
  await waitFixtureIndexed(request, fixture.id);
  await openLongFixture(page, fixture);
  await loadOldPageAndParkAtStart(page, fixture);
  await evictRememberedWindow(page);

  await page.route('**/api/sessions/**', async (route) => {
    if (!isTargetPageRequest(route, fixture.id)) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const body = (await response.json()) as SessionDetail;
    body.items = [];
    body.before = null;
    body.hasMoreBefore = false;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
  await clickSidebarSession(page, fixture.id);
  await expect(restoreStatus(page)).toHaveCount(0);
  await expect.poll(() => distanceToBottom(page), { timeout: 20_000 }).toBeLessThanOrEqual(2);
  await expect(page.locator('.messages').getByText(answerText(fixture.label, TURN_COUNT - 1))).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator('.scroll-bottom')).toHaveCount(0);
});

test('switching away cancels an in-flight restore without landing the next session on its anchor', async ({
  page,
  request,
}) => {
  test.setTimeout(80_000);
  const fixture = makeLongFixture('取消恢复');
  await waitFixtureIndexed(request, fixture.id);
  await openLongFixture(page, fixture);
  await loadOldPageAndParkAtStart(page, fixture);
  await evictRememberedWindow(page);

  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let heldCount = 0;
  await page.route('**/api/sessions/**', async (route) => {
    if (!isTargetPageRequest(route, fixture.id)) {
      await route.continue();
      return;
    }
    heldCount += 1;
    await held;
    await route.continue().catch(() => {});
  });
  await clickSidebarSession(page, fixture.id);
  await expect.poll(() => heldCount, { timeout: 20_000 }).toBeGreaterThan(0);
  await clickSidebarSession(page, SESSION_IDS.short);
  release();
  await expect(page.locator('.messages').getByText('这是一条很短的回答。')).toBeVisible({ timeout: 15_000 });
  expect(new URL(page.url()).pathname).toBe(`/session/${SESSION_IDS.short}`);
  await expect(page.locator('.messages').getByText(promptText(fixture.label, 0))).toHaveCount(0);
  await expect(restoreStatus(page)).toHaveCount(0);
  await page.unroute('**/api/sessions/**');
});

test('a tail frame arriving while a restore page is in flight continues the restore', async ({ page, request }) => {
  test.setTimeout(80_000);
  const frames = watchFrames(page);
  const fixture = makeLongFixture('并发尾帧');
  await waitFixtureIndexed(request, fixture.id);
  await openLongFixture(page, fixture);
  const anchor = await loadOldPageAndParkAtStart(page, fixture);
  await evictRememberedWindow(page);

  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let heldCount = 0;
  await page.route('**/api/sessions/**', async (route) => {
    if (!isTargetPageRequest(route, fixture.id)) {
      await route.continue();
      return;
    }
    heldCount += 1;
    const response = await route.fetch();
    await held;
    await route.fulfill({ response }).catch(() => {});
  });
  await clickSidebarSession(page, fixture.id);
  await expect.poll(() => heldCount, { timeout: 20_000 }).toBeGreaterThan(0);

  const tailBefore = frames.filter(
    (frame) => frame.includes('"type":"session_tail"') && frame.includes(fixture.id),
  ).length;
  // The title row makes the watcher re-index and push a live tail frame while
  // the restore page is still held in flight.
  appendTurnRows(fixture, { title: `并发尾帧 ${fixture.label}` });
  await expect
    .poll(
      () => frames.filter((frame) => frame.includes('"type":"session_tail"') && frame.includes(fixture.id)).length,
      { timeout: 20_000, intervals: [100, 200, 300] },
    )
    .toBeGreaterThan(tailBefore);
  // Give the frame time to be applied before the held page lands.
  await page.waitForTimeout(300);
  release();
  await expectAnchorRestored(page, anchor, 25_000);
  await expect(page.locator('.message-list')).toHaveAttribute('data-has-more-before', 'false', { timeout: 10_000 });
  await expect(restoreStatus(page)).toHaveCount(0);
  await page.locator('.messages').evaluate((node) => {
    (node as HTMLElement).scrollTop = (node as HTMLElement).scrollHeight;
  });
  await expect(page.locator('.message-list').getByText(answerText(fixture.label, TURN_COUNT)).first()).toBeVisible({
    timeout: 10_000,
  });
});
