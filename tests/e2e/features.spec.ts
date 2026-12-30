import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { AppearancePreferences, ProjectInfo, SessionDetail, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';
import { withCompact } from './display';
import { loadWholeTranscript, openAllProcessGroups, openAllTurns } from './transcript';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
// A phone upload arrives as JPEG; the clipboard only takes PNG, so the copy
// path has to decode and re-encode. 1×1 keeps the fixture small.
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+mKKKK/Kz/QA/9k=',
  'base64',
);

function trackErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function openProject(page: Page, name: string) {
  await expect(page.locator('.project-row').first())
    .toBeVisible({ timeout: 5_000 })
    .catch(() => {});
  const row = page.locator('.project-row', { hasText: name });
  if ((await row.count()) === 0) return false;
  const expanded = await row.locator('.project-toggle').getAttribute('aria-expanded');
  if (expanded !== 'true') await row.locator('.project-toggle').click();
  return true;
}

async function showAllSessions(page: Page) {
  const buttons = page.locator('.session-show-all');
  const count = await buttons.count();
  for (let index = 0; index < count; index += 1) {
    const button = buttons.nth(index);
    if (await button.isVisible().catch(() => false)) await button.click();
  }
}

/** Leave the new-chat draft: the workbench entry belongs to a conversation. */
async function openFirstSession(page: Page) {
  // Sessions render under their project; projects may start collapsed.
  const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  await showAllSessions(page);
  const session = page.locator('.session-row').first();
  test.skip((await session.count()) === 0, 'no conversation to open');
  await session.click();
  await expect(page).toHaveURL(/\/session\//);
}

async function longPress(page: Page, target: Locator) {
  const box = await target.boundingBox();
  if (!box) throw new Error('long-press target has no box');
  const point = {
    pointerId: 1,
    pointerType: 'touch',
    isPrimary: true,
    button: 0,
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height / 2,
  };
  await target.dispatchEvent('pointerdown', point);
  await page.waitForTimeout(560);
  await target.dispatchEvent('pointerup', point);
}

/** The swipe strip is at rest: no slide transition is running. */
async function swipeSettled(page: Page) {
  await page.waitForFunction(
    () => {
      const track = document.querySelector('.mobile-swipe-track');
      return !track || getComputedStyle(track).transitionDuration === '0s';
    },
    undefined,
    { timeout: 10_000 },
  );
}

/** Drag the phone page horizontally to switch to the neighbouring tab. */
async function swipePage(page: Page, dx: number) {
  // Never start a gesture while the previous slide is still settling.
  await swipeSettled(page);
  const target = page.locator('.mobile-page');
  const box = await target.boundingBox();
  if (!box) throw new Error('mobile page has no box');
  // Stay off the outer 20px: that edge belongs to the system back gesture.
  const startX = box.x + (dx < 0 ? box.width * 0.7 : box.width * 0.3);
  const y = box.y + box.height * 0.55;
  const point = { pointerId: 9, pointerType: 'touch', isPrimary: true, button: 0 };
  await target.dispatchEvent('pointerdown', { ...point, buttons: 1, clientX: startX, clientY: y });
  for (let step = 1; step <= 6; step += 1) {
    await target.dispatchEvent('pointermove', {
      ...point,
      buttons: 1,
      clientX: startX + (dx * step) / 6,
      clientY: y,
    });
  }
  await target.dispatchEvent('pointerup', {
    ...point,
    buttons: 0,
    clientX: startX + dx,
    clientY: y,
  });
  await swipeSettled(page);
}

async function newChatInProject(page: Page, name: string) {
  await openApp(page);
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await page.locator('.new-chat-controls .project-pill').click();
  const item = page.locator('.project-popover-item', { hasText: name });
  if ((await item.count()) > 0) await item.first().click();
  else await page.keyboard.press('Escape');
  await expect(page.locator('.composer-input')).toBeVisible();
}

/**
 * Find a session whose transcript calls a tool on a file inside its own
 * project. The suite reads real transcripts, so the machine decides which
 * session that is: a session that only touched files outside its project (an
 * earlier era, or a worktree since removed) has no previewable link.
 */
async function findToolFileSession(request: APIRequestContext) {
  const projects = (await (await request.get('/api/projects', { headers })).json()) as Array<{
    path: string;
    name: string;
  }>;
  const configured = new Set(projects.map((project) => project.path));
  const list = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
  for (const summary of list.slice(0, 60)) {
    if (summary.archivedAt || !configured.has(summary.projectPath)) continue;
    const detail = (await (
      await request.get(`/api/sessions/${encodeURIComponent(summary.id)}`, { headers })
    ).json()) as SessionDetail;
    for (const item of detail.items) {
      if (item.kind !== 'assistant') continue;
      for (const block of item.blocks) {
        if (block.kind !== 'tool') continue;
        const file = (block.input as { file_path?: unknown } | null)?.file_path;
        if (typeof file !== 'string') continue;
        if (!file.startsWith(summary.projectPath + '/')) continue;
        // The preview reads the file now; a path that no longer exists would
        // fail for a reason this test is not about.
        if (!fs.existsSync(file)) continue;
        return { id: summary.id, title: summary.title, file };
      }
    }
  }
  return null;
}

test('at-mention searches project files and inserts the reference', async ({ page }) => {
  const errors = trackErrors(page);
  await newChatInProject(page, 'Hermit');
  const textarea = page.locator('.composer-input');
  await textarea.click();
  await textarea.pressSequentially('@package');
  await expect(page.locator('.mention-panel')).toBeVisible();
  const first = page.locator('.mention-panel .menu-row').first();
  await expect(first).toBeVisible();
  const name = (await first.locator('.menu-row-name').textContent())?.trim() ?? '';
  expect(name.length).toBeGreaterThan(0);
  await first.click();
  await expect(textarea).toContainText(name);
  await page.screenshot({ path: path.join(artifacts, 'mention-light.png') });
  expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
});

test('image attachments enforce limits and open a lightbox', async ({ page }) => {
  const errors = trackErrors(page);
  await newChatInProject(page, 'Hermit');
  const input = page.locator('.composer input[type="file"]');

  await input.setInputFiles([
    { name: 'a.png', mimeType: 'image/png', buffer: PNG },
    { name: 'b.png', mimeType: 'image/png', buffer: PNG },
  ]);
  await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(2);

  await page.locator('.image-preview-btn').first().click();
  await expect(page.locator('.image-lightbox')).toBeVisible();
  await page.getByRole('button', { name: '放大' }).click();
  await expect(page.locator('.lightbox-zoom')).toHaveText('150%');
  await page.keyboard.press('Escape');
  await expect(page.locator('.image-lightbox')).toHaveCount(0);
  await page.screenshot({ path: path.join(artifacts, 'composer-images-light.png') });

  // Seven files in one batch exceed the six-image cap.
  await input.setInputFiles(
    Array.from({ length: 7 }, (_, index) => ({
      name: `c${index}.png`,
      mimeType: 'image/png',
      buffer: PNG,
    })),
  );
  await expect(page.locator('.hm-toast')).toContainText('最多同时附带 6 张图片');
  await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(6);
  expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
});

test('copying a JPEG attachment puts a PNG image on the clipboard', async ({ page }) => {
  const errors = trackErrors(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await newChatInProject(page, 'Hermit');
  const input = page.locator('.composer input[type="file"]');
  await input.setInputFiles([{ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: JPEG }]);
  await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(1);

  await page.locator('.image-preview-btn').first().click();
  await expect(page.locator('.image-lightbox')).toBeVisible();
  await page.getByRole('button', { name: '复制图片' }).click();

  // The point of the conversion: the clipboard gets a picture, not its URL.
  await expect(page.locator('.hm-toast')).toContainText('图片已复制');
  const copied = await page.evaluate(async () => {
    const items = await navigator.clipboard.read();
    const item = items.find((entry) => entry.types.includes('image/png'));
    if (!item) return { types: items.flatMap((entry) => entry.types), signature: [] };
    const blob = await item.getType('image/png');
    const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
    return { types: item.types, signature: Array.from(head) };
  });
  expect(copied.types).toContain('image/png');
  // A PNG type is not enough: the bytes must be a real PNG, not an empty canvas.
  expect(copied.signature).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  await page.screenshot({ path: path.join(artifacts, 'lightbox-copy-jpeg.png') });
  expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
});

test('a canvas that cannot hold the photo reports the size instead of a blank copy', async ({ page }) => {
  // WebKit past its canvas area limit can hand back a blank backing store
  // rather than throwing. Make the far-corner probe read transparent, as it
  // would on such a canvas, and the copy must refuse instead of reporting
  // success for an empty PNG.
  await page.addInitScript(() => {
    const original = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (
      sx: number,
      sy: number,
      sw: number,
      sh: number,
      settings?: ImageDataSettings,
    ) {
      const data = original.call(this, sx, sy, sw, sh, settings);
      if (sw === 1 && sh === 1) data.data[3] = 0;
      return data;
    };
  });
  await newChatInProject(page, 'Hermit');
  const input = page.locator('.composer input[type="file"]');
  await input.setInputFiles([{ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: JPEG }]);
  await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(1);

  await page.locator('.image-preview-btn').first().click();
  await expect(page.locator('.image-lightbox')).toBeVisible();
  await page.getByRole('button', { name: '复制图片' }).click();

  await expect(page.locator('.hm-toast')).toContainText('图片过大，无法复制，请另存为');
});

test('tool file paths open the file preview overlay', async ({ page, request }) => {
  const restore = await withCompact(page, false);
  try {
    const picked = await findToolFileSession(request);
    test.skip(!picked, 'no session calls a tool on a file inside its project');

    await page.goto(`/session/${picked!.id}?token=${encodeURIComponent(token)}`);
    await expect(page.locator('.head-title')).toHaveText(picked!.title);
    // The tool rows may sit on pages above the first one.
    await loadWholeTranscript(page);
    // Open the turn and its runs in case either is still folded.
    await openAllTurns(page);
    await openAllProcessGroups(page);

    // A single-file tool puts the file name on its row as a link.
    const link = page.locator(`.tool-head .tool-file-link[aria-label="${picked!.file}"]`).first();
    await expect(link).toBeVisible();
    await link.click();
    await expect(page.locator('.file-preview')).toBeVisible();
    await expect(page.locator('.file-preview-path')).not.toHaveText('');
    await expect(
      page.locator('.code-block-file, .file-preview-code, .file-preview-markdown, .file-preview-image'),
    ).toHaveCount(1);
    await page.screenshot({ path: path.join(artifacts, 'file-preview-light.png') });
    await page.getByRole('button', { name: '关闭文件预览' }).click();
    await expect(page.locator('.file-preview')).toHaveCount(0);
  } finally {
    await restore();
  }
});

test('an image over the preview limit stays a placeholder instead of opening the lightbox', async ({
  page,
  request,
}) => {
  const restore = await withCompact(page, false);
  try {
    const picked = await findToolFileSession(request);
    test.skip(!picked, 'no session calls a tool on a file inside its project');

    // The read response omits the signed URL once an image exceeds the preview
    // limit. The overlay must not hand the lightbox a partial picture or open
    // an empty one.
    await page.route('**/api/files/read?**', (route) =>
      route.fulfill({
        json: {
          path: picked!.file,
          name: 'photo.jpg',
          kind: 'image',
          truncated: true,
          size: 40 * 1024 * 1024,
          mediaType: 'image/jpeg',
        },
      }),
    );

    await page.goto(`/session/${picked!.id}?token=${encodeURIComponent(token)}`);
    await expect(page.locator('.head-title')).toHaveText(picked!.title);
    await loadWholeTranscript(page);
    await openAllTurns(page);
    await openAllProcessGroups(page);

    const link = page.locator(`.tool-head .tool-file-link[aria-label="${picked!.file}"]`).first();
    await expect(link).toBeVisible();
    await link.click();
    await expect(page.locator('.file-preview')).toBeVisible();
    await expect(page.locator('.file-preview-state')).toHaveText('文件过大，无法预览');
    await expect(page.locator('.file-preview-image')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '查看大图' })).toHaveCount(0);

    await page.screenshot({ path: path.join(artifacts, 'file-preview-image-too-large.png') });
  } finally {
    await restore();
  }
});

