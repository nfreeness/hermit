import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { E2E_SANDBOX_DIR } from './sandbox';
import { readToken } from './token';

/**
 * Visibility-driven subscription:
 * - a visible but unfocused window keeps reporting its active session with
 *   `focused: false` (content subscription stays, reading does not);
 * - a hidden window ignores high-frequency broadcasts and starts no list,
 *   detail, outline or subagent reads; returning visible catches up once and
 *   keeps the loaded window/scroll position.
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

function writeFixture(fixture: Fixture): void {
  fs.writeFileSync(fixture.file, `${fixture.rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function appendRow(fixture: Fixture, type: 'user' | 'assistant', text: string): void {
  fixture.counter += 1;
  fixture.clock += 1000;
  const uuid = `${fixture.id}-${type}-${fixture.counter}`;
  fixture.rows.push({
    type,
    sessionId: fixture.id,
    cwd: fixture.cwd,
    isSidechain: false,
    isMeta: false,
    uuid,
    ...(fixture.parent ? { parentUuid: fixture.parent } : {}),
    timestamp: new Date(fixture.clock).toISOString(),
    ...(type === 'user'
      ? { promptId: uuid, permissionMode: 'default', message: { role: 'user', content: text } }
      : {
          message: {
            id: `${fixture.id}-msg-${fixture.counter}`,
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text }],
          },
        }),
  });
  fixture.parent = uuid;
  writeFixture(fixture);
}

function writeSubagent(fixture: Fixture): void {
  const dir = path.join(PROJECT_DIR, fixture.id, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const promptUuid = `${fixture.id}-subagent-user`;
  const replyUuid = `${fixture.id}-subagent-assistant`;
  const timestamp = new Date(fixture.clock + 5000).toISOString();
  const base = {
    sessionId: fixture.id,
    cwd: fixture.cwd,
    isSidechain: true,
    isMeta: false,
    timestamp,
  };
  const rows = [
    {
      ...base,
      type: 'user',
      uuid: promptUuid,
      ...(fixture.parent ? { parentUuid: fixture.parent } : {}),
      promptId: promptUuid,
      permissionMode: 'default',
      message: { role: 'user', content: '检查项目结构' },
    },
    {
      ...base,
      type: 'assistant',
      uuid: replyUuid,
      parentUuid: promptUuid,
      message: {
        id: `${fixture.id}-subagent-msg`,
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: '子代理完成检查' }],
      },
    },
  ];
  fs.writeFileSync(path.join(dir, 'agent-1.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  fs.writeFileSync(
    path.join(dir, 'agent-1.meta.json'),
    `${JSON.stringify({
      agentType: 'general-purpose',
      description: '订阅子代理',
      toolUseId: 'tool-subagent-1',
      finished: true,
    })}\n`,
  );
}

function makeFixture(turns = 30): Fixture {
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
  for (let index = 0; index < turns; index += 1) {
    appendRow(fixture, 'user', index === 0 ? '订阅测试早期定位词' : `第 ${index + 1} 轮提问`);
    appendRow(fixture, 'assistant', index === 0 ? '早期回答保留' : `第 ${index + 1} 轮回答`);
  }
  return fixture;
}

async function waitForDetail(request: APIRequestContext, sessionId: string) {
  await expect
    .poll(
      async () => {
        const response = await request.get(`/api/sessions/${sessionId}`, { headers });
        return response.status();
      },
      { timeout: 25_000 },
    )
    .toBe(200);
}

interface SocketMock {
  sendToClient(frame: unknown): void;
  clientStates(): Array<Record<string, unknown>>;
}

async function installSocket(page: Page, options?: { stripViewSubscription?: boolean }): Promise<SocketMock> {
  let sendToClient: ((frame: unknown) => void) | null = null;
  const clientFrames: Array<Record<string, unknown>> = [];
  const rewriteServerFrame = (message: string | Buffer): string | Buffer => {
    if (!options?.stripViewSubscription) return message;
    try {
      const text = typeof message === 'string' ? message : message.toString('utf8');
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.type === 'hello' && Array.isArray(parsed.capabilities)) {
        parsed.capabilities = parsed.capabilities.filter((capability) => capability !== 'view_subscription');
        return JSON.stringify(parsed);
      }
    } catch {
      /* forward raw */
    }
    return message;
  };
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      try {
        const text = typeof message === 'string' ? message : message.toString('utf8');
        const parsed = JSON.parse(text) as Record<string, unknown>;
        clientFrames.push(parsed);
        if (parsed.type === 'abort') return;
      } catch {
        /* forward raw */
      }
      server.send(message);
    });
    server.onMessage((message) => {
      ws.send(rewriteServerFrame(message));
    });
    sendToClient = (frame) => ws.send(JSON.stringify(frame));
  });
  return {
    sendToClient(frame) {
      if (!sendToClient) throw new Error('websocket route is not ready');
      sendToClient(frame);
    },
    clientStates: () => clientFrames.filter((frame) => frame.type === 'client_state'),
  };
}

