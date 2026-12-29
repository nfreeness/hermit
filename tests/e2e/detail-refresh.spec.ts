import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page, type Route } from '@playwright/test';
import type { SessionDetail, SessionDetailDelta } from '@hermit/protocol';
import { withCompact } from './display';
import { SESSION_IDS } from './corpus';
import { E2E_SANDBOX_DIR } from './sandbox';
import { disableTailCapability } from './tail';
import { readToken } from './token';

/**
 * Detail refresh while a request is already on the wire.
 *
 * A `sessions_changed` broadcast that arrives after a detail request went out
 * must not be swallowed by the request being joined: the flight runs one
 * catch-up round once the stale response lands, and a broadcast while that
 * catch-up is in flight asks for one more round. The server side of the same
 * story (a late final row after `turn_end`) is covered by the server tests.
 *
 * Each scenario writes its own transcript fixture under the sandbox Claude
 * config directory, so no spec depends on the developer's real `~/.claude`.
 */

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

const repoRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/+$/, '');
// Match the server/runtime project-directory encoding so fixtures land in the
// directory the sandbox already seeded and watched, not a new sibling that the
// recursive watcher may miss when the test runs alone.
const PROJECT_DIR = path.join(E2E_SANDBOX_DIR, 'claude', 'projects', repoRoot.replace(/[^A-Za-z0-9]/g, '-'));

type Row = Record<string, unknown>;

interface Fixture {
  id: string;
  file: string;
  cwd: string;
  parent: string | null;
  clock: number;
  counter: number;
}

/** Fixtures and duration records created by a test, removed after it ends. */
const fixtures = new Set<Fixture>();
const recordedSessions = new Set<string>();

async function lingeringFixtureIds(request: APIRequestContext, removed: ReadonlySet<string>): Promise<string[]> {
  const response = await request.get('/api/sessions?compact=1', { headers });
  if (!response.ok()) return [...removed];
  const listed = (await response.json()) as Array<{ id: string }>;
  return listed.filter((session) => removed.has(session.id)).map((session) => session.id);
}

/**
 * Wait until the shared sandbox projection has dropped deleted fixtures.
 *
 * A parse that started before the file was removed can still write its row
 * back after deletion, and the watcher's delete event is then already spent.
 * When a row lingers, ask the read model to reparse that id: the file is gone,
 * so the missing parse removes it. This only runs on the slow path; the
 * endpoint is the existing repair path and touches no transcript.
 */