test('the new-chat draft carries no workbench entry', async ({ page }) => {
  await openApp(page);
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  const toggle = page.locator('.workspace-header button[aria-label="展开辅助侧栏"]');
  // 草稿没有会话，右上角的辅助侧栏入口不该出现。
  await expect(toggle).toHaveCount(0);

  await openFirstSession(page);
  await expect(toggle).toHaveCount(1);
});

test('the terminal card opens the workbench tab, and its menu opens the bottom panel', async ({ page }) => {
  await openApp(page);
  await openFirstSession(page);
  const right = page.locator('.right-shell');
  const bottom = page.locator('.terminal-shell');
  await expect(right).not.toHaveClass(/open/);
  await page.getByRole('button', { name: '展开辅助侧栏' }).click();
  await expect(right).toHaveClass(/open/);
  await expect(bottom).not.toHaveClass(/open/);

  // The terminal row has two entries in one hover surface: the card opens the
  // workbench tab and carries its shortcut, "..." opens the bottom panel.
  const terminalRow = page
    .locator('.rsb-tool-row')
    .filter({ has: page.locator('.rsb-tool-card[data-tool="terminal"]') });
  const rowShortcut = terminalRow.locator('.rsb-tool-kbd');
  await expect(rowShortcut).toHaveCount(1);
  await expect(rowShortcut).toContainText('`');
  const more = terminalRow.locator('.rsb-tool-more');
  // The fill is a control-sized square centred in the row — the same
  // relationship as a tab's close button — not an edge-to-edge block.
  const moreBox = (await more.boundingBox())!;
  const rowBox = (await terminalRow.boundingBox())!;
  expect(Math.abs(moreBox.width - moreBox.height)).toBeLessThanOrEqual(1);
  expect(moreBox.height).toBeLessThan(rowBox.height);
  const beforeHover = await terminalRow.evaluate((element) => getComputedStyle(element).backgroundColor);
  await more.hover();
  // The row's background transition takes 140ms.
  await page.waitForTimeout(250);
  const afterHover = await terminalRow.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(afterHover).not.toBe(beforeHover);
  // The ellipsis gets its own stronger fill inside the row's hover surface.
  const moreBg = await more.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(moreBg).not.toBe('rgba(0, 0, 0, 0)');
  expect(moreBg).not.toBe(afterHover);
  // The ellipsis has no tooltip of its own.
  await page.waitForTimeout(150);
  await expect(page.getByRole('tooltip', { name: '终端选项' })).toHaveCount(0);
  // Use DOM clicks: the menu closes on scroll, and Playwright's actionability
  // scroll would dismiss it before the click lands.
  await more.evaluate((element) => (element as HTMLElement).click());
  await expect(page.locator('.rsb-terminal-menu')).toBeVisible();
  await page
    .locator('.rsb-terminal-menu')
    .getByRole('menuitem')
    .evaluate((element) => (element as HTMLElement).click());
  await expect(bottom).toHaveClass(/open/);
  await expect(page.locator('.terminal-tabs [data-terminal-id]').first()).toBeVisible();

  // The card itself opens a tab in the workbench; both panels stay open.
  await page.locator('.rsb-tool-card[data-tool="terminal"]').click();
  await expect(page.locator('.rsb-tab')).toHaveCount(1);
  await expect(page.locator('.rsb-tab')).toContainText('终端');
  await expect(right).toHaveClass(/open/);
  await expect(bottom).toHaveClass(/open/);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(artifacts, 'layout-terminal.png') });

  // The right panel and the bottom terminal are independent toggles.
  await page.getByRole('button', { name: '收起辅助侧栏' }).click();
  await expect(right).not.toHaveClass(/open/);
  await expect(bottom).toHaveClass(/open/);
});

test('the sidebar terminal shortcut opens a workbench tab', async ({ page }) => {
  await openApp(page);
  await expect(page.locator('.right-shell')).not.toHaveClass(/open/);
  await page.keyboard.press('Control+Backquote');
  await expect(page.locator('.right-shell')).toHaveClass(/open/);
  await expect(page.locator('.rsb-tab')).toContainText('终端');
});

test('closing the last right-panel tab collapses the panel, maximized included', async ({ page }) => {
  await openApp(page);
  await openFirstSession(page);
  await page.getByRole('button', { name: '展开辅助侧栏' }).click();
  await expect(page.locator('.right-shell')).toHaveClass(/open/);

  // Tasks never need a project, so this works on any seeded session.
  await page.locator('.rsb-tool-card[data-tool="tasks"]').click();
  await expect(page.locator('.rsb-tab')).toHaveCount(1);
  await page.locator('.hm-tab-close').click();
  await expect(page.locator('.right-shell')).not.toHaveClass(/open/);

  // Maximized: the last close returns the window instead of leaving an empty
  // full-window sheet behind.
  await page.getByRole('button', { name: '展开辅助侧栏' }).click();
  await expect(page.locator('.right-shell')).toHaveClass(/open/);
  await page.locator('.rsb-maximize').click();
  await expect(page.locator('.right-sidebar')).toHaveClass(/maximized/);
  await page.locator('.rsb-tool-card[data-tool="tasks"]').click();
  await expect(page.locator('.rsb-tab')).toHaveCount(1);
  await page.locator('.hm-tab-close').click();
  await expect(page.locator('.right-shell')).not.toHaveClass(/open/);
  await expect(page.locator('.right-sidebar')).not.toHaveClass(/maximized/);
});

test('long transcripts render every message', async ({ page }) => {
  await openApp(page);
  const hasProject = await openProject(page, 'Hermit');
  test.skip(!hasProject, 'Hermit project not present in sidebar');
  await showAllSessions(page);
  const session = page.locator('.session-row', { hasText: '项目残留清理' }).first();
  test.skip((await session.count()) === 0, 'session 项目残留清理 is archived or missing');
  await expect(session).toBeVisible();
  await session.evaluate((element) => (element as HTMLElement).click());
  await expect(page.locator('.message').first()).toBeVisible();

  // Windowing was removed: every user row and every assistant turn is in the
  // DOM. A finished assistant turn collapses into a single work group, so the
  // message count is no longer the item count.
  expect(await page.locator('.message-user').count()).toBeGreaterThan(0);
  expect(await page.locator('.focus-group').count()).toBeGreaterThan(0);
  await page.screenshot({ path: path.join(artifacts, 'full-transcript-light.png') });
});

test('permission menu marks exactly the active mode', async ({ page }) => {
  await newChatInProject(page, 'Hermit');
  await page.locator('.permission-chip').click();
  const menu = page.locator('.permission-popover');
  await expect(menu).toBeVisible();
  await expect(menu.locator('.menu-check')).toHaveCount(1);
  await expect(menu.locator('.popover-row.selected')).toHaveCount(1);
  await page.keyboard.press('Escape');
});

test('a mode picked in one conversation stays there', async ({ page, request }) => {
  const projects = (await (await request.get('/api/projects', { headers })).json()) as Array<{
    name: string;
    path: string;
  }>;
  const project = projects.find((item) => item.name === 'Hermit');
  test.skip(!project, 'Hermit project not present in sidebar');

  const response = await request.get('/api/sessions', { headers });
  const sessions = (await response.json()) as SessionSummary[];
  // Claude Code records the mode per session; pick one that is definitely not
  // in plan mode and is not running, so the expectation is unambiguous.
  const target = sessions.find(
    (session) =>
      session.projectPath === project!.path &&
      Boolean(session.title) &&
      !session.archivedAt &&
      !session.running &&
      session.permissionMode !== 'plan',
  );
  test.skip(!target, 'no idle non-plan session in the sidebar');

  await newChatInProject(page, 'Hermit');
  await page.locator('.composer-plus').click();
  await page.getByRole('menuitemcheckbox', { name: '计划模式' }).click();
  await expect(page.locator('.plan-chip')).toBeVisible();

  await openProject(page, 'Hermit');
  await showAllSessions(page);
  const row = page.locator('.session-row', { hasText: target!.title }).first();
  await row.scrollIntoViewIfNeeded();
  await row.evaluate((element) => (element as HTMLElement).click());
  await expect(page.locator('.composer-input')).toBeVisible();

  // The draft's plan mode must not follow the user into this session.
  await expect(page.locator('.plan-chip')).toHaveCount(0);
  await page.locator('.composer-plus').click();
  await expect(page.getByRole('menuitemcheckbox', { name: '计划模式' })).toHaveAttribute('aria-checked', 'false');
});

test('plan mode exits to the permission mode it was entered from', async ({ page }) => {
  await newChatInProject(page, 'Hermit');
  // A draft has no server-side session yet, so its pre-plan pick is the base
  // the composer must return to. Pin it to auto to keep the assertion stable.
  await page.locator('.permission-chip').click();
  await page.getByRole('menuitem', { name: /^自动 / }).click();
  await expect(page.locator('.permission-chip')).toContainText('自动');
  await page.locator('.composer-plus').click();
  await page.getByRole('menuitemcheckbox', { name: '计划模式' }).click();
  await expect(page.locator('.plan-chip')).toBeVisible();
  // Plan owns the mode slot just like the CLI footer, so the permission chip
  // would contradict it until plan mode is left.
  await expect(page.locator('.permission-chip')).toHaveCount(0);

  // The server owns the exit target for a saved session; a draft returns to
  // the base it was planning on. The exit is an icon button carrying the
  // accessible name and must also work while a run is active, so it is never
  // disabled by the composer's running state.
  const exit = page.getByRole('button', { name: '退出计划模式' });
  await expect(exit).toBeEnabled();
  await exit.click();
  await expect(page.locator('.plan-chip')).toHaveCount(0);
  await expect(page.locator('.permission-chip')).toContainText('自动');
});