async function installPageState(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let visible = true;
    let focused = true;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (visible ? 'visible' : 'hidden'),
    });
    Object.defineProperty(document, 'hasFocus', {
      configurable: true,
      value: () => focused,
    });
    (window as unknown as { __setPageState: (visible: boolean, focused: boolean) => void }).__setPageState = (
      nextVisible,
      nextFocused,
    ) => {
      const visibilityChanged = visible !== nextVisible;
      const hadFocus = focused;
      visible = nextVisible;
      focused = nextFocused;
      if (visibilityChanged) document.dispatchEvent(new Event('visibilitychange'));
      else if (hadFocus && !focused) window.dispatchEvent(new Event('blur'));
      else if (!hadFocus && focused) window.dispatchEvent(new Event('focus'));
    };
  });
}

test('unfocused visible window keeps its subscription; hidden window skips pulls and catches up once', async ({
  page,
  request,
}) => {
  const fixture = makeFixture();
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
    await installPageState(page);
    const mock = await installSocket(page);
    const requests: string[] = [];
    page.on('request', (outgoing) => {
      const url = new URL(outgoing.url());
      if (outgoing.method() === 'GET' && url.pathname.startsWith('/api/')) {
        requests.push(`${url.pathname}${url.search}`);
      }
    });

    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.messages')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.markdown', { hasText: '第 30 轮回答' })).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(
        async () =>
          mock.clientStates().some((frame) => {
            const capabilities = frame.capabilities;
            return (
              frame.visible === true &&
              frame.sessionId === fixture.id &&
              Array.isArray(capabilities) &&
              capabilities.includes('view_subscription')
            );
          }),
        { timeout: 10_000 },
      )
      .toBe(true);

    // Visible but unfocused: the active session stays reported, only `focused`
    // flips, so live content remains subscribed while unread/coverage does not.
    await page.evaluate(() => {
      (window as unknown as { __setPageState: (visible: boolean, focused: boolean) => void }).__setPageState(
        true,
        false,
      );
    });
    await expect
      .poll(
        async () => {
          const states = mock.clientStates();
          const last = states[states.length - 1];
          return last?.visible === true && last?.sessionId === fixture.id && last?.focused === false;
        },
        { timeout: 5_000 },
      )
      .toBe(true);

    const rowCount = () => page.locator('.message-list [data-timeline-key]').count();
    const scrollTop = () => page.locator('.messages').evaluate((node) => Math.round((node as HTMLElement).scrollTop));
    const rowsBefore = await rowCount();
    await page.locator('.messages').evaluate((node) => {
      (node as HTMLElement).scrollTop = 0;
    });
    await page.waitForTimeout(200);
    const topBefore = await scrollTop();

    // Hide, then let an older server or a race deliver high-frequency frames
    // that the hidden page must ignore without any background pulls.
    await page.evaluate(() => {
      (window as unknown as { __setPageState: (visible: boolean, focused: boolean) => void }).__setPageState(
        false,
        false,
      );
    });
    await expect
      .poll(
        async () => {
          const states = mock.clientStates();
          const last = states[states.length - 1];
          return last?.visible === false && last?.sessionId === null;
        },
        { timeout: 5_000 },
      )
      .toBe(true);
    const listSummary = async () => {
      const response = await request.get('/api/sessions?compact=1', { headers });
      if (!response.ok()) return null;
      const listed = (await response.json()) as Array<{ id: string; messageCount: number }>;
      return listed.find((session) => session.id === fixture.id) ?? null;
    };
    const beforeCount = (await listSummary())?.messageCount ?? -1;
    requests.length = 0;
    // Real transcript growth plus high-frequency frames a hidden page must
    // ignore: the server skips broadcasts and the client starts no reads.
    appendRow(fixture, 'user', '隐藏期间新增提问');
    appendRow(fixture, 'assistant', '隐藏期间新增回复');
    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/sessions/${fixture.id}?limit=10`, { headers });
          if (!response.ok()) return false;
          return (await response.text()).includes('隐藏期间新增回复');
        },
        { timeout: 25_000 },
      )
      .toBe(true);
    // Wait for the read model to finish parsing and emit its hidden-period
    // broadcast before returning visible, so the post-return list read below
    // measures only the visible catch-up (a late live broadcast is legitimate
    // and would start its own ETag read).
    await expect
      .poll(async () => (await listSummary())?.messageCount ?? -1, { timeout: 25_000 })
      .toBeGreaterThan(beforeCount);
    // A subagent transcript is written while hidden. The real server watcher
    // broadcasts `subagents_changed`, which this hidden connection skips; the
    // visible catch-up must still refetch the active conversation's subagents.
    writeSubagent(fixture);
    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/sessions/${fixture.id}/subagents`, { headers });
          if (!response.ok()) return 0;
          return ((await response.json()) as unknown[]).length;
        },
        { timeout: 25_000 },
      )
      .toBeGreaterThan(0);
    await page.waitForTimeout(1100);
    mock.sendToClient({ type: 'sessions_changed', revision: 9_999_999, ids: [fixture.id] });
    mock.sendToClient({
      type: 'session_activity',
      sessionId: fixture.id,
      activity: { kind: 'waiting', reason: 'model' },
    });
    await page.waitForTimeout(700);
    expect(requests, 'hidden page must start no API reads').toEqual([]);
    expect(await rowCount()).toBe(rowsBefore);
    await expect(page.locator('.message-list').getByText('隐藏期间新增回复', { exact: false })).toHaveCount(0);

    // Returning visible runs one list catch-up, reconfirms the tail and merges
    // the missed rows while keeping the loaded window and scroll position.
    await page.evaluate(() => {
      (window as unknown as { __setPageState: (visible: boolean, focused: boolean) => void }).__setPageState(
        true,
        true,
      );
    });
    await expect
      .poll(async () => requests.filter((url) => url.startsWith('/api/sessions?')).length, { timeout: 10_000 })
      .toBe(1);
    await expect(page.locator('.message-list').getByText('隐藏期间新增回复', { exact: false })).toHaveCount(1, {
      timeout: 10_000,
    });
    await expect
      .poll(() => requests.filter((url) => url === `/api/sessions/${fixture.id}/subagents`).length, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(400);
    expect(requests.filter((url) => url.startsWith('/api/sessions?')).length).toBe(1);
    expect(await rowCount()).toBeGreaterThan(rowsBefore);
    expect(await scrollTop()).toBe(topBefore);
    await expect(page.locator('.message-list').getByText('订阅测试早期定位词', { exact: false }).first()).toBeVisible();

    const artifactDir = process.env.VIEW_SUBSCRIPTION_ARTIFACT_DIR;
    if (artifactDir) {
      fs.mkdirSync(artifactDir, { recursive: true });
      await page.screenshot({ path: path.join(artifactDir, 'view-subscription-resumed.png') });
    }
  } finally {
    await page.close().catch(() => {});
    fs.rmSync(fixture.file, { force: true });
    fs.rmSync(path.join(PROJECT_DIR, fixture.id), { recursive: true, force: true });
  }
});

