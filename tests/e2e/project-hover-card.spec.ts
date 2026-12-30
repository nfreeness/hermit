import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { readToken } from './token';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const DEVICE_PREFS_KEY = 'hermit.prefs.v1';
fs.mkdirSync(path.join(process.cwd(), 'artifacts'), { recursive: true });

interface ProjectSummary {
  id: string;
  name: string;
  path: string;
  sessionCount: number;
}

async function listProjects(request: APIRequestContext) {
  return (await (await request.get('/api/projects', { headers })).json()) as ProjectSummary[];
}

async function createTempProject(request: APIRequestContext, name: string) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hover-card-'));
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  const created = await request.post('/api/projects', { headers, data: { path: dir } });
  if (!created.ok()) {
    fs.rmSync(parent, { recursive: true, force: true });
    throw new Error(`failed to create project ${dir}: ${created.status()}`);
  }
  const project = (await created.json()) as ProjectSummary;
  return {
    project,
    cleanup: async () => {
      try {
        await request.delete(`/api/projects/${encodeURIComponent(project.id)}`, { headers });
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    },
  };
}

function projectGroup(page: Page, name: string) {
  return page.locator('.project-group').filter({ has: page.locator('.project-name', { hasText: name }) });
}

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function revealProject(page: Page, group: ReturnType<typeof projectGroup>) {
  const toggle = group.locator('.project-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  const showAll = group.locator('.session-show-all');
  if ((await showAll.count()) > 0) await showAll.first().click();
  await page.mouse.move(1000, 850);
}

function expectedHomePath(pathValue: string, home: string | undefined): string {
  if (!home || !home.startsWith('/') || !pathValue.startsWith('/')) return pathValue;
  const root = home.replace(/\/+$/, '');
  if (!root) return pathValue;
  if (pathValue.replace(/\/+$/, '') === root) return '~';
  if (pathValue.startsWith(`${root}/`)) return `~${pathValue.slice(root.length)}`;
  return pathValue;
}

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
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

test('project hover card shows visible count, home path, immediate open and layering', async ({ page, request }) => {
  const errors = watchErrors(page);
  const temp = await createTempProject(request, 'hover-card-other');
  try {
    const meta = (await (await request.get('/api/meta', { headers })).json()) as { home?: string };
    const projects = await listProjects(request);
    const hermitProject = projects.find((project) => project.name === 'Hermit');
    if (!hermitProject) throw new Error('missing Hermit project');

    await openApp(page);
    const hermitGroup = projectGroup(page, 'Hermit');
    await expect(hermitGroup).toBeVisible();
    await revealProject(page, hermitGroup);
    const hermitCount = await hermitGroup.locator('.session-row').count();
    expect(hermitCount).toBeGreaterThan(0);
    // Pinned and archived sessions are hidden from the project group; the card
    // reports the visible count, not the API's all-sessions count.
    expect(hermitCount).toBeLessThan(hermitProject.sessionCount);

    const card = page.locator('.ui-hover-card');
    const hermitRow = hermitGroup.locator('.project-row');
    const otherGroup = projectGroup(page, temp.project.name);
    await expect(otherGroup).toBeVisible();
    const otherRow = otherGroup.locator('.project-row');

    await hermitRow.hover();
    await page.waitForTimeout(150);
    await expect(card).toBeVisible();
    await expect(card.locator('.project-card-title span')).toHaveText('Hermit');
    await expect(card.locator('.project-card-count span')).toHaveText(`${hermitCount} 个会话`);
    await expect(card.locator('.project-card-path span')).toHaveText(expectedHomePath(hermitProject.path, meta.home));
    await expect(card.locator('.project-card-divider')).toBeVisible();
    await expect(card).toHaveCSS('pointer-events', 'auto');
    await expect(card).toHaveCSS('z-index', '99');
    const cardId = await card.getAttribute('id');
    expect(cardId).toBeTruthy();
    await expect(hermitRow.locator('.project-toggle')).toHaveAttribute(
      'aria-describedby',
      new RegExp(`(^|\\s)${cardId}(\\s|$)`),
    );
    const box = await card.boundingBox();
    const rowBox = await hermitRow.boundingBox();
    if (!box || !rowBox) throw new Error('missing card or project row box');
    expect(box.width).toBeCloseTo(244, 0);
    expect(box.x).toBeGreaterThan(rowBox.x + rowBox.width - 1);
    await page.screenshot({ path: path.join(process.cwd(), 'artifacts', 'project-card-light.png') });

    // Entering the card keeps it open across the pointer grace.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(350);
    await expect(card).toBeVisible();

    // A warm list replaces the card immediately; a project with no visible
    // sessions reports zero.
    await otherRow.hover();
    await expect(card.locator('.project-card-title span')).toHaveText(temp.project.name, { timeout: 500 });
    await expect(card.locator('.project-card-count span')).toHaveText('0 个会话');
    await expect(card.locator('.project-card-path span')).toHaveText(expectedHomePath(temp.project.path, meta.home));
    await expect(page.locator('.ui-hover-card')).toHaveCount(1);

    // Clicking the row dismisses the card and does not leave it hanging.
    await otherRow.click();
    await expect(card).toHaveCount(0);
    await page.mouse.move(1000, 850);
    await page.waitForTimeout(300);

    // A tip stays above the card. The action strip only accepts pointer events
    // while the row is hovered, so enter the row first.
    const action = hermitRow.locator('.project-action[aria-label^="项目操作"]');
    await hermitRow.hover();
    await action.hover();
    const tip = page.locator('.ui-tip-group[data-show="true"]');
    await expect(tip).toBeVisible();
    await expect(card).toBeVisible();
    const zTip = Number(await tip.evaluate((element) => getComputedStyle(element).zIndex));
    const zCard = Number(await card.evaluate((element) => getComputedStyle(element).zIndex));
    expect(zTip).toBeGreaterThan(zCard);

    // A menu open on another row stays above the new card.
    await hermitRow.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: /^项目操作/ });
    await expect(menu).toBeVisible();
    await expect(card).toHaveCount(0);
    await otherRow.hover();
    await expect(card).toBeVisible();
    await expect(card.locator('.project-card-title span')).toHaveText(temp.project.name);
    await expect(menu).toBeVisible();
    const zMenu = Number(await menu.evaluate((element) => getComputedStyle(element).zIndex));
    const zCardOverMenu = Number(await card.evaluate((element) => getComputedStyle(element).zIndex));
    expect(zMenu).toBeGreaterThan(zCardOverMenu);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await page.mouse.move(1000, 850);
    await page.waitForTimeout(300);
    await expect(card).toHaveCount(0);

    // Renaming suppresses the card entirely.
    await hermitRow.click({ button: 'right' });
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: '重命名项目' }).click();
    const input = page.getByRole('textbox', { name: '重命名项目' });
    await expect(input).toBeVisible();
    await input.hover();
    await page.waitForTimeout(900);
    await expect(card).toHaveCount(0);
    await input.press('Escape');

    expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
  } finally {
    await temp.cleanup();
  }
});

