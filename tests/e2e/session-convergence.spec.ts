import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { withCompact } from './display';
import { E2E_SANDBOX_DIR } from './sandbox';
import { readToken } from './token';

/**
 * A session whose newest assistant row exceeds the tail single-row limit must
 * still open on the newest content: the tail read falls back to bounded HTTP
 * detail, shows a truncated preview with a load-full action, and stays fresh
 * across session switches and unread acknowledgement.
 */
const token = readToken();
const headers = { authorization: `Bearer ${token}` };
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
  parent: string | null;
  clock: number;
  counter: number;
  turn: number;
}

const fixtures = new Set<Fixture>();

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

function appendTurn(fixture: Fixture, prompt: string, reply: string): void {
  fixture.turn += 1;
  fixture.counter += 1;
  const userUuid = `${fixture.id}-u-${fixture.counter}`;
  const user: Row = {
    ...baseRow(fixture, 'user', userUuid),
    promptId: userUuid,
    permissionMode: 'default',
    message: { role: 'user', content: prompt },
  };
  fixture.parent = userUuid;

  fixture.counter += 1;
  const assistantUuid = `${fixture.id}-a-${fixture.counter}`;
  const assistant: Row = {
    ...baseRow(fixture, 'assistant', assistantUuid),
    message: {
      id: `${fixture.id}-msg-${fixture.counter}`,
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: reply }],
    },
  };
  fixture.parent = assistantUuid;
  fs.appendFileSync(fixture.file, `${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`);
}

function makeOversizedFixture(marker: string, headMarker: string, midMarker: string, tailMarker: string): Fixture {
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  const id = randomUUID();
  const fixture: Fixture = {
    id,
    file: path.join(PROJECT_DIR, `${id}.jsonl`),
    cwd: repoRoot,
    parent: null,
    clock: Date.UTC(2026, 11, 20, 8, 0),
    counter: 0,
    turn: 0,
  };
  fixtures.add(fixture);
  fs.writeFileSync(fixture.file, '');
  appendTurn(fixture, `第 1 轮提问 ${marker}`, `第 1 轮回复 ${marker}`);
  appendTurn(fixture, `第 2 轮提问 ${marker}`, `第 2 轮回复 ${marker}`);
  // A single assistant row of ~760 KiB triggers the tail oversized skip and
  // exercises the bounded fallback, middle truncation and slice reassembly.
  const fill1 = 'x'.repeat(400 * 1024);
  const fill2 = 'y'.repeat(360 * 1024);
  const reply = `${headMarker}\n\n${fill1}\n\n${midMarker}\n\n${fill2}\n\n${tailMarker}`;
  appendTurn(fixture, `第 3 轮提问 ${marker}`, reply);
  return fixture;
}

function makeStateFixture(): Fixture {
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  const id = randomUUID();
  const fixture: Fixture = {
    id,
    file: path.join(PROJECT_DIR, `${id}.jsonl`),
    cwd: repoRoot,
    parent: null,
    clock: Date.UTC(2026, 11, 20, 8, 0),
    counter: 0,
    turn: 0,
  };
  fixtures.add(fixture);
  const toolId = `${id}-tool`;
  const rows: Row[] = [];
  const push = (row: Row) => {
    rows.push(row);
    fixture.parent = String(row.uuid);
  };
  const userUuid = `${id}-u-1`;
  push({
    ...baseRow(fixture, 'user', userUuid),
    promptId: userUuid,
    permissionMode: 'default',
    message: { role: 'user', content: '状态平面提问' },
  });
  push({
    ...baseRow(fixture, 'assistant', `${id}-a-1`),
    message: {
      id: `${id}-msg-1`,
      model: 'claude-sonnet-4-5',
      content: [{ type: 'tool_use', id: toolId, name: 'Read', input: { file_path: 'README.md' } }],
    },
  });
  push({
    ...baseRow(fixture, 'user', `${id}-r-1`),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'read ok' }] },
  });
  push({
    ...baseRow(fixture, 'assistant', `${id}-a-2`),
    message: {
      id: `${id}-msg-2`,
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: '状态平面回答' }],
    },
  });
  fs.writeFileSync(fixture.file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return fixture;
}

async function waitIndexed(request: APIRequestContext, id: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const response = await request.get(`/api/sessions/${id}?limit=2`, { headers });
        return response.ok() ? 200 : response.status();
      },
      { timeout: 30_000 },
    )
    .toBe(200);
}

function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test.afterEach(async ({ request }) => {
  for (const fixture of fixtures) {
    fs.rmSync(fixture.file, { force: true });
    await request
      .post(`/api/sessions/${fixture.id}/unread`, { headers, data: { unread: false } })
      .catch(() => undefined);
  }
  const ids = [...fixtures].map((fixture) => fixture.id);
  fixtures.clear();
  if (ids.length === 0) return;
  await expect
    .poll(
      async () => {
        const response = await request.get('/api/sessions?compact=1', { headers });
        if (!response.ok()) return -1;
        const listed = (await response.json()) as Array<{ id: string }>;
        return listed.filter((session) => ids.includes(session.id)).length;
      },
      { timeout: 25_000 },
    )
    .toBe(0);
});

