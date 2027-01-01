import fs from 'node:fs';
import path from 'node:path';
import { chromium, expect, test, type Page } from '@playwright/test';
import { SESSION_IDS, TITLES } from './corpus';
import { readToken } from './token';

/**
 * The list's running signal and desktop hover card. Real rows and the real
 * client store are exercised over a proxied WebSocket; only the run snapshots
 * a live CLI would produce are synthesised, since no real turn is spent here.
 */

const token = readToken();
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const headers = { authorization: `Bearer ${token}` };
const DEVICE_PREFS_KEY = 'hermit.prefs.v1';

function runningTask(id: string) {
  return {
    taskId: id,
    taskType: 'local_bash',
    description: 'sleep 300',
    command: 'sleep 300',
    status: 'running',
    startedAt: new Date().toISOString(),
    durationMs: null,
  };
}

function snapshot(runId: string, sessionId: string, paused: boolean, tasks: unknown[], ended = false) {
  const now = new Date().toISOString();
  return {
    runId,
    sessionId,
    cwd: process.cwd(),
    startedAt: now,
    turnStartedAt: now,
    turnActiveMs: 5_000,
    status: ended ? 'idle' : 'running',
    paused,
    tasks,
    events: [],
    seq: 1,
  };
}

function syntheticRuns() {
  return [
    snapshot('e2e-paused-tasks', SESSION_IDS.group, true, [runningTask('e2e-task-1')]),
    snapshot('e2e-active-tasks', SESSION_IDS.noTool, false, [runningTask('e2e-task-2')]),
    snapshot('e2e-paused-idle', SESSION_IDS.short, true, []),
    // A runtime can end the turn while its background terminals keep running.
    snapshot('e2e-ended-tasks', SESSION_IDS.duplicate, false, [runningTask('e2e-task-4')], true),
  ];
}

const RUN_IDS = {
  pausedTasks: 'e2e-paused-tasks',
  activeTasks: 'e2e-active-tasks',
  endedTasks: 'e2e-ended-tasks',
};

async function injectRuns(page: Page): Promise<(frame: unknown) => void> {
  const holder: { send: ((frame: unknown) => void) | null } = { send: null };
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    holder.send = (frame) => ws.send(JSON.stringify(frame));
    const server = ws.connectToServer();
    server.onMessage((message) => {
      const text = typeof message === 'string' ? message : message.toString('utf8');
      try {
        const frame = JSON.parse(text);
        if (frame?.type === 'hello') {
          frame.runs = [...(frame.runs ?? []), ...syntheticRuns()];
          ws.send(JSON.stringify(frame));
          return;
        }
      } catch {
        /* forward as-is */
      }
      ws.send(message);
    });
  });
  return (frame) => {
    if (!holder.send) throw new Error('websocket route is not connected yet');
    holder.send(frame);
  };
}

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

async function revealTargets(page: Page) {
  const toggle = page.locator('.project-row', { hasText: 'Hermit' }).locator('.project-toggle');
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  const showAll = page.locator('.session-show-all');
  if ((await showAll.count()) > 0) {
    await showAll.first().click();
    await expect(showAll).toHaveCount(0);
  }
  // The click leaves the pointer over whatever row replaced the button; park
  // it away once the rows are mounted so hover-only state (actions and the
  // immediate hover card) stays off.
  await page.mouse.move(1000, 850);
  await expect(page.locator('.ui-hover-card')).toHaveCount(0);
  const row = page.locator(`.session-row[data-session-id="${SESSION_IDS.group}"]`);
  await expect(row).toBeVisible();
}

function row(page: Page, id: string) {
  return page.locator(`.session-row[data-session-id="${id}"]`);
}

async function setDevicePrefs(page: Page, values: unknown) {
  await page.evaluate(
    ({ key, prefs }) => {
      localStorage.setItem(
        key,
        JSON.stringify({
          version: 1,
          revision: Date.now(),
          source: 'e2e',
          values: prefs,
        }),
      );
    },
    { key: DEVICE_PREFS_KEY, prefs: values },
  );
}

