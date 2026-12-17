import { test, expect } from '@playwright/test';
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
  await expect(page.locator('.notice-success', { hasText: '目标已达成' })).toHaveCount(1);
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
 * fixture transcript. Pair with `mockBlockedGoalFrames` when the live viewing
 * channel also reports that session, so both paths agree on the mocked value.
 */
async function mockSessionGoal(
  page: import('@playwright/test').Page,
  sessionId: string,
  goal: GoalState,
): Promise<void> {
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
async function mockBlockedGoalFrames(
  page: import('@playwright/test').Page,
  sessionId: string,
  goal: GoalState,
): Promise<void> {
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

test('a blocked goal shows its desktop title and a phone-accessible marker without breaking layout', async ({
  page,
}) => {
  const sessionId = SESSION_IDS.activeGoal;
  const blockedGoal: GoalState = {
    condition: '等外部依赖恢复',
    active: true,
    paused: true,
    blocked: true,
    setAt: Date.now(),
  };
  await mockSessionGoal(page, sessionId, blockedGoal);
  await mockBlockedGoalFrames(page, sessionId, blockedGoal);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  const bar = page.locator('.goal-bar');
  await expect(bar).toBeVisible();
  await expect(bar).toHaveClass(/goal-blocked/);
  await expect(bar.locator('.interaction-title')).toBeVisible();
  await expect(bar.locator('.interaction-title')).toHaveText('目标受阻');
  const icon = bar.locator('.goal-blocked-icon');
  await expect(icon).toHaveAttribute('role', 'img');
  await expect(icon).toHaveAttribute('aria-label', '目标受阻');

  // At ≤560px the title is hidden, the accessible icon remains visible, and
  // the chip stays within the viewport with room for the condition.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(bar.locator('.interaction-title')).toBeHidden();
  await expect(icon).toBeVisible();
  await expect(bar.locator('.goal-condition')).toBeVisible();
  const layout = await bar.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const actions = element.querySelector('.goal-actions')?.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      viewport: window.innerWidth,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      conditionWidth: element.querySelector('.goal-condition')?.getBoundingClientRect().width ?? 0,
      actionsWidth: actions?.width ?? 0,
      documentScrollWidth: document.documentElement.scrollWidth,
    };
  });
  expect(layout.left).toBeGreaterThanOrEqual(0);
  expect(layout.right).toBeLessThanOrEqual(layout.viewport + 1);
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
  expect(layout.documentScrollWidth).toBeLessThanOrEqual(layout.viewport + 1);
  expect(layout.conditionWidth).toBeGreaterThan(20);
  expect(layout.actionsWidth).toBeGreaterThan(0);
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
  await expect(bar.locator('.interaction-title')).toHaveText('目标受阻');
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
