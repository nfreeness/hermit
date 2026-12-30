import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { readToken } from './token';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };

/**
 * These cover the settings editor's failure paths: a field whose parent lives in
 * another tier, a conflict in the raw editor, a rejected env save, and two quick
 * writes that must not conflict with the save before them.
 */

function tempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-e2e-settings-'));
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  return dir;
}

function projectName(dir: string): string {
  return path.basename(dir);
}

function localFile(dir: string): string {
  return path.join(dir, '.claude', 'settings.local.json');
}

async function createProject(request: APIRequestContext, dir: string): Promise<string> {
  const response = await request.post('/api/projects', { headers, data: { path: dir } });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { id: string }).id;
}

async function openSettingsFor(page: Page, name: string): Promise<void> {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  const group = page
    .locator('.project-group')
    .filter({ has: page.locator('.project-name', { hasText: name }) })
    .first();
  await group.hover();
  // Activating the project is what gives the settings page its cwd.
  await group.getByRole('button', { name: `在 ${name} 新建会话` }).click();
  await page.locator('.app-rail button[aria-label="设置"]').click();
  await page.getByRole('button', { name: 'Claude Code' }).click();
  await expect(page.getByRole('tab', { name: '全局' })).toBeVisible();
  await page.getByRole('tab', { name: '本机' }).click();
}