test('desktop session rows and hover card reflect background tasks', async ({ page, request }) => {
  const errors = watchErrors(page);
  const sendFrame = await injectRuns(page);
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    appearance?: { themeMode: string; [key: string]: unknown };
  };
  const original = before.appearance ?? { themeMode: 'system', uiFontSize: 14, codeFontSize: 14 };

  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await revealTargets(page);

  const pausedRow = row(page, SESSION_IDS.group);
  const activeRow = row(page, SESSION_IDS.noTool);
  const idleRow = row(page, SESSION_IDS.short);
  const endedRow = row(page, SESSION_IDS.duplicate);

  await expect(pausedRow.locator('.session-spinner')).toBeVisible();
  await expect(activeRow.locator('.session-spinner')).toBeVisible();
  await expect(idleRow.locator('.session-spinner')).toHaveCount(0);
  await expect(endedRow.locator('.session-spinner')).toBeVisible();

  await pausedRow.hover();
  const card = page.locator('.ui-hover-card');
  await page.waitForTimeout(150);
  await expect(card).toBeVisible();
  // The cold first card fades in; row handoffs below skip that enter fade.
  await expect(card).not.toHaveAttribute('data-instant', 'true');
  // Pin / archive carry aria-labels only; hovering them must not pop a tip.
  await pausedRow.locator('xpath=..').locator('button[aria-label^="置顶："]').hover();
  await expect(page.locator('.ui-tip-group[data-show="true"]')).toHaveCount(0);
  await pausedRow.hover();
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('role', 'tooltip');
  await expect(card.locator('.session-card-title-text')).toHaveText(TITLES.group);
  await expect(card.locator('.session-card-title .engine-mark')).toBeVisible();
  await expect(card.locator('.session-card-title .engine-mark path')).toHaveAttribute('fill', '#D97A45');
  await expect(card.locator('.session-card-title-text')).toHaveCSS('white-space', 'nowrap');
  await expect(card.locator('.session-card-title-text')).toHaveCSS('text-overflow', 'ellipsis');
  await expect(card.locator('.session-card-title-text')).toHaveCSS('overflow', 'hidden');
  await expect(card.locator('.session-card-project')).toHaveText('Hermit');
  await expect(card.locator('.session-card-project')).not.toContainText('/');
  await expect(card.locator('.session-card-time')).not.toBeEmpty();
  await expect(card.locator('.session-card-status')).toHaveText('运行中 · 等待 1 个后台任务');
  await expect(card.locator('.session-card-dot')).toHaveClass(/running/);
  await expect(card.locator('.session-card-body')).toBeVisible();
  await expect(card.locator('.session-card-body')).not.toHaveClass(/live/);
  // Live activity replaces the transcript preview and keeps the body pure text.
  sendFrame({
    type: 'session_activity',
    sessionId: SESSION_IDS.group,
    activity: { kind: 'reply', text: '正在核对合并脚本。' },
  });
  await expect(card.locator('.session-card-body')).toHaveText('正在核对合并脚本。');
  await expect(card.locator('.session-card-body')).toHaveClass(/live/);
  sendFrame({
    type: 'session_activity',
    sessionId: SESSION_IDS.group,
    activity: { kind: 'tool', name: 'Read', input: { file_path: 'scripts/merge-to-main.mjs' } },
  });
  await expect(card.locator('.session-card-body')).toHaveText('读取 merge-to-main.mjs');
  await expect(card.locator('.session-card-body')).not.toHaveClass(/live/);
  await expect(card.locator('.session-card-body svg')).toHaveCount(0);
  await expect(card).toHaveCSS('pointer-events', 'auto');
  const cardId = await card.getAttribute('id');
  expect(cardId).toBeTruthy();
  await expect(pausedRow).toHaveAttribute('aria-describedby', new RegExp(`(^|\\s)${cardId}(\\s|$)`));
  const box = await card.boundingBox();
  const rowBox = await pausedRow.boundingBox();
  if (!box || !rowBox) throw new Error('missing card or row box');
  expect(box.width).toBeCloseTo(288, 0);
  expect(box.x).toBeGreaterThan(rowBox.x + rowBox.width - 1);
  expect(box.y).toBeLessThan(rowBox.y + rowBox.height);
  await page.screenshot({ path: path.join(artifacts, 'session-card-light.png') });

  await activeRow.hover();
  await expect(card.locator('.session-card-title-text')).toHaveText(TITLES.noTool);
  await expect(card.locator('.session-card-status')).toHaveText('运行中 · 另有 1 个后台任务');
  // One row handing the card to the next swaps the opaque surface in place,
  // without the enter fade that would show the message-nav rail through it.
  await expect(card).toHaveAttribute('data-instant', 'true');

  await idleRow.hover();
  await expect(card.locator('.session-card-title-text')).toHaveText(TITLES.short);
  await expect(card.locator('.session-card-body')).toHaveText('这是一条很短的回答。');
  await expect(card.locator('.session-card-status')).toHaveText('空闲');

  await endedRow.hover();
  await expect(card.locator('.session-card-title-text')).toHaveText(TITLES.duplicate);
  await expect(card.locator('.session-card-status')).toHaveText('运行中 · 等待 1 个后台任务');

  // The keeper's terminal settles: the ended run drops back to idle.
  sendFrame({
    type: 'background_tasks',
    runId: RUN_IDS.endedTasks,
    sessionId: SESSION_IDS.duplicate,
    tasks: [],
  });
  await page.mouse.move(1000, 850);
  await expect(endedRow.locator('.session-spinner')).toHaveCount(0);
  await endedRow.hover();
  await expect(card.locator('.session-card-status')).toHaveText('空闲');
  // Restore the ended keeper with one live task for the remaining checks.
  sendFrame({
    type: 'background_tasks',
    runId: RUN_IDS.endedTasks,
    sessionId: SESSION_IDS.duplicate,
    tasks: [runningTask('e2e-task-4')],
  });
  await page.mouse.move(1000, 850);
  await expect(endedRow.locator('.session-spinner')).toBeVisible();

  // Live task updates re-derive the row signal and the card without a reload.
  sendFrame({
    type: 'background_tasks',
    runId: RUN_IDS.pausedTasks,
    sessionId: SESSION_IDS.group,
    tasks: [runningTask('e2e-task-1'), runningTask('e2e-task-3')],
  });
  await page.mouse.move(1000, 850);
  await expect(card).toHaveCount(0);
  await expect(pausedRow.locator('.session-spinner')).toBeVisible();
  await pausedRow.hover();
  await expect(card.locator('.session-card-status')).toHaveText('运行中 · 等待 2 个后台任务');

  sendFrame({
    type: 'background_tasks',
    runId: RUN_IDS.pausedTasks,
    sessionId: SESSION_IDS.group,
    tasks: [],
  });
  await page.mouse.move(1000, 850);
  await expect(card).toHaveCount(0);
  await expect(pausedRow.locator('.session-spinner')).toHaveCount(0);
  await pausedRow.hover();
  await expect(card.locator('.session-card-status')).toHaveText('空闲');

  sendFrame({
    type: 'background_tasks',
    runId: RUN_IDS.pausedTasks,
    sessionId: SESSION_IDS.group,
    tasks: [runningTask('e2e-task-1')],
  });
  await page.mouse.move(1000, 850);
  await expect(card).toHaveCount(0);
  await expect(pausedRow.locator('.session-spinner')).toBeVisible();

  // Dark mode reuses the same tokens; the card keeps its surface and text.
  await setDevicePrefs(page, { appearance: { ...original, themeMode: 'dark' } });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await revealTargets(page);
  await pausedRow.hover();
  await expect(card).toBeVisible();
  await expect(card.locator('.session-card-status')).toHaveText('运行中 · 等待 1 个后台任务');
  await page.screenshot({ path: path.join(artifacts, 'session-card-dark.png') });

  // Keyboard focus opens the card too, and Escape closes it.
  await page.mouse.move(10, 10);
  await expect(card).toHaveCount(0);
  await pausedRow.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(card).toBeVisible();
  await expect(pausedRow).toHaveAttribute('aria-describedby', new RegExp(cardId ?? ''));
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(pausedRow).not.toHaveAttribute('aria-describedby', /./);

  // English catalog renders the same count with singular grammar.
  await setDevicePrefs(page, { appearance: original, locale: 'en' });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await revealTargets(page);
  await pausedRow.hover();
  await expect(page.locator('.ui-hover-card .session-card-status')).toHaveText(
    'Running · waiting on 1 background task',
  );
  await expect(page.locator('.ui-hover-card .session-card-title-text')).toHaveText(TITLES.group);

  // Right-clicking the row opens its menu and dismisses the card immediately;
  // closing the menu must not reopen it while the pointer stays over the row.
  await pausedRow.click({ button: 'right' });
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(page.locator('.ui-hover-card')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await page.waitForTimeout(900);
  await expect(page.locator('.ui-hover-card')).toHaveCount(0);

  expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
});

