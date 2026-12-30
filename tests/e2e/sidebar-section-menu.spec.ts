import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { token } from './token';

/**
 * Sidebar session menu section behaviour: 移至项目 and 移至分区 are separate,
 * 移至分区 stays available with zero sections, creating a section from the
 * menu moves the session into it, the current section is checked and can be
 * removed, and pin state stays independent from section membership.
 */

const headers = { authorization: `Bearer ${token}` };

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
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

async function getPreferences(request: APIRequestContext): Promise<{
  sidebarSections?: Array<{ id: string; name: string; sessionIds: string[] }>;
  pinnedOrder?: string[];
}> {
  const response = await request.get('/api/preferences', { headers });
  expect(response.ok()).toBe(true);
  return (await response.json()) as {
    sidebarSections?: Array<{ id: string; name: string; sessionIds: string[] }>;
    pinnedOrder?: string[];
  };
}

async function createSection(request: APIRequestContext, name: string): Promise<string> {
  const response = await request.post('/api/preferences/sidebar', {
    headers,
    data: { command: { type: 'create-section', name } },
  });
  expect(response.ok()).toBe(true);
  const preferences = (await response.json()) as {
    sidebarSections?: Array<{ id: string; name: string; sessionIds: string[] }>;
  };
  const section = preferences.sidebarSections?.find((item) => item.name === name);
  expect(section).toBeTruthy();
  return section!.id;
}

async function deleteSection(request: APIRequestContext, sectionId: string) {
  await request.post('/api/preferences/sidebar', {
    headers,
    data: { command: { type: 'delete-section', sectionId } },
  });
}

async function moveSessionToSection(request: APIRequestContext, sessionId: string, sectionId: string) {
  const response = await request.post('/api/preferences/sidebar', {
    headers,
    data: { command: { type: 'move-session-to-section', sessionId, sectionId } },
  });
  expect(response.ok()).toBe(true);
}

function projectIdleRows(page: Page) {
  return page.locator('.project-group .session-row:not(.active):not(:has(.session-spinner))');
}

async function firstProjectIdle(page: Page): Promise<{ id: string; projectPath: string }> {
  const rows = projectIdleRows(page);
  await expect(rows.first()).toBeVisible();
  const id = await rows.first().getAttribute('data-session-id');
  expect(id).toBeTruthy();
  const projectPath = await rows
    .first()
    .evaluate((element) => element.closest<HTMLElement>('.project-group')?.dataset.projectPath ?? '');
  expect(projectPath).not.toBe('');
  return { id: id!, projectPath };
}

function row(page: Page, id: string) {
  return page.locator(`.session-row[data-session-id="${id}"]`);
}

function sectionBlock(page: Page, sectionId: string) {
  return page.locator(`.sidebar-section.custom-section[data-block-id="${sectionId}"]`);
}

function pinnedRow(page: Page, id: string) {
  return page.locator(`[data-block-id="@pinned"] .session-row[data-session-id="${id}"]`);
}

function projectGroup(page: Page, projectPath: string) {
  return page.locator(`.project-group[data-project-path="${projectPath}"]`);
}

