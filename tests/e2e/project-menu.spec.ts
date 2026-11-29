import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { ProjectInfo, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;

async function openApp(page: Page) {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await page.waitForTimeout(500);
}

function projectGroup(page: Page, name: string) {
  return page.locator('.project-group').filter({ has: page.locator('.project-name', { hasText: name }) });
}

async function openProjectMenu(page: Page, name: string) {
  const row = projectGroup(page, name).first().locator('.project-row');
  // Hover no longer parks a "more" button on the row; the menu lives on the
  // row's context menu, like the session actions.
  await row.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: /^项目操作/ });
  await expect(menu).toBeVisible();
  return menu;
}

async function listProjects(request: APIRequestContext): Promise<ProjectInfo[]> {
  return (await (await request.get('/api/projects', { headers })).json()) as ProjectInfo[];
}

async function listSessions(request: APIRequestContext): Promise<SessionSummary[]> {
  return (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
}

test('project menu renames the sidebar alias only, and removal drops it', async ({ page, request }) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-alias-'));
  const dir = path.join(parent, '1234');
  fs.mkdirSync(dir);
  const created = await request.post('/api/projects', { headers, data: { path: dir } });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: string };

  try {
    await openApp(page);
    await expect(projectGroup(page, '1234')).toBeVisible();

    const menu = await openProjectMenu(page, '1234');
    await expect(menu.getByRole('menuitem', { name: '重命名项目' })).toBeVisible();
    // File-manager actions only exist in the desktop shell: a browser has no
    // desktop to show them on.
    await expect(menu.getByRole('menuitem', { name: /在\s*(Finder|文件管理器|文件资源管理器)\s*中打开/ })).toHaveCount(
      0,
    );
    await expect(menu.getByRole('menuitem', { name: '从主侧栏移除项目' })).toBeVisible();

    await menu.getByRole('menuitem', { name: '重命名项目' }).click();
    // The alias input replaces `.project-name`, so it cannot be scoped by the
    // group's name filter while editing.
    const input = page.getByRole('textbox', { name: '重命名项目' });
    await expect(input).toBeVisible();
    await input.fill('ABCD');
    await input.press('Enter');
    await expect(projectGroup(page, 'ABCD').locator('.project-name')).toHaveText('ABCD');

    // The alias lives in ~/.hermit-ai only; the folder keeps its name.
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.readdirSync(parent)).toEqual(['1234']);
    expect((await listProjects(request)).find((project) => project.path === dir)?.name).toBe('ABCD');

    // Removing the project drops the alias with the config entry, so adding
    // the same path again falls back to the folder name.
    await openProjectMenu(page, 'ABCD');
    await page.getByRole('menuitem', { name: '从主侧栏移除项目' }).click();
    // The terminal panel keeps its own ConfirmDialog mounted, so scope by text.
    const dialog = page.locator('.confirm-dialog').filter({ hasText: '从主侧栏移除项目' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('会话都不会删除');
    await dialog.getByRole('button', { name: '移除' }).click();
    await expect(projectGroup(page, 'ABCD')).toHaveCount(0);

    const readded = await request.post('/api/projects', { headers, data: { path: dir } });
    expect(readded.ok()).toBe(true);
    expect(((await readded.json()) as { name: string }).name).toBe('1234');
    await expect(projectGroup(page, '1234')).toBeVisible();
  } finally {
    await request.delete(`/api/projects/${encodeURIComponent(id)}`, { headers });
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('right-clicking a project opens the same actions', async ({ page, request }) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-ctx-'));
  const dir = path.join(parent, 'ctx-project');
  fs.mkdirSync(dir);
  const created = await request.post('/api/projects', { headers, data: { path: dir } });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: string };

  try {
    await openApp(page);
    const row = projectGroup(page, 'ctx-project').first().locator('.project-row');
    const toggle = row.locator('.project-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await row.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: /^项目操作/ });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem')).toHaveText(['合并到项目…', '重命名项目', '从主侧栏移除项目']);
    // A right-click must not toggle the project the way a left click does.
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  } finally {
    await request.delete(`/api/projects/${encodeURIComponent(id)}`, { headers });
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('open in file manager refuses paths that are not in the sidebar', async ({ request }) => {
  const id = Buffer.from('/tmp/hermit-not-a-project').toString('base64url');
  const response = await request.post(`/api/projects/${id}/open`, { headers });
  expect(response.status()).toBe(404);
});

test('removing a project hides its conversations without deleting them', async ({ page, request }) => {
  const projects = await listProjects(request);
  // The assertion below counts groups by name, so a name shared with another
  // project (several directories can be called `workspace`) would never reach
  // zero. Pick one whose name identifies exactly this project.
  const counts = new Map<string, number>();
  for (const project of projects) counts.set(project.name, (counts.get(project.name) ?? 0) + 1);
  const target = projects.find(
    (project) => project.sessionCount > 0 && project.path !== process.cwd() && counts.get(project.name) === 1,
  );
  test.skip(!target, 'no configured project with conversations');
  const project = target!;
  const before = (await listSessions(request)).filter((session) => session.projectPath === project.path);
  test.skip(before.length === 0, 'transcript list unavailable');

  await openApp(page);
  const group = projectGroup(page, project.name).first();
  await expect(group).toBeVisible();

  try {
    await request.delete(`/api/projects/${encodeURIComponent(project.id)}`, { headers });
    await expect(projectGroup(page, project.name)).toHaveCount(0);
    // Transcripts stay on disk and in the session API while the project is hidden.
    const kept = (await listSessions(request)).filter((session) => session.projectPath === project.path);
    expect(kept.map((session) => session.id).sort()).toEqual(before.map((session) => session.id).sort());
  } finally {
    await request.post('/api/projects', { headers, data: { path: project.path } });
  }

  // Re-adding the path brings the same conversations back.
  const restored = projectGroup(page, project.name).first();
  await expect(restored).toBeVisible();
  const toggle = restored.locator('.project-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(restored.locator('.session-row').first()).toBeVisible();
  expect(await listProjects(request)).toEqual(
    expect.arrayContaining([expect.objectContaining({ path: project.path })]),
  );
});