test('project cards stay inside the viewport near the bottom edge', async ({ page, request }) => {
  const temp = await createTempProject(request, 'hover-card-bottom');
  try {
    await page.setViewportSize({ width: 1440, height: 600 });
    await openApp(page);
    const hermitGroup = projectGroup(page, 'Hermit');
    await revealProject(page, hermitGroup);
    const scroller = page.locator('.sidebar-scroll');
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await page.mouse.move(1000, 300);

    const card = page.locator('.ui-hover-card');
    const assertInside = async (row: Locator) => {
      const viewport = page.viewportSize();
      if (!viewport) throw new Error('missing viewport');
      const box = await card.boundingBox();
      const rowBox = await row.boundingBox();
      if (!box || !rowBox) throw new Error('missing card or row box');
      // Near the bottom edge the card stays beside the row (same horizontal
      // position) and only slides up to stay inside the viewport.
      expect(box.x).toBeGreaterThanOrEqual(rowBox.x + rowBox.width + 1);
      expect(box.x).toBeLessThanOrEqual(rowBox.x + rowBox.width + 3);
      expect(box.y).toBeGreaterThanOrEqual(7.5);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width - 7.5);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 7.5);
      expect(box.y).toBeLessThan(rowBox.y);
    };

    const bottomRow = projectGroup(page, temp.project.name).locator('.project-row');
    await expect(bottomRow).toBeVisible();
    await bottomRow.hover();
    await expect(card.locator('.project-card-title span')).toHaveText(temp.project.name);
    await assertInside(bottomRow);

    await page.mouse.move(1000, 300);
    await page.waitForTimeout(300);
    const lastSession = page.locator('.sidebar-scroll .session-row').last();
    await expect(lastSession).toBeVisible();
    // Trailing project rows can follow the last session row, so shrink the
    // window until that row itself sits near the bottom edge.
    const lastSessionBox = await lastSession.boundingBox();
    if (!lastSessionBox) throw new Error('missing last session box');
    await page.setViewportSize({
      width: 1440,
      height: Math.max(320, Math.round(lastSessionBox.y + lastSessionBox.height + 60)),
    });
    await lastSession.hover();
    await expect(card.locator('.session-card-title')).toBeVisible();
    await assertInside(lastSession);
  } finally {
    await temp.cleanup();
  }
});