test('persisted pageshow, visibilitychange and native resume coalesce into one catch-up', async ({ page, request }) => {
  const fixture = makeFixture(4);
  try {
    await waitForDetail(request, fixture.id);
    await installPageState(page);
    const mock = await installSocket(page);
    const requests: string[] = [];
    page.on('request', (outgoing) => {
      const url = new URL(outgoing.url());
      if (outgoing.method() === 'GET' && url.pathname.startsWith('/api/')) {
        requests.push(`${url.pathname}${url.search}`);
      }
    });
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.messages')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.markdown', { hasText: '第 4 轮回答' })).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(
        async () =>
          mock.clientStates().some((frame) => {
            const capabilities = frame.capabilities;
            return (
              frame.visible === true &&
              frame.sessionId === fixture.id &&
              Array.isArray(capabilities) &&
              capabilities.includes('view_subscription')
            );
          }),
        { timeout: 10_000 },
      )
      .toBe(true);
    const rowCount = () => page.locator('.message-list [data-timeline-key]').count();
    const rowsBefore = await rowCount();
    requests.length = 0;
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      window.dispatchEvent(new Event('hermit:resume'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect
      .poll(async () => requests.filter((url) => url.startsWith('/api/sessions?')).length, { timeout: 10_000 })
      .toBe(1);
    await page.waitForTimeout(500);
    expect(requests.filter((url) => url.startsWith('/api/sessions?')).length).toBe(1);
    expect(await rowCount()).toBe(rowsBefore);
    await expect(page.locator('.markdown', { hasText: '第 4 轮回答' })).toBeVisible();
  } finally {
    await page.close().catch(() => {});
    fs.rmSync(fixture.file, { force: true });
  }
});

