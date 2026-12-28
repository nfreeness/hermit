import { test, expect, type Page } from '@playwright/test';
import type { GoalState, SessionDetail, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';
import { CODEX_SESSION_IDS } from './codex-corpus';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** The transcript that recorded a goal the CLI already marked as met. */
const MET_GOAL_SESSION = SESSION_IDS.compact;

test('a goal the CLI already achieved is not shown as active', async ({ page, request }) => {
  const response = await request.get('/api/sessions', { headers });
  const sessions = (await response.json()) as SessionSummary[];
  const summary = sessions.find((session) => session.id === MET_GOAL_SESSION);
  test.skip(!summary, 'met-goal session not present');

  const detailResponse = await request.get(`/api/sessions/${MET_GOAL_SESSION}`, { headers });
  const detail = (await detailResponse.json()) as SessionDetail;
  // The API reads the transcript: `met: true` means the native goal cleared.
  expect(detail.summary.goal?.met).toBe(true);
  expect(detail.summary.goal?.active).toBe(false);

  await page.goto(`/session/${MET_GOAL_SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible();
  await expect(page.locator('.hm-notice.tone-success', { hasText: '目标已达成' })).toHaveCount(1);
  // An achieved goal is cleared in Claude Code, so the goal bar may not keep
  // showing it as running.
  await expect(page.locator('.goal-bar')).toHaveCount(0);
});

test('a new goal is written as the native /goal command in the composer', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  await page.locator('.composer-plus').click();
  await page.getByText('新建目标', { exact: true }).click();

  // A goal is the runtime's command, not a second input surface.
  const input = page.locator('.composer-input');
  await expect(input).toContainText('/goal');
  await expect(input).toBeFocused();
  await page.keyboard.type('所有测试通过');
  await expect(input).toContainText('/goal 所有测试通过');
});

test('text already in the composer becomes the goal condition', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  const input = page.locator('.composer-input');
  await input.fill('让所有测试通过');
  await page.locator('.composer-plus').click();
  await page.getByText('新建目标', { exact: true }).click();

  await expect(input).toContainText('/goal 让所有测试通过');
});

test('the command palette lists /goal again', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  await page.locator('.composer-input').fill('/go');
  await expect(page.locator('.slash-palette')).toContainText('/goal');
});

test('a goal refuses images before sending', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  await page
    .locator('.composer input[type="file"]')
    .setInputFiles([{ name: 'goal.png', mimeType: 'image/png', buffer: PNG }]);
  await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(1);

  const input = page.locator('.composer-input');
  await input.fill('/goal 所有测试通过');
  await input.press('Enter');

  await expect(page.getByText('目标是完成条件，只接受文字；请先移除图片')).toBeVisible();
  // The refused command stays in the composer; nothing was sent.
  await expect(input).toContainText('/goal 所有测试通过');
  await expect(page.locator('.goal-bar')).toHaveCount(0);
});

test('a goal refuses session references before sending', async ({ page }) => {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  const row = page.locator('.sidebar .session-row[data-session-id]').first();
  test.skip((await row.count()) === 0, 'the corpus needs a conversation to reference');
  const sessionId = await row.getAttribute('data-session-id');
  const input = page.locator('.composer-input');
  await input.fill('/goal ');
  // A real chip carries the canonical mention, and the condition is text.
  await row.dragTo(page.locator('.composer-box'));
  await expect(page.locator(`.composer-session-ref[data-session-id="${sessionId}"]`)).toHaveCount(1);
  await input.press('Enter');

  await expect(page.getByText('目标条件不能引用其他会话，请改为文字描述')).toBeVisible();
  await expect(input).toContainText('/goal');
  await expect(page.locator('.goal-bar')).toHaveCount(0);
});

test('a bare /goal with no condition is refused before sending and keeps the draft', async ({ page }) => {
  const sent = await captureFramesWithoutRuns(page);
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.new-chat-btn').click();
  const input = page.locator('.composer-input');
  await input.fill('/goal   ');
  await input.press('Enter');

  await expect(page.getByText('请填写目标条件')).toBeVisible();
  // The refused command stays in the composer; nothing was sent as a turn.
  await expect(input).toContainText('/goal');
  expect(sent.filter((frame) => /"text":"\/goal\s*"/.test(frame))).toEqual([]);
});

/**
 * Serve a goal through the session detail read model without touching the
 * fixture transcript. Pair with `mockGoalFrames` when the live viewing
 * channel also reports that session, so both paths agree on the mocked value.
 */
async function mockSessionGoal(page: Page, sessionId: string, goal: GoalState): Promise<void> {
  await page.route(
    (url) => url.pathname === `/api/sessions/${sessionId}`,
    async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const body = (await response.json()) as { summary?: SessionDetail['summary'] };
      if (body.summary) body.summary.goal = goal;
      const responseHeaders: Record<string, string> = {
        ...response.headers(),
        'content-type': 'application/json',
      };
      delete responseHeaders['content-length'];
      delete responseHeaders.etag;
      delete responseHeaders['content-encoding'];
      await route.fulfill({
        status: response.status(),
        headers: responseHeaders,
        body: JSON.stringify(body),
      });
    },
  );
}

/**
 * Rewrite goal frames for one session so the live viewing channel agrees with
 * the mocked detail. Without this, the server's real `goal_state` frame bumps
 * the client epoch and discards the mocked fresh detail.
 */
async function mockGoalFrames(page: Page, sessionId: string, goal: GoalState): Promise<void> {
  const rewrite = (raw: string): string => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return raw;
    }
    if (message.sessionId !== sessionId) return raw;
    if (message.type === 'goal_state' && message.hasGoal === true) {
      message.goal = goal;
      return JSON.stringify(message);
    }
    if (message.type === 'goal_update') {
      message.goal = goal;
      return JSON.stringify(message);
    }
    return raw;
  };
  await page.routeWebSocket(/\/ws\?ticket=/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      ws.send(typeof message === 'string' ? rewrite(message) : rewrite(message.toString()));
    });
  });
}

function captureSentFrames(page: import('@playwright/test').Page): string[] {
  const sent: string[] = [];
  page.on('websocket', (socket) => {
    socket.on('framesent', (event) => {
      sent.push(typeof event.payload === 'string' ? event.payload : String(event.payload));
    });
  });
  return sent;
}

/**
 * Capture client frames while swallowing `run` requests. Goal editing tests
 * assert submitted frames without starting a real runtime turn in the sandbox.
 */
async function captureFramesWithoutRuns(page: import('@playwright/test').Page): Promise<string[]> {
  const sent: string[] = [];
  await page.routeWebSocket(/\/ws\?ticket=/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const text = typeof message === 'string' ? message : message.toString();
      sent.push(text);
      try {
        if ((JSON.parse(text) as { type?: string }).type === 'run') return;
      } catch {
        // Forward anything that is not JSON.
      }
      server.send(message);
    });
    server.onMessage((message) => ws.send(message));
  });
  return sent;
}

/** Clear a Lexical draft like a user: select all, delete. */
async function clearComposer(
  page: import('@playwright/test').Page,
  input: ReturnType<import('@playwright/test').Page['locator']>,
) {
  await input.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await expect(input).toHaveText('');
}

/**
 * Constructed reason text for mock/constructed GoalState cases only. Real
 * Codex ThreadGoal / goals_1.sqlite / rollouts carry no `reason` field, so
 * these scenarios test the reserved reason rendering without claiming it is
 * real Codex session evidence.
 */
const MOCK_GOAL_REASON =
  '审批被拒绝：等待外部依赖恢复后再继续这个目标。这是一段很长的运行时原因说明，用来验证桌面端和手机端的单行截断、悬停或点按展开完整内容，以及点外部和 Escape 关闭提示（mock 构造数据，真实 Codex 目标不返回 reason）。';
const BUDGET_HINT = '目标已达到 token 预算上限；清除目标后重新创建可解除预算';

async function openMockedGoal(
  page: Page,
  goal: GoalState,
  viewport?: { width: number; height: number },
): Promise<void> {
  const sessionId = SESSION_IDS.activeGoal;
  if (viewport) await page.setViewportSize(viewport);
  await mockSessionGoal(page, sessionId, goal);
  await mockGoalFrames(page, sessionId, goal);
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.goal-bar')).toBeVisible();
}

/**
 * Resize into the compact width band and wait for the sidebar collapse to
 * land. setViewportSize resolves before the app's matchMedia listener
 * re-renders, so measuring straight after it can catch the wide layout.
 */
async function resizeToPhone(page: Page): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-collapsed/);
  await expect
    .poll(() => page.locator('.sidebar').evaluate((node) => node.getBoundingClientRect().width))
    .toBeLessThanOrEqual(0.5);
}

async function expectGoalBarFits(page: Page) {
  const layout = await page.locator('.goal-bar').evaluate((bar) => {
    const rect = bar.getBoundingClientRect();
    const title = bar.querySelector('.interaction-title');
    const actions = bar.querySelector('.goal-actions');
    const condition = bar.querySelector('.goal-condition');
    const reason = bar.querySelector('.goal-reason');
    return {
      left: rect.left,
      right: rect.right,
      viewport: window.innerWidth,
      scrollWidth: bar.scrollWidth,
      clientWidth: bar.clientWidth,
      conditionWidth: condition?.getBoundingClientRect().width ?? 0,
      actionsWidth: actions?.getBoundingClientRect().width ?? 0,
      reasonWidth: reason?.getBoundingClientRect().width ?? 0,
      titleDisplay: title ? getComputedStyle(title).display : null,
      documentScrollWidth: document.documentElement.scrollWidth,
    };
  });
  expect(layout.left).toBeGreaterThanOrEqual(0);
  expect(layout.right).toBeLessThanOrEqual(layout.viewport + 1);
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
  expect(layout.documentScrollWidth).toBeLessThanOrEqual(layout.viewport + 1);
  expect(layout.conditionWidth).toBeGreaterThan(20);
  expect(layout.actionsWidth).toBeGreaterThan(0);
  expect(layout.titleDisplay).not.toBe('none');
  return layout;
}

async function expectGoalReasonTruncated(page: Page, value: string) {
  const reason = page.locator('.goal-bar .goal-reason');
  await expect(reason).toBeVisible();
  await expect(reason).toHaveText(value);
  await expect(reason).toHaveAttribute('tabindex', '0');
  const style = await reason.evaluate((element) => {
    const computed = getComputedStyle(element);
    return {
      overflow: computed.overflow,
      textOverflow: computed.textOverflow,
      whiteSpace: computed.whiteSpace,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    };
  });
  expect(style.whiteSpace).toBe('nowrap');
  expect(style.textOverflow).toBe('ellipsis');
  expect(style.overflow).toBe('hidden');
  expect(style.scrollWidth).toBeGreaterThan(style.clientWidth);
  return reason;
}

test('editing a goal protects drafts, pre-fills, and cancel/clear stay local', async ({ page }) => {
  const sessionId = SESSION_IDS.activeGoal;
  const sent = await captureFramesWithoutRuns(page);
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.goal-bar')).toBeVisible();
  await expect(page.locator('.goal-bar .goal-condition')).toHaveText('所有测试通过');
  const input = page.locator('.composer-input');

  // A non-goal draft is protected and never overwritten.
  await input.fill('还没写完的消息');
  await page.locator('.goal-bar button[aria-label="编辑目标"]').click();
  await expect(page.getByText('清空输入后编辑目标')).toBeVisible();
  await expect(input).toContainText('还没写完的消息');
  await expect(page.locator('.goal-bar')).not.toHaveClass(/goal-editing/);

  // Clicking edit pre-fills `/goal <condition>` and marks the bar as editing.
  await clearComposer(page, input);
  await page.locator('.goal-bar button[aria-label="编辑目标"]').click();
  await expect(input).toContainText('/goal 所有测试通过');
  await expect(page.locator('.goal-bar')).toHaveClass(/goal-editing/);
  await expect(page.locator('.goal-bar .goal-edit-mark')).toHaveText('正在编辑');
  await expect(page.locator('.goal-bar button[aria-label="取消编辑"]')).toBeVisible();

  // Cancel clears the local goal-edit draft and leaves the goal untouched.
  const framesBeforeCancel = sent.length;
  await page.locator('.goal-bar button[aria-label="取消编辑"]').click();
  await expect(page.locator('.goal-bar')).not.toHaveClass(/goal-editing/);
  await expect(page.locator('.goal-bar .goal-edit-mark')).toHaveCount(0);
  await expect(input).not.toContainText('/goal');
  await expect(page.locator('.goal-bar .goal-condition')).toHaveText('所有测试通过');

  // Clearing the draft exits editing without clearing the goal.
  await page.locator('.goal-bar button[aria-label="编辑目标"]').click();
  await expect(input).toContainText('/goal 所有测试通过');
  await clearComposer(page, input);
  await expect(page.locator('.goal-bar')).not.toHaveClass(/goal-editing/);
  await expect(page.locator('.goal-bar .goal-condition')).toHaveText('所有测试通过');
  const afterCancel = sent.slice(framesBeforeCancel).filter((frame) => frame.includes('/goal'));
  expect(afterCancel).toEqual([]);

  // Switching conversations exits editing.
  await page.locator('.goal-bar button[aria-label="编辑目标"]').click();
  await expect(page.locator('.goal-bar')).toHaveClass(/goal-editing/);
  const project = page.locator('.project-row', { hasText: 'Hermit' });
  if ((await project.locator('.project-toggle').getAttribute('aria-expanded')) !== 'true') {
    await project.locator('.project-toggle').click();
  }
  await page.locator(`.session-row[data-session-id="${SESSION_IDS.pinnedOne}"]`).click();
  await expect(page).toHaveURL(new RegExp(SESSION_IDS.pinnedOne));
  const showAll = page.getByRole('button', { name: /显示全部/ });
  if ((await showAll.count()) > 0) await showAll.click();
  await page.locator(`.session-row[data-session-id="${sessionId}"]`).click();
  await expect(page.locator('.goal-bar')).toBeVisible();
  await expect(page.locator('.goal-bar')).not.toHaveClass(/goal-editing/);
  await expect(page.locator('.goal-bar .goal-edit-mark')).toHaveCount(0);

  // Sending a goal edit exits editing and emits the native `/goal` command.
  const framesBeforeSubmit = sent.length;
  await page.locator('.goal-bar button[aria-label="编辑目标"]').click();
  await expect(input).toContainText('/goal 所有测试通过');
  await expect(page.locator('.goal-bar')).toHaveClass(/goal-editing/);
  await input.press('Enter');
  await expect(page.locator('.goal-bar')).not.toHaveClass(/goal-editing/);
  await expect(page.locator('.goal-bar .goal-edit-mark')).toHaveCount(0);
  await expect
    .poll(() => sent.slice(framesBeforeSubmit).filter((frame) => frame.includes('/goal')).length)
    .toBeGreaterThan(0);
});

test('mobile edit mode protects drafts, cancels locally, and keeps the chip inside the viewport', async ({ page }) => {
  const sessionId = SESSION_IDS.activeGoal;
  await page.setViewportSize({ width: 390, height: 844 });
  const sent = captureSentFrames(page);
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.goal-bar')).toBeVisible();
  await expect(page.locator('.goal-bar .goal-condition')).toHaveText('所有测试通过');
  const input = page.locator('.composer-input');

  await input.fill('手机上的草稿');
  await page.locator('.goal-bar button[aria-label="编辑目标"]').click();
  await expect(page.getByText('清空输入后编辑目标')).toBeVisible();
  await expect(input).toContainText('手机上的草稿');

  await clearComposer(page, input);
  await page.locator('.goal-bar button[aria-label="编辑目标"]').click();
  await expect(input).toContainText('/goal 所有测试通过');
  await expect(page.locator('.goal-bar')).toHaveClass(/goal-editing/);
  const before = sent.length;
  await page.locator('.goal-bar button[aria-label="取消编辑"]').click();
  await expect(page.locator('.goal-bar')).not.toHaveClass(/goal-editing/);
  await expect(page.locator('.goal-bar .goal-condition')).toHaveText('所有测试通过');
  expect(sent.slice(before).filter((frame) => frame.includes('/goal'))).toEqual([]);

  const layout = await page.locator('.goal-bar').evaluate((bar) => {
    const rect = bar.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      viewport: window.innerWidth,
      scrollWidth: bar.scrollWidth,
      clientWidth: bar.clientWidth,
      conditionWidth: bar.querySelector('.goal-condition')?.getBoundingClientRect().width ?? 0,
      documentScrollWidth: document.documentElement.scrollWidth,
    };
  });
  expect(layout.left).toBeGreaterThanOrEqual(0);
  expect(layout.right).toBeLessThanOrEqual(layout.viewport + 1);
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
  expect(layout.documentScrollWidth).toBeLessThanOrEqual(layout.viewport + 1);
  expect(layout.conditionWidth).toBeGreaterThan(20);
});

test('mock: a blocked goal with a reason shows title, reason and resume controls on desktop and phone', async ({
  page,
}) => {
  const blockedGoal: GoalState = {
    condition: '等外部依赖恢复',
    active: true,
    paused: true,
    blocked: true,
    reason: MOCK_GOAL_REASON,
    setAt: Date.now(),
  };
  await openMockedGoal(page, blockedGoal, { width: 1440, height: 900 });
  const bar = page.locator('.goal-bar');
  await expect(bar).toHaveClass(/goal-blocked/);
  await expect(bar.locator('.interaction-title')).toHaveText('目标已停滞');
  const icon = bar.locator('.goal-warning-icon');
  await expect(icon).toHaveAttribute('role', 'img');
  await expect(icon).toHaveAttribute('aria-label', '目标已停滞');
  await expect(bar.locator('button[aria-label="继续目标"]')).toBeVisible();
  await expect(bar.locator('button[aria-label="编辑目标"]')).toBeVisible();
  await expect(bar.locator('button[aria-label="清除目标"]')).toBeVisible();

  // Mock/constructed reason only: real Codex goals do not carry `reason`.
  const reason = await expectGoalReasonTruncated(page, MOCK_GOAL_REASON);
  await reason.hover();
  const tip = page.locator('.ui-tip');
  await expect(tip).toBeVisible();
  await expect(tip).toContainText(MOCK_GOAL_REASON);
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);

  await resizeToPhone(page);
  await expect(bar.locator('.interaction-title')).toBeVisible();
  await expect(bar.locator('.interaction-title')).toHaveText('目标已停滞');
  await expect(icon).toBeVisible();
  await expect(bar.locator('.goal-reason')).toBeVisible();
  await expect(bar.locator('.goal-condition')).toBeVisible();
  const layout = await expectGoalBarFits(page);
  expect(layout.reasonWidth).toBeGreaterThan(20);
});

test('mock: a usage-limited goal warns, keeps resume and shows its reason on desktop and phone', async ({ page }) => {
  const usageGoal: GoalState = {
    condition: '检查今日用量',
    active: true,
    paused: true,
    limited: 'usage',
    reason: MOCK_GOAL_REASON,
    setAt: Date.now(),
  };
  await openMockedGoal(page, usageGoal, { width: 1440, height: 900 });
  const bar = page.locator('.goal-bar');
  await expect(bar).toHaveClass(/goal-limited/);
  await expect(bar).toHaveClass(/goal-limited-usage/);
  await expect(bar).not.toHaveClass(/goal-blocked/);
  await expect(bar.locator('.interaction-title')).toHaveText('目标使用受限');
  const icon = bar.locator('.goal-warning-icon');
  await expect(icon).toHaveAttribute('role', 'img');
  await expect(icon).toHaveAttribute('aria-label', '目标使用受限');
  await expect(bar.locator('button[aria-label="继续目标"]')).toBeVisible();
  await expect(bar.locator('button[aria-label="编辑目标"]')).toBeVisible();
  await expect(bar.locator('button[aria-label="清除目标"]')).toBeVisible();
  const reason = await expectGoalReasonTruncated(page, MOCK_GOAL_REASON);
  await reason.hover();
  await expect(page.locator('.ui-tip')).toContainText(MOCK_GOAL_REASON);
  await page.keyboard.press('Escape');
  await expect(page.locator('.ui-tip')).toHaveCount(0);

  await resizeToPhone(page);
  await expect(bar.locator('.interaction-title')).toBeVisible();
  await expect(bar.locator('.interaction-title')).toHaveText('目标使用受限');
  await expect(icon).toBeVisible();
  await expect(bar.locator('.goal-reason')).toBeVisible();
  const layout = await expectGoalBarFits(page);
  expect(layout.reasonWidth).toBeGreaterThan(20);
});

test('mock: a paused goal with a reason shows title, reason and resume controls on desktop and phone', async ({
  page,
}) => {
  const pausedGoal: GoalState = {
    condition: '整理发布说明',
    active: true,
    paused: true,
    reason: MOCK_GOAL_REASON,
    setAt: Date.now(),
  };
  await openMockedGoal(page, pausedGoal, { width: 1440, height: 900 });
  const bar = page.locator('.goal-bar');
  await expect(bar.locator('.interaction-title')).toHaveText('已暂停的目标');
  await expect(bar.locator('.goal-warning-icon')).toHaveCount(0);
  await expect(bar.locator('.interaction-icon')).toHaveAttribute('aria-hidden', 'true');
  await expect(bar.locator('button[aria-label="继续目标"]')).toBeVisible();
  await expect(bar.locator('button[aria-label="编辑目标"]')).toBeVisible();
  await expect(bar.locator('button[aria-label="清除目标"]')).toBeVisible();
  await expectGoalReasonTruncated(page, MOCK_GOAL_REASON);

  await resizeToPhone(page);
  await expect(bar.locator('.interaction-title')).toBeVisible();
  await expect(bar.locator('.interaction-title')).toHaveText('已暂停的目标');
  await expect(bar.locator('.goal-reason')).toBeVisible();
  const layout = await expectGoalBarFits(page);
  expect(layout.reasonWidth).toBeGreaterThan(20);
});

test('mock: a budget-limited goal shows token progress, warns and hides resume on desktop and phone', async ({
  page,
}) => {
  const budgetGoal: GoalState = {
    condition: '优化构建速度',
    active: true,
    paused: true,
    limited: 'budget',
    tokenBudget: 250_000,
    tokens: 302_562,
    setAt: Date.now(),
  };
  await openMockedGoal(page, budgetGoal, { width: 1440, height: 900 });
  const bar = page.locator('.goal-bar');
  await expect(bar).toHaveClass(/goal-limited/);
  await expect(bar).toHaveClass(/goal-limited-budget/);
  await expect(bar.locator('.interaction-title')).toHaveText('目标受限');
  const icon = bar.locator('.goal-warning-icon');
  await expect(icon).toHaveAttribute('role', 'img');
  await expect(icon).toHaveAttribute('aria-label', '目标受限');
  const progress = bar.locator('.goal-progress');
  await expect(progress).toBeVisible();
  await expect(progress).toHaveText('30.3万 / 25万');
  await expect(bar.locator('button[aria-label="继续目标"]')).toHaveCount(0);
  await expect(bar.locator('button[aria-label="编辑目标"]')).toBeVisible();
  await expect(bar.locator('button[aria-label="清除目标"]')).toBeVisible();
  await expect(bar.locator('.goal-reason')).toHaveCount(0);

  // The title and progress both explain the budget dead end (the UI does not
  // fabricate a reason for real Codex goals, which carry none).
  const tip = page.locator('.ui-tip');
  await bar.locator('.interaction-title').hover();
  await expect(tip).toBeVisible();
  await expect(tip).toContainText(BUDGET_HINT);
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);
  await progress.hover();
  await expect(tip).toBeVisible();
  await expect(tip).toContainText('302,562 / 250,000');
  await expect(tip).toContainText(BUDGET_HINT);
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);

  await resizeToPhone(page);
  await expect(bar.locator('.interaction-title')).toBeVisible();
  await expect(bar.locator('.interaction-title')).toHaveText('目标受限');
  await expect(icon).toBeVisible();
  await expect(bar.locator('.goal-progress')).toBeVisible();
  await expect(bar.locator('.goal-progress')).toHaveText('30.3万 / 25万');
  await expect(bar.locator('button[aria-label="继续目标"]')).toHaveCount(0);
  await expectGoalBarFits(page);
});

test('mock: a budget-limited goal with a long condition keeps token progress on one line on desktop and phone', async ({
  page,
}) => {
  const longCondition =
    '持续优化 codex goal 受限状态在桌面与手机端的完整布局与 token 进度展示，确保长目标条件在可用宽度内正确截断，同时让 token 进度始终保持单行可读且不产生横向溢出';
  const budgetGoal: GoalState = {
    condition: longCondition,
    active: true,
    paused: true,
    limited: 'budget',
    tokenBudget: 250_000,
    tokens: 302_562,
    setAt: Date.now(),
  };
  await openMockedGoal(page, budgetGoal, { width: 1440, height: 900 });
  const bar = page.locator('.goal-bar');
  await expect(bar.locator('.goal-condition')).toHaveText(longCondition);
  await expect(bar.locator('.goal-progress')).toHaveText('30.3万 / 25万');

  const measure = async () =>
    bar.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const condition = node.querySelector('.goal-condition') as HTMLElement | null;
      const tokens = node.querySelector('.goal-tokens') as HTMLElement | null;
      const progress = node.querySelector('.goal-progress') as HTMLElement | null;
      const progressStyle = progress ? getComputedStyle(progress) : null;
      const tokensStyle = tokens ? getComputedStyle(tokens) : null;
      const progressRect = progress?.getBoundingClientRect();
      return {
        height: rect.height,
        left: rect.left,
        right: rect.right,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
        conditionWidth: condition?.getBoundingClientRect().width ?? 0,
        conditionScrollWidth: condition?.scrollWidth ?? 0,
        conditionClientWidth: condition?.clientWidth ?? 0,
        tokensWidth: tokens?.getBoundingClientRect().width ?? 0,
        tokensHeight: tokens?.getBoundingClientRect().height ?? 0,
        tokensWhiteSpace: tokensStyle?.whiteSpace ?? null,
        progressHeight: progressRect?.height ?? 0,
        progressLineHeight: progressStyle ? Number.parseFloat(progressStyle.lineHeight) : 0,
        progressWhiteSpace: progressStyle?.whiteSpace ?? null,
        progressScrollWidth: progress?.scrollWidth ?? 0,
        progressClientWidth: progress?.clientWidth ?? 0,
      };
    });

  const desktop = await measure();
  expect(desktop.left).toBeGreaterThanOrEqual(0);
  expect(desktop.right).toBeLessThanOrEqual(desktop.viewport + 1);
  expect(desktop.scrollWidth).toBeLessThanOrEqual(desktop.clientWidth + 1);
  expect(desktop.documentScrollWidth).toBeLessThanOrEqual(desktop.viewport + 1);
  expect(desktop.height).toBeLessThanOrEqual(44);
  expect(desktop.conditionWidth).toBeGreaterThan(20);
  expect(desktop.conditionScrollWidth).toBeGreaterThan(desktop.conditionClientWidth);
  expect(desktop.tokensWidth).toBeGreaterThan(70);
  expect(desktop.tokensWhiteSpace).toBe('nowrap');
  expect(desktop.progressWhiteSpace).toBe('nowrap');
  expect(desktop.progressHeight).toBeLessThanOrEqual(desktop.progressLineHeight * 1.5);
  expect(desktop.progressScrollWidth).toBeLessThanOrEqual(desktop.progressClientWidth + 1);

  await resizeToPhone(page);
  await expect(bar.locator('.goal-progress')).toBeVisible();
  const mobile = await measure();
  expect(mobile.left).toBeGreaterThanOrEqual(0);
  expect(mobile.right).toBeLessThanOrEqual(mobile.viewport + 1);
  expect(mobile.scrollWidth).toBeLessThanOrEqual(mobile.clientWidth + 1);
  expect(mobile.documentScrollWidth).toBeLessThanOrEqual(mobile.viewport + 1);
  // Two rows (title row + condition/progress row), not three wrapped lines.
  expect(mobile.height).toBeLessThanOrEqual(80);
  expect(mobile.conditionWidth).toBeGreaterThan(20);
  expect(mobile.conditionScrollWidth).toBeGreaterThan(mobile.conditionClientWidth);
  expect(mobile.tokensWidth).toBeGreaterThan(70);
  expect(mobile.tokensWhiteSpace).toBe('nowrap');
  expect(mobile.progressWhiteSpace).toBe('nowrap');
  expect(mobile.progressHeight).toBeLessThanOrEqual(mobile.progressLineHeight * 1.5);
  expect(mobile.progressScrollWidth).toBeLessThanOrEqual(mobile.progressClientWidth + 1);
});

/**
 * Mock/constructed reason states: real Codex ThreadGoal / goals_1.sqlite /
 * rollouts carry no `reason` field, so tap-to-expand is verified with
 * explicitly constructed GoalState data, not real Codex session evidence.
 */
test.describe('mock goal reason touch interactions', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('mock touch: tapping a blocked goal reason opens the full text; outside tap and Escape close it', async ({
    page,
  }) => {
    await openMockedGoal(page, {
      condition: '等外部依赖恢复',
      active: true,
      paused: true,
      blocked: true,
      reason: MOCK_GOAL_REASON,
      setAt: Date.now(),
    });
    const bar = page.locator('.goal-bar');
    await expect(bar.locator('.interaction-title')).toBeVisible();
    await expect(bar.locator('.goal-reason')).toBeVisible();
    await expectGoalBarFits(page);

    const tip = page.locator('.ui-tip');
    await bar.locator('.goal-reason').tap();
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(MOCK_GOAL_REASON);
    await bar.tap({ position: { x: 2, y: 2 } });
    await expect(tip).toHaveCount(0);

    await bar.locator('.goal-reason').tap();
    await expect(tip).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tip).toHaveCount(0);

    // The tip never blocks reaching the edit action.
    await bar.locator('button[aria-label="编辑目标"]').tap();
    await expect(bar).toHaveClass(/goal-editing/);
  });

  test('mock touch: tapping a usage-limited goal reason opens the full text and outside tap closes it', async ({
    page,
  }) => {
    await openMockedGoal(page, {
      condition: '检查今日用量',
      active: true,
      paused: true,
      limited: 'usage',
      reason: MOCK_GOAL_REASON,
      setAt: Date.now(),
    });
    const bar = page.locator('.goal-bar');
    await expect(bar.locator('.interaction-title')).toHaveText('目标使用受限');
    await expect(bar.locator('.goal-reason')).toBeVisible();
    const tip = page.locator('.ui-tip');
    await bar.locator('.goal-reason').tap();
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(MOCK_GOAL_REASON);
    await bar.tap({ position: { x: 2, y: 2 } });
    await expect(tip).toHaveCount(0);
  });

  test('mock touch: tapping a paused goal reason opens the full text and Escape closes it', async ({ page }) => {
    await openMockedGoal(page, {
      condition: '整理发布说明',
      active: true,
      paused: true,
      reason: MOCK_GOAL_REASON,
      setAt: Date.now(),
    });
    const bar = page.locator('.goal-bar');
    await expect(bar.locator('.interaction-title')).toHaveText('已暂停的目标');
    await expect(bar.locator('.goal-reason')).toBeVisible();
    const tip = page.locator('.ui-tip');
    await bar.locator('.goal-reason').tap();
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(MOCK_GOAL_REASON);
    await page.keyboard.press('Escape');
    await expect(tip).toHaveCount(0);
  });

  test('mock touch: budget-limited goal opens budget hint from title and token progress', async ({ page }) => {
    await openMockedGoal(page, {
      condition: '优化构建速度',
      active: true,
      paused: true,
      limited: 'budget',
      tokenBudget: 250_000,
      tokens: 302_562,
      setAt: Date.now(),
    });
    const bar = page.locator('.goal-bar');
    await expect(bar.locator('.interaction-title')).toHaveText('目标受限');
    await expect(bar.locator('.goal-progress')).toHaveText('30.3万 / 25万');
    await expect(bar.locator('button[aria-label="继续目标"]')).toHaveCount(0);
    await expectGoalBarFits(page);

    const tip = page.locator('.ui-tip');
    await bar.locator('.goal-progress').tap();
    await expect(tip).toBeVisible();
    await expect(tip).toContainText('302,562 / 250,000');
    await expect(tip).toContainText(BUDGET_HINT);
    await bar.tap({ position: { x: 2, y: 2 } });
    await expect(tip).toHaveCount(0);

    await bar.locator('.interaction-title').tap();
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(BUDGET_HINT);
    await page.keyboard.press('Escape');
    await expect(tip).toHaveCount(0);
  });
});

/**
 * Open a native Codex session in a fresh context with the capabilities list,
 * detail and native goal read racing each other. The detail carries a null
 * transcript goal; the native `GET /goal` is delayed past it so a detail write
 * would discard the restore.
 */
async function openNativeCodexGoal(page: import('@playwright/test').Page, goal: GoalState): Promise<void> {
  const sessionId = CODEX_SESSION_IDS.main;
  await page.route(
    (url) => url.pathname === '/api/backends',
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await route.continue();
    },
  );
  await page.route(
    (url) => url.pathname === `/api/sessions/${sessionId}`,
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 350));
      await route.continue();
    },
  );
  await page.route(
    (url) => url.pathname === `/api/sessions/${sessionId}/goal`,
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ goal, native: true }),
      });
    },
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

test('a native Codex blocked goal appears on the first open of a fresh context', async ({ page }) => {
  const blockedGoal: GoalState = {
    condition: '等外部依赖恢复',
    active: true,
    paused: true,
    blocked: true,
    setAt: Date.now(),
  };
  await openNativeCodexGoal(page, blockedGoal);
  const bar = page.locator('.goal-bar');
  await expect(bar).toBeVisible({ timeout: 15_000 });
  await expect(bar).toHaveClass(/goal-blocked/);
  await expect(bar.locator('.goal-condition')).toHaveText('等外部依赖恢复');
  await expect(bar.locator('.interaction-title')).toHaveText('目标已停滞');
  const icon = bar.locator('.goal-warning-icon');
  await expect(icon).toHaveAttribute('role', 'img');
  await expect(icon).toHaveAttribute('aria-label', '目标已停滞');
  await expect(bar.locator('button[aria-label="继续目标"]')).toBeVisible();
});

test('a native Codex budget-limited goal shows token progress on first open without resume', async ({ page }) => {
  const budgetGoal: GoalState = {
    condition: '优化构建速度',
    active: true,
    paused: true,
    limited: 'budget',
    tokenBudget: 250_000,
    tokens: 302_562,
    setAt: Date.now(),
  };
  await openNativeCodexGoal(page, budgetGoal);
  const bar = page.locator('.goal-bar');
  await expect(bar).toBeVisible({ timeout: 15_000 });
  await expect(bar).toHaveClass(/goal-limited-budget/);
  await expect(bar.locator('.interaction-title')).toHaveText('目标受限');
  const icon = bar.locator('.goal-warning-icon');
  await expect(icon).toHaveAttribute('role', 'img');
  await expect(icon).toHaveAttribute('aria-label', '目标受限');
  await expect(bar.locator('.goal-progress')).toHaveText('30.3万 / 25万');
  await expect(bar.locator('button[aria-label="继续目标"]')).toHaveCount(0);
  await expect(bar.locator('button[aria-label="编辑目标"]')).toBeVisible();
  await expect(bar.locator('button[aria-label="清除目标"]')).toBeVisible();
});

test('a native Codex active goal appears on the first open of a fresh context', async ({ page }) => {
  const activeGoal: GoalState = {
    condition: '所有测试通过',
    active: true,
    setAt: Date.now(),
  };
  await openNativeCodexGoal(page, activeGoal);
  const bar = page.locator('.goal-bar');
  await expect(bar).toBeVisible({ timeout: 15_000 });
  await expect(bar.locator('.goal-condition')).toHaveText('所有测试通过');
});