test('long non-home path wraps and scrolls inside a short viewport', async ({ page, request }) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hover-card-long-'));
  const longName = 'very-long-project-directory-name-for-hover-card-wrapping';
  const dir = path.join(parent, 'segment-one-with-a-long-name', 'segment-two-with-a-long-name', longName);
  fs.mkdirSync(dir, { recursive: true });
  let projectId: string | undefined;
  try {
    const created = await request.post('/api/projects', { headers, data: { path: dir } });
    expect(created.ok()).toBe(true);
    const project = (await created.json()) as ProjectSummary;
    projectId = project.id;

    await page.setViewportSize({ width: 1440, height: 200 });
    await openApp(page);
    const row = projectGroup(page, longName).locator('.project-row');
    await expect(row).toBeVisible();
    await row.hover();
    const card = page.locator('.ui-hover-card');
    await expect(card).toBeVisible();
    await expect(card.locator('.project-card-path span')).toHaveText(project.path);
    const box = await card.boundingBox();
    if (!box) throw new Error('missing card box');
    expect(box.y).toBeGreaterThanOrEqual(7.5);
    expect(box.y + box.height).toBeLessThanOrEqual(200 - 7.5);
    const metrics = await card.evaluate((element) => ({
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      overflowY: getComputedStyle(element).overflowY,
    }));
    expect(metrics.overflowY).toBe('auto');
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
    await card.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const pathBox = await card.locator('.project-card-path').boundingBox();
    if (!pathBox) throw new Error('missing path box');
    expect(pathBox.y).toBeGreaterThanOrEqual(box.y - 1);
    expect(pathBox.y + pathBox.height).toBeLessThanOrEqual(box.y + box.height + 1);
  } finally {
    if (projectId) await request.delete(`/api/projects/${encodeURIComponent(projectId)}`, { headers });
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('project card falls back to the full path when /api/meta fails', async ({ page, request }) => {
  const projects = await listProjects(request);
  const hermitPath = projects.find((project) => project.name === 'Hermit')?.path;
  if (!hermitPath) throw new Error('missing Hermit project');
  await page.route('**/api/meta', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"unavailable"}' }),
  );
  await openApp(page);
  const row = projectGroup(page, 'Hermit').locator('.project-row');
  await row.hover();
  const card = page.locator('.ui-hover-card');
  await expect(card).toBeVisible();
  await expect(card.locator('.project-card-path span')).toHaveText(hermitPath);
});

test('project card follows dark theme and English plural copy', async ({ page, request }) => {
  const temp = await createTempProject(request, 'hover-card-empty');
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    appearance?: { themeMode: string; [key: string]: unknown };
    locale?: string;
  };
  const original = before.appearance ?? { themeMode: 'system', uiFontSize: 14, codeFontSize: 14 };
  const originalLocale = before.locale ?? 'zh-CN';
  try {
    await openApp(page);
    await setDevicePrefs(page, { appearance: { ...original, themeMode: 'dark' } });
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const hermitGroup = projectGroup(page, 'Hermit');
    await revealProject(page, hermitGroup);
    const count = await hermitGroup.locator('.session-row').count();
    await hermitGroup.locator('.project-row').hover();
    const card = page.locator('.ui-hover-card');
    await expect(card).toBeVisible();
    await expect(card.locator('.project-card-count span')).toHaveText(`${count} 个会话`);
    await page.screenshot({ path: path.join(process.cwd(), 'artifacts', 'project-card-dark.png') });

    await setDevicePrefs(page, { appearance: original, locale: 'en' });
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    const hermitEn = projectGroup(page, 'Hermit');
    await revealProject(page, hermitEn);
    await hermitEn.locator('.project-row').hover();
    await expect(card).toBeVisible();
    await expect(card.locator('.project-card-count span')).toHaveText(`${count} sessions`);
    await projectGroup(page, temp.project.name).locator('.project-row').hover();
    await expect(card.locator('.project-card-count span')).toHaveText('0 sessions', { timeout: 500 });
  } finally {
    try {
      await temp.cleanup();
    } finally {
      if (page.url().startsWith('http')) {
        await setDevicePrefs(page, { appearance: original, locale: originalLocale });
      }
    }
  }
});