test('an oversized newest row opens bounded, survives switching and clears unread', async ({ page, request }) => {
  const marker = randomUUID().slice(0, 8);
  const headMarker = `最近回复 ${marker} 开头`;
  const midMarker = `最近回复 ${marker} 中段`;
  const tailMarker = `最近回复 ${marker} 结尾`;
  const fixture = makeOversizedFixture(marker, headMarker, midMarker, tailMarker);
  const errors = watchConsole(page);
  await waitIndexed(request, fixture.id);
  await withCompact(page, false);

  // Open through the app while the socket is already online so the session
  // takes the tail-first path rather than a pre-hello full page load.
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  const fixtureRow = page.locator(`.session-row[data-session-id="${fixture.id}"]`);
  if ((await fixtureRow.count()) === 0) {
    await page.getByRole('button', { name: 'Hermit', exact: true }).first().click();
  }
  await expect(fixtureRow).toBeVisible({ timeout: 30_000 });
  await fixtureRow.click();
  await expect(fixtureRow).toHaveClass(/active/);
  await expect(page.locator('.markdown', { hasText: headMarker }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('内容较长，已截断显示').first()).toBeVisible();
  // The bounded preview keeps the ends and omits the middle.
  await expect(page.getByText(midMarker)).toHaveCount(0);

  // Loading the full item replaces the truncated copy in place.
  await page.getByRole('button', { name: '加载完整内容' }).first().click();
  await expect(page.getByText('内容较长，已截断显示')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText(midMarker).first()).toBeVisible({ timeout: 30_000 });

  // Switching away and back must still show the newest content.
  const otherRow = page.locator(`.session-row:not([data-session-id="${fixture.id}"])`).first();
  await expect(otherRow).toBeVisible();
  await otherRow.click();
  await expect(page.locator(`.session-row[data-session-id="${fixture.id}"]`)).not.toHaveClass(/active/);
  await page.locator(`.session-row[data-session-id="${fixture.id}"]`).click();
  await expect(page.locator(`.session-row[data-session-id="${fixture.id}"]`)).toHaveClass(/active/);
  await expect(page.locator('.markdown', { hasText: headMarker }).first()).toBeVisible({ timeout: 30_000 });

  // A confirmed window that is marked unread while away refreshes the newest
  // content when opened and clears the mark.
  await otherRow.click();
  await expect(page.locator(`.session-row[data-session-id="${fixture.id}"]`)).not.toHaveClass(/active/);
  await request.post(`/api/sessions/${fixture.id}/unread`, { headers, data: { unread: true } });
  const row = page.locator(`.session-row[data-session-id="${fixture.id}"]`);
  await expect(row.locator('.session-unread')).toBeVisible();
  await row.click();
  await expect(row).toHaveClass(/active/);
  await expect(row.locator('.session-unread')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator('.markdown', { hasText: headMarker }).first()).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});

test('an independent state frame updates the finished turn digest without a content frame', async ({
  page,
  request,
}) => {
  const fixture = makeStateFixture();
  await waitIndexed(request, fixture.id);
  const detailResponse = await request.get(`/api/sessions/${fixture.id}`, { headers });
  expect(detailResponse.status()).toBe(200);
  const detail = (await detailResponse.json()) as { turns?: Array<{ id: string }> };
  const turnId = detail.turns?.[0]?.id;
  expect(turnId).toBeTruthy();

  let sendRaw: ((payload: string) => void) | null = null;
  let orderEpoch = '';
  type CapturedStateFrame = {
    sessionId?: string;
    epoch?: string;
    stateOrder?: { epoch: string; ms: number; seq: number };
    summary?: Record<string, unknown>;
  };
  let latestState: CapturedStateFrame | null = null;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    sendRaw = (payload) => ws.send(payload);
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      try {
        const text = typeof message === 'string' ? message : message.toString('utf8');
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed.type === 'hello' && typeof parsed.orderEpoch === 'string') orderEpoch = parsed.orderEpoch;
        if (parsed.type === 'session_tail_state' && parsed.sessionId === fixture.id) {
          latestState = parsed as CapturedStateFrame;
        }
      } catch {
        /* forward as-is */
      }
      ws.send(message);
    });
  });

  await withCompact(page, false);
  await page.goto(`/session/${fixture.id}?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.markdown', { hasText: '状态平面回答' })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => latestState !== null && orderEpoch.length > 0, { timeout: 15_000 }).toBe(true);
  await expect.poll(() => sendRaw !== null, { timeout: 10_000 }).toBe(true);
  // Narrowing from the outer flow does not see the WebSocket callbacks' writes.
  const base = latestState as CapturedStateFrame | null;
  const send = sendRaw as ((payload: string) => void) | null;
  if (!base || !send) throw new Error('the socket state frame was not captured');
  const stateOrder = {
    epoch: orderEpoch,
    ms: Math.max(base.stateOrder?.ms ?? 0, Date.now()) + 5_000,
    seq: 1,
  };
  // No content frame accompanies this update: only the independent state
  // plane carries the final worked time, and the finished digest adopts it.
  send(
    JSON.stringify({
      type: 'session_tail_state',
      sessionId: fixture.id,
      epoch: orderEpoch,
      stateOrder,
      ...(base.summary ? { summary: base.summary } : {}),
      tasksComplete: true,
      turnState: {
        turnId,
        phase: 'completed',
        workedMs: 2_158_000,
        updatedAt: Date.now(),
      },
    }),
  );
  await expect(page.locator('.turn-digest').first()).toContainText('已完成 35分58秒', { timeout: 15_000 });
});
