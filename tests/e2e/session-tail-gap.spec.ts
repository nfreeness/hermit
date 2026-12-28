import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { SessionDetail } from '@hermit/protocol';
import { withCompact } from './display';
import { E2E_SANDBOX_DIR } from './sandbox';
import { readToken } from './token';

/**
 * A tail push whose `before` anchor lies past the loaded window is bridged
 * automatically: the client keeps the old window, fetches the rows after its
 * last server row, and merges the waiting tail instead of stranding the reader
 * on a manual refresh bar.
 */
const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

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

function appendTurn(fixture: Fixture, marker: string, body: string): void {
  fixture.turn += 1;
  fixture.counter += 1;
  const userUuid = `${fixture.id}-u-${fixture.counter}`;
  const user: Row = {
    ...baseRow(fixture, 'user', userUuid),
    promptId: userUuid,
    permissionMode: 'default',
    message: { role: 'user', content: `尾窗第 ${fixture.turn} 轮提问 ${marker}` },
  };
  fixture.parent = userUuid;

  fixture.counter += 1;
  const assistantUuid = `${fixture.id}-a-${fixture.counter}`;
  const assistant: Row = {
    ...baseRow(fixture, 'assistant', assistantUuid),
    message: {
      id: `${fixture.id}-msg-${fixture.counter}`,
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: `尾窗第 ${fixture.turn} 轮回复 ${marker} ${body}` }],
    },
  };
  fixture.parent = assistantUuid;
  fs.appendFileSync(fixture.file, `${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`);
}

function makeLongFixture(marker: string, turns: number, bodyBytes: number): Fixture {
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
  const body = 'x'.repeat(bodyBytes);
  for (let turn = 1; turn <= turns; turn += 1) appendTurn(fixture, marker, body);
  return fixture;
}

async function waitIndexed(request: APIRequestContext, id: string): Promise<string> {
  let cursor = '';
  await expect
    .poll(
      async () => {
        const response = await request.get(`/api/sessions/${id}?limit=2`, { headers });
        if (!response.ok()) return response.status();
        const detail = (await response.json()) as SessionDetail;
        const last = detail.items[detail.items.length - 1];
        if (last) cursor = last.id;
        return 200;
      },
      { timeout: 25_000 },
    )
    .toBe(200);
  expect(cursor).not.toBe('');
  return cursor;
}

function watchConsole(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Count tail frames for one fixture while forwarding the live socket unchanged. */
async function installTailProbe(page: Page, sessionId: string): Promise<{ tailFrames: () => number }> {
  let tailFrames = 0;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const text = typeof message === 'string' ? message : message.toString('utf8');
      try {
        const frame = JSON.parse(text) as { type?: unknown; sessionId?: unknown };
        if (frame?.type === 'session_tail' && frame.sessionId === sessionId) tailFrames += 1;
      } catch {
        /* forward raw */
      }
      ws.send(message);
    });
  });
  return { tailFrames: () => tailFrames };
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
        return listed.filter((session) => ids.includes(session.id)).length;
      },
      { timeout: 20_000 },
    )
    .toBe(0);
});

test('a tail push past the loaded window is bridged automatically without a refresh bar', async ({ page, request }) => {
  const marker = randomUUID().slice(0, 8);
  const fixture = makeLongFixture(marker, 12, 40 * 1024);
  const errors = watchConsole(page);
  const cursor = await waitIndexed(request, fixture.id);
  const probe = await installTailProbe(page, fixture.id);
  const detailRequests: string[] = [];
  page.on('request', (outgoing) => {
    const url = new URL(outgoing.url());
    if (outgoing.method() === 'GET' && url.pathname === `/api/sessions/${fixture.id}`) {
      detailRequests.push(url.toString());
    }
  });

  await withCompact(page, false);
  await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
  await expect(page.locator('.markdown', { hasText: `尾窗第 12 轮回复 ${marker}` })).toBeVisible({
    timeout: 30_000,
  });
  // Wait for the active watch to confirm and deliver its first tail frame
  // before appending; the gap bug only occurs on the live tail path.
  await expect.poll(() => probe.tailFrames(), { timeout: 15_000 }).toBeGreaterThan(0);
  const beforeRequests = detailRequests.filter((url) => url.includes('before=')).length;
  const afterBefore = detailRequests.length;

  const body = 'y'.repeat(40 * 1024);
  for (let turn = 0; turn < 12; turn += 1) appendTurn(fixture, marker, body);
  const newest = `尾窗第 24 轮回复 ${marker}`;
  const oldWindowRow = `尾窗第 6 轮回复 ${marker}`;

  // The gap is bridged from the loaded window's last server row, not by
  // replacing or reloading the whole window.
  await expect
    .poll(() => detailRequests.some((url) => new URL(url).searchParams.get('after') === cursor), { timeout: 30_000 })
    .toBe(true);
  await expect(page.locator('.markdown', { hasText: newest })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.markdown', { hasText: oldWindowRow })).toBeVisible();
  expect(detailRequests.filter((url) => url.includes('before=')).length).toBe(beforeRequests);
  expect(detailRequests.slice(afterBefore).some((url) => url.includes('before='))).toBe(false);
  await expect(page.locator('[data-content-gap]')).toHaveCount(0);
  await expect(page.getByText('有新内容尚未合并')).toHaveCount(0);
  expect(errors).toEqual([]);
  await page.screenshot({ path: path.join(artifacts, 'session-tail-gap-bridged.png') });
});
