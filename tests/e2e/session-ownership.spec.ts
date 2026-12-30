import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Page, type Route } from '@playwright/test';
import type {
  SessionChanges,
  SessionControl,
  SessionControlForkPlan,
  SessionDetail,
  SessionSummary,
  QueueState,
} from '@hermit/protocol';
import { SESSION_IDS } from './corpus';
import { readToken } from './token';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

const FORK_FULL: SessionControlForkPlan = { mode: 'full', token: 'tok-full' };
const FORK_LAST: SessionControlForkPlan = { mode: 'last-completed-turn', token: 'tok-last' };
const FORK_NONE: SessionControlForkPlan = { mode: 'none', token: 'tok-none' };

function background(
  phase: 'running' | 'blocked' | 'finished',
  action: 'stop' | 'release',
  fork?: SessionControlForkPlan,
  revision = 'r1',
): SessionControl {
  return { holder: 'background', phase, action, ...(fork ? { fork } : {}), revision };
}

function external(
  phase: 'running' | 'waiting' | 'background' | 'idle',
  fork?: SessionControlForkPlan,
  revision = 'r1',
): SessionControl {
  return { holder: 'external', phase, ...(fork ? { fork } : {}), revision };
}

const LAST_TOOLTIP = '从上一轮已完成对话创建新会话；当前未结束的一轮、未回答的问题和未批准的权限不会带入。';
const FULL_TOOLTIP = '复制完整对话创建新会话。';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface ControlMock {
  control: SessionControl | null;
  controlRequests: Array<{ action: string; expectedRevision: string }>;
  forkRequests: Array<Record<string, unknown>>;
  listRequests: number;
  detailRequests: number;
  controlHandler?: (body: { action: 'stop' | 'release'; expectedRevision: string }, route: Route) => Promise<void>;
  forkHandler?: (body: Record<string, unknown>, route: Route) => Promise<void>;
}

async function fulfillJson(route: Route, response: Awaited<ReturnType<Route['fetch']>>, body: unknown): Promise<void> {
  const responseHeaders: Record<string, string> = {
    ...response.headers(),
    'content-type': 'application/json',
  };
  delete responseHeaders['content-length'];
  delete responseHeaders.etag;
  delete responseHeaders['content-encoding'];
  await route.fulfill({ status: response.status(), headers: responseHeaders, body: JSON.stringify(body) });
}

async function mockControl(page: Page, sessionId: string, initial: SessionControl | null): Promise<ControlMock> {
  const mock: ControlMock = {
    control: initial,
    controlRequests: [],
    forkRequests: [],
    listRequests: 0,
    detailRequests: 0,
  };
  const patchSummary = <T extends Pick<SessionSummary, 'control'>>(summary: T): T => {
    const next = { ...summary };
    if (mock.control) next.control = mock.control;
    else delete next.control;
    return next;
  };

  await page.route(
    (url) =>
      url.pathname === '/api/sessions' ||
      url.pathname === '/api/sessions/changes' ||
      url.pathname === `/api/sessions/${sessionId}`,
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'POST' && url.pathname === '/api/sessions/changes') {
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const changes = (await response.json()) as SessionChanges;
        changes.sessions = changes.sessions.map((session) =>
          session.id === sessionId ? patchSummary(session) : session,
        );
        await fulfillJson(route, response, changes);
        return;
      }
      if (request.method() !== 'GET') return route.continue();
      if (url.pathname === '/api/sessions') {
        mock.listRequests += 1;
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const sessions = (await response.json()) as SessionSummary[];
        await fulfillJson(
          route,
          response,
          sessions.map((session) => (session.id === sessionId ? patchSummary(session) : session)),
        );
        return;
      }
      if (url.pathname === `/api/sessions/${sessionId}`) {
        mock.detailRequests += 1;
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const detail = (await response.json()) as SessionDetail;
        detail.summary = patchSummary(detail.summary);
        await fulfillJson(route, response, detail);
        return;
      }
      return route.continue();
    },
  );

  await page.route(`**/api/sessions/${sessionId}/control`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = (route.request().postDataJSON() ?? {}) as { action: 'stop' | 'release'; expectedRevision: string };
    mock.controlRequests.push(body);
    if (mock.controlHandler) {
      await mock.controlHandler(body, route);
      return;
    }
    mock.control = null;
    await route.fulfill({ json: { ok: true, sessionId, control: null } });
  });

  await page.route(`**/api/sessions/${sessionId}/fork`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    mock.forkRequests.push(body);
    if (mock.forkHandler) {
      await mock.forkHandler(body, route);
      return;
    }
    await route.continue();
  });

  return mock;
}