test('releasing a project drag does not reopen the hover card at the pointer', async ({ page, request }) => {
  const temp = await createTempProject(request, 'hover-card-drag');
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    projectOrder?: string[];
  };
  try {
    await openApp(page);
    const hermitGroup = projectGroup(page, 'Hermit');
    await expect(hermitGroup).toBeVisible();
    await page.mouse.move(1000, 850);
    // Collapse the seeded project so both rows stay fixed during the gesture.
    const toggle = hermitGroup.locator('.project-toggle');
    if ((await toggle.getAttribute('aria-expanded')) === 'true') {
      await toggle.click();
      await page.waitForTimeout(300);
    }
    const card = page.locator('.ui-hover-card');
    await hermitGroup.locator('.project-row').hover();
    await expect(card).toBeVisible();
    const source = hermitGroup.locator('.project-toggle');
    const target = projectGroup(page, temp.project.name).locator('.project-toggle');
    await expect(target).toBeVisible();
    const sourceBox = (await source.boundingBox())!;
    const targetBox = (await target.boundingBox())!;
    const x = sourceBox.x + sourceBox.width / 2;
    const startDragging = async (): Promise<boolean> => {
      await page.mouse.move(x, sourceBox.y + sourceBox.height / 2);
      await page.waitForTimeout(120);
      await page.mouse.down();
      await page.mouse.move(x + 3, sourceBox.y + 8, { steps: 3 });
      await page.mouse.move(x + 6, sourceBox.y + 12, { steps: 3 });
      return (await page.locator('.sidebar-drag-ghost').count()) > 0;
    };
    let started = false;
    for (let attempt = 0; attempt < 3 && !started; attempt += 1) {
      started = await startDragging();
      if (!started) {
        await page.mouse.up();
        await page.waitForTimeout(400);
      }
    }
    await expect(page.locator('.sidebar-drag-ghost')).toHaveCount(1);
    await expect(card).toHaveCount(0);
    const targetY = targetBox.y + targetBox.height / 2;
    await page.mouse.move(x, targetY, { steps: 15 });
    for (let i = 0; i < 3; i += 1) {
      await page.mouse.move(x, targetY + (i % 2 === 0 ? 2 : 0), { steps: 2 });
      await page.waitForTimeout(120);
    }
    await page.mouse.up();
    await expect(page.locator('.sidebar-drag-ghost')).toHaveCount(0);
    // Chromium re-dispatches pointerover/pointerenter after dragend; that
    // synthetic event must not open the card for the row under the pointer.
    await page.waitForTimeout(1100);
    await expect(page.locator('.ui-hover-card')).toHaveCount(0);
  } finally {
    await request.patch('/api/preferences', {
      headers,
      data: { projectOrder: before.projectOrder ?? [] },
    });
    await temp.cleanup();
  }
});

test.describe('normal motion', () => {
  test.use({ reducedMotion: 'no-preference' });

  test('replacing a visible card never leaves two cards mounted', async ({ page, request }) => {
    const temp = await createTempProject(request, 'hover-card-motion');
    try {
      await openApp(page);
      const hermitGroup = projectGroup(page, 'Hermit');
      await expect(hermitGroup).toBeVisible();
      await page.mouse.move(1000, 850);
      const card = page.locator('.ui-hover-card');
      await hermitGroup.locator('.project-row').hover();
      await expect(card).toBeVisible();
      // The cold first card keeps its enter fade.
      await expect(card).not.toHaveAttribute('data-instant', 'true');
      await expect(card).toHaveCSS('animation-name', 'ui-hover-card-in');
      await projectGroup(page, temp.project.name).locator('.project-row').hover();
      await expect(card.locator('.project-card-title span')).toHaveText(temp.project.name, {
        timeout: 500,
      });
      // Handing the card to another project skips the fade so the surface
      // stays opaque while it is swapped.
      await expect(card).toHaveAttribute('data-instant', 'true');
      await expect(card).toHaveCSS('animation-name', 'none');
      await expect(page.locator('.ui-hover-card')).toHaveCount(1);
      await page.waitForTimeout(50);
      await expect(page.locator('.ui-hover-card')).toHaveCount(1);
      await page.mouse.move(1000, 850);
      await expect(card).toHaveCount(0);
    } finally {
      await temp.cleanup();
    }
  });
});