async function waitFixturesRemoved(request: APIRequestContext, ids: string[]): Promise<void> {
  const removed = new Set(ids);
  const deadline = Date.now() + 20_000;
  let lastReparseAt = Date.now();
  while (Date.now() < deadline) {
    const left = await lingeringFixtureIds(request, removed);
    if (left.length === 0) {
      // A stale in-flight parse can resurrect a row after one clean list read.
      await new Promise((resolve) => setTimeout(resolve, 300));
      if ((await lingeringFixtureIds(request, removed)).length === 0) return;
      continue;
    }
    if (Date.now() - lastReparseAt >= 1_000) {
      for (const id of left) {
        await request.delete(`/api/sessions/${id}/system-prompt-binding`, { headers }).catch(() => undefined);
      }
      lastReparseAt = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  expect(await lingeringFixtureIds(request, removed)).toEqual([]);
}

test.afterEach(async ({ request }) => {
  const ids = [...fixtures].map((fixture) => fixture.id);
  for (const fixture of fixtures) fs.rmSync(fixture.file, { force: true });
  removeDurationRecords(recordedSessions);
  fixtures.clear();
  recordedSessions.clear();
  if (ids.length > 0) await waitFixturesRemoved(request, ids);
});

function createFixtureBase(): Fixture {
  const id = randomUUID();
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  const fixture: Fixture = {
    id,
    file: path.join(PROJECT_DIR, `${id}.jsonl`),
    cwd: repoRoot,
    parent: null,
    clock: Date.UTC(2026, 11, 20, 8, 0),
    counter: 0,
  };
  fixtures.add(fixture);
  return fixture;
}

function makeFixture(label: string): Fixture {
  const fixture = createFixtureBase();
  writeRows(fixture, [
    userRow(fixture, `第一轮提问：${label}`),
    assistantRow(fixture, `首轮旧回复：${label}`, `${fixture.id}-msg-1`),
  ]);
  return fixture;
}

/** A transcript long enough that its first turn sits above the 400-item tail page. */
function makeLongFixture(label: string, marker: string): Fixture {
  const fixture = createFixtureBase();
  const rows: Row[] = [titleRow(fixture, `长会话样本：${label}`)];
  for (let index = 0; index < 220; index += 1) {
    rows.push(userRow(fixture, index === 0 ? `早期定位词 ${marker}` : `第 ${index + 1} 轮提问`));
    rows.push(
      assistantRow(
        fixture,
        index === 0 ? `首轮早期回答 ${label}` : `第 ${index + 1} 轮回答`,
        `${fixture.id}-msg-${index}`,
      ),
    );
  }
  writeRows(fixture, rows);
  return fixture;
}

function writeRows(fixture: Fixture, rows: Row[]): void {
  fs.writeFileSync(fixture.file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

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

function assistantToolRow(fixture: Fixture, toolId: string): Row {
  const uuid = nextUuid(fixture, 'a');
  const row = {
    ...baseRow(fixture, 'assistant', uuid),
    message: {
      id: `${fixture.id}-msg-${toolId}`,
      model: 'claude-sonnet-4-5',
      content: [{ type: 'tool_use', id: toolId, name: 'Read', input: { file_path: 'README.md' } }],
    },
  };
  fixture.parent = uuid;
  return row;
}

function toolResultRow(fixture: Fixture, toolId: string): Row {
  const uuid = nextUuid(fixture, 'result');
  const row = {
    ...baseRow(fixture, 'user', uuid),
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolId, content: 'read ok' }],
    },
  };
  fixture.parent = uuid;
  return row;
}

function titleRow(fixture: Fixture, title: string): Row {
  const uuid = nextUuid(fixture, 't');
  const row = {
    ...baseRow(fixture, 'custom-title', uuid),
    customTitle: title,
  };
  // Title lines are metadata: later transcript rows keep their own chain.
  return row;
}

function turnDurationRow(fixture: Fixture, durationMs: number): Row {
  const uuid = nextUuid(fixture, 'duration');
  return {
    ...baseRow(fixture, 'system', uuid),
    subtype: 'turn_duration',
    durationMs,
    messageCount: 2,
  };
}

function turnDurationsFile(): string {
  return path.join(E2E_SANDBOX_DIR, 'turn-durations.json');
}

function recordDuration(sessionId: string, turnId: string, workedMs: number): void {
  const file = turnDurationsFile();
  interface Stored {
    version: 1;
    sessions: Record<string, { turns: Record<string, number>; updatedAt: number }>;
  }
  let stored: Stored = { version: 1, sessions: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Stored;
    if (parsed?.version === 1 && parsed.sessions && typeof parsed.sessions === 'object') stored = parsed;
  } catch {
    // First record written by this spec.
  }
  const existing = stored.sessions[sessionId];
  stored.sessions[sessionId] = {
    turns: { ...(existing?.turns ?? {}), [turnId]: workedMs },
    updatedAt: Date.now(),
  };
  recordedSessions.add(sessionId);
  fs.writeFileSync(file, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
}

function removeDurationRecords(sessionIds: ReadonlySet<string>): void {
  if (sessionIds.size === 0) return;
  const file = turnDurationsFile();
  interface Stored {
    version: 1;
    sessions: Record<string, { turns: Record<string, number>; updatedAt: number }>;
  }
  let stored: Stored;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Stored;
    if (parsed?.version !== 1 || !parsed.sessions || typeof parsed.sessions !== 'object') return;
    stored = parsed;
  } catch {
    return;
  }
  let changed = false;
  for (const sessionId of sessionIds) {
    if (!Object.hasOwn(stored.sessions, sessionId)) continue;
    delete stored.sessions[sessionId];
    changed = true;
  }
  if (!changed) return;
  if (Object.keys(stored.sessions).length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.writeFileSync(file, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
}

function appendRows(fixture: Fixture, rows: Row[]): void {
  fs.appendFileSync(fixture.file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

async function waitIndexed(request: APIRequestContext, id: string): Promise<SessionDetail> {
  let detail: SessionDetail | null = null;
  await expect
    .poll(
      async () => {
        const response = await request.get(`/api/sessions/${id}`, { headers });
        if (!response.ok()) return response.status();
        detail = (await response.json()) as SessionDetail;
        return 200;
      },
      { timeout: 20_000 },
    )
    .toBe(200);
  return detail!;
}

const CACHE_DB_PREFIX = 'hermit.cache.v1.';

/** Whether one versioned cache record exists in IndexedDB for `sessionId`. */
function hasCacheRecord(
  page: Page,
  store: 'tail-segments' | 'transcripts',
  keyField: 'sessionId' | 'id',
  sessionId: string,
): Promise<boolean> {
  return page.evaluate(
    async ({ prefix, store, keyField, sessionId }) => {
      const list = await indexedDB.databases();
      for (const info of list) {
        if (!info.name || !info.name.startsWith(prefix)) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(info.name!);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          if (!db.objectStoreNames.contains(store)) continue;
          const record = await new Promise<unknown>((resolve, reject) => {
            const request = db.transaction(store, 'readonly').objectStore(store).get(sessionId);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          if (record && (record as Record<string, unknown>)[keyField] === sessionId) return true;
        } finally {
          db.close();
        }
      }
      return false;
    },
    { prefix: CACHE_DB_PREFIX, store, keyField, sessionId },
  );
}

/** Drop the cached sidebar list so a reload must take its rows from the server response. */
function clearCachedLists(page: Page): Promise<void> {
  return page.evaluate(async (prefix) => {
    const list = await indexedDB.databases();
    for (const info of list) {
      if (!info.name || !info.name.startsWith(prefix)) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(info.name!);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        if (!db.objectStoreNames.contains('lists')) continue;
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('lists', 'readwrite');
          tx.objectStore('lists').clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    }
  }, CACHE_DB_PREFIX);
}

async function fetchDetail(request: APIRequestContext, id: string): Promise<SessionDetail> {
  const response = await request.get(`/api/sessions/${id}?limit=400&maxBytes=1048576`, { headers });
  expect(response.ok()).toBe(true);
  return (await response.json()) as SessionDetail;
}

async function fetchDelta(request: APIRequestContext, id: string, after: string): Promise<SessionDetailDelta> {
  const response = await request.get(`/api/sessions/${id}?after=${encodeURIComponent(after)}`, { headers });
  expect(response.ok()).toBe(true);
  return (await response.json()) as SessionDetailDelta;
}

function watchWebSocket(page: Page): string[] {
  const frames: string[] = [];
  void page.addInitScript(() => {
    const scope = window as unknown as { __hermitWsPatched?: boolean; __hermitWsProcessedRevisions?: number[] };
    if (scope.__hermitWsPatched) return;
    scope.__hermitWsPatched = true;
    scope.__hermitWsProcessedRevisions = [];
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener('message', (event) => {
          const data = event.data;
          if (typeof data !== 'string' || !data.includes('"sessions_changed"')) return;
          let revision: number | null = null;
          try {
            const message = JSON.parse(data) as { type?: unknown; revision?: unknown };
            if (message.type === 'sessions_changed' && typeof message.revision === 'number')
              revision = message.revision;
          } catch {
            /* chunked or non-JSON frame */
          }
          if (revision === null) return;
          const processed = revision;
          window.setTimeout(() => {
            scope.__hermitWsProcessedRevisions?.push(processed);
          }, 0);
        });
      }
    };
  });
  page.on('websocket', (socket) => {
    socket.on('framereceived', (event) => {
      const payload = event.payload;
      frames.push(typeof payload === 'string' ? payload : Buffer.from(payload as Buffer).toString('utf8'));
    });
  });
  return frames;
}

function sessionsChangedCount(frames: string[], id: string): number {
  return frames.filter((frame) => frame.includes('"sessions_changed"') && frame.includes(id)).length;
}

function sessionsChangedRevision(frame: string): number | null {
  if (!frame.includes('"sessions_changed"')) return null;
  try {
    const message = JSON.parse(frame) as { type?: unknown; revision?: unknown };
    if (message.type === 'sessions_changed' && typeof message.revision === 'number') return message.revision;
  } catch {
    /* chunked or non-JSON frame */
  }
  return null;
}

function latestSessionsChangedRevision(frames: string[], id: string): number {
  let latest = 0;
  for (const frame of frames) {
    if (!frame.includes(id)) continue;
    const revision = sessionsChangedRevision(frame);
    if (revision !== null && revision > latest) latest = revision;
  }
  return latest;
}

async function processedRevisions(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const scope = window as unknown as { __hermitWsProcessedRevisions?: number[] };
    return scope.__hermitWsProcessedRevisions ?? [];
  });
}

async function appendAndWaitBroadcast(page: Page, frames: string[], fixture: Fixture, rows: Row[]): Promise<void> {
  const before = sessionsChangedCount(frames, fixture.id);
  appendRows(fixture, rows);
  await expect
    .poll(() => sessionsChangedCount(frames, fixture.id), { timeout: 20_000, intervals: [100, 200, 300] })
    .toBeGreaterThan(before);
  const targetRevision = latestSessionsChangedRevision(frames, fixture.id);
  // Receiving the frame at the test's socket only proves the browser's
  // network stack got it. Wait for the page's own message task to finish a
  // `sessions_changed` at least as new, so its refreshDetail/reloadDetail join
  // has run before a caller releases a held response.
  await expect
    .poll(
      async () => {
        const revisions = await processedRevisions(page);
        return revisions.reduce((last, revision) => Math.max(last, revision), 0);
      },
      { timeout: 20_000, intervals: [25, 50, 100] },
    )
    .toBeGreaterThanOrEqual(targetRevision);
}

async function openFixture(page: Page, fixture: Fixture): Promise<void> {
  await withCompact(page, false);
  await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible();
}

function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    // A deliberate 404 response is logged by the browser as a resource error;
    // the app's own missing-session handling is asserted separately.
    if (message.text().includes('Failed to load resource') && message.text().includes('404')) return;
    errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function fulfillJson(route: Route, status: number, body: unknown): Promise<void> {
  await route.fulfill({
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function fulfillFresh(route: Route): Promise<void> {
  const response = await route.fetch();
  const body = await response.json();
  await fulfillJson(route, response.status(), body);
}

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

/** A local promise gate resolved by the test. */
function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test.describe('detail refresh catch-up', () => {
  test('an in-flight page request catches up after a late write broadcast', async ({ page, request }) => {
    await disableTailCapability(page);
    const fixture = makeFixture('页面补跑');
    const indexed = await waitIndexed(request, fixture.id);
    const staleDetail = await fetchDetail(request, fixture.id);
    expect(indexed.summary.id).toBe(fixture.id);

    const frames = watchWebSocket(page);
    const errors = watchConsole(page);
    let pageRequests = 0;
    const hold = gate();
    await page.route(
      (url) => url.pathname === `/api/sessions/${fixture.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (route.request().method() !== 'GET' || requestUrl.searchParams.has('after')) return route.continue();
        pageRequests += 1;
        const current = pageRequests;
        if (current === 1) {
          await hold.promise;
          await fulfillJson(route, 200, staleDetail);
          return;
        }
        await fulfillFresh(route);
      },
    );

    await withCompact(page, false);
    await page.goto(`/${TOKEN_QUERY}`);
    await expect(page.locator('.sidebar')).toBeVisible();
    await expandProjects(page);
    const row = page.locator(`.session-row[data-session-id="${fixture.id}"]`).first();
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    await expect(page).toHaveURL(new RegExp(`/session/${fixture.id}`));
    await expect.poll(() => pageRequests).toBe(1);

    await appendAndWaitBroadcast(page, frames, fixture, [
      userRow(fixture, '追问：请给出最终回复'),
      assistantRow(fixture, '最终回复：页面补跑成功', `${fixture.id}-msg-final`),
      titleRow(fixture, '页面补跑完成'),
    ]);
    hold.release();

    await expect(page.locator('.markdown', { hasText: '最终回复：页面补跑成功' })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => pageRequests).toBe(2);
    await page.waitForTimeout(700);
    expect(pageRequests).toBe(2);
    expect(errors).toEqual([]);
    await page.screenshot({ path: path.join(artifacts, 'detail-refresh-page-catchup.png') });
  });

  test('consecutive broadcasts during a delta flight add one catch-up round each', async ({ page, request }) => {
    await disableTailCapability(page);
    const fixture = makeFixture('增量补跑');
    await waitIndexed(request, fixture.id);
    const initial = await fetchDetail(request, fixture.id);
    const cursor = initial.items[initial.items.length - 1]!.id;
    const stale0 = await fetchDelta(request, fixture.id, cursor);

    const frames = watchWebSocket(page);
    const errors = watchConsole(page);
    await openFixture(page, fixture);
    await expect(page.locator('.markdown', { hasText: '首轮旧回复：增量补跑' })).toBeVisible();

    let deltaRequests = 0;
    const requestUrls: string[] = [];
    const hold1 = gate();
    const hold2 = gate();
    let deltaAfterB: SessionDetailDelta | null = null;
    await page.route(
      (url) => url.pathname === `/api/sessions/${fixture.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (route.request().method() !== 'GET' || !requestUrl.searchParams.has('after')) return route.continue();
        deltaRequests += 1;
        requestUrls.push(requestUrl.toString());
        const current = deltaRequests;
        if (current === 1) {
          await hold1.promise;
          await fulfillJson(route, 200, stale0);
          return;
        }
        if (current === 2) {
          await hold2.promise;
          await fulfillJson(route, 200, deltaAfterB);
          return;
        }
        await fulfillFresh(route);
      },
    );

    // Wave A opens the first delta request; it is held on the wire.
    await appendAndWaitBroadcast(page, frames, fixture, [userRow(fixture, '追问：第一波')]);
    await expect.poll(() => deltaRequests).toBe(1);

    // Wave B arrives while that request is still unanswered: it joins it and
    // asks for one catch-up round.
    await appendAndWaitBroadcast(page, frames, fixture, [
      userRow(fixture, '追问：第二波'),
      assistantRow(fixture, '最终回复：第二波内容', `${fixture.id}-msg-b`),
      titleRow(fixture, '刷新波次二'),
    ]);
    deltaAfterB = await fetchDelta(request, fixture.id, cursor);

    hold1.release();
    await expect.poll(() => deltaRequests).toBe(2);

    // Wave C arrives while the catch-up is on the wire: one more round starts
    // from the tail the previous response established.
    await appendAndWaitBroadcast(page, frames, fixture, [
      userRow(fixture, '追问：第三波'),
      assistantRow(fixture, '最终回复：第三波内容', `${fixture.id}-msg-c`),
      titleRow(fixture, '刷新波次三'),
    ]);
    hold2.release();

    await expect(page.locator('.markdown', { hasText: '最终回复：第三波内容' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.markdown', { hasText: '最终回复：第二波内容' })).toBeVisible();
    await expect.poll(() => deltaRequests).toBe(3);
    const finalTail = deltaAfterB!.items[deltaAfterB!.items.length - 1]!.id;
    expect(requestUrls[2]).toContain(`after=${encodeURIComponent(finalTail)}`);
    await page.waitForTimeout(700);
    expect(deltaRequests).toBe(3);
    expect(errors).toEqual([]);
    await page.screenshot({ path: path.join(artifacts, 'detail-refresh-delta-catchup.png') });
  });

  test('a broadcast joining a stale delta response still gets a catch-up round', async ({ page, request }) => {
    await disableTailCapability(page);
    const fixture = makeFixture('旧响应补跑');
    await waitIndexed(request, fixture.id);
    const initial = await fetchDetail(request, fixture.id);
    const cursor = initial.items[initial.items.length - 1]!.id;
    const stale0 = await fetchDelta(request, fixture.id, cursor);
    const frames = watchWebSocket(page);
    const errors = watchConsole(page);
    await openFixture(page, fixture);
    await expect(page.locator('.markdown', { hasText: '首轮旧回复：旧响应补跑' })).toBeVisible();

    const staleGate = gate();
    let holdStale = false;
    let staleHeld = false;
    let requestsAfterStale = 0;
    let broadcastsDuringCatchup = 0;
    let broadcastsAtRelease = 0;
    await page.route(
      (url) => url.pathname === `/api/sessions/${fixture.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (route.request().method() !== 'GET' || !requestUrl.searchParams.has('after')) return route.continue();
        if (holdStale && !staleHeld) {
          staleHeld = true;
          await staleGate.promise;
          await fulfillJson(route, 200, stale0);
          return;
        }
        if (staleHeld) {
          requestsAfterStale += 1;
          broadcastsDuringCatchup = sessionsChangedCount(frames, fixture.id) - broadcastsAtRelease;
        }
        await fulfillFresh(route);
      },
    );

    // Wave A brings the window to a version newer than the replayed `stale0`.
    await appendAndWaitBroadcast(page, frames, fixture, [
      assistantRow(fixture, '最终回复：先到的新内容', `${fixture.id}-msg-a`),
      titleRow(fixture, '旧响应波次一'),
    ]);
    await expect(page.locator('.markdown', { hasText: '最终回复：先到的新内容' })).toBeVisible({ timeout: 20_000 });

    // The next delta request is answered with the older snapshot. Waves B and
    // C both join that held flight.
    holdStale = true;
    await appendAndWaitBroadcast(page, frames, fixture, [
      userRow(fixture, '追问：旧响应第二波'),
      assistantRow(fixture, '最终回复：旧响应第二波', `${fixture.id}-msg-old-b`),
      titleRow(fixture, '旧响应波次二'),
    ]);
    await expect.poll(() => staleHeld).toBe(true);
    await appendAndWaitBroadcast(page, frames, fixture, [
      userRow(fixture, '追问：旧响应第三波'),
      assistantRow(fixture, '最终回复：旧响应第三波', `${fixture.id}-msg-old-c`),
      titleRow(fixture, '旧响应波次三'),
    ]);
    broadcastsAtRelease = sessionsChangedCount(frames, fixture.id);
    staleGate.release();

    // The stale snapshot is discarded, but the joined waves still get a
    // catch-up round from the same flight, before any later broadcast.
    await expect.poll(() => requestsAfterStale, { timeout: 5_000, intervals: [25, 50, 100] }).toBeGreaterThan(0);
    expect(broadcastsDuringCatchup).toBe(0);
    await expect(page.locator('.markdown', { hasText: '最终回复：旧响应第三波' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.markdown', { hasText: '最终回复：旧响应第二波' })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('a reset during catch-up forces a page reload and does not loop delta', async ({ page, request }) => {
    await disableTailCapability(page);
    const fixture = makeFixture('重置补跑');
    const indexed = await waitIndexed(request, fixture.id);
    const frames = watchWebSocket(page);
    const errors = watchConsole(page);
    await openFixture(page, fixture);
    await expect(page.locator('.markdown', { hasText: '首轮旧回复：重置补跑' })).toBeVisible();

    let deltaRequests = 0;
    let pageRequests = 0;
    const resetDelta: SessionDetailDelta = {
      summary: indexed.summary,
      after: null,
      items: [],
      reset: true,
    };
    await page.route(
      (url) => url.pathname === `/api/sessions/${fixture.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (route.request().method() !== 'GET') return route.continue();
        if (requestUrl.searchParams.has('after')) {
          deltaRequests += 1;
          await fulfillJson(route, 200, resetDelta);
          return;
        }
        pageRequests += 1;
        await fulfillFresh(route);
      },
    );

    await appendAndWaitBroadcast(page, frames, fixture, [
      userRow(fixture, '追问：重置后的最终轮'),
      assistantRow(fixture, '最终回复：重置后整页刷新', `${fixture.id}-msg-reset`),
      titleRow(fixture, '重置补跑完成'),
    ]);

    await expect(page.locator('.markdown', { hasText: '最终回复：重置后整页刷新' })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => deltaRequests).toBe(1);
    await expect.poll(() => pageRequests).toBe(1);
    await page.waitForTimeout(700);
    expect(deltaRequests).toBe(1);
    expect(pageRequests).toBe(1);
    expect(errors).toEqual([]);
  });

  test('a 404 on the catch-up keeps the existing missing-session cleanup', async ({ page, request }) => {
    await disableTailCapability(page);
    const fixture = makeFixture('补跑丢失');
    await waitIndexed(request, fixture.id);
    const initial = await fetchDetail(request, fixture.id);
    const cursor = initial.items[initial.items.length - 1]!.id;
    const stale0 = await fetchDelta(request, fixture.id, cursor);
    const frames = watchWebSocket(page);
    const errors = watchConsole(page);
    await openFixture(page, fixture);
    await expect(page.locator('.markdown', { hasText: '首轮旧回复：补跑丢失' })).toBeVisible();

    let deltaRequests = 0;
    let pageRequests = 0;
    const hold1 = gate();
    const missing = { code: 'session_not_found', message: 'session not found' };
    await page.route(
      (url) => url.pathname === `/api/sessions/${fixture.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (route.request().method() !== 'GET') return route.continue();
        if (requestUrl.searchParams.has('after')) {
          deltaRequests += 1;
          if (deltaRequests === 1) {
            await hold1.promise;
            await fulfillJson(route, 200, stale0);
            return;
          }
          await fulfillJson(route, 404, missing);
          return;
        }
        pageRequests += 1;
        await fulfillJson(route, 404, missing);
      },
    );

    await appendAndWaitBroadcast(page, frames, fixture, [userRow(fixture, '补跑丢失追问一')]);
    await expect.poll(() => deltaRequests).toBe(1);
    await appendAndWaitBroadcast(page, frames, fixture, [userRow(fixture, '补跑丢失追问二')]);
    hold1.release();

    await expect.poll(() => deltaRequests).toBe(2);
    await expect(page.locator('.hm-toast')).toContainText('会话暂时无法加载，请稍后重试', { timeout: 15_000 });
    await expect(page.locator('.markdown', { hasText: '首轮旧回复：补跑丢失' })).toHaveCount(0);
    expect(pageRequests).toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(600);
    expect(deltaRequests).toBe(2);
    expect(errors).toEqual([]);
  });

  test('switching sessions during a catch-up stops the old flight and never applies it elsewhere', async ({
    page,
    request,
  }) => {
    await disableTailCapability(page);
    const first = makeFixture('切换源会话');
    const second = makeFixture('切换目标会话');
    await waitIndexed(request, first.id);
    await waitIndexed(request, second.id);
    const initial = await fetchDetail(request, first.id);
    const cursor = initial.items[initial.items.length - 1]!.id;
    const stale0 = await fetchDelta(request, first.id, cursor);
    const frames = watchWebSocket(page);
    const errors = watchConsole(page);
    await openFixture(page, first);
    await expect(page.locator('.markdown', { hasText: '首轮旧回复：切换源会话' })).toBeVisible();
    // The page connects its socket independently of the first detail paint;
    // wait for hello and its initial detail refresh to settle before the route
    // below starts counting deltas.
    await expect.poll(() => frames.some((frame) => frame.includes('"type":"hello"'))).toBe(true);
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    await page.waitForLoadState('networkidle');

    let deltaRequests = 0;
    const hold1 = gate();
    const hold2 = gate();
    await page.route(
      (url) => url.pathname === `/api/sessions/${first.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (route.request().method() !== 'GET') return route.continue();
        if (!requestUrl.searchParams.has('after')) return route.continue();
        deltaRequests += 1;
        if (deltaRequests === 1) {
          await hold1.promise;
          await fulfillJson(route, 200, stale0);
          return;
        }
        if (deltaRequests === 2) {
          await hold2.promise;
          try {
            await fulfillJson(route, 200, stale0);
          } catch {
            // The browser aborted this request when the session switched.
          }
          return;
        }
        try {
          await fulfillFresh(route);
        } catch {
          // The browser aborted this request.
        }
      },
    );

    await appendAndWaitBroadcast(page, frames, first, [userRow(first, '切换源追问一')]);
    await expect.poll(() => deltaRequests).toBe(1);
    await appendAndWaitBroadcast(page, frames, first, [
      assistantRow(first, '源会话最终回复：不可串台', `${first.id}-msg-late`),
      titleRow(first, '切换源波次二'),
    ]);
    hold1.release();
    await expect.poll(() => deltaRequests).toBe(2);

    await expandProjects(page);
    await page.locator(`.session-row[data-session-id="${second.id}"]`).first().click();
    await expect(page).toHaveURL(new RegExp(`/session/${second.id}`));
    await expect(page.locator('.markdown', { hasText: '首轮旧回复：切换目标会话' })).toBeVisible();
    await expect(page.locator('.head-title')).toHaveText('第一轮提问：切换目标会话');

    hold2.release();
    await page.waitForTimeout(600);
    expect(deltaRequests).toBe(2);
    await expect(page.locator('.markdown', { hasText: '首轮旧回复：切换目标会话' })).toBeVisible();
    await expect(page.locator('.markdown', { hasText: '源会话最终回复：不可串台' })).toHaveCount(0);
    await expect(page.locator('.head-title')).toHaveText('第一轮提问：切换目标会话');

    // Switching back loads the latest server state, including the late reply.
    await page.locator(`.session-row[data-session-id="${first.id}"]`).first().click();
    await expect(page).toHaveURL(new RegExp(`/session/${first.id}`));
    await expect(page.locator('.markdown', { hasText: '源会话最终回复：不可串台' })).toBeVisible({
      timeout: 20_000,
    });
    // Switching back is a normal refresh of the remembered window (one fresh
    // delta), not a replay of the old flight's catch-up.
    await expect.poll(() => deltaRequests).toBe(3);
    await page.waitForTimeout(500);
    expect(deltaRequests).toBe(3);
    expect(errors).toEqual([]);
  });

  test('loadFull is not rerun or aborted by the old delta, and a later refresh supersedes it', async ({
    page,
    request,
  }) => {
    await disableTailCapability(page);
    const marker = `定位词${randomUUID().slice(0, 8)}`;
    const fixture = makeLongFixture('搜索跳转', marker);
    await waitIndexed(request, fixture.id);
    // Search text may index slightly after the summary; wait until the query
    // finds this session so the palette interaction is deterministic.
    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/search/sessions?q=${encodeURIComponent(marker)}`, { headers });
          if (!response.ok()) return false;
          const body = (await response.json()) as { groups?: Array<{ session?: { id?: string } }> };
          return (body.groups ?? []).some((group) => group.session?.id === fixture.id);
        },
        { timeout: 25_000, intervals: [250, 500, 1000] },
      )
      .toBe(true);

    const initial = await fetchDetail(request, fixture.id);
    expect(initial.hasMoreBefore).toBe(true);
    const cursor = initial.items[initial.items.length - 1]!.id;
    const stale0 = await fetchDelta(request, fixture.id, cursor);

    const frames = watchWebSocket(page);
    const errors = watchConsole(page);
    const failedUrls: string[] = [];
    page.on('requestfailed', (failed) => failedUrls.push(failed.url()));
    await openFixture(page, fixture);
    const list = page.locator('.message-list');
    await expect(list).toHaveAttribute('data-has-more-before', 'true', { timeout: 20_000 });
    await expect(page.locator('.markdown', { hasText: '第 220 轮回答' })).toBeVisible();

    let deltaRequests = 0;
    let fullRequests = 0;
    const holdDelta1 = gate();
    const holdFull = gate();
    await page.route(
      (url) => url.pathname === `/api/sessions/${fixture.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (route.request().method() !== 'GET') return route.continue();
        if (requestUrl.searchParams.has('after')) {
          deltaRequests += 1;
          if (deltaRequests === 1) {
            await holdDelta1.promise;
            try {
              await fulfillJson(route, 200, stale0);
            } catch {
              // Aborted when loadFull took over.
            }
            return;
          }
          try {
            await fulfillFresh(route);
          } catch {
            // Aborted on switch.
          }
          return;
        }
        if (!requestUrl.searchParams.has('limit')) {
          fullRequests += 1;
          await holdFull.promise;
          try {
            await fulfillFresh(route);
          } catch {
            // The later refresh aborted this full request.
          }
          return;
        }
        await fulfillFresh(route);
      },
    );

    // Searching for the early row (outside the tail page) arms a jump that
    // will ask for the full transcript once the conversation is visible again.
    await page.keyboard.press(`${MOD}+KeyK`);
    const dialog = page.getByRole('dialog', { name: '搜索会话' });
    await expect(dialog).toBeVisible();
    await dialog.locator('.search-input').fill(marker);
    await expect(dialog.locator('.search-row').first().locator('.search-row-snippet')).toBeVisible({ timeout: 20_000 });
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();

    // Wave A starts a delta that stays on the wire; wave B joins it. The
    // conversation is then hidden in settings, so its rows cannot have
    // changed when it comes back on screen.
    await appendAndWaitBroadcast(page, frames, fixture, [userRow(fixture, '搜索跳转追问一')]);
    await expect.poll(() => deltaRequests).toBe(1);
    await page.locator('.app-rail button[aria-label="设置"]').click();
    await appendAndWaitBroadcast(page, frames, fixture, [userRow(fixture, '搜索跳转追问二')]);
    await expect.poll(() => deltaRequests).toBe(1);

    // Reopening the pending conversation makes the armed search jump ask for
    // the full transcript. loadFull supersedes the delta flight.
    await page.locator('.app-rail button[aria-label="会话"]').click();
    await expect.poll(() => fullRequests, { timeout: 20_000 }).toBe(1);

    // Releasing the superseded delta must not start another catch-up and must
    // not abort loadFull (which is still waiting on its own response).
    holdDelta1.release();
    await page.waitForTimeout(400);
    expect(deltaRequests).toBe(1);
    expect(fullRequests).toBe(1);
    expect(
      failedUrls.filter((url) => new URL(url).pathname === `/api/sessions/${fixture.id}` && new URL(url).search === ''),
    ).toHaveLength(0);

    // A later write broadcast refreshes the open window. That new delta flight
    // supersedes loadFull, whose late full response must not replace the window.
    await appendAndWaitBroadcast(page, frames, fixture, [
      userRow(fixture, '搜索跳转后的追问'),
      assistantRow(fixture, '最终回复：搜索跳转后的增量刷新', `${fixture.id}-msg-after-search`),
      titleRow(fixture, '搜索跳转波次三'),
    ]);
    await expect(page.locator('.markdown', { hasText: '最终回复：搜索跳转后的增量刷新' })).toBeVisible({
      timeout: 20_000,
    });
    await expect.poll(() => deltaRequests).toBe(2);
    await expect(list).toHaveAttribute('data-has-more-before', 'true');

    holdFull.release();
    await page.waitForTimeout(600);
    await expect(page.locator('.markdown', { hasText: '最终回复：搜索跳转后的增量刷新' })).toBeVisible();
    await expect(list).toHaveAttribute('data-has-more-before', 'true');
    expect(deltaRequests).toBe(2);
    expect(fullRequests).toBe(1);
    expect(errors).toEqual([]);
  });

  test('two windows converge after a late write and keep the final reply after switching back', async ({
    context,
    request,
  }) => {
    const fixture = makeFixture('多窗口');
    await waitIndexed(request, fixture.id);
    const first = await context.newPage();
    const second = await context.newPage();
    const firstFrames = watchWebSocket(first);
    const secondFrames = watchWebSocket(second);
    const firstErrors = watchConsole(first);
    const secondErrors = watchConsole(second);
    await openFixture(first, fixture);
    await openFixture(second, fixture);
    for (const page of [first, second]) {
      await expect(page.locator('.markdown', { hasText: '首轮旧回复：多窗口' })).toBeVisible();
    }

    await appendAndWaitBroadcast(first, firstFrames, fixture, [
      userRow(fixture, '多窗口追问'),
      assistantRow(fixture, '最终回复：多窗口同步到达', `${fixture.id}-msg-multi`),
      titleRow(fixture, '多窗口完成'),
    ]);
    await expect.poll(() => sessionsChangedCount(secondFrames, fixture.id)).toBeGreaterThan(0);
    for (const page of [first, second]) {
      await expect(page.locator('.markdown', { hasText: '最终回复：多窗口同步到达' })).toBeVisible({ timeout: 20_000 });
    }

    await expandProjects(first);
    await first.locator(`.session-row[data-session-id="${SESSION_IDS.short}"]`).first().click();
    await expect(first).toHaveURL(new RegExp(`/session/${SESSION_IDS.short}`));
    await first.locator(`.session-row[data-session-id="${fixture.id}"]`).first().click();
    await expect(first).toHaveURL(new RegExp(`/session/${fixture.id}`));
    await expect(first.locator('.markdown', { hasText: '最终回复：多窗口同步到达' })).toBeVisible({ timeout: 20_000 });
    await expect(second.locator('.markdown', { hasText: '最终回复：多窗口同步到达' })).toBeVisible();
    firstErrors.length = 0;
    secondErrors.length = 0;
    expect(firstErrors).toEqual([]);
    expect(secondErrors).toEqual([]);
    await first.screenshot({ path: path.join(artifacts, 'detail-refresh-multi-window.png') });
    await first.close();
    await second.close();
  });

  test('a recorded turn duration reaches full, paged and delta detail, ETag and the rendered digest', async ({
    page,
    request,
  }) => {
    const fixture = createFixtureBase();
    const toolId = `${fixture.id}-tool`;
    const prompt = userRow(fixture, '第一轮提问：用时统一');
    const tool = assistantToolRow(fixture, toolId);
    const result = toolResultRow(fixture, toolId);
    const reply = assistantRow(fixture, '首轮旧回复：用时统一', `${fixture.id}-msg-duration`);
    // Leave enough wall time for the native duration to be accepted by the
    // parser's span bound (28s native must fit inside the turn's timestamps).
    fixture.clock += 60_000;
    const duration = turnDurationRow(fixture, 28_000);
    writeRows(fixture, [prompt, tool, result, reply, duration]);
    const turnId = String(prompt.uuid);
    recordDuration(fixture.id, turnId, 35_000);
    await waitIndexed(request, fixture.id);

    const first = await request.get(`/api/sessions/${fixture.id}`, { headers });
    expect(first.status()).toBe(200);
    const full = (await first.json()) as SessionDetail;
    const turn = full.turns?.find((item) => item.id === turnId);
    expect(turn?.durationMs).toBe(35_000);
    expect(turn?.source).toBe('native');
    const etag = first.headers()['etag'];
    expect(etag).toBeTruthy();

    const paged = await fetchDetail(request, fixture.id);
    expect(paged.turns?.find((item) => item.id === turnId)?.durationMs).toBe(35_000);
    const cursor = paged.items[paged.items.length - 1]!.id;
    const delta = await fetchDelta(request, fixture.id, cursor);
    expect(delta.turns?.find((item) => item.id === turnId)?.durationMs).toBe(35_000);

    const cached = await request.get(`/api/sessions/${fixture.id}`, {
      headers: { ...headers, 'if-none-match': etag! },
    });
    expect(cached.status()).toBe(304);

    const errors = watchConsole(page);
    await openFixture(page, fixture);
    const digest = page.locator('.turn-digest').first();
    await expect(digest).toContainText('已完成 35秒');
    await expect(digest).not.toContainText('28秒');
    await page.screenshot({ path: path.join(artifacts, 'detail-refresh-duration-record.png') });

    recordDuration(fixture.id, turnId, 41_000);
    const changed = await request.get(`/api/sessions/${fixture.id}`, {
      headers: { ...headers, 'if-none-match': etag! },
    });
    expect(changed.status()).toBe(200);
    const changedBody = (await changed.json()) as SessionDetail;
    expect(changedBody.turns?.find((item) => item.id === turnId)?.durationMs).toBe(41_000);
    const changedEtag = changed.headers()['etag'];
    expect(changedEtag).toBeTruthy();
    expect(changedEtag).not.toBe(etag);

    await page.reload();
    await expect(page.locator('.turn-digest').first()).toContainText('已完成 41秒', { timeout: 20_000 });
    await expect(page.locator('.turn-digest').first()).not.toContainText('28秒');
    expect(errors).toEqual([]);
  });

  test('a never-opened historical session shows its newest reply from the tail without waiting for HTTP detail', async ({
    page,
    request,
  }) => {
    const fixture = makeFixture('历史首帧');
    appendRows(fixture, [
      userRow(fixture, '最后追问：历史首帧'),
      assistantRow(fixture, '最新回复：历史首帧无需等待 HTTP', `${fixture.id}-msg-latest`),
      titleRow(fixture, '历史首帧完成'),
    ]);
    await waitIndexed(request, fixture.id);
    let detailRequests = 0;
    const hold = gate();
    await page.route(
      (url) => url.pathname === `/api/sessions/${fixture.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (route.request().method() !== 'GET' || requestUrl.searchParams.has('after')) {
          await route.continue();
          return;
        }
        detailRequests += 1;
        await hold.promise;
        await fulfillFresh(route).catch(() => {});
      },
    );
    const errors = watchConsole(page);
    await withCompact(page, false);
    await page.goto(`/${TOKEN_QUERY}`);
    await expect(page.locator('.sidebar')).toBeVisible();
    await expandProjects(page);
    const row = page.locator(`.session-row[data-session-id="${fixture.id}"]`).first();
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.click();
    await expect(page).toHaveURL(new RegExp(`/session/${fixture.id}`));
    await expect(page.locator('.markdown', { hasText: '最新回复：历史首帧无需等待 HTTP' })).toBeVisible({
      timeout: 15_000,
    });
    expect(errors).toEqual([]);
    hold.release();
    await page.waitForTimeout(500);
    expect(detailRequests).toBe(0);
  });

  test('an unread historical session shows its latest reply first and acknowledges the mark without HTTP detail', async ({
    page,
    request,
  }) => {
    const fixture = makeFixture('未读首帧');
    appendRows(fixture, [
      userRow(fixture, '未读追问：未读首帧'),
      assistantRow(fixture, '最新未读回复：未读首帧无需等待 HTTP', `${fixture.id}-msg-unread-latest`),
      titleRow(fixture, '未读首帧完成'),
    ]);
    await waitIndexed(request, fixture.id);
    const marked = await request.post(`/api/sessions/${fixture.id}/unread`, {
      headers,
      data: { unread: true },
    });
    expect(marked.ok()).toBe(true);

    let detailRequests = 0;
    const hold = gate();
    await page.route(
      (url) => url.pathname === `/api/sessions/${fixture.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (route.request().method() !== 'GET' || requestUrl.searchParams.has('after')) {
          await route.continue();
          return;
        }
        detailRequests += 1;
        await hold.promise;
        await fulfillFresh(route).catch(() => {});
      },
    );
    const errors = watchConsole(page);
    try {
      await withCompact(page, false);
      await page.goto(`/${TOKEN_QUERY}`);
      await expect(page.locator('.sidebar')).toBeVisible();
      await expandProjects(page);
      const row = page.locator(`.session-row[data-session-id="${fixture.id}"]`).first();
      await expect(row).toBeVisible({ timeout: 15_000 });
      const dot = row.locator('.session-unread');
      await expect(dot).toBeVisible({ timeout: 15_000 });

      await row.click();
      await expect(page).toHaveURL(new RegExp(`/session/${fixture.id}`));
      await expect(page.locator('.markdown', { hasText: '最新未读回复：未读首帧无需等待 HTTP' })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.locator('.markdown', { hasText: '首轮旧回复：未读首帧' })).toBeVisible();
      await expect(dot).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      hold.release();
      await request
        .post(`/api/sessions/${fixture.id}/unread`, {
          headers,
          data: { unread: false },
        })
        .catch(() => {});
    }
    await page.waitForTimeout(500);
    await expect(page.locator('.markdown', { hasText: '最新未读回复：未读首帧无需等待 HTTP' })).toBeVisible();
    expect(detailRequests).toBe(0);
  });

  test('an unconfirmed cached unread session keeps its sidebar dot hidden until hello and confirmation settle', async ({
    page,
    request,
  }) => {
    const fixture = makeFixture('未读延迟握手');
    await waitIndexed(request, fixture.id);
    const marker = '首轮旧回复：未读延迟握手';
    const errors = watchConsole(page);
    await withCompact(page, false);

    // Warm both the history cache (painted by the legacy path before hello)
    // and the versioned tail cache, then mark the session unread.
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.markdown', { hasText: marker })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => hasCacheRecord(page, 'transcripts', 'id', fixture.id), { timeout: 10_000 }).toBe(true);
    await expect
      .poll(() => hasCacheRecord(page, 'tail-segments', 'sessionId', fixture.id), { timeout: 10_000 })
      .toBe(true);
    await clearCachedLists(page);
    const marked = await request.post(`/api/sessions/${fixture.id}/unread`, {
      headers,
      data: { unread: true },
    });
    expect(marked.ok()).toBe(true);
    expect(((await marked.json()) as { unreadContentOrder?: unknown }).unreadContentOrder).toBeTruthy();

    let releaseHello!: () => void;
    const helloGate = new Promise<void>((resolve) => {
      releaseHello = resolve;
    });
    let releaseConfirm!: () => void;
    const confirmGate = new Promise<void>((resolve) => {
      releaseConfirm = resolve;
    });
    let helloHeld = 0;
    let confirmHeld = 0;
    let watchSeen = false;
    type WsFrame = { type?: unknown; sessionId?: unknown; entries?: unknown; ids?: unknown };
    const touchesSession = (frame: WsFrame): boolean => {
      if (frame.sessionId === fixture.id) return true;
      return (
        frame.type === 'session_tail_ack' &&
        Array.isArray(frame.entries) &&
        frame.entries.some((entry) => (entry as { id?: unknown } | null)?.id === fixture.id)
      );
    };
    const isConfirmation = (frame: WsFrame): boolean =>
      touchesSession(frame) &&
      (frame.type === 'session_tail' || frame.type === 'session_tail_ack' || frame.type === 'session_tail_skip');
    await page.addInitScript(() => {
      const state = { sawDot: false, firstDotAt: null as number | null };
      (window as unknown as { __unreadDotProbe?: typeof state }).__unreadDotProbe = state;
      // The unread gate falls back to showing the dot after a 2s timeout when
      // hello or a tail confirmation never arrives. Hold the page clock at the
      // reload instant while the test keeps both in flight, so a slow runner
      // cannot trip that timeout before the assertions reach the handoff.
      const realNow = Date.now.bind(Date);
      const heldNow = realNow();
      let clockHeld = true;
      Date.now = () => (clockHeld ? heldNow : realNow());
      (window as unknown as { __unreadClock?: { release: () => void } }).__unreadClock = {
        release: () => {
          clockHeld = false;
        },
      };
      const scan = () => {
        if (state.sawDot || document.querySelector('.session-unread') === null) return;
        state.sawDot = true;
        state.firstDotAt = performance.now();
      };
      const start = () => {
        scan();
        new MutationObserver(scan).observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
        });
        const tick = () => {
          scan();
          window.requestAnimationFrame(tick);
        };
        window.requestAnimationFrame(tick);
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
      else start();
    });
    await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        const text = typeof message === 'string' ? message : message.toString('utf8');
        try {
          const frame = JSON.parse(text) as WsFrame;
          if (frame?.type === 'session_watch' && Array.isArray(frame.ids) && frame.ids.includes(fixture.id)) {
            watchSeen = true;
          }
        } catch {
          /* forward as is */
        }
        server.send(text);
      });
      server.onMessage((message) => {
        const text = typeof message === 'string' ? message : message.toString('utf8');
        let frame: WsFrame | null = null;
        try {
          frame = JSON.parse(text) as WsFrame;
        } catch {
          /* forward as is */
        }
        if (frame?.type === 'hello') {
          helloHeld += 1;
          void helloGate.then(() => ws.send(text));
          return;
        }
        if (frame && isConfirmation(frame)) {
          confirmHeld += 1;
          void confirmGate.then(() => ws.send(text));
          return;
        }
        ws.send(text);
      });
    });

    const readPosts: string[] = [];
    page.on('request', (outgoing) => {
      const url = new URL(outgoing.url());
      if (outgoing.method() !== 'POST' || url.pathname !== `/api/sessions/${fixture.id}/unread`) return;
      const body = outgoing.postDataJSON() as { unread?: unknown } | null;
      if (body?.unread === false) readPosts.push(outgoing.postData() ?? '');
    });
    const listResponse = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.request().method() === 'GET' && url.pathname === '/api/sessions';
    });
    const probe = () =>
      page.evaluate(
        () =>
          (window as unknown as { __unreadDotProbe?: { sawDot: boolean; firstDotAt: number | null } })
            .__unreadDotProbe ?? null,
      );
    const row = page.locator(`.session-row[data-session-id="${fixture.id}"]`).first();
    try {
      await page.reload();
      const listed = (await (await listResponse).json()) as Array<{
        id: string;
        unreadAt?: string;
        unreadContentOrder?: unknown;
      }>;
      const listedRow = Array.isArray(listed) ? listed.find((item) => item.id === fixture.id) : undefined;
      expect(listedRow?.unreadAt).toBeTruthy();
      expect(listedRow?.unreadContentOrder).toBeTruthy();

      // Pre-hello: the cached transcript is already on screen and the server
      // list delivered the unread mark, yet no dot may render. A fresh window
      // starts with every project collapsed.
      await expandProjects(page);
      await expect(row).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.markdown', { hasText: marker })).toBeVisible({ timeout: 15_000 });
      expect(helloHeld).toBe(1);
      await expect(row.locator('.session-unread')).toHaveCount(0);
      await expect(page.locator('.session-unread')).toHaveCount(0);
      expect(await probe()).toMatchObject({ sawDot: false, firstDotAt: null });
      await page.screenshot({ path: path.join(artifacts, 'session-tail-open-fix2-unconfirmed-hello-held.png') });

      // Hello processed but no confirmation delivered: still gated.
      releaseHello();
      await expect.poll(() => watchSeen, { timeout: 10_000 }).toBe(true);
      await expect.poll(() => confirmHeld, { timeout: 10_000 }).toBeGreaterThan(0);
      await expect(page.locator('.markdown', { hasText: marker })).toBeVisible({ timeout: 15_000 });
      await expect(row.locator('.session-unread')).toHaveCount(0);
      expect(readPosts).toHaveLength(0);
      expect(await probe()).toMatchObject({ sawDot: false, firstDotAt: null });
      await page.screenshot({ path: path.join(artifacts, 'session-tail-open-fix2-unconfirmed-confirm-held.png') });
      const during = (await (await request.get('/api/sessions?compact=1', { headers })).json()) as Array<{
        id: string;
        unreadAt?: string;
      }>;
      expect(during.find((item) => item.id === fixture.id)?.unreadAt).toBeTruthy();

      // Releasing the confirmation lets the normal settlement clear the mark.
      releaseConfirm();
      await expect
        .poll(
          async () => {
            const response = await request.get('/api/sessions?compact=1', { headers });
            const list = (await response.json()) as Array<{ id: string; unreadAt?: string }>;
            return list.find((item) => item.id === fixture.id)?.unreadAt ?? null;
          },
          { timeout: 10_000 },
        )
        .toBeNull();
      await expect.poll(() => readPosts.length, { timeout: 10_000 }).toBeGreaterThan(0);
      await expect(page.locator('.markdown', { hasText: marker })).toBeVisible();
      await expect(page.locator('.session-unread')).toHaveCount(0);
      expect(await probe()).toMatchObject({ sawDot: false, firstDotAt: null });
      expect(errors).toEqual([]);
      await page.screenshot({ path: path.join(artifacts, 'session-tail-open-fix2-after-confirm.png') });
    } finally {
      await page
        .evaluate(() => (window as unknown as { __unreadClock?: { release: () => void } }).__unreadClock?.release())
        .catch(() => {});
      releaseHello();
      releaseConfirm();
      await request
        .post(`/api/sessions/${fixture.id}/unread`, {
          headers,
          data: { unread: false },
        })
        .catch(() => {});
    }
  });

  test('an unread revisit shows the confirmed new turn folded from stale memory and later turns stay folded', async ({
    page,
    request,
  }) => {
    const older = createFixtureBase();
    writeRows(older, [
      userRow(older, '第一轮提问：旧内存'),
      assistantToolRow(older, `${older.id}-tool-old`),
      toolResultRow(older, `${older.id}-tool-old`),
      assistantRow(older, '首轮旧回复：旧内存', `${older.id}-msg-old`),
    ]);
    const other = makeFixture('切走目标');
    await waitIndexed(request, older.id);
    await waitIndexed(request, other.id);
    const frames = watchWebSocket(page);
    const errors = watchConsole(page);
    const olderRow = page.locator(`.session-row[data-session-id="${older.id}"]`).first();
    const otherRow = page.locator(`.session-row[data-session-id="${other.id}"]`).first();
    try {
      await withCompact(page, true);
      await page.goto(`/${TOKEN_QUERY}`);
      await expect(page.locator('.sidebar')).toBeVisible();
      await expandProjects(page);
      await expect(olderRow).toBeVisible({ timeout: 15_000 });
      await olderRow.click();
      await expect(page.locator('.markdown', { hasText: '首轮旧回复：旧内存' })).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.turn-digest').first()).toHaveAttribute('aria-expanded', 'false');

      // Switching away keeps the older window in this window's LRU memory.
      await otherRow.click();
      await expect(page.locator('.markdown', { hasText: '首轮旧回复：切走目标' })).toBeVisible({ timeout: 15_000 });

      // The unread turn lands on disk while the reader is elsewhere.
      await appendAndWaitBroadcast(page, frames, older, [
        userRow(older, '未读追问：旧内存'),
        assistantToolRow(older, `${older.id}-tool-new`),
        toolResultRow(older, `${older.id}-tool-new`),
        assistantRow(older, '最新未读回复：旧内存', `${older.id}-msg-new`),
        titleRow(older, '旧内存完成'),
      ]);
      const marked = await request.post(`/api/sessions/${older.id}/unread`, {
        headers,
        data: { unread: true },
      });
      expect(marked.ok()).toBe(true);
      await expect(olderRow.locator('.session-unread')).toBeVisible({ timeout: 15_000 });

      await olderRow.click();
      await expect(page).toHaveURL(new RegExp(`/session/${older.id}`));
      await expect(page.locator('.markdown', { hasText: '最新未读回复：旧内存' })).toBeVisible({ timeout: 15_000 });
      // The confirmed new turn stays folded like any finished standard turn;
      // the stale remembered turn is folded too and later turns cannot inherit
      // an expanded state.
      const digests = page.locator('.turn-digest');
      await expect(digests.last()).toHaveAttribute('aria-expanded', 'false', { timeout: 15_000 });
      await expect(
        page
          .locator('.focus-group')
          .filter({ has: page.locator('.turn-digest') })
          .last()
          .locator('.turn-segment'),
      ).toHaveCount(0);
      await expect(digests.first()).toHaveAttribute('aria-expanded', 'false');

      await appendAndWaitBroadcast(page, frames, older, [
        userRow(older, '同会话后续追问'),
        assistantToolRow(older, `${older.id}-tool-next`),
        toolResultRow(older, `${older.id}-tool-next`),
        assistantRow(older, '后续回复：不应自动展开', `${older.id}-msg-next`),
        titleRow(older, '旧内存后续完成'),
      ]);
      await expect(page.locator('.markdown', { hasText: '后续回复：不应自动展开' })).toBeVisible({ timeout: 20_000 });
      await expect(digests.last()).toHaveAttribute('aria-expanded', 'false');
      expect(errors).toEqual([]);
    } finally {
      await request.post(`/api/sessions/${older.id}/unread`, { headers, data: { unread: false } }).catch(() => {});
    }
  });
});