test('hiding sidebar runtime icons collapses the row and keeps the brand mark in the hover card', async ({ page }) => {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await setDevicePrefs(page, {
    display: {
      timeline: 'standard',
      foldedReplies: 'final',
      showInternalEvents: false,
      sidebarRuntimeIcons: false,
    },
  });
  await page.reload();
  await revealTargets(page);

  const target = row(page, SESSION_IDS.group);
  await expect(target.locator('.session-engine-slot')).toHaveCount(0);
  await target.hover();
  const card = page.locator('.ui-hover-card');
  await expect(card).toBeVisible();
  await expect(card.locator('.session-card-title .engine-mark')).toBeVisible();
  await expect(card.locator('.session-card-title .engine-mark path')).toHaveAttribute('fill', '#D97A45');
  await expect(card.locator('.session-card-title-text')).toHaveText(TITLES.group);
  await page.screenshot({ path: path.join(artifacts, 'session-card-brand-mark.png') });
});

test('general settings switch hides sidebar runtime icons', async ({ page }) => {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-view:not(.settings-skeleton)')).toBeVisible();
  await page.locator('.settings-nav-item').filter({ hasText: '通用' }).click();
  await expect(page.locator('.settings-subhead').filter({ hasText: '主侧栏' })).toBeVisible();

  const toggle = page.getByRole('switch', { name: '显示运行时图标' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await page.screenshot({ path: path.join(artifacts, 'settings-sidebar-runtime-icons.png') });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect
    .poll(() =>
      page.evaluate((key) => {
        try {
          const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as {
            values?: { display?: { sidebarRuntimeIcons?: boolean } };
          } | null;
          return parsed?.values?.display?.sidebarRuntimeIcons;
        } catch {
          return undefined;
        }
      }, DEVICE_PREFS_KEY),
    )
    .toBe(false);

  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.sidebar')).toBeVisible();
  await revealTargets(page);
  await expect(row(page, SESSION_IDS.group).locator('.session-engine-slot')).toHaveCount(0);
  await page.screenshot({ path: path.join(artifacts, 'sidebar-runtime-icons-hidden.png') });
});

test('phone rows show the running signal without a hover card', async () => {
  const browser = await chromium.launch({
    args: ['--blink-settings=primaryPointerType=2,availablePointerTypes=2,primaryHoverType=2,availableHoverTypes=2'],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce',
      locale: 'zh-CN',
    });
    const page = await context.newPage();
    const errors = watchErrors(page);
    await injectRuns(page);
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await expect(page.locator('.mobile-sessions-page .sidebar')).toBeVisible();
    // Accordion: open the project holding the seeded conversations.
    const group = page.locator('.project-group:has(.project-count)').first();
    const toggle = group.locator('.project-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(group.locator('.session-row').first()).toBeVisible();

    // The phone keeps its two-line row and shows the same running signal; the
    // hover card is desktop-only, so even a mouse hover opens nothing.
    const pausedRow = group.locator(`.session-row[data-session-id="${SESSION_IDS.group}"]`);
    if ((await pausedRow.count()) === 0) {
      const showAll = group.locator('.session-show-all');
      if ((await showAll.count()) > 0) await showAll.first().click();
      await page.mouse.move(10, 800);
    }
    await expect(pausedRow).toBeVisible();
    await expect(pausedRow.locator('.session-preview')).toBeVisible();
    await expect(pausedRow.locator('.session-spinner')).toBeVisible();
    await pausedRow.hover();
    await page.waitForTimeout(700);
    await expect(page.locator('.ui-hover-card')).toHaveCount(0);
    await group.locator('.project-row').hover();
    await page.waitForTimeout(900);
    await expect(page.locator('.ui-hover-card')).toHaveCount(0);
    await page.screenshot({ path: path.join(artifacts, 'session-card-phone.png') });
    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  } finally {
    await browser.close();
  }
});