test('a project drag shows an insertion line and commits on release', async ({ page, request }) => {
  await openApp(page);
  const groups = page.locator('.project-group');
  await expect(groups.first()).toBeVisible();
  // The session list arrives over the websocket; wait for rows to settle so
  // the drag does not start under a stale bounding box.
  await page.waitForTimeout(600);
  const count = await groups.count();
  test.skip(count < 2, 'sidebar needs at least two projects');

  const preferences = (await (await request.get('/api/preferences', { headers })).json()) as {
    projectOrder: string[];
  };
  const projects = (await (await request.get('/api/projects', { headers })).json()) as Array<{
    path: string;
    name: string;
  }>;
  // The sidebar renders stored paths first, in `projectOrder` order, so the
  // top two groups are the first two known entries. Dragging the second one
  // above the first keeps both ends of the gesture inside the scrollport: a
  // long project list pushes the last row under the sidebar footer.
  const known = new Set(projects.map((project) => project.path));
  const ordered = preferences.projectOrder.filter((path) => known.has(path));
  test.skip(ordered.length < 2, 'two ordered projects are needed');
  const [targetPath, sourcePath] = ordered as [string, string];
  const names = page.locator('.sidebar-scroll .project-name');
  const namesBefore = await names.allTextContents();
  // Collapse everything first: an expanded group would move the rows under the
  // pointer between the bounding-box read and the drag.
  const collapseAll = page.getByRole('button', { name: '收起所有分组' });
  if ((await collapseAll.count()) > 0) {
    // The action column is `pointer-events: none` until its head is hovered, so
    // the pointer has to land on the row before the button will take a click.
    await page.locator('.section-head').filter({ has: collapseAll }).hover();
    await collapseAll.click();
    await page.waitForTimeout(300);
  }
  try {
    const targetBox = (await groups.nth(0).locator('.project-toggle').boundingBox())!;
    const sourceBox = (await groups.nth(1).locator('.project-toggle').boundingBox())!;
    const x = sourceBox.x + sourceBox.width / 2;
    // Chromium occasionally swallows the first synthetic drag (the sidebar is
    // still settling right after a run), so retry the gesture instead of
    // failing the test on a missed `dragstart`. The floating copy proves the
    // drag is live; the list itself never reorders during the gesture.
    const startDragging = async (): Promise<boolean> => {
      await page.mouse.move(x, sourceBox.y + sourceBox.height / 2);
      await page.waitForTimeout(120);
      await page.mouse.down();
      await page.mouse.move(x + 3, sourceBox.y - 6, { steps: 3 });
      await page.mouse.move(x + 6, sourceBox.y - 10, { steps: 3 });
      return (await page.locator('.sidebar-drag-ghost').count()) > 0;
    };
    let draggingStarted = false;
    for (let attempt = 0; attempt < 3 && !draggingStarted; attempt += 1) {
      draggingStarted = await startDragging();
      if (!draggingStarted) {
        await page.mouse.up();
        await page.waitForTimeout(400);
      }
    }
    await expect(page.locator('.sidebar-drag-ghost')).toHaveCount(1);
    // Drag to the top edge of the first project. The only visual change is the
    // insertion line above that group.
    await page.mouse.move(x, targetBox.y + 8, { steps: 15 });
    // Chromium only delivers `dragover` when the pointer moves onto a target,
    // so nudge it a few times to let the line settle.
    for (let i = 0; i < 4; i += 1) {
      await page.mouse.move(x, targetBox.y + 8 + (i % 2 === 0 ? 4 : 0), { steps: 2 });
      await page.waitForTimeout(200);
    }
    await expect(groups.nth(0)).toHaveClass(/drop-before/);
    await expect(names).toHaveText(namesBefore);
    await page.mouse.up();

    const committed = [namesBefore[1], namesBefore[0], ...namesBefore.slice(2)];
    await expect(names).toHaveText(committed);
    // The release must persist the new order — not just re-render it locally.
    // Compare paths, not names: projects can share a display name.
    await expect
      .poll(async () => {
        const saved = (await (await request.get('/api/preferences', { headers })).json()) as {
          projectOrder: string[];
        };
        return { head: saved.projectOrder.slice(0, 2), length: saved.projectOrder.length };
      })
      .toEqual({ head: [sourcePath, targetPath], length: count });
  } finally {
    await request.patch('/api/preferences', {
      headers,
      data: { projectOrder: preferences.projectOrder },
    });
  }
});

test('a block drag keeps the rows still and only marks a real insertion slot', async ({ page, request }) => {
  const names = ['拖拽测试甲', '拖拽测试乙'];
  const created: Array<{ id: string; name: string }> = [];
  try {
    // Custom sections give the test two small, adjacent blocks. Without them
    // the only blocks are 置顶 and 项目, whose long bodies dwarf the pointer.
    for (const name of names) {
      const response = await request.post('/api/preferences/sidebar', {
        headers,
        data: { command: { type: 'create-section', name } },
      });
      expect(response.ok()).toBe(true);
      const preferences = (await response.json()) as {
        sidebarSections: Array<{ id: string; name: string }>;
      };
      const section = preferences.sidebarSections.find((item) => item.name === name);
      expect(section).toBeTruthy();
      created.push(section!);
    }

    await openApp(page);
    const blocks = page.locator('.sidebar-section[data-block-id]');
    await expect(blocks.first()).toBeVisible();
    await page.waitForTimeout(600);
    const labels = page.locator('.sidebar-section[data-block-id] .section-label');
    const textsBefore = await labels.allTextContents();
    const blockIds = await blocks.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute('data-block-id')),
    );
    const ordered = [...created].sort((a, b) => blockIds.indexOf(a.id) - blockIds.indexOf(b.id));
    const [target, source] = ordered as [(typeof ordered)[number], (typeof ordered)[number]];
    const sourceBlock = page.locator(`.sidebar-section[data-block-id="${source.id}"]`);
    const targetBlock = page.locator(`.sidebar-section[data-block-id="${target.id}"]`);
    await sourceBlock.scrollIntoViewIfNeeded();
    const sourceBox = (await sourceBlock.boundingBox())!;
    const sourceLabelBox = (await sourceBlock.locator('.section-label').boundingBox())!;
    const x = sourceLabelBox.x + sourceLabelBox.width / 2;
    // Chromium occasionally swallows the first synthetic drag; retry until the
    // floating copy proves the gesture is live.
    const startDragging = async (): Promise<boolean> => {
      await page.mouse.move(x, sourceLabelBox.y + sourceLabelBox.height / 2);
      await page.waitForTimeout(120);
      await page.mouse.down();
      await page.mouse.move(x + 3, sourceLabelBox.y - 4, { steps: 3 });
      await page.mouse.move(x + 6, sourceLabelBox.y - 8, { steps: 3 });
      return (await page.locator('.sidebar-drag-ghost').count()) > 0;
    };
    let draggingStarted = false;
    for (let attempt = 0; attempt < 3 && !draggingStarted; attempt += 1) {
      draggingStarted = await startDragging();
      if (!draggingStarted) {
        await page.mouse.up();
        await page.waitForTimeout(400);
      }
    }
    await expect(page.locator('.sidebar-drag-ghost')).toHaveCount(1);
    // The gap below the source block is still the slot it already occupies;
    // no line may appear, and nothing moves until release.
    await page.mouse.move(x, sourceBox.y + sourceBox.height + 6, { steps: 8 });
    await page.waitForTimeout(250);
    await page.mouse.move(x + 1, sourceBox.y + sourceBox.height + 7, { steps: 2 });
    await page.waitForTimeout(250);
    await expect(page.locator('.drop-before, .drop-after')).toHaveCount(0);
    await expect.poll(() => labels.allTextContents()).toEqual(textsBefore);

    const targetBox = (await targetBlock.boundingBox())!;
    await page.mouse.move(x, targetBox.y + 8, { steps: 10 });
    await page.waitForTimeout(250);
    await page.mouse.move(x + 1, targetBox.y + 9, { steps: 2 });
    await page.waitForTimeout(250);
    await expect(targetBlock).toHaveClass(/drop-before/);
    // The line moves; the rows do not.
    await expect.poll(() => labels.allTextContents()).toEqual(textsBefore);
    await page.mouse.up();

    const expected = textsBefore.filter((text) => text !== source.name);
    expected.splice(textsBefore.indexOf(target.name), 0, source.name);
    await expect.poll(() => labels.allTextContents()).toEqual(expected);
    await expect
      .poll(async () => {
        const saved = (await (await request.get('/api/preferences', { headers })).json()) as {
          sidebarBlockOrder: string[];
        };
        return saved.sidebarBlockOrder.indexOf(source.id) < saved.sidebarBlockOrder.indexOf(target.id);
      })
      .toBe(true);
  } finally {
    for (const section of created) {
      await request.post('/api/preferences/sidebar', {
        headers,
        data: { command: { type: 'delete-section', sectionId: section.id } },
      });
    }
  }
});

