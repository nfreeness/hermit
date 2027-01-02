import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import type { AppearancePreferences } from '@hermit/protocol';
import { readToken } from './token';

const token = readToken();
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

async function openApp(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  return errors;
}

async function expandFirstProject(page: Page) {
  const rows = page.locator('.session-row');
  if ((await rows.count()) === 0) {
    const toggle = page.locator('.project-toggle').first();
    if (await toggle.isVisible().catch(() => false)) await toggle.click();
  }
}

test.beforeEach(async ({ page }) => {
  await openApp(page);
});

test('shell, sidebar and composer match the target layout', async ({ page }) => {
  const errors = await openApp(page);
  // The wordmark is identical across builds; Vite dev builds mark themselves in the sidebar footer.
  await expect(page.locator('.brand-name')).toHaveText('Hermit');
  await expect(page.locator('.sidebar-dev-badge')).toHaveText('DEV');
  await expect(page.getByRole('button', { name: '搜索会话' })).toBeVisible();
  await expect(page.locator('.new-chat-btn')).toBeVisible();
  await expect(page.locator('.sidebar [data-nav-id="settings"]')).toBeVisible();
  await expect(page.locator('.composer-plus')).toBeVisible();
  await page.screenshot({ path: path.join(artifacts, 'composer-light.png'), fullPage: false });

  await page.locator('.composer-plus').click();
  await expect(page.getByText('添加图片', { exact: true })).toBeVisible();
  await expect(page.getByText('引用文件或会话', { exact: true })).toBeVisible();
  await expect(page.getByText('普通', { exact: true })).toHaveCount(0);
  await expect(page.getByText('目标模式', { exact: true })).toHaveCount(0);
  // The "+" panel lists flat actions: a goal is a native `/goal`
  // Stop hook and plan is a permission mode, so neither is a "mode" pick.
  await expect(page.getByText('新建目标', { exact: true })).toBeVisible();
  await expect(page.getByText('计划模式', { exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '全部放行' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByText('添加图片', { exact: true })).toHaveCount(0);
  // Permissions are their own popover, not part of the plus menu.
  await page.locator('.permission-chip').click();
  await expect(page.getByRole('menuitem', { name: '全部放行' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /^手动 / })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /^不询问 / })).toBeVisible();
  await page.keyboard.press('Escape');
  expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
});