async function injectQueue(page: Page, queue: QueueState): Promise<void> {
  await page.routeWebSocket(/\/ws\?ticket=/, (ws) => {
    const server = ws.connectToServer();
    let sent = false;
    const send = () => {
      if (sent) return;
      sent = true;
      ws.send(JSON.stringify({ type: 'queue_state', state: queue }));
    };
    ws.onMessage((message) => {
      server.send(message);
      setTimeout(send, 120);
    });
    server.onMessage((message) => ws.send(message));
  });
}

async function openControlled(page: Page, sessionId: string): Promise<void> {
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.session-hold-card')).toBeVisible();
}

async function isPinned(request: APIRequestContext, sessionId: string): Promise<boolean> {
  const sessions = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
  return Boolean(sessions.find((session) => session.id === sessionId)?.pinnedAt);
}

async function pin(request: APIRequestContext, sessionId: string, pinned: boolean): Promise<void> {
  const response = await request.post(`/api/sessions/${sessionId}/pin`, { headers, data: { pinned } });
  expect(response.ok()).toBeTruthy();
}

function queueItem(id: string, sessionId: string, text: string) {
  return {
    id,
    sessionId,
    cwd: process.cwd(),
    text,
    imageIds: [],
    permissionMode: 'default' as const,
    createdAt: '2026-12-01T00:00:00.000Z',
  };
}