test('removing a merge target restores its sources and clears the merge', async ({ page, request }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-merge-'));
  const sourcePath = path.join(root, 'source');
  const targetPath = path.join(root, 'target');
  fs.mkdirSync(sourcePath);
  fs.mkdirSync(targetPath);
  try {
    for (const projectPath of [sourcePath, targetPath]) {
      const added = await request.post('/api/projects', { headers, data: { path: projectPath } });
      expect(added.ok()).toBe(true);
    }
    const merged = await request.post('/api/projects/merge', {
      headers,
      data: { from: sourcePath, to: targetPath },
    });
    expect(merged.ok()).toBe(true);

    await openApp(page);
    const sourceRow = page.locator('.project-row', { hasText: path.basename(sourcePath) });
    const targetRow = page.locator('.project-row', { hasText: path.basename(targetPath) });
    await expect(targetRow).toBeVisible();
    await expect(sourceRow).toHaveCount(0);

    // Deleting the target must unmerge its sources in the same write instead
    // of hiding the whole group.
    await targetRow.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '从主侧栏移除项目' }).click();
    await expect(page.getByRole('heading', { name: '从主侧栏移除项目？' })).toBeVisible();
    await expect(page.locator('.confirm-detail')).toContainText('会恢复为独立项目');
    await page.getByRole('button', { name: '移除' }).click();
    await expect(sourceRow).toBeVisible();
    await expect(targetRow).toHaveCount(0);

    const preferences = await (await request.get('/api/preferences', { headers })).json();
    expect(preferences.projectMerges.some((merge: { from: string }) => merge.from === sourcePath)).toBe(false);
  } finally {
    const listed = (await (await request.get('/api/projects', { headers })).json()) as ProjectInfo[];
    for (const project of listed) {
      if (project.path !== sourcePath && project.path !== targetPath) continue;
      await request.delete(`/api/projects/${encodeURIComponent(project.id)}`, { headers });
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a token holder previews out-of-project files; a non-local source is refused first', async ({ request }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-preview-'));
  const file = path.join(dir, 'outside.txt');
  fs.writeFileSync(file, 'outside-project-preview', 'utf8');
  try {
    // `cwd` must be a registered project. `process.cwd()` is the checkout that
    // started the suite, which in a worktree is not one of them.
    const projects = (await (await request.get('/api/projects', { headers })).json()) as ProjectInfo[];
    const cwd = projects[0]?.path ?? process.cwd();
    const query = `cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(file)}`;
    const local = await request.get(`/api/files/read?${query}`, { headers });
    expect(local.status()).toBe(200);
    const body = (await local.json()) as { kind: string; content?: string };
    expect(body.kind).toBe('text');
    expect(body.content).toBe('outside-project-preview');

    // The source allow-list runs before authentication (docs/SECURITY.md): a
    // request a proxy reports as coming from a public address is refused even
    // when it carries the owner token. Only this machine and the tailnet get
    // to present a key at all; the owner token has no remote override.
    const remoteWithToken = await request.get(`/api/files/read?${query}`, {
      headers: { ...headers, 'x-forwarded-for': '203.0.113.9' },
    });
    expect(remoteWithToken.status()).toBe(403);
    expect(await remoteWithToken.json()).toMatchObject({ error: 'source not allowed' });

    // Without a token the source gate already answered; the file route never ran.
    const anonymous = await request.get(`/api/files/read?${query}`, {
      headers: { 'x-forwarded-for': '203.0.113.9' },
    });
    expect(anonymous.status()).toBe(403);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The phone shell keys off `pointer: coarse`; a narrow desktop window keeps
// the desktop layout and only auto-collapses its panels.
test.describe('mobile layout', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('has four roots and no horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
    await expect(page.locator('.mobile-tab')).toHaveCount(4);
    await expect(page.locator('.mobile-sessions-page .sidebar-page')).toBeVisible();
    // Rows have no trailing action button; long-press owns the menu.
    await expect(page.locator('.mobile-sessions-page .session-more')).toHaveCount(0);
    await expect(page.locator('.mobile-sessions-page .project-action')).toHaveCount(0);
    // Projects are siblings of 置顶, not children of a 项目 group.
    await expect(page.locator('.mobile-sessions-page .section-label', { hasText: '项目' })).toHaveCount(0);
    const rootTitle = page.locator('.mobile-root-head h1');
    await expect
      .poll(() =>
        rootTitle.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2);
        }),
      )
      .toBeLessThan(1);
    if ((await page.locator('.project-row').count()) > 0) {
      const icon = await page.locator('.project-row .project-folder-icon').first().boundingBox();
      const label = await page.locator('.mobile-sessions-page .section-label').first().boundingBox();
      if (icon && label) expect(Math.abs(icon.x - label.x)).toBeLessThan(1);
    }

    // The root plus consolidates new-chat, add-project and add-section into one menu.
    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    const plusMenu = page.locator('.mobile-plus-menu');
    await expect(plusMenu).toBeVisible();
    await expect(plusMenu.getByRole('menuitem')).toHaveText(['新会话', '添加项目', '新建分区']);
    await expect.poll(() => plusMenu.evaluate((element) => getComputedStyle(element).opacity)).toBe('1');
    await page.screenshot({ path: path.join(artifacts, 'mobile-plus-menu.png') });
    // An outside tap dismisses it without choosing anything.
    await page.mouse.click(80, 420);
    await expect(plusMenu).toHaveCount(0);

    // A conversation is a pushed page: the tab bar gives its height back.
    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    await page.getByRole('menuitem', { name: '新会话' }).click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await expect(page.locator('.mobile-nav-title')).toHaveText('新会话');
    await expect
      .poll(() =>
        page.locator('.mobile-nav-title').evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2);
        }),
      )
      .toBeLessThan(1);
    expect(await page.locator('.mobile-chat-page').evaluate((element) => getComputedStyle(element).animationName)).toBe(
      'mobile-page-in',
    );
    // A draft has no workbench.
    await expect(page.locator('.mobile-head-btn[aria-label="辅助侧栏"]')).toHaveCount(0);
    await expect(page.locator('.mobile-tabbar')).toHaveCount(0);
    await expect(page.locator('.composer-input')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: path.join(artifacts, 'mobile-light.png') });
    await page.getByRole('button', { name: '返回会话' }).click();
    await expect(page.locator('.mobile-tabbar')).toBeVisible();

    // Settings is a root index, and its sections are pushed pages too.
    await page.locator('.mobile-tab', { hasText: '设置' }).click();
    await expect(page.locator('.mobile-settings-index')).toBeVisible();
    await expect(page.locator('.mobile-settings-index .mobile-settings-label')).toHaveText([
      '通用',
      '外观',
      '通知',
      '系统提示词',
      '归档',
      '诊断',
      '版本与更新',
      '远程连接',
    ]);
    await page.locator('.mobile-settings-row', { hasText: '外观' }).click();
    await expect(page.locator('.mobile-nav-head')).toBeVisible();
    await expect
      .poll(() =>
        page.locator('.mobile-nav-head .mobile-nav-title').evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2);
        }),
      )
      .toBeLessThan(1);
    await expect(page.locator('.mobile-tabbar')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: path.join(artifacts, 'mobile-settings-light.png') });

    // A switch row is one target: the row carries the switch state and the
    // label toggles it, instead of a 36×20 track inside a dead row.
    await page.locator('.mobile-nav-head .mobile-head-btn').first().click();
    await page.locator('.mobile-settings-row', { hasText: '通用' }).click();
    const switchRow = page.locator('.settings-switch-row', { hasText: '内部事件' });
    const toggle = switchRow;
    const before = await toggle.getAttribute('aria-checked');
    expect((await toggle.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await switchRow.locator('.settings-row-title').click();
    await expect(toggle).toHaveAttribute('aria-checked', before === 'true' ? 'false' : 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', before ?? 'false');

    // An enum row shows its current value and opens a bottom sheet on a phone.
    const language = page.locator('.settings-picker-row', { hasText: '界面语言' });
    await language.click();
    await expect(page.locator('.session-sheet')).toBeVisible();
    // Picking an option closes the sheet and writes the new value back to the
    // row; switch back so the rest of the suite keeps the Chinese copy.
    await page.locator('.session-sheet .session-menu-row', { hasText: 'English' }).click();
    await expect(page.locator('.session-sheet')).toHaveCount(0);
    await expect(page.locator('.settings-picker-row', { hasText: 'English' })).toBeVisible();
    await page.locator('.settings-picker-row', { hasText: 'English' }).click();
    await page.locator('.session-sheet .session-menu-row', { hasText: '简体中文' }).click();
    await expect(page.locator('.session-sheet')).toHaveCount(0);
    await expect(language).toBeVisible();
    await language.click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.session-sheet')).toHaveCount(0);
  });

  test('double-tapping the header scrolls its page back to the top', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const scroller = page.locator('.mobile-sessions-page .sidebar-scroll');
    // The fixture list may fit the viewport; give the scroller somewhere to go.
    await scroller.evaluate((element) => {
      const spacer = document.createElement('div');
      spacer.style.height = '2400px';
      element.append(spacer);
      element.scrollTop = 900;
    });
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(500);

    const header = page.locator('.mobile-root-head');
    const box = await header.boundingBox();
    if (!box) throw new Error('header has no box');
    const tap = {
      pointerId: 1,
      pointerType: 'touch',
      isPrimary: true,
      button: 0,
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height / 2 + 12,
    };
    await header.dispatchEvent('pointerdown', { ...tap, buttons: 1 });
    await header.dispatchEvent('pointerup', tap);
    await page.waitForTimeout(80);
    await header.dispatchEvent('pointerdown', { ...tap, buttons: 1 });
    await header.dispatchEvent('pointerup', tap);

    await expect.poll(() => scroller.evaluate((element) => element.scrollTop), { timeout: 5_000 }).toBe(0);
  });

  test('a pushed conversation and settings section leave history behind', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    await showAllSessions(page);
    const session = page.locator('.session-row').first();
    test.skip((await session.count()) === 0, 'no conversation to open');
    await session.evaluate((element) => (element as HTMLElement).click());
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await expect(page).toHaveURL(/\/session\//);
    // The push animation offsets the whole page; measure once it has settled.
    await expect
      .poll(() =>
        page
          .locator('.mobile-chat-page')
          .evaluate((element) => element.getAnimations().every((a) => a.playState === 'finished')),
      )
      .toBe(true);

    // More sits left of the workbench, so the panel toggle stays on the edge.
    const moreButton = page.locator('.mobile-chat-page button[aria-label="会话操作"]');
    const workbenchButton = page.locator('.mobile-chat-page button[aria-label="辅助侧栏"]');
    const moreBox = await moreButton.boundingBox();
    const workbenchBox = await workbenchButton.boundingBox();
    if (!moreBox || !workbenchBox) throw new Error('chat header actions missing');
    expect(moreBox.x).toBeLessThan(workbenchBox.x);

    // The phone sheet's collapse control occupies the exact same spot.
    await workbenchButton.click();
    // The phone sheet has no title bar of its own: the tab strip and "+" are
    // the header, and the one collapse control sits on the right.
    await expect(page.locator('.mobile-right-sheet .mobile-nav-title')).toHaveCount(0);
    expect(
      await page.locator('.mobile-right-sheet').evaluate((element) => getComputedStyle(element).animationName),
    ).toBe('mobile-page-in');
    const phoneTabbar = page.locator('.mobile-right-sheet header .rsb-tabbar.is-phone');
    await expect(phoneTabbar).toBeVisible();
    // The workbench opens without tabs, so the empty strip draws no "+"; the
    // tool list below is the way in.
    await expect(phoneTabbar.locator('.rsb-new')).toHaveCount(0);
    // Measure only after the push slide settles, or the control is still off
    // to the right mid-animation.
    await expect
      .poll(() =>
        page
          .locator('.mobile-right-sheet')
          .evaluate((element) => element.getAnimations().every((a) => a.playState === 'finished')),
      )
      .toBe(true);
    // The sheet's own control is the header's direct child; the desktop
    // collapse button inside the tab strip stays DOM-hidden on a phone.
    const collapseButton = page.locator('.mobile-right-sheet header > button[aria-label="收起辅助侧栏"]');
    const collapseBox = await collapseButton.boundingBox();
    if (!collapseBox) throw new Error('sheet collapse button missing');
    expect(Math.abs(collapseBox.x - workbenchBox.x)).toBeLessThan(1);
    expect(Math.abs(collapseBox.y - workbenchBox.y)).toBeLessThan(1);
    await page.screenshot({ path: path.join(artifacts, 'mobile-workbench-light.png') });
    await collapseButton.click();
    await expect(page.locator('.mobile-right-sheet')).toHaveClass(/is-closing/);
    await expect(page.locator('.mobile-right-sheet')).toHaveCount(0);

    // System back closes the workbench and leaves the conversation on screen,
    // instead of popping the session and returning to the list.
    await workbenchButton.click();
    await expect(page.locator('.mobile-right-sheet')).toBeVisible();
    await page.goBack();
    await expect(page.locator('.mobile-right-sheet')).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();

    await page.getByRole('button', { name: '返回会话' }).click();
    await expect(page.locator('.mobile-chat-page')).toHaveClass(/is-closing/);
    expect(await page.locator('.mobile-chat-page').evaluate((element) => getComputedStyle(element).animationName)).toBe(
      'mobile-page-out',
    );
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
    await expect(page.locator('.mobile-chat-page')).toHaveCount(0);
    // Returning to the list must not leave a selected row behind.
    const selected = page.locator('.session-row-wrap.active .session-row');
    if ((await selected.count()) > 0) {
      expect(await selected.first().evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(
        'rgba(0, 0, 0, 0)',
      );
    }
    // The header back replaced the conversation entry: the system back
    // gesture must not push the reader into it again.
    await page.goBack();
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
    await expect(page.locator('.mobile-chat-page')).toHaveCount(0);

    await page.locator('.mobile-tab', { hasText: '设置' }).click();
    await page.locator('.mobile-settings-row', { hasText: '外观' }).click();
    await expect(page.locator('.mobile-settings .mobile-nav-head')).toBeVisible();
    // A section is a pushed page inside `/settings`; system back returns to
    // the index rather than leaving settings.
    await page.goBack();
    await expect(page.locator('.mobile-settings-index')).toBeVisible();
    await expect(page.locator('.mobile-settings .mobile-nav-head')).toHaveCount(0);
  });

  test('search is a pushed page on the phone and back closes it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    await page.locator('.mobile-head-btn[aria-label="搜索会话"]').click();
    await expect(page.locator('.search-dialog-phone')).toBeVisible();
    expect(
      await page.locator('.search-scrim-phone').evaluate((element) => getComputedStyle(element).animationName),
    ).toBe('mobile-page-in');
    expect(await page.evaluate(() => history.state?.mobileSearch)).toBe(true);

    await page.locator('.search-dialog-phone .search-input').fill('测试');
    await expect(page.locator('.search-back-phone')).toBeVisible();
    await expect(page.locator('.search-field .search-input')).toBeVisible();
    await expect(page.locator('.search-dialog-phone .search-clear')).toBeVisible();
    // Let the push animation settle before capturing the page.
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(artifacts, 'mobile-search-light.png') });

    // System back pops the palette's own entry instead of leaving the app.
    await page.goBack();
    await expect(page.locator('.search-scrim-phone')).toHaveClass(/is-closing/);
    await expect(page.locator('.search-dialog-phone')).toHaveCount(0);
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
    expect(await page.evaluate(() => history.state?.mobileSearch)).toBeUndefined();
  });

  test('a draft stays marked after returning to the phone list', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    await showAllSessions(page);
    const session = page.locator('.session-row').first();
    test.skip((await session.count()) === 0, 'no conversation to open');
    const id = await session.getAttribute('data-session-id');
    await session.evaluate((element) => (element as HTMLElement).click());
    await expect(page.locator('.mobile-chat-page')).toBeVisible();

    await page.locator('.composer-input').fill('未发送的草稿');
    await page.getByRole('button', { name: '返回会话' }).click();
    await expect(page.locator('.mobile-chat-page')).toHaveCount(0);

    // The list keeps the last conversation applied underneath, but its draft
    // must still show the pencil: the composer is no longer on screen.
    const row = page.locator(`.session-row[data-session-id="${id}"]`);
    await expect(row.locator('.session-draft-icon')).toBeVisible();
  });

  test('a collapsed phone project stays collapsed when the list refreshes', async ({ page, request }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    const session = page.locator('.mobile-sessions-page .project-sessions .session-row').first();
    test.skip((await session.count()) === 0, 'no conversation to pin');
    const id = await session.getAttribute('data-session-id');
    test.skip(!id, 'session row has no id');
    if (!id) return;
    const title = ((await session.locator('.session-title-text').textContent()) ?? '').trim();

    // Collapse every project, then let a list refresh arrive (a running
    // conversation does this continuously; pinning is the deterministic stand-in).
    const toggles = page.locator('.mobile-sessions-page .project-toggle');
    const expanded = page.locator('.mobile-sessions-page .project-toggle[aria-expanded="true"]');
    while ((await expanded.count()) > 0) await expanded.first().click();
    await expect.poll(() => expanded.count()).toBe(0);
    expect(await toggles.count()).toBeGreaterThan(0);

    const pin = () =>
      request.post(`/api/sessions/${encodeURIComponent(id)}/pin`, {
        headers,
        data: { pinned: true },
      });
    expect((await pin()).ok()).toBe(true);
    await expect
      .poll(async () =>
        (await page.locator('[data-block-id="@pinned"] .session-title-text').allTextContents()).some(
          (text) => text.trim() === title,
        ),
      )
      .toBe(true);

    // The user's "all collapsed" is a choice; a refresh must not reopen a project.
    await expect.poll(() => expanded.count()).toBe(0);

    await request.post(`/api/sessions/${encodeURIComponent(id)}/pin`, {
      headers,
      data: { pinned: false },
    });
  });

  test('project and pinned rows reorder from their phone sheets', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const projects = page.locator('.project-row .project-name');
    await expect(projects.first())
      .toBeVisible({ timeout: 5_000 })
      .catch(() => {});
    const projectNames = await projects.allTextContents();
    test.skip(projectNames.length < 2, 'need two projects to reorder');
    const firstProject = projectNames[0];
    const secondProject = projectNames[1];

    await longPress(page, page.locator('.project-row', { hasText: firstProject }).locator('.project-toggle'));
    await expect(page.getByRole('menuitem', { name: /在\s*(Finder|文件管理器|文件资源管理器)\s*中打开/ })).toHaveCount(
      0,
    );
    await page.getByRole('menuitem', { name: '下移项目' }).click();
    await expect
      .poll(() => projects.allTextContents())
      .toEqual([secondProject, firstProject, ...projectNames.slice(2)]);

    // Put the order back so the rest of the suite sees the original list.
    await longPress(page, page.locator('.project-row', { hasText: firstProject }).locator('.project-toggle'));
    await page.getByRole('menuitem', { name: '上移项目' }).click();
    await expect.poll(() => projects.allTextContents()).toEqual(projectNames);

    const pinned = page.locator('[data-block-id="@pinned"] .session-title-text');
    const pinnedTitles = await pinned.allTextContents();
    test.skip(pinnedTitles.length < 2, 'need two pinned conversations to reorder');
    const firstPin = pinnedTitles[0].trim();
    const secondPin = pinnedTitles[1].trim();

    await longPress(page, page.locator('[data-block-id="@pinned"] .session-row').first());
    await expect(page.getByRole('menuitem', { name: '导出 Markdown' })).toHaveCount(0);
    await page.getByRole('menuitem', { name: '下移', exact: true }).click();
    await expect
      .poll(async () => (await pinned.allTextContents()).map((text) => text.trim()))
      .toEqual([secondPin, firstPin, ...pinnedTitles.slice(2).map((text) => text.trim())]);

    await longPress(
      page,
      page.locator('[data-block-id="@pinned"] .session-row-wrap', { hasText: firstPin }).locator('.session-row'),
    );
    await page.getByRole('menuitem', { name: '上移', exact: true }).click();
    await expect
      .poll(async () => (await pinned.allTextContents()).map((text) => text.trim()))
      .toEqual(pinnedTitles.map((text) => text.trim()));
  });

  test('sections can be created and removed from their phone menu', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const suffix = Date.now();
    const firstName = `E2E 一 ${suffix}`;
    const secondName = `E2E 二 ${suffix}`;
    const create = async (name: string) => {
      await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
      await page.getByRole('menuitem', { name: '新建分区' }).click();
      await page.getByRole('textbox', { name: '分区名称' }).fill(name);
      await page.getByRole('button', { name: '创建分区' }).click();
      await expect(page.locator('.custom-section .section-name', { hasText: name })).toBeVisible();
    };
    await create(firstName);
    await create(secondName);
    const names = () => page.locator('.custom-section .section-name').allTextContents();
    await expect.poll(names).toEqual([firstName, secondName]);

    const openMenu = (name: string) =>
      page
        .locator('.custom-section', { hasText: name })
        .getByRole('button', { name: `分区操作：${name}` })
        .click();

    for (const name of [firstName, secondName]) {
      await openMenu(name);
      await page.getByRole('menuitem', { name: '移除分区' }).click();
    }
    await expect.poll(names).toEqual([]);
  });

  test('a conversation returns to its reading position after the list', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    await showAllSessions(page);
    const session = page.locator('.session-row', { hasText: '项目残留清理' }).first();
    test.skip((await session.count()) === 0, 'session 项目残留清理 is archived or missing');
    await session.evaluate((element) => (element as HTMLElement).click());
    await expect(page.locator('.message').first()).toBeVisible();

    const messages = page.locator('.messages');
    // First open follows the newest row, even though the chat page mounts on
    // the same render as the selected session.
    await expect
      .poll(() => messages.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight))
      .toBeLessThan(8);
    const scrollable = await messages.evaluate((element) => element.scrollHeight > element.clientHeight + 600);
    test.skip(!scrollable, 'transcript is not long enough to scroll');
    // A wheel gesture detaches from the bottom; a programmatic scroll alone
    // would still be recorded as "following the newest row".
    await messages.dispatchEvent('wheel', { deltaY: -120 });
    const before = await messages.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight - 400;
      element.dispatchEvent(new Event('scroll', { bubbles: true }));
      return element.scrollTop;
    });
    await page.waitForTimeout(150);

    await page.getByRole('button', { name: '返回会话' }).click();
    await session.evaluate((element) => (element as HTMLElement).click());
    await expect(page.locator('.message').first()).toBeVisible();
    await expect.poll(() => messages.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    const after = await messages.evaluate((element) => element.scrollTop);
    expect(Math.abs(after - before)).toBeLessThan(80);
  });

  test('the conversation list is not counted as reading the chat underneath', async ({ page, request }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const rows = page.locator('.session-row:not(:has(.session-spinner))');
    await expect(rows.first()).toBeVisible();
    const id = await rows.first().getAttribute('data-session-id');
    test.skip(!id, 'no idle conversation to watch');
    await request.post(`/api/sessions/${id}/unread`, {
      headers,
      data: { unread: false },
    });
    await rows.first().click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await page.getByRole('button', { name: '返回会话' }).click();
    const dot = page.locator(`.session-row[data-session-id="${id}"] .session-unread`);
    try {
      await request.post(`/api/sessions/${id}/unread`, {
        headers,
        data: { unread: true },
      });
      await expect(dot).toBeVisible();
      // The active conversation stays selected underneath the list, but the
      // transcript is unmounted: the mark must not be acknowledged from here.
      await page.waitForTimeout(1_200);
      await expect(dot).toBeVisible();
    } finally {
      await request.post(`/api/sessions/${id}/unread`, {
        headers,
        data: { unread: false },
      });
    }
  });

  test('the phone workbench owns terminal tabs, and back closes the sheet', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    await showAllSessions(page);
    const session = page.locator('.session-row').first();
    test.skip((await session.count()) === 0, 'no conversation to open');
    await session.click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    // A draft has no workbench; the tool panel belongs to a conversation.
    await page.locator('.mobile-head-btn[aria-label="辅助侧栏"]').click();
    await page.locator('.rsb-tool-card[data-tool="terminal"]').click();
    const tabs = page.locator('.rsb-tabbar .rsb-tab');
    await expect(tabs).toHaveCount(1);
    await expect(page.locator('.right-sidebar .terminal-host')).toHaveCount(1);
    // The "+" stays a square header-height control beside the shorter tab
    // pills; its touch target still grows to 44px without enlarging the box.
    const plus = page.locator('.rsb-tabbar button[aria-label="新建标签页"]');
    const plusBox = await plus.boundingBox();
    if (!plusBox) throw new Error('tab strip boxes missing');
    expect(Math.abs(plusBox.width - plusBox.height)).toBeLessThan(0.5);
    // The phone has no bottom terminal at all.
    await expect(page.locator('.terminal-shell')).toHaveCount(0);

    // The workbench "+" adds another terminal tab beside the first one.
    await page.locator('.rsb-tabbar button[aria-label="新建标签页"]').click();
    // The terminal keeps the xterm focused, so the phone keyboard is up.
    // Tapping "+" dismisses it, and the viewport resize must not swallow the
    // menu the same tap just opened.
    await page.setViewportSize({ width: 390, height: 500 });
    await expect(page.locator('.rsb-new-menu')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.rsb-new-menu')).toBeVisible();
    await page.locator('.rsb-new-menu .rsb-new-item[data-tool="terminal"]').click();
    await expect(tabs).toHaveCount(2);

    // Closing the last tab collapses the sheet, like any other workbench tab.
    await tabs.last().locator('.hm-tab-close').click();
    await expect(tabs).toHaveCount(1);
    await tabs.first().locator('.hm-tab-close').click();
    await expect(page.locator('.mobile-right-sheet')).toHaveCount(0);

    // Reopening the workbench and the terminal entry creates a fresh tab.
    await page.locator('.mobile-head-btn[aria-label="辅助侧栏"]').click();
    await page.locator('.rsb-tool-card[data-tool="terminal"]').click();
    await expect(tabs).toHaveCount(1);

    // System back from the workbench returns to the conversation instead of
    // leaving it.
    await page.goBack();
    await expect(page.locator('.mobile-right-sheet')).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
  });

  test('swiping switches tabs and stops at both ends', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    await expect(page.locator('.mobile-tab.active')).toHaveText('会话');

    await swipePage(page, -220);
    await expect(page.locator('.mobile-tab.active')).toHaveText('扩展');
    await expect(page).toHaveURL(/\/extensions$/);

    await swipePage(page, -220);
    await expect(page.locator('.mobile-tab.active')).toHaveText('用量');

    await swipePage(page, -220);
    await expect(page.locator('.mobile-tab.active')).toHaveText('设置');
    await expect(page).toHaveURL(/\/settings$/);

    // The rightmost tab has nowhere to go.
    await swipePage(page, -260);
    await expect(page.locator('.mobile-tab.active')).toHaveText('设置');

    await swipePage(page, 260);
    await expect(page.locator('.mobile-tab.active')).toHaveText('用量');
    await swipePage(page, 260);
    await expect(page.locator('.mobile-tab.active')).toHaveText('扩展');
    await swipePage(page, 260);
    await expect(page.locator('.mobile-tab.active')).toHaveText('会话');
    // The leftmost tab has nowhere to go either.
    await swipePage(page, 260);
    await expect(page.locator('.mobile-tab.active')).toHaveText('会话');
    await expect(page).toHaveURL(/\/$/);
  });

  test('a real touch swipe starts inside every page scroller', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const cdp = await page.context().newCDPSession(page);
    // Pointer events dispatched from the page element bypass the browser's
    // touch handling entirely. These go through the real touch pipeline, which
    // is what used to cancel the gesture as a two-axis scroll inside the page.
    const swipe = async (dx: number) => {
      await swipeSettled(page);
      const box = await page.locator('.mobile-page').boundingBox();
      if (!box) throw new Error('mobile page has no box');
      const startX = box.x + (dx < 0 ? box.width * 0.75 : box.width * 0.25);
      const y = box.y + box.height * 0.55;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: startX, y }],
      });
      for (let step = 1; step <= 8; step += 1) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: startX + (dx * step) / 8, y }],
        });
        await page.waitForTimeout(20);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(450);
    };

    await swipe(-220);
    await expect(page.locator('.mobile-tab.active')).toHaveText('扩展');
    await swipe(-220);
    await expect(page.locator('.mobile-tab.active')).toHaveText('用量');
    await swipe(-220);
    await expect(page.locator('.mobile-tab.active')).toHaveText('设置');
    // The last tab has nowhere to go; a right swipe goes back.
    await swipe(-260);
    await expect(page.locator('.mobile-tab.active')).toHaveText('设置');
    await swipe(220);
    await expect(page.locator('.mobile-tab.active')).toHaveText('用量');
    await swipe(220);
    await expect(page.locator('.mobile-tab.active')).toHaveText('扩展');
    await swipe(220);
    await expect(page.locator('.mobile-tab.active')).toHaveText('会话');
  });

  test('the neighbouring page moves with the finger from the first slide frame', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    await swipeSettled(page);
    const target = page.locator('.mobile-page');
    const box = await target.boundingBox();
    if (!box) throw new Error('mobile page has no box');
    const y = box.y + box.height * 0.55;
    const point = { pointerId: 21, pointerType: 'touch', isPrimary: true, button: 0 };
    const startX = box.x + box.width * 0.75;
    await target.dispatchEvent('pointerdown', {
      ...point,
      buttons: 1,
      clientX: startX,
      clientY: y,
    });
    for (let step = 1; step <= 4; step += 1) {
      await target.dispatchEvent('pointermove', {
        ...point,
        buttons: 1,
        clientX: startX - step * 15,
        clientY: y,
      });
    }
    // 60px into the drag the extensions column is already rendered and has
    // entered the viewport; it does not wait for the release to appear.
    await page.waitForFunction(() => {
      const track = document.querySelector('.mobile-swipe-track');
      const cell = document.querySelector('.mobile-swipe-cell[data-tab="extensions"]');
      if (!track || !cell || !cell.querySelector('.extensions-view')) return false;
      return new DOMMatrix(getComputedStyle(track).transform).e < -40;
    });
    const slide = await page.evaluate(() => {
      const track = document.querySelector('.mobile-swipe-track');
      const cell = document.querySelector('.mobile-swipe-cell[data-tab="extensions"]');
      if (!track || !cell) return null;
      return {
        shift: new DOMMatrix(getComputedStyle(track).transform).e,
        left: cell.getBoundingClientRect().left,
      };
    });
    if (!slide) throw new Error('no slide');
    expect(slide.shift).toBeLessThan(-40);
    expect(slide.left).toBeLessThan(box.x + box.width);
    expect(slide.left).toBeGreaterThan(box.x);
    await page.screenshot({ path: path.join(artifacts, 'mobile-tab-swipe.png') });

    // A short swipe snaps back and the chat tab stays current.
    await target.dispatchEvent('pointerup', {
      ...point,
      buttons: 0,
      clientX: startX - 60,
      clientY: y,
    });
    await expect(page.locator('.mobile-tab.active')).toHaveText('会话');
    await swipeSettled(page);
  });

  test('back on a bottom-bar destination keeps that destination', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    await showAllSessions(page);
    const session = page.locator('.session-row').first();
    test.skip((await session.count()) === 0, 'no conversation to open');
    await session.click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await page.getByRole('button', { name: '返回会话' }).click();
    await expect(page.locator('.mobile-tabbar')).toBeVisible();

    // The list left an in-app entry behind the conversation, so back has a
    // same-document step to pop. Tabs are siblings: the step must not change
    // the destination on screen.
    await page.locator('.mobile-tab', { hasText: '设置' }).click();
    await expect(page).toHaveURL(/\/settings$/);
    const depth = await page.evaluate(() => history.length);
    await page.goBack();
    await expect(page.locator('.mobile-tab.active')).toHaveText('设置');
    await expect(page).toHaveURL(/\/settings$/);
    // The trap refills the popped slot instead of pushing a new one.
    expect(await page.evaluate(() => history.length)).toBe(depth);
    await page.goBack();
    await expect(page.locator('.mobile-tab.active')).toHaveText('设置');
  });

  test('opening search over a phone menu leaves back to the search', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    await expect(page.locator('.mobile-plus-menu')).toBeVisible();

    // The shortcut is the one way to open the palette while the menu is up.
    await page.keyboard.press('Meta+k');
    await expect(page.locator('.mobile-plus-menu')).toHaveCount(0);
    await expect(page.locator('.search-dialog-phone')).toBeVisible();
    const state = await page.evaluate(() => history.state);
    expect(state?.mobileSearch).toBe(true);
    expect(state?.mobileOverlay).toBeUndefined();

    // One back press closes the palette; it must not be spent on the menu
    // that already closed, nor leave the palette over a moved page.
    await page.goBack();
    await expect(page.locator('.search-dialog-phone')).toHaveCount(0);
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
  });

  test('back closes the phone root plus menu and leaves the list', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    const menu = page.locator('.mobile-plus-menu');
    await expect(menu).toBeVisible();
    expect(await page.evaluate(() => Boolean(history.state?.mobileOverlay))).toBe(true);

    await page.goBack();
    await expect(menu).toHaveCount(0);
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
    await expect(page.locator('.mobile-sessions-page .sidebar-page')).toBeVisible();
  });

  test('back closes the phone action sheet and dialog before the chat', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    await showAllSessions(page);
    const session = page.locator('.session-row').first();
    test.skip((await session.count()) === 0, 'no conversation to open');
    await session.click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();

    await page.locator('.mobile-chat-page button[aria-label="会话操作"]').click();
    await expect(page.locator('.session-sheet')).toBeVisible();
    expect(await page.evaluate(() => Boolean(history.state?.mobileOverlay))).toBe(true);
    await page.goBack();
    await expect(page.locator('.session-sheet')).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();

    // The sheet hands over to a confirm dialog for destructive actions: one
    // guard entry serves both, and one back press closes only the dialog.
    await page.locator('.mobile-chat-page button[aria-label="会话操作"]').click();
    await expect(page.locator('.session-sheet')).toBeVisible();
    await page.getByRole('menuitem', { name: '永久删除' }).click();
    await expect(page.locator('.confirm-dialog')).toBeVisible();
    await page.goBack();
    await expect(page.locator('.confirm-dialog')).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
  });

  test('back closes the phone command and mention panels before the draft', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    await page.getByRole('menuitem', { name: '新会话' }).click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();

    const editor = page.locator('.composer-input');
    await editor.click();
    await page.keyboard.type('/');
    await expect(page.locator('.slash-palette')).toBeVisible();
    expect(await page.evaluate(() => Boolean(history.state?.mobileOverlay))).toBe(true);
    await page.goBack();
    await expect(page.locator('.slash-palette')).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();

    await editor.click();
    await page.keyboard.type('@');
    await expect(page.locator('.mention-panel')).toBeVisible();
    expect(await page.evaluate(() => Boolean(history.state?.mobileOverlay))).toBe(true);
    await page.goBack();
    await expect(page.locator('.mention-panel')).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await expect(page.locator('.mobile-nav-title')).toHaveText('新会话');
  });

  test('back closes the phone image preview and keeps the draft', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    await page.getByRole('menuitem', { name: '新会话' }).click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    const input = page.locator('.composer input[type="file"]');
    await input.setInputFiles([{ name: 'phone.png', mimeType: 'image/png', buffer: PNG }]);
    await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(1);
    await page.locator('.image-preview-btn').first().click();
    await expect(page.locator('.image-lightbox')).toBeVisible();

    await page.goBack();
    await expect(page.locator('.image-lightbox')).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(1);
  });

  test('back closes the phone file preview and keeps the conversation', async ({ page, request }) => {
    const restore = await withCompact(page, false);
    try {
      const picked = await findToolFileSession(request);
      test.skip(!picked, 'no session calls a tool on a file inside its project');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/session/${picked!.id}?token=${encodeURIComponent(token)}`);
      await expect(page.locator('.mobile-chat-page')).toBeVisible();
      await expect(page.locator('.mobile-nav-title')).toHaveText(picked!.title);
      await loadWholeTranscript(page);
      await openAllTurns(page);
      await openAllProcessGroups(page);
      const link = page.locator(`.tool-head .tool-file-link[aria-label="${picked!.file}"]`).first();
      await expect(link).toBeVisible();
      await link.click();
      await expect(page.locator('.file-preview')).toBeVisible();
      expect(await page.evaluate(() => Boolean(history.state?.mobileOverlay))).toBe(true);

      await page.goBack();
      await expect(page.locator('.file-preview')).toHaveCount(0);
      await expect(page.locator('.mobile-chat-page')).toBeVisible();
    } finally {
      await restore();
    }
  });

  test('the phone toast keeps its message and actions on one line', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    await showAllSessions(page);
    const session = page.locator('.session-row').first();
    test.skip((await session.count()) === 0, 'no conversation to open');
    await session.click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();

    await page.locator('.mobile-chat-page button[aria-label="会话操作"]').click();
    await page.getByRole('menuitem', { name: '归档' }).click();
    const toast = page.locator('.hm-toast.is-floating');
    await expect(toast).toBeVisible();
    await expect(toast.locator('.hm-toast-link')).toHaveCount(2);
    // The old `left: 50%` shrink-to-fit box squeezed this into one character
    // per line; the message must keep a readable width and one line.
    const message = await toast.locator('.hm-toast-message').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    });
    expect(message.width).toBeGreaterThan(60);
    expect(message.height).toBeLessThan(40);
    await page.screenshot({ path: path.join(artifacts, 'mobile-toast-actions.png') });

    await toast.getByRole('button', { name: '撤销' }).click();
    await expect(page.locator('.hm-toast')).toContainText('会话已恢复');
  });

  test('back from a conversation keeps the transcript in the exit slide', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    await showAllSessions(page);
    const session = page.locator('.session-row').first();
    test.skip((await session.count()) === 0, 'no conversation to open');
    await session.click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    const transcript = page.locator('.mobile-chat-page .message-list');
    const loaded = await transcript
      .waitFor({ state: 'visible', timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    test.skip(!loaded, 'the first conversation has no rendered transcript');
    const title = await page.locator('.mobile-nav-title').textContent();

    // Record the exit slide frame by frame: the pushed page must keep showing
    // the conversation, not repaint the draft hero while it slides away.
    await page.evaluate(() => {
      const frames: Array<{
        closing: boolean;
        draft: boolean;
        transcript: boolean;
        title: string | null;
      }> = [];
      (window as unknown as { __exitFrames: typeof frames }).__exitFrames = frames;
      const record = () => {
        const pushed = document.querySelector('.mobile-chat-page');
        if (!pushed) return;
        frames.push({
          closing: pushed.classList.contains('is-closing'),
          draft: Boolean(pushed.querySelector('.new-chat-view')),
          transcript: Boolean(pushed.querySelector('.message-list')),
          title: document.querySelector('.mobile-nav-title')?.textContent ?? null,
        });
      };
      new MutationObserver(record).observe(document.querySelector('.mobile-shell')!, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['class'],
      });
    });
    await page.goBack();
    await expect(page.locator('.mobile-chat-page')).toHaveCount(0);
    const frames = await page.evaluate(
      () =>
        (
          window as unknown as {
            __exitFrames: Array<{ closing: boolean; draft: boolean; transcript: boolean; title: string | null }>;
          }
        ).__exitFrames,
    );
    const closing = frames.filter((frame) => frame.closing);
    expect(closing.length).toBeGreaterThan(0);
    for (const frame of closing) {
      expect(frame.draft).toBe(false);
      expect(frame.transcript).toBe(true);
      expect(frame.title).toBe(title);
    }
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();
  });

  test('back from a new chat returns to the list instead of the previous tab', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    // A conversation opened from 用量 leaves `/costs` under the list entry its
    // back button replaces. The draft's own step is what keeps the next back
    // gesture on the list instead of walking into the costs page.
    await page.locator('.mobile-tab', { hasText: '用量' }).click();
    await expect(page).toHaveURL(/\/costs$/);
    const costRows = page.locator('.costs-list-row.clickable');
    if ((await costRows.count()) === 0) {
      // The phone keeps its presets inside the date panel.
      await page.locator('.mobile-costs-range .select-trigger').click();
      await page
        .locator('.drp-preset', { hasText: '近 30 天' })
        .click()
        .catch(() => {});
      // The range switch rescans transcripts on the server; a fixed wait would
      // race the scan and skip the test on a slower machine.
      await expect(costRows.first())
        .toBeVisible({ timeout: 30_000 })
        .catch(() => {});
    }
    const costRow = costRows.first();
    test.skip((await costRow.count()) === 0, 'no conversation in the costs view');
    await costRow.click();
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await page.getByRole('button', { name: '返回会话' }).click();
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
    await expect(page).toHaveURL(/\/$/);

    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    await page.getByRole('menuitem', { name: '新会话' }).click();
    await expect(page.locator('.mobile-chat-page .new-chat-view')).toBeVisible();
    // The draft page owns a step of its own, so the system back gesture has
    // somewhere to land instead of falling through to the page under the list.
    await expect.poll(() => page.evaluate(() => typeof history.state?.mobileDraft)).toBe('string');

    await page.goBack();
    await expect(page.locator('.mobile-chat-page')).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('.mobile-sessions-page')).toBeVisible();
    await expect(page.locator('.mobile-tab.active')).toHaveText('会话');

    // The list is a root destination: another back keeps it there.
    await page.goBack();
    await expect(page.locator('.mobile-tab.active')).toHaveText('会话');
    await expect(page).toHaveURL(/\/$/);
  });

  test('the draft hero rises above a keyboard-sized composer', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 520 });
    await openApp(page);
    await page.locator('.mobile-head-btn[aria-label="新建会话或添加项目"]').click();
    await page.getByRole('menuitem', { name: '新会话' }).click();
    const hero = page.locator('.new-chat-view');
    await expect(hero).toBeVisible();

    const read = () =>
      page.evaluate(() => {
        const messages = document.querySelector<HTMLElement>('.chat-pane-inner.draft > .messages');
        const heroBox = document.querySelector('.new-chat-view')!.getBoundingClientRect();
        const dock = document.querySelector('.chat-bottom')!.getBoundingClientRect();
        const shell = document.querySelector('.mobile-shell')!.getBoundingClientRect();
        return {
          pane: messages ? getComputedStyle(messages).getPropertyValue('--chat-pane-height').trim() : '',
          dockHeight: messages ? getComputedStyle(messages).getPropertyValue('--chat-dock-height').trim() : '',
          paddingTop: messages ? parseFloat(getComputedStyle(messages).paddingTop) : 0,
          heroBottom: heroBox.bottom,
          dockTop: dock.top,
          dockBottom: dock.bottom,
          shellBottom: shell.bottom,
        };
      });
    const resting = await read();
    expect(resting.pane).not.toBe('');
    expect(resting.dockHeight).not.toBe('');
    expect(resting.paddingTop).toBeGreaterThan(12);

    // A pasted screenshot makes the composer tall; the brand row has to rise
    // with it instead of being clipped underneath.
    await page.locator('.chat-bottom .composer').evaluate((element) => {
      (element as HTMLElement).style.minHeight = '280px';
    });
    await page.waitForTimeout(250);
    const tight = await read();
    expect(tight.paddingTop).toBeLessThan(resting.paddingTop);
    // The hero stays whole above the input, and the input stays on screen.
    expect(tight.heroBottom).toBeLessThanOrEqual(tight.dockTop + 1);
    expect(tight.dockBottom).toBeLessThanOrEqual(tight.shellBottom + 1);
  });
});

// A narrow desktop window keeps the desktop shell and collapses its panels by
// width; it does not become a phone (that is reserved for coarse pointers).
test('narrow desktop auto-collapses panels', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await openApp(page);
  await openFirstSession(page);
  await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-collapsed/);

  await page.setViewportSize({ width: 900, height: 900 });
  // The workbench goes away; the conversation sidebar stays docked.
  await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-collapsed/);
  await expect(page.locator('.app-shell > .sidebar')).toHaveCSS('position', 'static');
  await expect(page.locator('.right-shell')).toHaveCSS('width', '0px');

  // In this band a manual open goes straight to maximize: a docked column
  // would leave neither the chat nor the workbench usable.
  await page.locator('.workspace-header button[aria-label="展开辅助侧栏"]').click();
  await expect(page.locator('.app-shell')).toHaveClass(/right-maximized/);
  await expect(page.locator('.chat-pane')).toHaveCSS('display', 'none');
  await expect(page.locator('.right-sidebar > .rsb-tabbar')).toBeVisible();
  // Leaving maximize closes the panel; there is no cramped fallback state.
  await page.locator('button[aria-label="退出全屏"]').click();
  await expect(page.locator('.app-shell')).not.toHaveClass(/right-maximized/);
  await expect(page.locator('.right-shell')).toHaveCSS('width', '0px');

  await page.setViewportSize({ width: 720, height: 900 });
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-collapsed/);
  await expect(page.locator('.app-shell > .sidebar')).toHaveCSS('width', '0px');

  // Clicking expand can only pin a sheet here, so hovering that button
  // previews it. The preview is an overlay: neither the chat nor the title
  // bar's own controls move.
  const chat = await page.locator('.chat-pane').boundingBox();
  await expect(page.locator('.workspace-header button[aria-label="新会话"]')).toBeVisible();
  await expect(page.locator('.workspace-header button[aria-label="展开主侧栏"]')).toBeVisible();
  await page.locator('.workspace-header button[aria-label="展开主侧栏"]').hover();
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-floating/);
  await expect(page.locator('.app-shell > .sidebar')).toHaveCSS('position', 'absolute');
  await expect(page.locator('.workspace-header button[aria-label="新会话"]')).toBeVisible();
  await expect(page.locator('.workspace-header button[aria-label="展开主侧栏"]')).toBeVisible();
  expect((await page.locator('.chat-pane').boundingBox())?.width).toBe(chat?.width);

  // Clicking expand pins the same sheet. It is still an overlay, so the title
  // bar keeps the collapsed-sidebar controls instead of switching to the
  // docked header, and the chat keeps its width.
  await page.locator('.workspace-header button[aria-label="展开主侧栏"]').click();
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-floating/);
  await expect(page.locator('.workspace-header button[aria-label="新会话"]')).toBeVisible();
  await expect(page.locator('.workspace-header button[aria-label="展开主侧栏"]')).toBeVisible();
  const pinnedChat = await page.locator('.chat-pane').boundingBox();
  await page.locator('.sidebar-scrim').click({ position: { x: 500, y: 300 } });
  await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-floating/);
  expect((await page.locator('.chat-pane').boundingBox())?.width).toBe(pinnedChat?.width);

  // Full-page destinations keep the same sidebar column: open the floating
  // sheet to reach extensions, choosing it closes the sheet, and the new page
  // brings its own pane header with the same expand control.
  await page.locator('.workspace-header button[aria-label="展开主侧栏"]').click();
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-floating/);
  await page.locator('.sidebar [data-nav-id="extensions"]').click();
  await expect(page.locator('.extensions-view')).toBeVisible();
  await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-floating/);
  await expect(page.locator('.app-shell > .sidebar')).toHaveCount(1);
  await expect(page.locator('.app-shell > .sidebar')).toHaveCSS('width', '0px');

  const pageToggle = page.locator('.workspace-header.page-header button[aria-label="展开主侧栏"]');
  await expect(pageToggle).toBeVisible();
  await pageToggle.hover();
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-floating/);
  await expect(page.locator('.app-shell > .sidebar')).toHaveCSS('position', 'absolute');
  await pageToggle.click();
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-floating/);
  await page.locator('.sidebar-scrim').click({ position: { x: 500, y: 300 } });
  await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-floating/);
});

// The narrow-window preview is inset under the pane header and shadowed; its
// contents keep the docked column's horizontal coordinates, while docking only
// squares the edges, drops the shadow and reveals the divider.
test('the conversation preview keeps the docked column content aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await openApp(page);
  await expect(page.locator('.app-shell')).not.toHaveClass(/sidebar-collapsed/);

  const anchors = () => {
    const card = document.querySelector('.app-shell')!.getBoundingClientRect();
    const pick = (selector: string) => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return {
        left: rect.left - card.left,
        top: rect.top - card.top,
        right: rect.right - card.left,
        width: rect.width,
        height: rect.height,
      };
    };
    const scroll = pick('.sidebar-scroll');
    return {
      brand: pick('.sidebar-brand'),
      newChat: pick('.new-chat-btn'),
      firstRow: pick('.sidebar-scroll .session-row'),
      // The scrollport's bottom is the sheet's inset edge; everything else in
      // its box must align with the docked column.
      scroll: { left: scroll.left, top: scroll.top, right: scroll.right, width: scroll.width },
    };
  };

  const edge = (element: Element) => {
    const card = element.closest('.app-shell')!.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      position: style.position,
      left: rect.left - card.left,
      top: rect.top - card.top,
      radius: style.borderRadius,
      shadow: style.boxShadow,
    };
  };

  await expect(page.locator('.app-shell > .sidebar')).toHaveCSS('position', 'static');
  const docked = await page.evaluate(anchors);
  const dockedEdge = await page.locator('.app-shell > .sidebar').evaluate(edge);
  expect(dockedEdge.left).toBe(0);
  expect(dockedEdge.top).toBe(0);
  expect(dockedEdge.radius).toBe('0px');
  expect(dockedEdge.shadow).toBe('none');

  // In the narrow band the pane header's toggle can only pin a floating sheet,
  // so hovering it previews the sidebar under the header. Keeping the header
  // clear leaves the toggle visible and clickable to pin the sheet.
  await page.setViewportSize({ width: 720, height: 900 });
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-collapsed/);
  await page.locator('.workspace-header button[aria-label="展开主侧栏"]').hover();
  await expect(page.locator('.app-shell')).toHaveClass(/sidebar-floating/);
  await expect(page.locator('.app-shell > .sidebar')).toHaveCSS('position', 'absolute');
  // Let the enter animation settle before measuring.
  await page.waitForTimeout(250);
  const preview = await page.evaluate(anchors);
  const floatingEdge = await page.locator('.app-shell > .sidebar').evaluate(edge);
  expect(floatingEdge.position).toBe('absolute');
  expect(floatingEdge.left).toBe(4);
  expect(floatingEdge.top).toBe(48);
  expect(floatingEdge.radius).not.toBe('0px');
  expect(floatingEdge.shadow).not.toBe('none');

  // The floating sheet omits the docked column's top bar and starts under the
  // pane header, so compare each anchor relative to the brand row.
  const relativeToBrand = (boxes: typeof docked) =>
    Object.fromEntries(Object.entries(boxes).map(([key, box]) => [key, { ...box, top: box.top - boxes.brand.top }]));
  expect(relativeToBrand(preview)).toEqual(relativeToBrand(docked));
});

// A phone is not just a narrow window: the shell keys off `pointer: coarse`
// and gives every root destination a bottom tab with a 44px touch target.
test.describe('phone chrome', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('bottom tabs reach costs and settings without the desktop rail', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);

    const tabHeight = await page
      .locator('.mobile-tab')
      .first()
      .evaluate((element) => element.getBoundingClientRect().height);
    expect(tabHeight).toBeGreaterThanOrEqual(44);

    await page.locator('.mobile-tab', { hasText: '用量' }).click();
    await expect(page.locator('.mobile-costs-page')).toBeVisible();
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: path.join(artifacts, 'mobile-costs-light.png') });

    await page.locator('.mobile-tab', { hasText: '设置' }).click();
    await expect(page.locator('.mobile-settings-index')).toBeVisible();
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
  });
});

test('dark theme renders chat, composer and lightbox', async ({ page, request }) => {
  const errors = trackErrors(page);
  const headers = { authorization: `Bearer ${token}` };
  const before = await (await request.get('/api/preferences', { headers })).json();
  const original: AppearancePreferences = before.appearance ?? {
    themeMode: 'system',
    uiFontSize: 14,
    codeFontSize: 14,
  };
  try {
    await request.patch('/api/preferences', {
      headers,
      data: { appearance: { ...original, themeMode: 'dark' } },
    });
    await openApp(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const hasProject = await openProject(page, 'Hermit');
    test.skip(!hasProject, 'Hermit project not present in sidebar');
    await showAllSessions(page);
    const session = page.locator('.session-row', { hasText: '项目残留清理' }).first();
    test.skip((await session.count()) === 0, 'session 项目残留清理 is archived or missing');
    await expect(session).toBeVisible();
    await session.evaluate((element) => (element as HTMLElement).click());
    await expect(page.locator('.message-list')).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'chat-dark.png') });

    await page.locator('.new-chat-btn').click();
    const input = page.locator('.composer input[type="file"]');
    await input.setInputFiles([
      { name: 'dark.png', mimeType: 'image/png', buffer: PNG },
      { name: 'dark2.png', mimeType: 'image/png', buffer: PNG },
    ]);
    await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(2);
    await page.locator('.image-preview-btn').first().click();
    await expect(page.locator('.image-lightbox')).toBeVisible();
    await page.screenshot({ path: path.join(artifacts, 'lightbox-dark.png') });
    await page.keyboard.press('Escape');
    await expect(page.locator('.image-lightbox')).toHaveCount(0);
  } finally {
    await request.patch('/api/preferences', { headers, data: { appearance: original } });
  }
  expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
});

test('dragging a pinned conversation persists its manual order', async ({ page, request }) => {
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    pinnedOrder: string[];
  };
  const sessions = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
  const pinned = sessions.filter((session) => session.pinnedAt && !session.archivedAt);
  const fresh = sessions.filter((session) => !session.pinnedAt && !session.archivedAt);
  const added: string[] = [];
  // Two pinned conversations are the minimum for a reorder; pin fresh ones
  // when the user does not already have them, and undo that afterwards.
  for (const session of fresh) {
    if (pinned.length + added.length >= 2) break;
    await request.post(`/api/sessions/${session.id}/pin`, { headers, data: { pinned: true } });
    added.push(session.id);
  }
  try {
    await openApp(page);
    const pinnedSection = page.locator('.sidebar-section', {
      has: page.locator('.section-label', { hasText: '置顶' }),
    });
    const rows = pinnedSection.locator('.session-row-wrap');
    await expect(rows.first()).toBeVisible();
    await page.waitForTimeout(400);
    const list = pinnedSection.locator('.session-row');
    // Compare ids, not text: the ⌘n hints are assigned from the saved order, so
    // they keep reading the old positions until the drop commits.
    const ids = () =>
      list.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-session-id')));
    const count = await list.count();
    test.skip(count < 2, 'needs at least two pinned conversations');

    const idsBefore = await ids();
    const firstBox = (await list.nth(0).boundingBox())!;
    const lastBox = (await list.nth(count - 1).boundingBox())!;
    const x = lastBox.x + lastBox.width / 2;
    // Row hover must stay off for the whole gesture: compare the first row
    // against its resting style after the pointer lands on it.
    const firstRow = rows.first().locator('.session-row');
    const firstActions = rows.first().locator('.session-actions');
    const restingRow = await firstRow.evaluate((element) => {
      const style = getComputedStyle(element);
      return { background: style.backgroundColor, paddingRight: style.paddingRight };
    });
    const restingActions = await firstActions.evaluate((element) => getComputedStyle(element).opacity);
    // Chromium occasionally swallows the first synthetic drag, so retry until
    // the floating copy proves the gesture is live. The list itself must not
    // move during the gesture.
    const startDragging = async (): Promise<boolean> => {
      await page.mouse.move(x, lastBox.y + lastBox.height / 2);
      await page.waitForTimeout(120);
      await page.mouse.down();
      await page.mouse.move(x + 3, lastBox.y - 6, { steps: 3 });
      await page.mouse.move(x + 6, lastBox.y - 10, { steps: 3 });
      return (await page.locator('.sidebar-drag-ghost').count()) > 0;
    };
    let draggingStarted = false;
    for (let attempt = 0; attempt < 3 && !draggingStarted; attempt += 1) {
      draggingStarted = await startDragging();
      if (!draggingStarted) {
        await page.mouse.up();
        await page.waitForTimeout(400);
      }
    }
    await expect(page.locator('.sidebar-drag-ghost')).toHaveCount(1);
    // Hover the upper half of the first row: the blue insertion line appears
    // there while every row keeps its current place.
    await page.mouse.move(x, firstBox.y + 6, { steps: 15 });
    for (let i = 0; i < 4; i += 1) {
      await page.mouse.move(x, firstBox.y + 6 + (i % 2 === 0 ? 4 : 0), { steps: 2 });
      await page.waitForTimeout(200);
    }
    await expect(rows.first()).toHaveClass(/drop-before/);
    await expect
      .poll(() =>
        firstRow.evaluate((element) => {
          const style = getComputedStyle(element);
          return { background: style.backgroundColor, paddingRight: style.paddingRight };
        }),
      )
      .toEqual(restingRow);
    await expect.poll(() => firstActions.evaluate((element) => getComputedStyle(element).opacity)).toBe(restingActions);
    await expect.poll(ids).toEqual(idsBefore);
    await page.mouse.up();

    // Releasing above the first row moves the dragged row to the top.
    const expectedIds = [idsBefore[count - 1], ...idsBefore.slice(0, -1)];
    await expect.poll(ids).toEqual(expectedIds);
    await expect
      .poll(async () => {
        const saved = (await (await request.get('/api/preferences', { headers })).json()) as {
          pinnedOrder: string[];
        };
        // Ranks for pinned sessions that are not rendered (archived) keep their
        // slots; only the visible subsequence has to match.
        return saved.pinnedOrder.filter((id) => expectedIds.includes(id));
      })
      .toEqual(expectedIds);
  } finally {
    await request.post('/api/preferences/sidebar', {
      headers,
      data: { command: { type: 'reorder-pinned', order: before.pinnedOrder ?? [] } },
    });
    for (const id of added) {
      await request.post(`/api/sessions/${id}/pin`, { headers, data: { pinned: false } });
    }
  }
});
