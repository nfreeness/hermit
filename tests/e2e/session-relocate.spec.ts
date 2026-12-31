import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { ProjectInfo } from '@hermit/protocol';
import { CODEX_SESSION_IDS } from './codex-corpus';
import { SESSION_IDS, TITLES } from './corpus';
import { readToken } from './token';

/**
 * Moving a Claude session between sidebar projects.
 *
 * The runtime call is mocked at the HTTP boundary: the browser test covers
 * capability-gated menu targets, the optimistic sidebar position while a
 * request is pending, trust confirmation, busy feedback, failure rollback and
 * reveal. The server action and transcript attribution are covered by the
 * server tests.
 */

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SESSION = SESSION_IDS.short;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function openApp(page: Page) {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function expandProjects(page: Page) {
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

function row(page: Page, id: string) {
  return page.locator(`.session-row[data-session-id="${id}"]`);
}

function projectGroup(page: Page, projectPath: string) {
  return page.locator(`.project-group[data-project-path="${projectPath}"]`);
}

async function listProjects(request: APIRequestContext): Promise<ProjectInfo[]> {
  const response = await request.get('/api/projects', { headers });
  expect(response.ok()).toBe(true);
  return (await response.json()) as ProjectInfo[];
}

function trackConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

function expectNoConsoleErrors(errors: string[]): void {
  expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
}

async function registerTarget(
  request: APIRequestContext,
  suffix: string,
): Promise<{ project: ProjectInfo; cleanup: () => Promise<void> }> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-relocate-targets-'));
  const dir = path.join(tempRoot, `relocate-target-${suffix}`);
  fs.mkdirSync(dir);
  try {
    const response = await request.post('/api/projects', { headers, data: { path: dir } });
    expect(response.ok()).toBe(true);
    const project = (await response.json()) as ProjectInfo;
    return {
      project,
      cleanup: async () => {
        await request.delete(`/api/projects/${encodeURIComponent(project.id)}`, { headers });
        fs.rmSync(tempRoot, { recursive: true, force: true });
      },
    };
  } catch (error) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

test('a Claude session moves optimistically, confirms trust with busy feedback, and reveals in the target', async ({
  page,
  request,
}) => {
  const errors = trackConsoleErrors(page);
  const projects = await listProjects(request);
  const hermit = projects[0];
  test.skip(!hermit, 'sandbox has no source project');

  // Sandbox projects under a linked worktree can collapse into its main
  // checkout in project grouping, so register standalone temp directories as
  // the visible cross-project targets.
  const suffix = Date.now().toString(36);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-relocate-targets-'));
  const targetDir = path.join(tempRoot, `relocate-target-${suffix}`);
  const pkgDir = path.join(tempRoot, `relocate-other-${suffix}`);
  const missingDir = path.join(tempRoot, `relocate-missing-${suffix}`);
  for (const dir of [targetDir, pkgDir, missingDir]) fs.mkdirSync(dir);
  const register = async (dir: string): Promise<ProjectInfo> => {
    const response = await request.post('/api/projects', { headers, data: { path: dir } });
    expect(response.ok()).toBe(true);
    return (await response.json()) as ProjectInfo;
  };
  const target = await register(targetDir);
  const pkg = await register(pkgDir);
  const missing = await register(missingDir);
  fs.rmdirSync(missingDir);

  const firstResponse = deferred();
  const trustResponse = deferred();
  const calls: { projectPath?: string; trustAccepted?: boolean; trustedDirectory?: string }[] = [];
  await page.route(`**/api/sessions/${SESSION}/relocate`, async (route) => {
    const body = route.request().postDataJSON() as {
      projectPath?: string;
      trustAccepted?: boolean;
      trustedDirectory?: string;
    };
    calls.push(body);
    if (!body.trustAccepted) {
      await firstResponse.promise;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          status: 'needs_trust',
          directory: target.path,
          trustRoot: path.dirname(target.path),
        }),
      });
      return;
    }
    await trustResponse.promise;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        status: 'relocated',
        sessionId: SESSION,
        projectPath: target.path,
        projectId: target.id,
      }),
    });
  });

  try {
    await openApp(page);
    await expandProjects(page);
    const targetToggle = projectGroup(page, target.path).locator('.project-toggle');
    if ((await targetToggle.getAttribute('aria-expanded')) === 'true') await targetToggle.click();
    await expect(targetToggle).toHaveAttribute('aria-expanded', 'false');
    const sourceRow = row(page, SESSION);
    await expect(sourceRow).toBeVisible();
    await sourceRow.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '移至项目' })).toBeVisible();
    await page.getByRole('menuitem', { name: '移至项目' }).click();
    const moveMenu = page.getByRole('menu', { name: '移至项目' });
    await expect(moveMenu.getByRole('menuitem').first()).toBeVisible();
    const orderedTargets = (await listProjects(request))
      .filter((project) => project.id === target.id || project.id === pkg.id)
      .map((project) => project.name);
    expect(orderedTargets).toHaveLength(2);
    expect(orderedTargets).not.toContain(hermit.name);
    // Other registered projects the sandbox exposes vary by checkout, so
    // assert the two registered targets are present in project order, while
    // the current and missing projects are not offered as destinations.
    const menuNames = (await moveMenu.getByRole('menuitem').allTextContents()).map((name) => name.trim());
    expect(menuNames).not.toContain(hermit.name);
    expect(menuNames).not.toContain(missing.name);
    expect(menuNames.indexOf(orderedTargets[0])).toBeGreaterThanOrEqual(0);
    expect(menuNames.indexOf(orderedTargets[1])).toBeGreaterThan(menuNames.indexOf(orderedTargets[0]));

    // Hovering the sibling flyout swaps panels: the previous one closes
    // immediately instead of lingering beside the new one.
    const moveSection = page.getByRole('menuitem', { name: '移至分区' });
    const sectionMenu = page.getByRole('menu', { name: '移至分区' });
    await moveSection.hover();
    await expect(sectionMenu).toBeVisible();
    await expect(moveMenu).toHaveCount(0);
    await page.getByRole('menuitem', { name: '移至项目' }).hover();
    await expect(moveMenu).toBeVisible();
    await expect(sectionMenu).toHaveCount(0);

    await moveMenu.getByRole('menuitem', { name: target.name }).click();
    // While the runtime call is in flight the row already sits in the target
    // project and has left the source project.
    await expect(projectGroup(page, hermit.path).locator(`.session-row[data-session-id="${SESSION}"]`)).toHaveCount(0);
    await targetToggle.click();
    await expect(projectGroup(page, target.path).locator(`.session-row[data-session-id="${SESSION}"]`)).toBeVisible();
    // Collapse again so the post-success reveal must expand the target itself.
    await targetToggle.click();
    await expect(targetToggle).toHaveAttribute('aria-expanded', 'false');

    firstResponse.resolve();
    const dialog = page.locator('.confirm-dialog').filter({ hasText: '信任目录并移动会话？' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`目标项目“${target.name}”所在的目录尚未被该运行时信任`);
    await expect(dialog).toContainText(`会话“${TITLES.short}”`);
    await expect(dialog).toContainText(`信任目录：${target.path}（信任范围：${path.dirname(target.path)}）`);
    expect(calls).toEqual([{ projectPath: target.path }]);

    await dialog.getByRole('button', { name: '信任并移动' }).click();
    await expect(dialog.getByRole('button', { name: '处理中…' })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: '取消' })).toBeDisabled();
    await expect(projectGroup(page, hermit.path).locator(`.session-row[data-session-id="${SESSION}"]`)).toHaveCount(0);
    expect(calls).toEqual([
      { projectPath: target.path },
      { projectPath: target.path, trustAccepted: true, trustedDirectory: target.path },
    ]);

    trustResponse.resolve();
    await expect(page.locator('.hm-toast-message')).toContainText(`已将会话移至“${target.name}”`);
    await expect(dialog).toHaveCount(0);

    const targetGroup = projectGroup(page, target.path);
    await expect(targetGroup.locator('.project-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(targetGroup.locator(`.session-row[data-session-id="${SESSION}"]`)).toBeVisible();
    await expect(projectGroup(page, hermit.path).locator(`.session-row[data-session-id="${SESSION}"]`)).toHaveCount(0);
    expectNoConsoleErrors(errors);
  } finally {
    firstResponse.resolve();
    trustResponse.resolve();
    await page.unroute(`**/api/sessions/${SESSION}/relocate`).catch(() => undefined);
    for (const project of [missing, target, pkg]) {
      await request.delete(`/api/projects/${encodeURIComponent(project.id)}`, { headers });
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a failed relocation rolls the session back to its source project', async ({ page, request }) => {
  const errors = trackConsoleErrors(page);
  const suffix = Date.now().toString(36);
  const { project: target, cleanup } = await registerTarget(request, suffix);
  const failureResponse = deferred();
  await page.route(`**/api/sessions/${SESSION}/relocate`, async (route) => {
    await failureResponse.promise;
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'move failed', code: 'session_relocate_failed' }),
    });
  });

  try {
    await openApp(page);
    await expandProjects(page);
    const targetToggle = projectGroup(page, target.path).locator('.project-toggle');
    if ((await targetToggle.getAttribute('aria-expanded')) === 'false') await targetToggle.click();
    const sourceGroup = projectGroup(page, (await listProjects(request))[0]?.path ?? '');
    const targetGroup = projectGroup(page, target.path);
    const sourceRow = row(page, SESSION);
    await expect(sourceRow).toBeVisible();
    await sourceRow.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至项目' }).click();
    const moveMenu = page.getByRole('menu', { name: '移至项目' });
    await moveMenu.getByRole('menuitem', { name: target.name }).click();

    await expect(sourceGroup.locator(`.session-row[data-session-id="${SESSION}"]`)).toHaveCount(0);
    await expect(targetGroup.locator(`.session-row[data-session-id="${SESSION}"]`)).toBeVisible();

    failureResponse.resolve();
    await expect(targetGroup.locator(`.session-row[data-session-id="${SESSION}"]`)).toHaveCount(0);
    await expect(sourceGroup.locator(`.session-row[data-session-id="${SESSION}"]`)).toBeVisible();
    await expect(page.locator('.hm-toast-message')).toContainText('移动会话失败');
    expectNoConsoleErrors(errors);
  } finally {
    failureResponse.resolve();
    await page.unroute(`**/api/sessions/${SESSION}/relocate`).catch(() => undefined);
    await cleanup();
  }
});

test('a Codex session has no cross-project targets but still offers section moves', async ({ page }) => {
  const errors = trackConsoleErrors(page);
  await openApp(page);
  await expandProjects(page);
  const codexRow = row(page, CODEX_SESSION_IDS.main);
  await expect(codexRow).toBeVisible();
  await codexRow.click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: '重命名' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '移至项目' })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: '移至分区' })).toBeVisible();
  expectNoConsoleErrors(errors);
});