test('with no sections the menu still offers 移至分区 and creating one moves the session', async ({
  page,
  request,
}) => {
  const prefs = await getPreferences(request);
  for (const section of prefs.sidebarSections ?? []) await deleteSection(request, section.id);
  const name = `菜单新建分区-${Date.now().toString(36)}`;
  let createdId: string | null = null;
  let target: { id: string; projectPath: string } | null = null;

  try {
    await openApp(page);
    await expandProjects(page);
    target = await firstProjectIdle(page);
    await row(page, target.id).click({ button: 'right' });
    const moveTrigger = page.getByRole('menuitem', { name: '移至分区' });
    await expect(moveTrigger).toBeVisible();
    await moveTrigger.hover();
    const submenu = page.getByRole('menu', { name: '移至分区' });
    await expect(submenu).toBeVisible();
    await expect(submenu.getByRole('separator')).toHaveCount(0);
    await expect(submenu.getByRole('menuitem')).toHaveText(['新建分区…']);
    const createItem = submenu.getByRole('menuitem', { name: '新建分区…' });
    await createItem.hover();
    await expect(submenu).toBeVisible();
    await page.waitForTimeout(250);
    await expect(submenu).toBeVisible();

    // Leaving the trigger and its panel closes the panel.
    await page.mouse.move(800, 600);
    await expect(submenu).toHaveCount(0);
    await moveTrigger.hover();
    await expect(submenu).toBeVisible();

    await createItem.click();
    const dialog = page.locator('.confirm-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('textbox', { name: '分区名称' }).fill(name);
    await dialog.getByRole('button', { name: '创建分区' }).click();
    await expect(dialog).toHaveCount(0);

    await expect
      .poll(async () => {
        const current = await getPreferences(request);
        const section = current.sidebarSections?.find((item) => item.name === name);
        createdId = section?.id ?? null;
        return section?.sessionIds;
      })
      .toEqual([target.id]);

    expect(createdId).not.toBeNull();
    const section = sectionBlock(page, createdId!);
    await expect(section.locator(`.session-row[data-session-id="${target.id}"]`)).toBeVisible();
    await expect(
      projectGroup(page, target.projectPath).locator(`.session-row[data-session-id="${target.id}"]`),
    ).toHaveCount(0);
  } finally {
    if (createdId) await deleteSection(request, createdId);
    if (target) await request.post(`/api/sessions/${target.id}/pin`, { headers, data: { pinned: false } });
  }
});

test('a session outside sections sees all sections without remove; a current section is checked and removable', async ({
  page,
  request,
}) => {
  const suffix = Date.now().toString(36);
  const nameA = `菜单分区甲-${suffix}`;
  const nameB = `菜单分区乙-${suffix}`;
  const idA = await createSection(request, nameA);
  const idB = await createSection(request, nameB);
  let target: { id: string; projectPath: string } | null = null;

  try {
    await openApp(page);
    await expandProjects(page);
    target = await firstProjectIdle(page);

    // Outside every section: both sections and 新建分区…, no remove row.
    await row(page, target.id).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至分区' }).click();
    let submenu = page.getByRole('menu', { name: '移至分区' });
    await expect(submenu.getByRole('menuitem')).toHaveText([nameA, nameB, '新建分区…']);
    await expect(submenu.getByRole('menuitem', { name: `从“${nameA}”中移除` })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);

    await moveSessionToSection(request, target.id, idA);
    const sectionA = sectionBlock(page, idA);
    const sectionB = sectionBlock(page, idB);
    await expect(sectionA.locator(`.session-row[data-session-id="${target.id}"]`)).toBeVisible();

    // Current section A is checked; B is listed; removing A is offered.
    await sectionA.locator(`.session-row[data-session-id="${target.id}"]`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至分区' }).click();
    submenu = page.getByRole('menu', { name: '移至分区' });
    await expect(submenu.getByRole('menuitem')).toHaveText([nameA, nameB, `从“${nameA}”中移除`, '新建分区…']);
    expect(await submenu.getByRole('menuitem', { name: nameA, exact: true }).locator('svg').count()).toBe(2);
    expect(await submenu.getByRole('menuitem', { name: nameB, exact: true }).locator('svg').count()).toBe(1);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);

    // Pin is independent: the row moves to 置顶 but keeps section A.
    await sectionA.locator(`.session-row[data-session-id="${target.id}"]`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^置顶/ }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(pinnedRow(page, target.id)).toBeVisible();
    await expect(sectionA.locator(`.session-row[data-session-id="${target.id}"]`)).toHaveCount(0);

    // A pinned session's menu still reports its section; moving to B keeps it pinned.
    await pinnedRow(page, target.id).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至分区' }).click();
    submenu = page.getByRole('menu', { name: '移至分区' });
    expect(await submenu.getByRole('menuitem', { name: nameA, exact: true }).locator('svg').count()).toBe(2);
    await submenu.getByRole('menuitem', { name: nameB, exact: true }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(pinnedRow(page, target.id)).toBeVisible();
    await expect
      .poll(async () => {
        const current = await getPreferences(request);
        const sectionAState = current.sidebarSections?.find((item) => item.id === idA);
        const sectionBState = current.sidebarSections?.find((item) => item.id === idB);
        return [sectionAState?.sessionIds, sectionBState?.sessionIds];
      })
      .toEqual([[], [target.id]]);

    // Unpin returns the row to its section B.
    await pinnedRow(page, target.id).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^取消置顶/ }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(sectionB.locator(`.session-row[data-session-id="${target.id}"]`)).toBeVisible();
    await expect(pinnedRow(page, target.id)).toHaveCount(0);

    // Removing from the current section returns the row to its project.
    await sectionB.locator(`.session-row[data-session-id="${target.id}"]`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至分区' }).click();
    submenu = page.getByRole('menu', { name: '移至分区' });
    await submenu.getByRole('menuitem', { name: `从“${nameB}”中移除` }).click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(
      projectGroup(page, target.projectPath).locator(`.session-row[data-session-id="${target.id}"]`),
    ).toBeVisible();
    await expect(sectionB.locator(`.session-row[data-session-id="${target.id}"]`)).toHaveCount(0);
  } finally {
    if (target) await request.post(`/api/sessions/${target.id}/pin`, { headers, data: { pinned: false } });
    await deleteSection(request, idA);
    await deleteSection(request, idB);
  }
});