test('background/running 显示停止、安全分叉与 tooltip，并隐藏消息级和完整分叉入口', async ({ page }) => {
  const sessionId = SESSION_IDS.group;
  const mock = await mockControl(page, sessionId, background('running', 'stop', FORK_LAST));
  await openControlled(page, sessionId);

  const card = page.locator('.session-hold-card');
  await expect(card).toHaveAttribute('data-phase', 'background-running');
  await expect(card).toHaveAttribute('data-state', 'main');
  await expect(card.locator('.session-hold-title')).toHaveText('后台任务正在运行，这里不能续聊');
  await expect(card.locator('.session-hold-sub')).toHaveText(
    '停止任务后就能在这里继续输入；或从上一轮已完成对话分叉。',
  );
  await expect(card.locator('.session-hold-actions .btn')).toHaveText(['停止任务', '分叉继续']);
  await expect(page.locator('.composer-input')).toHaveCount(0);

  const fork = card.locator('.session-hold-actions .btn', { hasText: '分叉继续' });
  await fork.hover();
  await expect(page.locator('.ui-tip')).toHaveText(LAST_TOOLTIP);
  await page.screenshot({ path: path.join(artifacts, 'session-hold-running-light.png') });

  // Under control there is only the dock's safe fork entry.
  await expect(page.locator('[aria-label="从这里分叉"]')).toHaveCount(0);
  await page.locator('.workspace-header button[aria-label="会话操作"]').click();
  await expect(page.getByRole('menuitem', { name: '复制会话 ID' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '分叉会话' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  expect(mock.controlRequests).toEqual([]);
});

test('停止确认、处理中、成功回收，且只认服务端新 control', async ({ page }) => {
  const sessionId = SESSION_IDS.group;
  const mock = await mockControl(page, sessionId, background('running', 'stop', FORK_FULL));
  const gate = deferred();
  mock.controlHandler = async (_body, route) => {
    await gate.promise;
    await route.fulfill({ json: { ok: true, sessionId, control: null } });
  };
  await openControlled(page, sessionId);
  const card = page.locator('.session-hold-card');

  await card.getByRole('button', { name: '停止任务' }).click();
  await expect(card).toHaveAttribute('data-state', 'confirm');
  await expect(card.locator('.session-hold-title')).toHaveText('停止这个后台任务？');
  await expect(card.locator('.session-hold-sub')).toHaveText(
    '会中断它正在做的事，会话内容保留；停止后就能在这里继续输入。',
  );
  await expect(card.locator('.session-hold-actions .btn')).toHaveText(['取消', '停止任务']);

  await card.getByRole('button', { name: '取消' }).click();
  await expect(card).toHaveAttribute('data-state', 'main');

  await card.getByRole('button', { name: '停止任务' }).click();
  await card.getByRole('button', { name: '停止任务' }).last().click();
  await expect(card).toHaveAttribute('data-state', 'processing');
  await expect(card.locator('.session-hold-title')).toHaveText('正在停止后台任务…');
  await expect(card.locator('.session-hold-sub')).toHaveText('会话内容会保留，完成后就能在这里继续输入。');
  const busy = card.locator('.session-hold-actions .btn');
  await expect(busy).toHaveText('处理中');
  await expect(busy).toBeDisabled();
  await expect(busy.locator('.spinner')).toHaveCount(1);
  expect(mock.controlRequests).toEqual([{ action: 'stop', expectedRevision: 'r1' }]);

  mock.control = null;
  gate.resolve();
  await expect(page.locator('.hm-toast')).toContainText('已停止后台任务，可以继续输入了');
  await expect(card).toHaveCount(0);
  await expect(page.locator('.composer-input')).toBeVisible();
});

test('释放确认、脏工作区失败可重试，并标识释放中', async ({ page }) => {
  const sessionId = SESSION_IDS.group;
  const mock = await mockControl(page, sessionId, background('finished', 'release'));
  mock.controlHandler = async (_body, route) => {
    await route.fulfill({
      status: 409,
      json: { code: 'session_background_dirty', message: 'dirty worktree' },
    });
  };
  await openControlled(page, sessionId);
  const card = page.locator('.session-hold-card');
  await expect(card.locator('.session-hold-title')).toHaveText('后台任务已结束，但还在占用会话');
  await expect(card.locator('.session-hold-sub')).toHaveText(
    '释放只解除占用，不会删除对话；释放后就能在这里继续输入。',
  );
  await expect(card.locator('.session-hold-actions .btn')).toHaveText(['释放会话']);

  await card.getByRole('button', { name: '释放会话' }).click();
  await expect(card).toHaveAttribute('data-state', 'confirm');
  await expect(card.locator('.session-hold-title')).toHaveText('释放这个会话？');
  await expect(card.locator('.session-hold-sub')).toHaveText(
    '只解除占用，不会删除对话；可能清理已无改动的任务工作区。释放后就能在这里继续输入。',
  );
  await expect(card.locator('.session-hold-actions .btn')).toHaveText(['取消', '释放会话']);

  await card.locator('.session-hold-actions .btn').last().click();
  await expect(page.locator('.hm-toast')).toContainText('任务工作区还有未提交改动，先提交或暂存后再停止或释放。');
  await expect(card).toHaveAttribute('data-state', 'main');
  await expect(card.locator('.session-hold-actions .btn')).toHaveText(['释放会话']);
  expect(mock.controlRequests).toEqual([{ action: 'release', expectedRevision: 'r1' }]);

  // 处理中标题与按钮按要求切换为“释放中”。
  const second = deferred();
  mock.controlHandler = async (_body, route) => {
    await second.promise;
    await route.abort();
  };
  await card.getByRole('button', { name: '释放会话' }).click();
  await card.locator('.session-hold-actions .btn').last().click();
  await expect(card).toHaveAttribute('data-state', 'processing');
  await expect(card.locator('.session-hold-title')).toHaveText('正在释放会话…');
  await expect(card.locator('.session-hold-sub')).toHaveText('只解除占用，不会删除对话；完成后就能在这里继续输入。');
  await expect(card.locator('.session-hold-actions .btn')).toHaveText('释放中');
  second.resolve();
});

test('停止超时后重新拉取、提示失败，不假定成功', async ({ page }) => {
  const sessionId = SESSION_IDS.group;
  await page.clock.install();
  const mock = await mockControl(page, sessionId, background('running', 'stop'));
  const gate = deferred();
  mock.controlHandler = async (_body, route) => {
    await gate.promise;
    await route.abort();
  };
  await openControlled(page, sessionId);
  const card = page.locator('.session-hold-card');
  await card.getByRole('button', { name: '停止任务' }).click();
  await card.locator('.session-hold-actions .btn').last().click();
  await expect(card).toHaveAttribute('data-state', 'processing');
  const listBefore = mock.listRequests;
  const detailBefore = mock.detailRequests;

  await page.clock.fastForward(35_000);
  await expect(page.locator('.hm-toast')).toContainText('操作没有完成，请稍后重试。');
  await expect(card).toHaveAttribute('data-state', 'main');
  await expect(card).toHaveAttribute('data-phase', 'background-running');
  await expect.poll(() => mock.listRequests).toBeGreaterThan(listBefore);
  await expect.poll(() => mock.detailRequests).toBeGreaterThan(detailBefore);
  gate.resolve();
});

test('external 四态与 no-fork 变体文案逐字一致，不显示分叉按钮或分叉半句', async ({ page }) => {
  const sessionId = SESSION_IDS.group;
  const mock = await mockControl(page, sessionId, external('running', FORK_LAST));
  const cases: Array<{
    control: SessionControl;
    phase: string;
    title: string;
    description: string;
    actions: string[];
    fork?: boolean;
  }> = [
    {
      control: external('running', FORK_LAST),
      phase: 'external-running',
      title: '暂时不能在这里续聊',
      description: '等外部会话这一轮结束后，就能在这里继续输入；或从上一轮已完成对话分叉。',
      actions: ['分叉继续'],
      fork: true,
    },
    {
      control: external('waiting', FORK_LAST),
      phase: 'external-waiting',
      title: '外部会话正在等你处理',
      description: '请到外部会话中回答或批准；或从上一轮已完成对话分叉。',
      actions: ['分叉继续'],
      fork: true,
    },
    {
      control: external('background', FORK_LAST),
      phase: 'external-background',
      title: '暂时不能在这里续聊',
      description: '等外部会话的后台任务结束后，就能在这里继续输入；或从上一轮已完成对话分叉。',
      actions: ['分叉继续'],
      fork: true,
    },
    {
      control: external('idle', FORK_LAST),
      phase: 'external-idle',
      title: '外部会话占用中',
      description: '等外部会话释放这个会话后，才能在这里继续输入；或从上一轮已完成对话分叉。',
      actions: ['分叉继续'],
      fork: true,
    },
    {
      control: external('idle', FORK_NONE),
      phase: 'external-idle',
      title: '外部会话占用中',
      description: '等外部会话释放这个会话后，才能在这里继续输入。',
      actions: [],
    },
    {
      control: external('waiting'),
      phase: 'external-waiting',
      title: '外部会话正在等你处理',
      description: '请到外部会话中回答或批准。',
      actions: [],
    },
    {
      control: background('running', 'stop'),
      phase: 'background-running',
      title: '后台任务正在运行，这里不能续聊',
      description: '停止任务后就能在这里继续输入。',
      actions: ['停止任务'],
    },
    {
      control: background('blocked', 'stop', FORK_LAST),
      phase: 'background-blocked',
      title: '后台任务在等你处理',
      description: '停止任务后就能在这里继续输入；或从上一轮已完成对话分叉。',
      actions: ['停止任务', '分叉继续'],
      fork: true,
    },
    {
      control: background('finished', 'release', FORK_FULL),
      phase: 'background-finished',
      title: '后台任务已结束，但还在占用会话',
      description: '释放只解除占用，不会删除对话；释放后就能在这里继续输入，也可以分叉一份。',
      actions: ['分叉继续', '释放会话'],
      fork: true,
    },
    {
      control: background('finished', 'release'),
      phase: 'background-finished',
      title: '后台任务已结束，但还在占用会话',
      description: '释放只解除占用，不会删除对话；释放后就能在这里继续输入。',
      actions: ['释放会话'],
    },
  ];

  const card = page.locator('.session-hold-card');
  for (const item of cases) {
    mock.control = item.control;
    await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute('data-phase', item.phase);
    await expect(card.locator('.session-hold-title')).toHaveText(item.title);
    await expect(card.locator('.session-hold-sub')).toHaveText(item.description);
    await expect(card.locator('.session-hold-actions .btn')).toHaveText(item.actions);
    if (!item.fork) await expect(card).not.toContainText('分叉');
    if (item.fork) {
      const expected = item.control.fork?.mode === 'full' ? FULL_TOOLTIP : LAST_TOOLTIP;
      await card.locator('.session-hold-actions .btn', { hasText: '分叉继续' }).hover();
      await expect(page.locator('.ui-tip')).toHaveText(expected);
    }
  }
});

test('GoalBar 被占用时只读、保留标题与编辑标记，释放后恢复编辑', async ({ page, request }) => {
  const sessionId = SESSION_IDS.activeGoal;
  const mock = await mockControl(page, sessionId, null);
  const originalPinned = await isPinned(request, sessionId);
  try {
    await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
    const bar = page.locator('.goal-bar');
    await expect(bar).toBeVisible();
    await expect(bar).not.toHaveClass(/goal-controlled/);
    await bar.locator('button[aria-label="编辑目标"]').click();
    await expect(bar).toHaveClass(/goal-editing/);
    await expect(page.locator('.composer-input')).toContainText('/goal 所有测试通过');

    mock.control = external('idle');
    await pin(request, sessionId, !originalPinned);
    await expect(bar).toHaveClass(/goal-controlled/);
    await expect(bar).toHaveClass(/goal-editing/);
    await expect(bar.locator('.interaction-title')).toHaveText('外部会话占用中');
    await expect(bar.locator('.goal-condition')).toHaveText('所有测试通过');
    await expect(bar.locator('.goal-edit-mark')).toHaveText('正在编辑');
    await expect(bar.locator('.goal-actions button')).toHaveCount(0);
    await expect(page.locator('.session-hold-card')).toHaveAttribute('data-phase', 'external-idle');

    mock.control = null;
    await pin(request, sessionId, originalPinned);
    await expect(bar).not.toHaveClass(/goal-controlled/);
    await expect(bar).toHaveClass(/goal-editing/);
    await expect(bar.locator('.goal-edit-mark')).toHaveText('正在编辑');
    await expect(bar.locator('button[aria-label="取消编辑"]')).toBeVisible();
    await expect(page.locator('.composer-input')).toContainText('/goal 所有测试通过');
  } finally {
    await pin(request, sessionId, originalPinned);
  }
});

test('只读队列条显示数量、暂停与首条摘要，不暴露写操作', async ({ page }) => {
  const sessionId = SESSION_IDS.group;
  await mockControl(page, sessionId, background('running', 'stop'));
  await injectQueue(page, {
    sessionId,
    paused: true,
    items: [queueItem('q1', sessionId, '第一条排队消息'), queueItem('q2', sessionId, '第二条排队消息')],
  });
  await openControlled(page, sessionId);
  const strip = page.locator('.queue-strip');
  await expect(strip).toBeVisible();
  await expect(strip.locator('.queue-title')).toContainText('队列 2');
  await expect(strip.locator('.queue-paused')).toHaveText('已暂停');
  await expect(strip.locator('.queue-text')).toHaveText('第一条排队消息');
  await expect(page.locator('.queue-panel')).toHaveCount(0);
  await expect(strip.locator('button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '继续' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '立即发送' })).toHaveCount(0);
});

test('草稿在占用期间保留，释放后回到输入框且不自动发送', async ({ page }) => {
  const sessionId = SESSION_IDS.group;
  const mock = await mockControl(page, sessionId, background('finished', 'release'));
  await page.addInitScript(
    ({ id, draft }) => {
      localStorage.setItem(`hermit.draft.v1.${id}`, JSON.stringify(draft));
    },
    { id: sessionId, draft: { text: '保留的草稿', images: [] } },
  );
  const sent: string[] = [];
  page.on('websocket', (socket) => {
    socket.on('framesent', (event) => {
      sent.push(typeof event.payload === 'string' ? event.payload : String(event.payload));
    });
  });
  await openControlled(page, sessionId);
  await expect(page.locator('.composer-input')).toHaveCount(0);
  expect(await page.evaluate((id) => localStorage.getItem(`hermit.draft.v1.${id}`), sessionId)).toContain('保留的草稿');
  expect(sent.filter((frame) => frame.includes('保留的草稿'))).toEqual([]);

  const card = page.locator('.session-hold-card');
  await card.getByRole('button', { name: '释放会话' }).click();
  await card.locator('.session-hold-actions .btn').last().click();
  await expect(page.locator('.hm-toast')).toContainText('会话已释放，可以继续输入了');
  await expect(page.locator('.composer-input')).toContainText('保留的草稿');
  await expect(card).toHaveCount(0);
  expect(sent.filter((frame) => frame.includes('"type":"run"') && frame.includes('保留的草稿'))).toEqual([]);
  expect(mock.controlRequests).toHaveLength(1);
});

test('安全分叉发送 revision/token，点击先提示；冲突后刷新并由用户再次点击', async ({ page, request }) => {
  const sessionId = SESSION_IDS.group;
  const mock = await mockControl(page, sessionId, external('waiting', FORK_LAST));
  const summaries = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
  const projectPath = summaries.find((session) => session.id === sessionId)?.projectPath ?? process.cwd();
  await page.addInitScript(
    ({ id, draft }) => {
      localStorage.setItem(`hermit.draft.v1.${id}`, JSON.stringify(draft));
    },
    { id: sessionId, draft: { text: '冲突前草稿', images: [] } },
  );
  const gate = deferred();
  const firstGate = deferred();
  mock.forkHandler = async (body, route) => {
    if (mock.forkRequests.length === 1) {
      await firstGate.promise;
      mock.control = external('waiting', { mode: 'last-completed-turn', token: 'tok-new' }, 'r2');
      await route.fulfill({ status: 409, json: { code: 'session_fork_changed', message: 'changed' } });
      return;
    }
    expect(body).toMatchObject({
      mode: 'safe',
      expected: { controlRevision: 'r2', forkToken: 'tok-new' },
    });
    await gate.promise;
    await route.fulfill({ json: { ok: true, sessionId: SESSION_IDS.short, projectPath } });
  };
  await openControlled(page, sessionId);
  const fork = page.locator('.session-hold-actions .btn', { hasText: '分叉继续' });
  await fork.hover();
  await expect(page.locator('.ui-tip')).toHaveText(LAST_TOOLTIP);
  await fork.click();
  await expect(page.locator('.hm-toast')).toContainText('正在打开分叉会话…');
  await expect.poll(() => mock.forkRequests.length).toBe(1);
  expect(mock.forkRequests[0]).toMatchObject({
    mode: 'safe',
    expected: { controlRevision: 'r1', forkToken: 'tok-last' },
  });
  firstGate.resolve();

  await expect(page.locator('.hm-toast')).toContainText('会话状态已变化，请确认后再分叉。');
  await expect(page).toHaveURL(new RegExp(sessionId));
  expect(mock.forkRequests).toHaveLength(1);
  expect(await page.evaluate((id) => localStorage.getItem(`hermit.draft.v1.${id}`), sessionId)).toContain('冲突前草稿');
  await expect(page.locator('.session-hold-card')).toBeVisible();
  await expect(page.locator('.composer-input')).toHaveCount(0);

  await fork.click();
  await expect.poll(() => mock.forkRequests.length).toBe(2);
  gate.resolve();
  await expect(page.locator('.hm-toast')).toContainText('已创建分叉会话');
  await expect(page).toHaveURL(new RegExp(SESSION_IDS.short));
});

test('深色下的后台占用浮层截图', async ({ page, request }) => {
  const sessionId = SESSION_IDS.group;
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    appearance?: Record<string, unknown>;
  };
  const original = before.appearance;
  await request.patch('/api/preferences', {
    headers,
    data: { appearance: { ...(original ?? {}), themeMode: 'dark' } },
  });
  try {
    await mockControl(page, sessionId, background('blocked', 'stop', FORK_LAST));
    await openControlled(page, sessionId);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ path: path.join(artifacts, 'session-hold-blocked-dark.png') });
  } finally {
    await request.patch('/api/preferences', {
      headers,
      data: { appearance: original ?? { themeMode: 'system' } },
    });
  }
});

test.describe('手机布局', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('手机浅色与深色截图，浮层按钮在视口内', async ({ page, request }) => {
    const sessionId = SESSION_IDS.group;
    const before = (await (await request.get('/api/preferences', { headers })).json()) as {
      appearance?: Record<string, unknown>;
    };
    const original = before.appearance;
    try {
      await mockControl(page, sessionId, external('waiting', FORK_LAST));
      await openControlled(page, sessionId);
      const card = page.locator('.session-hold-card');
      const box = await card.boundingBox();
      if (!box) throw new Error('hold card has no box');
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      await page.screenshot({ path: path.join(artifacts, 'session-hold-mobile-light.png') });

      await request.patch('/api/preferences', {
        headers,
        data: { appearance: { ...(original ?? {}), themeMode: 'dark' } },
      });
      // Appearance is device-scoped; drop the page's cached prefs so it seeds
      // the updated server value on reload.
      await page.evaluate(() => {
        localStorage.removeItem('hermit.prefs.v1');
        localStorage.removeItem('hermit.appearance.v1');
        localStorage.removeItem('hermit.theme');
      });
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(page.locator('.session-hold-card')).toBeVisible();
      await page.screenshot({ path: path.join(artifacts, 'session-hold-mobile-dark.png') });
    } finally {
      await request.patch('/api/preferences', {
        headers,
        data: { appearance: original ?? { themeMode: 'system' } },
      });
    }
  });
});

test('占用结束的提示只留在会话页，不浮到设置或其他页面', async ({ page }) => {
  const sessionId = SESSION_IDS.group;
  const mock = await mockControl(page, sessionId, external('running'));
  const socket: { pushListChange: () => void } = {
    pushListChange: () => {
      throw new Error('websocket mock is not connected');
    },
  };
  await page.routeWebSocket(/\/ws\?ticket=/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => ws.send(message));
    // Empty ids are the list/runtime-state signal: the client refreshes the
    // session list without fetching transcript content.
    socket.pushListChange = () => ws.send(JSON.stringify({ type: 'sessions_changed', revision: Date.now(), ids: [] }));
  });
  await openControlled(page, sessionId);

  // Enter settings while the external writer still owns the conversation.
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-page')).toBeVisible();
  const beforeSettings = mock.listRequests;
  mock.control = null;
  socket.pushListChange();
  await expect.poll(() => mock.listRequests).toBeGreaterThan(beforeSettings);
  await page.waitForTimeout(250);
  await expect(page.locator('.hm-toast')).toHaveCount(0);

  // Back on the conversation the control is gone, without a stale toast.
  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.composer-input')).toBeVisible();
  await expect(page.locator('.hm-toast')).toHaveCount(0);

  // With the conversation on screen the same transition still reports itself.
  mock.control = external('running');
  socket.pushListChange();
  await expect(page.locator('.session-hold-card')).toBeVisible();
  const beforeChat = mock.listRequests;
  mock.control = null;
  socket.pushListChange();
  await expect.poll(() => mock.listRequests).toBeGreaterThan(beforeChat);
  await expect(page.locator('.hm-toast')).toContainText('外部会话已结束，可以继续输入了');

  // Leaving the conversation dismisses its toast instead of carrying it over.
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-page')).toBeVisible();
  await expect(page.locator('.hm-toast')).toHaveCount(0);
});