test('new chat shows a project picker and an available composer', async ({ page }) => {
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await expect(page.locator('.new-chat-controls .project-pill')).toBeVisible();
  await page.locator('.new-chat-controls .project-pill').click();
  await expect(page.locator('.project-popover')).toBeVisible();
  await expect(page.locator('.project-popover-item').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.composer-input')).toBeVisible();
  await page.screenshot({ path: path.join(artifacts, 'new-chat-light.png') });
});

test('settings page: tabs, dark mode and font sizes', async ({ page, request }) => {
  const headers = { authorization: `Bearer ${token}` };
  // Remember the real preferences so this test leaves the user's config alone.
  const before = await (await request.get('/api/preferences', { headers })).json();
  const original: AppearancePreferences = before.appearance ?? {
    themeMode: 'system',
    uiFontSize: 14,
    codeFontSize: 14,
  };
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-view')).toBeVisible();
  await expect(page.getByRole('button', { name: '外观' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Claude Code' })).toBeVisible();
  await expect(page.getByRole('button', { name: '版本与更新' })).toBeVisible();

  // Settings opens on 通用; appearance controls live behind the 外观 tab.
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await page.getByRole('tab', { name: /深色/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: path.join(artifacts, 'settings-dark.png') });

  const uiNumber = page.getByRole('spinbutton', { name: '界面字号（像素）' });
  await uiNumber.fill('16');
  await uiNumber.blur();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue('--app-ui-font-size')))
    .toBe('16px');

  await page.getByRole('button', { name: 'Claude Code' }).click();
  const userTab = page.getByRole('tab', { name: '全局' });
  await expect(userTab).toBeVisible();
  await expect(page.getByText('模型与思考', { exact: false })).toBeVisible();

  // The selected scope pill keeps its own foreground on hover instead of
  // falling back to the muted hover colour (which made it unreadable).
  const activeColor = await userTab.evaluate((node) => getComputedStyle(node).color);
  await userTab.hover();
  await page.waitForTimeout(120);
  expect(await userTab.evaluate((node) => getComputedStyle(node).color)).toBe(activeColor);

  // A group title is searchable, so the heading doubles as a jump target.
  const search = page.getByRole('textbox', { name: '搜索 Claude Code 设置' });
  await search.fill('模型与思考');
  await expect(page.getByText('模型与思考', { exact: false })).toBeVisible();
  await expect(page.locator('.cs-no-results')).toHaveCount(0);
  // A miss shows an empty state instead of a blank page.
  await search.fill('zzz-no-such-setting');
  await expect(page.getByText('暂无匹配的设置项')).toBeVisible();
  await search.fill('');

  // The raw editor is a dialog: reachable from the toolbar and visible over
  // the page rather than buried below 200 fields.
  await page.getByRole('button', { name: '原始 JSON', exact: true }).click();
  const rawDialog = page.getByRole('dialog', { name: /原始 JSON/ });
  await expect(rawDialog).toBeVisible();
  await expect(rawDialog.getByRole('textbox', { name: '原始设置 JSON' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(rawDialog).toHaveCount(0);

  await page.getByRole('button', { name: '版本与更新' }).click();
  await expect(page.getByText('Hermit', { exact: false }).first()).toBeVisible();

  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  // restore the user's original preferences for later runs
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await page.getByRole('button', { name: '外观', exact: true }).click();
  const modeLabel = original.themeMode === 'dark' ? '深色' : original.themeMode === 'light' ? '浅色' : '跟随系统';
  await page.getByRole('tab', { name: modeLabel }).click();
  await page.getByRole('spinbutton', { name: '界面字号（像素）' }).fill(String(original.uiFontSize));
  await page.getByRole('spinbutton', { name: '界面字号（像素）' }).blur();
  await page.getByRole('spinbutton', { name: '代码字号（像素）' }).fill(String(original.codeFontSize));
  await page.getByRole('spinbutton', { name: '代码字号（像素）' }).blur();
  await page.waitForTimeout(600);
  // The UI already persists it; this also covers a pending debounce being lost
  // when the page closes, so the shared config stays exactly as we found it.
  await request.patch('/api/preferences', { headers, data: { appearance: original } });
  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.sidebar')).toBeVisible();
});

test('a shell view owns the address bar until it is left', async ({ page }) => {
  const pathname = () => new URL(page.url()).pathname;

  await page.locator('.sidebar [data-nav-id="costs"]').click();
  await expect(page.locator('.costs-view')).toBeVisible();
  await expect.poll(pathname).toBe('/costs');

  await page.locator('.sidebar [data-nav-id="settings"]').click();
  // The lazy-load skeleton shares `.settings-view`; wait for the real page so
  // Escape lands on a mounted listener rather than on the loading placeholder.
  const settingsView = page.locator('.settings-view:not(.settings-skeleton)');
  await expect(settingsView).toBeVisible();
  await expect(page.locator('.settings-page')).toBeVisible();
  await expect(page.locator('.sidebar')).toHaveCount(0);
  await expect.poll(pathname).toBe('/settings');

  // The path is the serialized view: a reload must not drop back to the
  // conversation while the settings page is the thing on screen.
  await page.reload();
  await expect(settingsView).toBeVisible();

  // Escape returns to the conversation and takes the address bar with it.
  await page.keyboard.press('Escape');
  await expect(page.locator('.settings-view')).toBeHidden();
  await expect.poll(pathname).not.toBe('/settings');
});

test('a tier the CLI rejects is named key by key, not just "unreadable"', async ({ request }) => {
  const headers = { authorization: `Bearer ${token}` };
  // A throwaway project keeps the user's own settings out of this test.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-e2e-settings-'));
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.claude', 'settings.local.json'),
    JSON.stringify({ model: 'm', claudeMd: ['x'], permissions: { defaultMode: 'bogus' } }),
  );
  const project = await (await request.post('/api/projects', { headers, data: { path: dir } })).json();
  try {
    const snapshot = await (
      await request.get(`/api/claude-settings?cwd=${encodeURIComponent(dir)}`, { headers })
    ).json();
    const local = snapshot.files.find((file: { scope: string }) => file.scope === 'local');
    // The resolver only tells us *that* it dropped the tier; the probe names why.
    expect(local.invalidKeys.sort()).toEqual(['claudeMd', 'permissions.defaultMode']);
    // A healthy or absent tier carries no diagnosis at all.
    expect(snapshot.files.find((file: { scope: string }) => file.scope === 'project').invalidKeys).toBeUndefined();
    // A valid value must not be flagged, or the banner would cry wolf.
    fs.writeFileSync(
      path.join(dir, '.claude', 'settings.local.json'),
      JSON.stringify({ model: 'm', claudeMd: 'text' }),
    );
    const healed = await (await request.get(`/api/claude-settings?cwd=${encodeURIComponent(dir)}`, { headers })).json();
    expect(healed.files.find((file: { scope: string }) => file.scope === 'local').invalidKeys).toBeUndefined();
  } finally {
    await request.delete(`/api/projects/${project.id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a write based on a stale read is refused instead of overwriting', async ({ request }) => {
  const headers = { authorization: `Bearer ${token}` };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-e2e-race-'));
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  const file = path.join(dir, '.claude', 'settings.local.json');
  fs.writeFileSync(file, '{"model":"base"}');
  const project = await (await request.post('/api/projects', { headers, data: { path: dir } })).json();
  const snapshot = async () =>
    (await request.get(`/api/claude-settings?cwd=${encodeURIComponent(dir)}`, { headers })).json();
  try {
    const first = await snapshot();
    const version = first.files.find((f: { scope: string }) => f.scope === 'local').version;
    expect(typeof version).toBe('string');

    // An external editor (or another window) changes the file first.
    fs.writeFileSync(file, '{"model":"external"}');
    const refused = await request.patch('/api/claude-settings', {
      headers,
      data: { cwd: dir, scope: 'local', patch: { theme: 'dark' }, ifVersion: version },
    });
    expect(refused.status()).toBe(409);
    // Nothing was written: the competing edit survives untouched.
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ model: 'external' });

    // Reading again and retrying with the fresh version succeeds.
    const second = await snapshot();
    const fresh = second.files.find((f: { scope: string }) => f.scope === 'local').version;
    expect(fresh).not.toBe(version);
    const accepted = await request.patch('/api/claude-settings', {
      headers,
      data: { cwd: dir, scope: 'local', patch: { theme: 'dark' }, ifVersion: fresh },
    });
    expect(accepted.status()).toBe(200);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
      model: 'external',
      theme: 'dark',
    });
  } finally {
    await request.delete(`/api/projects/${project.id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a UI edit can be undone back to the previous file contents', async ({ request }) => {
  const headers = { authorization: `Bearer ${token}` };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-e2e-undo-'));
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  const file = path.join(dir, '.claude', 'settings.local.json');
  fs.writeFileSync(file, '{"model":"original"}');
  const project = await (await request.post('/api/projects', { headers, data: { path: dir } })).json();
  const history = async () =>
    (await request.get(`/api/claude-settings/history?scope=local&cwd=${encodeURIComponent(dir)}`, { headers })).json();
  try {
    expect((await history()).snapshots).toEqual([]);
    // One edit is enough to make the previous contents recoverable.
    const patched = await request.patch('/api/claude-settings', {
      headers,
      data: { cwd: dir, scope: 'local', patch: { model: 'changed' } },
    });
    expect(patched.status()).toBe(200);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ model: 'changed' });

    const { snapshots } = await history();
    expect(snapshots.length).toBe(1);
    const snapshot = await (
      await request.get(`/api/claude-settings?cwd=${encodeURIComponent(dir)}`, { headers })
    ).json();
    const version = snapshot.files.find((f: { scope: string }) => f.scope === 'local').version;
    const restored = await request.post('/api/claude-settings/restore', {
      headers,
      data: { cwd: dir, scope: 'local', id: snapshots[0].id, ifVersion: version },
    });
    expect(restored.status()).toBe(200);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ model: 'original' });
    // The restore is itself an edit, so undoing it is possible too.
    expect((await history()).snapshots.length).toBe(2);
  } finally {
    await request.delete(`/api/projects/${project.id}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session menu exposes copy id', async ({ page }) => {
  await expandFirstProject(page);
  const row = page.locator('.session-row').first();
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator('.workspace-header')).toBeVisible();
  await expect(page.locator('.head-title')).toBeVisible();

  await page.locator('.workspace-header button[aria-label="会话操作"]').click();
  await expect(page.getByRole('menuitem', { name: '复制会话 ID' })).toBeVisible();
  // The transcript reveal action is desktop-shell only; a browser hides it.
  await expect(page.getByRole('menuitem', { name: /在\s*(Finder|文件管理器|文件资源管理器)\s*中显示/ })).toHaveCount(0);
  // 导出收在子菜单里：悬停展开后两种格式都可见。
  await page.getByRole('menuitem', { name: '导出' }).hover();
  await expect(page.getByRole('menuitem', { name: 'Markdown' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'HTML' })).toBeVisible();
  await page.screenshot({ path: path.join(artifacts, 'session-menu-light.png') });
  await page.getByRole('menuitem', { name: '复制会话 ID' }).click();
  await expect(page.locator('.hm-toast')).toContainText('已复制会话 ID');
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => navigator.clipboard.readText().catch(() => ''))).toMatch(/[0-9a-f-]{8,}/i);
});

test('session switching lands at the bottom without smooth scrolling', async ({ page }) => {
  await expandFirstProject(page);
  await page.locator('.session-row').first().click();
  await expect(page.locator('.message-list, .chat-welcome')).toBeVisible();
  const smooth = await page.evaluate(() => getComputedStyle(document.querySelector('.messages')!).scrollBehavior);
  expect(smooth).not.toBe('smooth');
  const atBottom = await page.evaluate(() => {
    const el = document.querySelector('.messages') as HTMLElement;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 8;
  });
  expect(atBottom).toBe(true);
  await page.screenshot({ path: path.join(artifacts, 'session-light.png') });
});

test.describe('desktop shell', () => {
  // The packaged shell identifies itself in the UA. The preload bridge is not
  // present in Playwright, so the platform falls back to the UA's Macintosh.
  test.use({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Electron/45.1.0',
  });

  test('both menus offer the platform file-manager actions', async ({ page }) => {
    const project = page.locator('.project-row').first();
    await expect(project).toBeVisible();
    await project.click({ button: 'right' });
    await expect(
      page.getByRole('menu', { name: /^项目操作/ }).getByRole('menuitem', { name: '在 Finder 中打开' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');

    await expandFirstProject(page);
    await page.locator('.session-row').first().click();
    await expect(page.locator('.workspace-header')).toBeVisible();
    await page.locator('.workspace-header button[aria-label="会话操作"]').click();
    await expect(page.getByRole('menuitem', { name: '在 Finder 中显示' })).toBeVisible();
  });
});