test('a sub-field whose parent lives in another tier is inert, not keyboard-editable', async ({ page, request }) => {
  const dir = tempProject();
  // The project tier owns statusLine; the local tier does not. Editing padding
  // from the local tab would write `{statusLine: {padding}}`, which the CLI drops.
  fs.writeFileSync(
    path.join(dir, '.claude', 'settings.json'),
    JSON.stringify({ statusLine: { type: 'command', command: '~/status.sh' } }),
  );
  fs.writeFileSync(localFile(dir), JSON.stringify({ model: 'm' }));
  const id = await createProject(request, dir);
  try {
    await openSettingsFor(page, projectName(dir));
    const search = page.getByRole('textbox', { name: '搜索 Claude Code 设置' });
    await search.fill('缩进');
    const row = page.locator('.settings-row').filter({ hasText: '缩进' }).first();
    await expect(row).toBeVisible();
    await expect(row).toContainText('这里还没有“命令”');

    const wrapper = row.locator('.cs-control-inner');
    expect(await wrapper.evaluate((node) => (node as HTMLElement).inert)).toBe(true);
    // Still visible so the dependency is discoverable, but the keyboard cannot
    // reach the control either — pointer-events alone would leave it tabbable.
    const input = row.getByRole('spinbutton');
    await expect(input).toBeVisible();
    await input.focus();
    expect(await wrapper.evaluate((node) => node.contains(document.activeElement))).toBe(false);

    // The switch offset must survive the new `.cs-control-inner` wrapper; a
    // direct-child selector silently stopped matching when the wrapper landed.
    await search.fill('隐藏内置 vim');
    const vimRow = page.locator('.settings-row').filter({ hasText: '隐藏内置 vim' }).first();
    const toggle = vimRow.locator('.hm-switch');
    await expect(toggle).toBeVisible();
    expect(await toggle.evaluate((node) => getComputedStyle(node).marginTop)).toBe('4px');
  } finally {
    await request.delete(`/api/projects/${id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a raw JSON conflict can be resolved by loading the on-disk version', async ({ page, request }) => {
  const dir = tempProject();
  fs.writeFileSync(localFile(dir), '{"model":"base"}\n');
  const id = await createProject(request, dir);
  try {
    await openSettingsFor(page, projectName(dir));
    await page.getByRole('button', { name: '原始 JSON', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /原始 JSON/ });
    const area = dialog.getByRole('textbox', { name: '原始设置 JSON' });
    await expect(area).toHaveValue(/base/);

    // Another window writes the file while the dialog is open.
    fs.writeFileSync(localFile(dir), '{"model":"external"}\n');
    await area.fill('{"model":"mine"}');
    await dialog.getByRole('button', { name: '保存文件' }).click();
    await expect(dialog.locator('.cs-raw-error')).toBeVisible();

    // Without a way to adopt the new version every retry would resend the stale
    // one and fail forever; the dialog would have no exit but closing it.
    const reload = dialog.getByRole('button', { name: '加载磁盘版本' });
    await expect(reload).toBeVisible();
    await reload.click();
    const confirm = dialog.getByRole('button', { name: '丢弃并加载' });
    await expect(confirm).toBeVisible();
    await confirm.click();
    await expect(area).toHaveValue(/external/);

    await dialog.getByRole('button', { name: '保存文件' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.cs-toast')).toContainText('原始 JSON 已保存');
    expect(JSON.parse(fs.readFileSync(localFile(dir), 'utf8'))).toEqual({ model: 'external' });
  } finally {
    await request.delete(`/api/projects/${id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a rejected env save keeps the editor open with the typed rows', async ({ page, request }) => {
  const dir = tempProject();
  fs.writeFileSync(localFile(dir), '{"model":"base"}\n');
  const id = await createProject(request, dir);
  try {
    await openSettingsFor(page, projectName(dir));
    await page.locator('.cs-group-head').filter({ hasText: '环境变量' }).click();
    await page.getByRole('button', { name: '添加变量' }).click();
    await page.getByRole('textbox', { name: '环境变量名 1' }).fill('FOO');
    await page.getByRole('textbox', { name: '环境变量值 1' }).fill('bar');

    // Make the save conflict, then check that neither the draft nor the open
    // editor is thrown away by the refetch.
    fs.writeFileSync(localFile(dir), '{"model":"external"}\n');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.locator('.cs-toast.is-error')).toBeVisible();
    await expect(page.getByRole('textbox', { name: '环境变量名 1' })).toHaveValue('FOO');
    await expect(page.getByRole('textbox', { name: '环境变量值 1' })).toHaveValue('bar');
  } finally {
    await request.delete(`/api/projects/${id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second edit during the first save reload is not refused as a conflict', async ({ page, request }) => {
  const dir = tempProject();
  // Start from an explicit off value: this key defaults to on, and an unset
  // switch would read whatever the machine's global settings say.
  fs.writeFileSync(localFile(dir), '{"model":"base","includeCoAuthoredBy":false}\n');
  const id = await createProject(request, dir);
  try {
    await openSettingsFor(page, projectName(dir));
    await page.getByRole('textbox', { name: '搜索 Claude Code 设置' }).fill('Co-Authored-By');
    const toggle = page
      .locator('.settings-row')
      .filter({ hasText: '保留 Co-Authored-By' })
      .locator('.hm-switch')
      .first();
    await expect(toggle).toBeVisible();

    // Hold the snapshot reload that follows the first save, so the second edit
    // lands while the form still renders the pre-write version.
    let delayReload = true;
    await page.route(
      (url) => url.pathname === '/api/claude-settings',
      async (route) => {
        if (delayReload) {
          delayReload = false;
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        await route.continue();
      },
    );

    await toggle.click();
    await page.waitForTimeout(120);
    await toggle.click();

    // Two clicks restore the switch to off. A self-inflicted 409 would leave the
    // first write (`true`) in the file and show a conflict toast.
    await expect.poll(() => JSON.parse(fs.readFileSync(localFile(dir), 'utf8')).includeCoAuthoredBy).toBe(false);
    await expect(page.locator('.cs-toast')).not.toHaveClass(/is-error/);
  } finally {
    await request.delete(`/api/projects/${id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the settings dropdown escapes the card and Escape only dismisses it', async ({ page, request }) => {
  const dir = tempProject();
  fs.writeFileSync(localFile(dir), '{"model":"base"}\n');
  const id = await createProject(request, dir);
  try {
    await openSettingsFor(page, projectName(dir));
    await page.getByRole('textbox', { name: '搜索 Claude Code 设置' }).fill('推理强度');
    const row = page.locator('.settings-row').filter({ hasText: '推理强度' }).first();
    const trigger = row.getByRole('combobox', { name: '推理强度' });
    await trigger.click();

    const list = page.getByRole('listbox', { name: '推理强度' });
    await expect(list).toBeVisible();
    // The group card clips its overflow, so the list has to render in a portal
    // or the bottom options would be cut off.
    expect(await list.evaluate((node) => node.parentElement?.tagName)).toBe('BODY');

    await list.getByRole('option', { name: 'high', exact: true }).click();
    await expect(trigger).toHaveText('high');
    await expect.poll(() => JSON.parse(fs.readFileSync(localFile(dir), 'utf8')).effortLevel).toBe('high');

    // Escape belongs to the open list. The settings page also listens for it
    // and would otherwise navigate back to the chat at the same time.
    await trigger.click();
    await expect(list).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(list).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '本机' })).toBeVisible();
  } finally {
    await request.delete(`/api/projects/${id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('telemetry switches write env flags, preserve siblings, and follow the master switch', async ({
  page,
  request,
}) => {
  const dir = tempProject();
  fs.writeFileSync(localFile(dir), '{"model":"base","env":{"FOO":"bar"}}\n');
  const id = await createProject(request, dir);
  try {
    await openSettingsFor(page, projectName(dir));
    const search = page.getByRole('textbox', { name: '搜索 Claude Code 设置' });
    const local = () => JSON.parse(fs.readFileSync(localFile(dir), 'utf8'));
    const rowFor = (text: string) => page.locator('.settings-row').filter({ hasText: text }).first();

    await search.fill('关闭遥测与非必要请求');
    const masterRow = rowFor('关闭遥测与非必要请求');
    const master = masterRow.locator('.hm-switch');
    await expect(master).toHaveAttribute('aria-checked', 'false');
    await master.click();
    await expect.poll(() => local().env).toEqual({ FOO: 'bar', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });

    // Covered fine switches show their effective state and cannot be edited
    // until the master is off.
    await search.fill('关闭特性拉取');
    const childRow = rowFor('关闭特性拉取');
    const child = childRow.locator('.hm-switch');
    await expect(child).toHaveAttribute('aria-checked', 'true');
    await expect(childRow).toContainText('已包含');
    await expect(childRow).toContainText('已由“关闭遥测与非必要请求”统一关闭');
    expect(await childRow.locator('.cs-control-inner').evaluate((node) => (node as HTMLElement).inert)).toBe(true);

    await search.fill('关闭遥测与非必要请求');
    const masterRowAgain = rowFor('关闭遥测与非必要请求');
    await masterRowAgain.locator('.hm-switch').click();
    // Off writes an explicit empty value so it can override a lower scope;
    // clearing the field removes the key and restores inheritance.
    await expect.poll(() => local().env).toEqual({ FOO: 'bar', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '' });
    await masterRowAgain.getByRole('button', { name: '清除 关闭遥测与非必要请求' }).click();
    await expect.poll(() => local().env).toEqual({ FOO: 'bar' });

    await search.fill('关闭特性拉取');
    const unlockedRow = rowFor('关闭特性拉取');
    const unlocked = unlockedRow.locator('.hm-switch');
    await expect(unlocked).toHaveAttribute('aria-checked', 'false');
    expect(await unlockedRow.locator('.cs-control-inner').evaluate((node) => (node as HTMLElement).inert)).toBe(false);

    await unlocked.click();
    await expect.poll(() => local().env).toEqual({ FOO: 'bar', DISABLE_GROWTHBOOK: '1' });
    await unlocked.click();
    await expect.poll(() => local().env).toEqual({ FOO: 'bar', DISABLE_GROWTHBOOK: '' });
  } finally {
    await request.delete(`/api/projects/${id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unset switch shows the CLI default instead of looking off', async ({ page, request }) => {
  const dir = tempProject();
  fs.writeFileSync(localFile(dir), '{"model":"base"}\n');
  const id = await createProject(request, dir);
  try {
    await openSettingsFor(page, projectName(dir));
    const search = page.getByRole('textbox', { name: '搜索 Claude Code 设置' });
    const local = () => JSON.parse(fs.readFileSync(localFile(dir), 'utf8'));

    // Default-on, absent from every tier: the switch must read on, with a
    // dashed badge saying the value comes from the CLI rather than this file.
    await search.fill('始终启用思考');
    const onRow = page.locator('.settings-row').filter({ hasText: '始终启用思考' }).first();
    const onSwitch = onRow.locator('.hm-switch');
    await expect(onSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(onRow.locator('.cs-badge.default')).toHaveText('默认开启');

    // An explicit choice is written and the badge stops claiming a default.
    await onSwitch.click();
    await expect(onSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(onRow.locator('.cs-badge')).toHaveCount(0);
    await expect.poll(() => local().alwaysThinkingEnabled).toBe(false);

    // Clearing the key returns to the native default, not to a blank switch.
    await onRow.getByRole('button', { name: '清除 始终启用思考' }).click();
    await expect(onSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(onRow.locator('.cs-badge.default')).toHaveText('默认开启');
    await expect.poll(() => Object.hasOwn(local(), 'alwaysThinkingEnabled')).toBe(false);

    // Default-off, absent from every tier.
    await search.fill('减少动效');
    const offRow = page.locator('.settings-row').filter({ hasText: '减少动效' }).first();
    await expect(offRow.locator('.hm-switch')).toHaveAttribute('aria-checked', 'false');
    await expect(offRow.locator('.cs-badge.default')).toHaveText('默认关闭');

    // A default the CLI decides per account/install cannot be shown as on or
    // off, so the switch stays off and the badge says the key is unset until
    // the user makes an explicit choice.
    await search.fill('显示思考摘要');
    const dynRow = page.locator('.settings-row').filter({ hasText: '显示思考摘要' }).first();
    const dynSwitch = dynRow.locator('.hm-switch');
    await expect(dynSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(dynSwitch).not.toHaveClass(/indeterminate/);
    await expect(dynRow.locator('.cs-badge.default')).toHaveText('未设置');

    await dynSwitch.click();
    await expect(dynSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(dynRow.locator('.cs-badge')).toHaveCount(0);
    await expect.poll(() => local().showThinkingSummaries).toBe(true);
  } finally {
    await request.delete(`/api/projects/${id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a successful raw save never inherits the previous error styling', async ({ page, request }) => {
  const dir = tempProject();
  fs.writeFileSync(localFile(dir), '{"model":"base"}\n');
  const id = await createProject(request, dir);
  try {
    await openSettingsFor(page, projectName(dir));
    await page.getByRole('textbox', { name: '搜索 Claude Code 设置' }).fill('Co-Authored-By');
    const toggle = page
      .locator('.settings-row')
      .filter({ hasText: '保留 Co-Authored-By' })
      .locator('.hm-switch')
      .first();
    await expect(toggle).toBeVisible();

    // A field write that conflicts leaves the toast in its error styling.
    const refreshed = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/claude-settings',
    );
    fs.writeFileSync(localFile(dir), '{"model":"external"}\n');
    await toggle.click();
    await expect(page.locator('.cs-toast.is-error')).toBeVisible();
    // Wait for the conflict reload, so the raw dialog opens on the fresh version.
    await refreshed;
    await page.waitForTimeout(100);

    await page.getByRole('button', { name: '原始 JSON', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /原始 JSON/ });
    await dialog.getByRole('button', { name: '保存文件' }).click();

    const toast = page.locator('.cs-toast');
    await expect(toast).toContainText('原始 JSON 已保存');
    await expect(toast).not.toHaveClass(/is-error/);
  } finally {
    await request.delete(`/api/projects/${id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the project picker chooses which project the local scope edits', async ({ page, request }) => {
  const dirA = tempProject();
  const dirB = tempProject();
  fs.writeFileSync(localFile(dirA), '{"model":"model-a"}\n');
  fs.writeFileSync(localFile(dirB), '{"model":"model-b"}\n');
  const idA = await createProject(request, dirA);
  const idB = await createProject(request, dirB);
  try {
    await openSettingsFor(page, projectName(dirA));
    await page.getByRole('textbox', { name: '搜索 Claude Code 设置' }).fill('默认模型');
    const picker = page.getByRole('combobox', { name: '项目' });
    await expect(picker).toContainText(projectName(dirA));
    const model = page
      .locator('.settings-row')
      .filter({ hasText: '默认模型' })
      .first()
      .getByRole('textbox', { name: '默认模型' });
    await expect(model).toHaveValue('model-a');

    await picker.click();
    const list = page.getByRole('listbox', { name: '项目' });
    await list
      .getByRole('option')
      .filter({ hasText: projectName(dirB) })
      .click();
    await expect(picker).toContainText(projectName(dirB));
    await expect(model).toHaveValue('model-b');
    await expect(page.locator('.cs-scope-path')).toContainText(`${dirB}/.claude/settings.local.json`);

    // The global tab stays global and does not show a project picker or path.
    await page.getByRole('tab', { name: '全局' }).click();
    await expect(page.getByRole('combobox', { name: '项目' })).toHaveCount(0);
    await expect(page.locator('.cs-scope-path')).toContainText('settings.json');
    await expect(page.locator('.cs-scope-path')).not.toContainText(dirB);
  } finally {
    await request.delete(`/api/projects/${idA}`, { headers });
    await request.delete(`/api/projects/${idB}`, { headers });
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('a failed project switch does not show the previous project settings', async ({ page, request }) => {
  const dirA = tempProject();
  const dirB = tempProject();
  fs.writeFileSync(localFile(dirA), '{"model":"model-a"}\n');
  fs.writeFileSync(localFile(dirB), '{"model":"model-b"}\n');
  const idA = await createProject(request, dirA);
  const idB = await createProject(request, dirB);
  // Removing the directory leaves the project listed but makes the settings
  // endpoint reject it; the picker selection must not fall back to A's data.
  fs.rmSync(dirB, { recursive: true, force: true });
  try {
    await openSettingsFor(page, projectName(dirA));
    await page.getByRole('textbox', { name: '搜索 Claude Code 设置' }).fill('默认模型');
    const model = page
      .locator('.settings-row')
      .filter({ hasText: '默认模型' })
      .first()
      .getByRole('textbox', { name: '默认模型' });
    await expect(model).toHaveValue('model-a');

    const picker = page.getByRole('combobox', { name: '项目' });
    await picker.click();
    const list = page.getByRole('listbox', { name: '项目' });
    await list
      .getByRole('option')
      .filter({ hasText: projectName(dirB) })
      .click();
    await expect(picker).toContainText(projectName(dirB));
    await expect(page.getByText('加载设置失败')).toBeVisible();
    await expect(page.locator('.cs-scope-path')).toHaveCount(0);
    await expect(model).toHaveCount(0);
  } finally {
    await request.delete(`/api/projects/${idA}`, { headers });
    await request.delete(`/api/projects/${idB}`, { headers });
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('a save that finishes after switching projects refreshes the new project', async ({ page, request }) => {
  const dirA = tempProject();
  const dirB = tempProject();
  fs.writeFileSync(localFile(dirA), '{"model":"model-a","includeCoAuthoredBy":false}\n');
  fs.writeFileSync(localFile(dirB), '{"model":"model-b","includeCoAuthoredBy":false}\n');
  const idA = await createProject(request, dirA);
  const idB = await createProject(request, dirB);
  try {
    await openSettingsFor(page, projectName(dirA));
    const search = page.getByRole('textbox', { name: '搜索 Claude Code 设置' });
    await search.fill('Co-Authored-By');
    const toggle = page
      .locator('.settings-row')
      .filter({ hasText: '保留 Co-Authored-By' })
      .locator('.hm-switch')
      .first();
    await expect(toggle).toBeVisible();

    // Hold project A's write so the user switches to B while it is in flight.
    await page.route(
      (url) => url.pathname === '/api/claude-settings',
      async (route) => {
        if (route.request().method() === 'PATCH') await new Promise((resolve) => setTimeout(resolve, 1500));
        await route.continue();
      },
    );
    await toggle.click();

    const picker = page.getByRole('combobox', { name: '项目' });
    await picker.click();
    const list = page.getByRole('listbox', { name: '项目' });
    await list
      .getByRole('option')
      .filter({ hasText: projectName(dirB) })
      .click();
    await expect(picker).toContainText(projectName(dirB));
    await expect(page.locator('.cs-scope-path')).toContainText(`${dirB}/.claude/settings.local.json`);

    // A's delayed save lands and triggers its refresh; B must stay on screen.
    await expect.poll(() => JSON.parse(fs.readFileSync(localFile(dirA), 'utf8')).includeCoAuthoredBy).toBe(true);
    await page.waitForTimeout(500);
    await expect(picker).toContainText(projectName(dirB));
    await expect(page.locator('.cs-scope-path')).toContainText(`${dirB}/.claude/settings.local.json`);

    await search.fill('默认模型');
    const model = page
      .locator('.settings-row')
      .filter({ hasText: '默认模型' })
      .first()
      .getByRole('textbox', { name: '默认模型' });
    await expect(model).toHaveValue('model-b');
    expect(JSON.parse(fs.readFileSync(localFile(dirB), 'utf8')).includeCoAuthoredBy).toBe(false);
  } finally {
    await request.delete(`/api/projects/${idA}`, { headers });
    await request.delete(`/api/projects/${idB}`, { headers });
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