test('a hidden turn_end still settles the active conversation in a non-chat view', async ({ page, request }) => {
  const fixture = makeFixture(4);
  try {
    await waitForDetail(request, fixture.id);
    await installPageState(page);
    const mock = await installSocket(page);
    const requests: string[] = [];
    page.on('request', (outgoing) => {
      const url = new URL(outgoing.url());
      if (outgoing.method() === 'GET' && url.pathname.startsWith('/api/')) {
        requests.push(`${url.pathname}${url.search}`);
      }
    });
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.messages')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.markdown', { hasText: '第 4 轮回答' })).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(
        async () => {
          const capabilities = mock.clientStates().at(-1)?.capabilities;
          return Array.isArray(capabilities) && capabilities.includes('view_subscription');
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    // Keep the conversation active while the chat view is not on screen.
    await page.locator('.app-rail button[aria-label="设置"]').click();
    await expect(page.locator('.message-list')).toBeHidden({ timeout: 5_000 });
    await page.evaluate(() => {
      (window as unknown as { __setPageState: (visible: boolean, focused: boolean) => void }).__setPageState(
        false,
        false,
      );
    });
    await expect
      .poll(
        async () => {
          const states = mock.clientStates();
          const last = states[states.length - 1];
          return last?.visible === false && last?.sessionId === null;
        },
        { timeout: 5_000 },
      )
      .toBe(true);
    await page.waitForTimeout(400);
    requests.length = 0;

    // The active turn ends while hidden and while the chat view is closed.
    mock.sendToClient({
      type: 'turn_end',
      sessionId: fixture.id,
      runId: 'hidden-turn-end-run',
      aborted: false,
      preview: '完成',
    });
    await page.waitForTimeout(300);
    expect(requests, 'hidden turn_end must not read while hidden').toEqual([]);

    await page.evaluate(() => {
      (window as unknown as { __setPageState: (visible: boolean, focused: boolean) => void }).__setPageState(
        true,
        true,
      );
    });
    await expect
      .poll(
        () =>
          requests.filter(
            (url) => url === `/api/sessions/${fixture.id}` || url.startsWith(`/api/sessions/${fixture.id}?`),
          ).length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);
  } finally {
    await page.close().catch(() => {});
    fs.rmSync(fixture.file, { force: true });
  }
});

test('an older server without view_subscription keeps the focus-gated client_state report', async ({
  page,
  request,
}) => {
  const fixture = makeFixture(4);
  try {
    await waitForDetail(request, fixture.id);
    await installPageState(page);
    const mock = await installSocket(page, { stripViewSubscription: true });
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.messages')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.markdown', { hasText: '第 4 轮回答' })).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(
        async () => {
          const states = mock.clientStates();
          const last = states[states.length - 1];
          return (
            last?.visible === true &&
            last?.sessionId === fixture.id &&
            Array.isArray(last?.capabilities) &&
            last.capabilities.includes('session_tail')
          );
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    const connected = mock.clientStates().at(-1)!;
    expect(connected.capabilities).not.toContain('view_subscription');
    expect('focused' in connected).toBe(false);
    const before = mock.clientStates().length;
    await page.evaluate(() => {
      (window as unknown as { __setPageState: (visible: boolean, focused: boolean) => void }).__setPageState(
        true,
        false,
      );
    });
    await expect
      .poll(
        async () => {
          const states = mock.clientStates();
          if (states.length <= before) return false;
          const last = states[states.length - 1];
          return last?.visible === true && last?.sessionId === null && !('focused' in last);
        },
        { timeout: 5_000 },
      )
      .toBe(true);
  } finally {
    await page.close().catch(() => {});
    fs.rmSync(fixture.file, { force: true });
  }
});
