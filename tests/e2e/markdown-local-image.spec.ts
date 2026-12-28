import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Block, Item, SessionDetail, TurnInfo } from '@hermit/protocol';
import { encodeSessionReferenceUri } from '@hermit/protocol/session-reference';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';
import { withCompact } from './display';
import { disableTailCapability } from './tail';

/**
 * Session Markdown images: the real `/api/files/read` and `/api/files/image`
 * routes serve the checked-in fixtures and temporary files; only the session
 * detail is mocked so each image shape stays deterministic.
 */

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SESSION = SESSION_IDS.short;
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const DEVICE_PREFS_KEY = 'hermit.prefs.v1';
const FIXTURE_REL = 'tests/e2e/fixtures/markdown-shot.png';
const WIDE_REL = 'tests/e2e/fixtures/markdown-wide.png';
const FIXTURE_FILE = path.join(process.cwd(), FIXTURE_REL);
const FIXTURE_PNG = fs.readFileSync(FIXTURE_FILE);
const WIDE_PNG = fs.readFileSync(path.join(process.cwd(), WIDE_REL));
const SMALL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-md-img-'));
  tempDirs.push(dir);
  return dir;
}

test.afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function itemTime(index: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
}

function assistantText(text: string, index = 1): Item {
  return {
    kind: 'assistant',
    id: `a-${index}`,
    messageId: `m-${index}`,
    turnId: `t-${index}`,
    timestamp: itemTime(index + 1),
    blocks: [{ kind: 'text', text }],
  };
}

function singleTurn(base: SessionDetail, text: string): SessionDetail {
  const items: Item[] = [
    { kind: 'user', id: 'u-1', text: '看图', timestamp: itemTime(0), turnId: 't-1' },
    assistantText(text),
  ];
  const turns: TurnInfo[] = [{ id: 't-1', startedAt: itemTime(0), endedAt: itemTime(2), source: 'span' }];
  return {
    ...base,
    summary: {
      ...base.summary,
      messageCount: items.length,
      lastTurnId: 't-1',
      running: false,
      held: false,
    },
    items,
    turns,
    hasMoreBefore: false,
    before: items[0]?.id ?? null,
  };
}

async function baseDetail(request: APIRequestContext): Promise<SessionDetail> {
  const response = await request.get(`/api/sessions/${SESSION}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.ok()).toBe(true);
  return (await response.json()) as SessionDetail;
}

async function mockDetail(page: Page, detail: SessionDetail): Promise<void> {
  await disableTailCapability(page);
  await page.route(`**/api/sessions/${SESSION}**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== `/api/sessions/${SESSION}`) {
      await route.continue();
      return;
    }
    if (url.searchParams.has('after')) {
      await route.fulfill({
        json: {
          summary: detail.summary,
          after: url.searchParams.get('after'),
          items: [],
          turns: detail.turns,
        },
      });
      return;
    }
    await route.fulfill({ json: detail });
  });
}

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

function expectNoUnexpectedErrors(errors: string[]): void {
  expect(errors.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
}

/** Every path sent to the authenticated `/api/files/read` endpoint. */
function trackFileReads(page: Page): string[] {
  const paths: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname !== '/api/files/read') return;
    paths.push(url.searchParams.get('path') ?? '');
  });
  return paths;
}

function countRead(paths: string[], wanted: string): number {
  return paths.filter((value) => value === wanted).length;
}

async function waitImageLoaded(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await expect
    .poll(() => locator.evaluate((node) => (node as HTMLImageElement).naturalWidth), { timeout: 10_000 })
    .toBeGreaterThan(0);
}

function cssString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function stateByPath(page: Page, imagePath: string): Locator {
  return page.locator(`.md-image-state[data-path="${cssString(imagePath)}"]`);
}

async function expectSquareThumb(locator: Locator): Promise<void> {
  await expect(locator).toHaveClass(/\bmd-image-thumb\b/);
  await expect(locator).toHaveCSS('object-fit', 'cover');
  const box = await locator.boundingBox();
  if (!box) throw new Error('missing thumbnail box');
  expect(Math.round(box.width)).toBe(96);
  expect(Math.round(box.height)).toBe(96);
}

async function expectTile(locator: Locator): Promise<void> {
  await expect(locator).toHaveClass(/\bmd-image-state-tile\b/);
  const box = await locator.boundingBox();
  if (!box) throw new Error('missing placeholder box');
  expect(Math.round(box.width)).toBe(96);
  expect(box.height).toBeGreaterThanOrEqual(95.5);
}

async function dispatchVisible(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function mockReads(
  page: Page,
  handler: (path: string, route: import('@playwright/test').Route) => Promise<boolean>,
): Promise<void> {
  await page.route(
    (url) => url.pathname === '/api/files/read',
    async (route) => {
      const url = new URL(route.request().url());
      const handled = await handler(url.searchParams.get('path') ?? '', route);
      if (!handled) await route.continue();
    },
  );
}

function fileNamePattern(fileName: string): RegExp {
  return new RegExp(`^${fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
}

async function openFilesFixturePreview(page: Page, fileName = 'markdown-local-image.md'): Promise<Locator> {
  const expand = page.locator('.workspace-header button:has(.lucide-panel-right)');
  if (await expand.isVisible().catch(() => false)) await expand.click();
  const filesCard = page.locator('.rsb-tool-card[data-tool="files"]');
  if (await filesCard.isVisible().catch(() => false)) await filesCard.click();

  // Leave an open file preview and walk back to the project root if needed.
  const back = page.locator('.files-pane .file-preview-head button').first();
  if (await back.isVisible().catch(() => false)) await back.click();
  await expect(page.locator('.files-pane')).toBeVisible();
  await expect(page.locator('.files-pane .file-list .file-row').first()).toBeVisible();
  const rootRow = page.locator('.file-row').filter({ has: page.locator('.file-name', { hasText: /^tests$/ }) });
  for (let step = 0; step < 6; step += 1) {
    if (await rootRow.isVisible().catch(() => false)) break;
    const up = page.locator('.files-toolbar button').first();
    if (!(await up.isEnabled().catch(() => false))) break;
    const before = await page.locator('.files-path').textContent();
    await up.click();
    await expect.poll(() => page.locator('.files-path').textContent()).not.toBe(before);
    await expect(page.locator('.files-pane .file-list .file-row').first()).toBeVisible();
  }
  for (const name of ['tests', 'e2e', 'fixtures']) {
    const row = page.locator('.file-row').filter({
      has: page.locator('.file-name', { hasText: fileNamePattern(name) }),
    });
    await expect(row).toBeVisible();
    await row.click();
    await expect(page.locator('.files-pane .file-preview-head')).toHaveCount(0);
  }
  const file = page.locator('.file-row').filter({
    has: page.locator('.file-name', { hasText: fileNamePattern(fileName) }),
  });
  await expect(file).toBeVisible();
  await file.click();
  const markdown = page.locator('.file-markdown');
  await expect(markdown).toBeVisible();
  await expect(page.locator('.file-preview-name')).toHaveText(fileName);
  return markdown;
}

async function setDevicePrefs(page: Page, values: unknown): Promise<void> {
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

async function touchSwipe(page: Page, dx: number, dy = 0): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const box = await page.locator('.lightbox-stage').boundingBox();
    if (!box) throw new Error('missing lightbox stage box');
    const startX = box.x + box.width / 2;
    const startY = box.y + box.height / 2;
    const steps = 8;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: startX, y: startY }],
    });
    for (let step = 1; step <= steps; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: startX + (dx * step) / steps, y: startY + (dy * step) / steps }],
      });
      await page.waitForTimeout(15);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(80);
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

test('renders local and external images as grouped 96px thumbnails, opens a gallery from the clicked image and drops ignored destinations', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const text = [
    `![夹具图](${FIXTURE_REL})`,
    '![外链](https://example.com/remote.png)',
    '![锚点](#anchor)',
    '![邮件](mailto:someone@example.com)',
    '![数据](data:image/png;base64,AAAA)',
    '![裸词](hero)',
  ].join('\n\n');
  await mockDetail(page, singleTurn(base, text));
  let externalRequests = 0;
  await page.route('https://example.com/**', async (route) => {
    externalRequests += 1;
    await route.fulfill({ status: 200, contentType: 'image/png', body: FIXTURE_PNG });
  });
  const reads = trackFileReads(page);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const local = page.locator('.message-list .turn-text img[alt="夹具图"]');
  await waitImageLoaded(local);
  const localSrc = await local.getAttribute('src');
  expect(localSrc).toMatch(/^\/api\/files\/image\?/);
  await expect(local).toHaveAttribute('loading', 'lazy');

  const external = page.locator('.message-list .turn-text img[alt="外链"]');
  await external.scrollIntoViewIfNeeded();
  await waitImageLoaded(external);
  await expect(external).toHaveAttribute('src', 'https://example.com/remote.png');
  await expect(external).toHaveAttribute('loading', 'lazy');
  await expect(external).toHaveAttribute('draggable', 'false');
  expect(externalRequests).toBe(1);
  expect(countRead(reads, FIXTURE_REL)).toBe(1);
  expect(reads.some((value) => value.includes('remote'))).toBe(false);

  // #anchor / mailto / data / bare word render nothing; only the two images remain.
  await expect(page.locator('.message-list .turn-text img')).toHaveCount(2);
  await expect(page.locator('.message-list .turn-text .md-image-state')).toHaveCount(0);

  // The two image-only paragraphs are grouped into one gallery of fixed thumbnails.
  const gallery = page.locator('.message-list .turn-text .md-image-gallery');
  await expect(gallery).toHaveCount(1);
  await expect(gallery.locator('.md-image-thumb')).toHaveCount(2);
  await expectSquareThumb(local);
  await expectSquareThumb(external);

  const openers = page.locator('.message-list .md-image-open');
  await expect(openers).toHaveCount(2);
  await expect(openers.nth(0)).toHaveAttribute('aria-label', '夹具图：放大图片');
  await expect(openers.nth(1)).toHaveAttribute('aria-label', '外链：放大图片');

  await openers.nth(0).click();
  const lightbox = page.locator('.image-lightbox[role="dialog"]');
  await expect(lightbox).toBeVisible();
  await expect(lightbox.locator('.lightbox-count')).toHaveText('1/2');
  await expect(lightbox.locator('.lightbox-title')).toContainText('markdown-shot.png');
  await expect(lightbox.locator('.lightbox-stage img')).toHaveAttribute('src', /^\/api\/files\/image\?/);

  await page.keyboard.press('ArrowRight');
  await expect(lightbox.locator('.lightbox-count')).toHaveText('2/2');
  await expect(lightbox.locator('.lightbox-title')).toContainText('外链');
  await expect(lightbox.locator('.lightbox-stage img')).toHaveAttribute('src', 'https://example.com/remote.png');

  await page.keyboard.press('ArrowLeft');
  await expect(lightbox.locator('.lightbox-count')).toHaveText('1/2');
  await expect(lightbox.locator('.lightbox-title')).toContainText('markdown-shot.png');
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);

  // The lightbox only reads local images through the existing signed route.
  expect(reads.some((value) => value.includes('remote'))).toBe(false);
  expectNoUnexpectedErrors(errors);
});

test('wide and square images share a fixed 96px cover thumbnail while placeholders use a 96px tile', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const missing = 'tests/e2e/fixtures/no-such-wide.png';
  const text = [`![宽图](${WIDE_REL})`, `![方图](${FIXTURE_REL})`, `![宽图缺失](${missing})`].join('\n\n');
  await mockDetail(page, singleTurn(base, text));
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const wide = page.locator('.message-list .turn-text img[alt="宽图"]');
  const square = page.locator('.message-list .turn-text img[alt="方图"]');
  await waitImageLoaded(wide);
  await waitImageLoaded(square);
  expect(await wide.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(64);
  expect(await wide.evaluate((node) => (node as HTMLImageElement).naturalHeight)).toBe(16);
  expect(await square.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(16);

  await expectSquareThumb(wide);
  await expectSquareThumb(square);
  await expect(wide).toHaveCSS('width', '96px');
  await expect(wide).toHaveCSS('height', '96px');

  const placeholder = stateByPath(page, missing);
  await expect(placeholder).toContainText('文件不存在');
  await expectTile(placeholder);
  await expect(placeholder.locator('.md-image-state-label')).toHaveCount(0);
  await expect(placeholder.locator('.md-image-state-body')).toHaveAttribute('aria-label', '宽图缺失：文件不存在');
  await expect(page.locator('.message-list .turn-text img')).toHaveCount(2);
  await expect(page.locator('.message-list .turn-text .md-image-state-label')).toHaveCount(0);

  const gallery = page.locator('.message-list .turn-text .md-image-gallery');
  await expect(gallery).toHaveCount(1);
  await expect(gallery.locator('.md-image-open')).toHaveCount(2);
  await expect(gallery.locator('.md-image-state-tile')).toHaveCount(1);
  expectNoUnexpectedErrors(errors);
});

test('a gallery covers the whole Markdown block, keeps order and titles, wraps around, restores focus and resets zoom', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const text = [
    `![本地甲](${FIXTURE_REL})`,
    '中间文字',
    '![外链乙](https://example.com/remote.png)',
    `![宽图丙](${WIDE_REL})`,
    '![缺失丁](tests/e2e/fixtures/missing-album.png)',
    `[![链接戊](${FIXTURE_REL})](tests/e2e/fixtures/markdown-local-image.md)`,
  ].join('\n\n');
  await mockDetail(page, singleTurn(base, text));
  await page.route('https://example.com/remote.png', async (route) => {
    await route.fulfill({ status: 200, contentType: 'image/png', body: FIXTURE_PNG });
  });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const localA = page.locator('.message-list .turn-text img[alt="本地甲"]');
  const externalB = page.locator('.message-list .turn-text img[alt="外链乙"]');
  const wideC = page.locator('.message-list .turn-text img[alt="宽图丙"]');
  const linked = page.locator('.message-list .turn-text a img[alt="链接戊"]');
  await waitImageLoaded(localA);
  await waitImageLoaded(externalB);
  await waitImageLoaded(wideC);
  await waitImageLoaded(linked);

  const openers = page.locator('.message-list .turn-text .md-image-open');
  await expect(openers).toHaveCount(3);
  const missing = stateByPath(page, 'tests/e2e/fixtures/missing-album.png');
  await expect(missing).toContainText('文件不存在');
  await expectTile(missing);
  await expect(linked).toHaveClass(/\bmd-image-thumb\b/);
  await expectSquareThumb(linked);
  await expect(page.locator('.message-list .turn-text a button')).toHaveCount(0);

  const lightbox = page.locator('.image-lightbox[role="dialog"]');
  const count = lightbox.locator('.lightbox-count');
  const title = lightbox.locator('.lightbox-title');
  const stageImage = lightbox.locator('.lightbox-stage img');
  const saveLink = lightbox.locator('.lightbox-toolbar a[aria-label="另存为"]');

  // Open the second image with a non-focusing click: activeElement stays on
  // body, so focus restoration can only come from the explicit opener.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await openers.nth(1).evaluate((node) => (node as HTMLElement).click());
  await expect(lightbox).toBeVisible();
  await expect(title).toHaveAttribute('aria-live', 'polite');
  await expect(title).toHaveText(/^外链乙/);
  await expect(count).toHaveText('2/3');
  await expect(stageImage).toHaveAttribute('src', 'https://example.com/remote.png');
  await expect(saveLink).toHaveAttribute('target', '_blank');
  await expect(saveLink).not.toHaveAttribute('download');

  // Next walks forward; the last image wraps to the first.
  await lightbox.locator('.lightbox-nav.next').click();
  await expect(count).toHaveText('3/3');
  await expect(title).toHaveText(/^markdown-wide\.png/);
  await expect(stageImage).toHaveAttribute('src', /^\/api\/files\/image\?/);
  await expect(saveLink).toHaveAttribute('download', 'markdown-wide.png');
  await expect(saveLink).not.toHaveAttribute('target');

  await lightbox.locator('.lightbox-nav.next').click();
  await expect(count).toHaveText('1/3');
  await expect(title).toHaveText(/^markdown-shot\.png/);
  await expect(saveLink).toHaveAttribute('download', 'markdown-shot.png');

  // Previous walks backward from the first image to the last.
  await lightbox.locator('.lightbox-nav.prev').click();
  await expect(count).toHaveText('3/3');
  await expect(title).toHaveText(/^markdown-wide\.png/);

  await page.keyboard.press('ArrowLeft');
  await expect(count).toHaveText('2/3');
  await expect(title).toHaveText(/^外链乙/);
  await page.keyboard.press('ArrowLeft');
  await expect(count).toHaveText('1/3');
  await page.keyboard.press('ArrowRight');
  await expect(count).toHaveText('2/3');

  // A zoomed image returns to 100% when the gallery moves to another image.
  await lightbox.getByRole('button', { name: '放大' }).click();
  await expect(lightbox.locator('.lightbox-zoom')).toHaveText('150%');
  await lightbox.locator('.lightbox-nav.next').click();
  await expect(lightbox.locator('.lightbox-zoom')).toHaveText('100%');
  await expect(count).toHaveText('3/3');

  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);
  await expect(openers.nth(1)).toBeFocused();

  // Opening from another thumbnail restores focus to that thumbnail.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await openers.nth(2).evaluate((node) => (node as HTMLElement).click());
  await expect(lightbox).toBeVisible();
  await expect(count).toHaveText('3/3');
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);
  await expect(openers.nth(2)).toBeFocused();
  expectNoUnexpectedErrors(errors);
});

test('missing, non-image, empty, oversize and no-provider images render placeholders without broken images', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const dir = tempDir();
  const missing = path.join(dir, 'missing-placeholder.png');
  const textFile = path.join(dir, 'notes-placeholder.txt');
  const svgFile = path.join(dir, 'picture-placeholder.svg');
  const hugeFile = path.join(dir, 'huge-placeholder.png');
  const emptyFile = path.join(dir, 'empty-placeholder.png');
  fs.writeFileSync(textFile, 'hello');
  fs.writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  fs.writeFileSync(emptyFile, '');
  fs.writeFileSync(hugeFile, FIXTURE_PNG);
  fs.truncateSync(hugeFile, 33 * 1024 * 1024);
  const text = [
    `![缺失](${missing})`,
    `![文本](${textFile})`,
    `![图形](${svgFile})`,
    `![超大](${hugeFile})`,
    `![空图](${emptyFile})`,
  ].join('\n\n');
  await mockDetail(page, singleTurn(base, text));
  const reads = trackFileReads(page);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const placeholders = page.locator('.message-list .turn-text .md-image-state');
  await expect(placeholders).toHaveCount(5);
  await expect(page.locator('.message-list .turn-text img')).toHaveCount(0);
  await expect(page.locator('.message-list .turn-text .md-image-state-label')).toHaveCount(0);

  const missingState = stateByPath(page, missing);
  const textState = stateByPath(page, textFile);
  const svgState = stateByPath(page, svgFile);
  const hugeState = stateByPath(page, hugeFile);
  const emptyState = stateByPath(page, emptyFile);
  await expect(missingState).toContainText('文件不存在');
  await expect(textState).toContainText('图片无法显示');
  await expect(svgState).toContainText('图片无法显示');
  await expect(hugeState).toContainText('文件过大，无法预览');
  await expect(emptyState).toContainText('图片无法显示');
  await expect(missingState.locator('.md-image-state-body')).toHaveAttribute('aria-label', '缺失：文件不存在');
  for (const state of [missingState, textState, svgState, hugeState, emptyState]) {
    await expectTile(state);
    await expect(state.locator('.md-image-state-label')).toHaveCount(0);
  }

  // A Markdown preview in the Files tab has no image provider: it keeps the
  // old inline pill with its visible label and makes no read for the image.
  const markdown = await openFilesFixturePreview(page);
  const legacy = markdown.locator('.md-image-state');
  await expect(legacy).toHaveCount(1);
  await expect(legacy).toContainText('此处不显示本地图片');
  await expect(legacy.locator('.md-image-state-label')).toBeVisible();
  await expect(legacy.locator('.md-image-state-label')).toHaveText('shot');
  await expect(markdown.locator('.md-image-state-tile')).toHaveCount(0);
  await expect(markdown.locator('.md-image-open')).toHaveCount(0);
  await expect(legacy.locator('img, button')).toHaveCount(0);
  const legacyBox = await legacy.boundingBox();
  if (!legacyBox) throw new Error('missing legacy placeholder box');
  expect(legacyBox.height).toBeLessThan(60);
  expect(reads.some((value) => value === 'markdown-shot.png' || value === FIXTURE_REL)).toBe(false);
  expectNoUnexpectedErrors(errors);
});

test('overwriting or deleting the file updates the mounted image after the page becomes visible', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const dir = tempDir();
  const file = path.join(dir, 'changing.png');
  fs.writeFileSync(file, FIXTURE_PNG);
  await mockDetail(page, singleTurn(base, `![状态图](${file})`));
  const reads = trackFileReads(page);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const image = page.locator('.message-list .turn-text img[alt="状态图"]');
  await waitImageLoaded(image);
  await expectSquareThumb(image);
  expect(await image.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(16);
  const firstSrc = await image.getAttribute('src');
  expect(firstSrc).toMatch(/^\/api\/files\/image\?/);
  const readsBefore = countRead(reads, file);

  // Overwrite within the 60s soft TTL; visibility must force a revalidation.
  fs.writeFileSync(file, SMALL_PNG);
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(file, future, future);
  await dispatchVisible(page);
  await expect.poll(() => image.getAttribute('src')).not.toBe(firstSrc);
  await expect.poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBe(1);
  expect(countRead(reads, file)).toBeGreaterThan(readsBefore);
  expect(await page.evaluate(async (url) => (await fetch(String(url))).status, firstSrc)).toBe(401);

  const secondSrc = await image.getAttribute('src');
  fs.rmSync(file);
  await dispatchVisible(page);
  const placeholder = stateByPath(page, file);
  await expect(placeholder).toContainText('文件不存在');
  await expectTile(placeholder);
  await expect(page.locator('.message-list .turn-text img[alt="状态图"]')).toHaveCount(0);
  expect(await page.evaluate(async (url) => (await fetch(String(url))).status, secondSrc)).toBe(401);
  expectNoUnexpectedErrors(errors);
});

test('a missing image created after mount appears on the automatic retry', async ({ page, request }) => {
  const errors = watchErrors(page);
  await page.clock.install();
  const base = await baseDetail(request);
  const dir = tempDir();
  const file = path.join(dir, 'created-later.png');
  await mockDetail(page, singleTurn(base, `![稍后出现](${file})`));
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const placeholder = stateByPath(page, file);
  await expect(placeholder).toContainText('文件不存在');
  await expectTile(placeholder);
  fs.writeFileSync(file, FIXTURE_PNG);
  await page.clock.fastForward(3_500);
  const image = page.locator('.message-list .turn-text img[alt="稍后出现"]');
  await waitImageLoaded(image);
  await expectSquareThumb(image);
  await expect(page.locator('.message-list .turn-text .md-image-state')).toHaveCount(0);
  expectNoUnexpectedErrors(errors);
});

test('automatic retries after a 404 are bounded and visibility retries only once', async ({ page, request }) => {
  const errors = watchErrors(page);
  await page.clock.install();
  const base = await baseDetail(request);
  const missingPath = 'tests/e2e/fixtures/never-created.png';
  await mockDetail(page, singleTurn(base, `![一直缺失](${missingPath})`));
  let reads = 0;
  await mockReads(page, async (readPath, route) => {
    if (readPath !== missingPath) return false;
    reads += 1;
    await route.fulfill({ status: 404, json: { code: 'file_missing', error: '文件不存在' } });
    return true;
  });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(stateByPath(page, missingPath)).toContainText('文件不存在');
  await expect.poll(() => reads).toBe(1);

  await page.clock.fastForward(3_500);
  await expect.poll(() => reads).toBe(2);
  await page.clock.fastForward(10_500);
  await expect.poll(() => reads).toBe(3);
  await page.clock.fastForward(30_500);
  await expect.poll(() => reads).toBe(4);
  await page.clock.fastForward(60_000);
  await expect.poll(() => reads).toBe(4);

  // Becoming visible again asks once; it does not restart the backoff.
  await dispatchVisible(page);
  await expect.poll(() => reads).toBe(5);
  await page.clock.fastForward(60_000);
  await expect.poll(() => reads).toBe(5);
  expectNoUnexpectedErrors(errors);
});

test('401 is terminal and restricted or ambiguous failures keep a manual retry without auto retry', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  await page.clock.install();
  const base = await baseDetail(request);
  const text = [
    '![未授权图](unauthorized-case.png)',
    '![受保护图](forbidden-case.png)',
    '![歧义图](ambiguous-case.png)',
  ].join('\n\n');
  await mockDetail(page, singleTurn(base, text));
  const counts: Record<string, number> = {};
  const responses: Record<string, { status: number; body: Record<string, unknown> }> = {
    'unauthorized-case.png': { status: 401, body: { error: 'unauthorized' } },
    'forbidden-case.png': {
      status: 403,
      body: { code: 'path_forbidden', error: '该路径受保护，不能打开或预览' },
    },
    'ambiguous-case.png': {
      status: 409,
      body: { code: 'file_ambiguous', error: '有多个同名文件，请用完整路径' },
    },
  };
  await mockReads(page, async (readPath, route) => {
    const response = responses[readPath];
    if (!response) return false;
    counts[readPath] = (counts[readPath] ?? 0) + 1;
    await route.fulfill({ status: response.status, json: response.body });
    return true;
  });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const unauthorized = stateByPath(page, 'unauthorized-case.png');
  const forbidden = stateByPath(page, 'forbidden-case.png');
  const ambiguous = stateByPath(page, 'ambiguous-case.png');
  await expect(unauthorized).toContainText('未授权，请重新配对');
  await expect(forbidden).toContainText('该路径受保护，不能打开或预览');
  await expect(ambiguous).toContainText('有多个同名文件，请用完整路径');
  for (const state of [unauthorized, forbidden, ambiguous]) {
    await expectTile(state);
    await expect(state.locator('.md-image-state-label')).toHaveCount(0);
  }
  await expect(unauthorized.locator('button')).toHaveCount(0);
  await expect(forbidden.getByRole('button', { name: '重试' })).toBeVisible();
  await expect(ambiguous.getByRole('button', { name: '重试' })).toBeVisible();

  await expect
    .poll(() => counts)
    .toEqual({
      'unauthorized-case.png': 1,
      'forbidden-case.png': 1,
      'ambiguous-case.png': 1,
    });
  await page.clock.fastForward(4_000);
  await expect
    .poll(() => counts)
    .toEqual({
      'unauthorized-case.png': 1,
      'forbidden-case.png': 1,
      'ambiguous-case.png': 1,
    });

  await forbidden.getByRole('button', { name: '重试' }).click();
  await expect.poll(() => counts['forbidden-case.png']).toBe(2);
  await expect.poll(() => counts['unauthorized-case.png']).toBe(1);
  await expect.poll(() => counts['ambiguous-case.png']).toBe(1);
  await page.clock.fastForward(12_000);
  await expect.poll(() => counts['forbidden-case.png']).toBe(2);
  expectNoUnexpectedErrors(errors);
});

test('images inside links do not nest buttons or open the lightbox and the link stays the only action', async ({
  page,
  context,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const missing = 'tests/e2e/fixtures/no-such-linked.png';
  const text = [
    `[![外链图](${FIXTURE_REL})](https://example.com/external-page)`,
    `[![本地图](${FIXTURE_REL})](tests/e2e/fixtures/markdown-local-image.md)`,
    `[![缺失图](${missing})](tests/e2e/fixtures/markdown-local-image.md)`,
  ].join('\n\n');
  await mockDetail(page, singleTurn(base, text));
  let externalPageRequests = 0;
  await context.route('https://example.com/external-page', async (route) => {
    externalPageRequests += 1;
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<title>ok</title>ok' });
  });
  const reads = trackFileReads(page);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const linkedImages = page.locator('.message-list .turn-text a img');
  await expect(linkedImages).toHaveCount(2);
  await waitImageLoaded(linkedImages.nth(0));
  await waitImageLoaded(linkedImages.nth(1));
  await expectSquareThumb(linkedImages.nth(0));
  await expectSquareThumb(linkedImages.nth(1));

  const missingState = stateByPath(page, missing);
  await expect(missingState).toContainText('文件不存在');
  await expectTile(missingState);
  await expect(page.locator('.message-list .md-image-open')).toHaveCount(0);
  await expect(page.locator('.message-list .turn-text a button')).toHaveCount(0);
  await expect(page.locator('.message-list .turn-text .md-image-state button')).toHaveCount(0);
  expect(
    await page
      .locator('.message-list .turn-text a:has(img)')
      .evaluateAll((anchors) =>
        anchors.flatMap((anchor) =>
          [...anchor.querySelectorAll('button, a, input, [tabindex]')].map((element) => element.tagName),
        ),
      ),
  ).toEqual([]);

  const popups: Page[] = [];
  context.on('page', (popup) => popups.push(popup));
  await page.locator('.message-list .turn-text a:has(img[alt="外链图"]) img').click();
  await expect.poll(() => externalPageRequests).toBe(1);
  await expect(page.locator('.image-lightbox')).toHaveCount(0);
  for (const popup of popups) await popup.close().catch(() => undefined);

  await page.locator('.message-list .turn-text a:has(img[alt="本地图"]) img').click();
  const preview = page.locator('.file-preview-backdrop');
  await expect(preview).toBeVisible();
  await expect(preview.locator('.file-preview-path')).toContainText('markdown-local-image.md');
  await expect(page.locator('.image-lightbox')).toHaveCount(0);
  expect(countRead(reads, 'tests/e2e/fixtures/markdown-local-image.md')).toBe(1);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  expectNoUnexpectedErrors(errors);
});

test('copying a table keeps session references and text but excludes image placeholders and thumbnails', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const missing = 'tests/e2e/fixtures/missing-in-table.png';
  const slow = 'tests/e2e/fixtures/slow-in-table.png';
  const mention = `@[会话标题](${encodeSessionReferenceUri(SESSION_IDS.short)})`;
  const text = [
    '| 类型 | 内容 |',
    '| --- | --- |',
    `| 引用 | ${mention} 左  右 |`,
    `| 缺失 | ![缺图](${missing}) |`,
    `| 加载 | ![慢图](${slow}) |`,
    `| 图片 | ![表图](${FIXTURE_REL}) |`,
  ].join('\n');
  await mockDetail(page, singleTurn(base, text));
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let slowRequests = 0;
  await mockReads(page, async (readPath, route) => {
    if (readPath !== slow) return false;
    slowRequests += 1;
    await slowGate;
    await route.fulfill({ status: 404, json: { code: 'file_missing', error: '文件不存在' } });
    return true;
  });
  try {
    await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
    const table = page.locator('.md-table-block');
    await expect(table).toBeVisible();
    const missingState = table.locator('.md-image-state').filter({ hasText: '文件不存在' });
    await expect(missingState).toBeVisible();
    await expectTile(missingState);
    await expect(missingState.getByRole('button', { name: '重试' })).toBeVisible();
    const loadingState = table.locator('.md-image-state').filter({ hasText: '加载中' });
    await expect(loadingState).toBeVisible();
    await expectTile(loadingState);
    const tableImage = table.locator('img[alt="表图"]');
    await waitImageLoaded(tableImage);
    await expectSquareThumb(tableImage);
    await expect.poll(() => slowRequests).toBe(1);

    await table.hover();
    await table.locator('.md-block-copy').click();
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
    await expect.poll(clipboard, { timeout: 5_000 }).toContain('会话标题');
    const tsv = await clipboard();
    expect(tsv).toContain('引用\t会话标题');
    expect(tsv).toContain('左 右');
    for (const banned of [
      '文件不存在',
      '图片无法显示',
      '加载中',
      '此处不显示本地图片',
      '重试',
      '缺图',
      '慢图',
      '表图',
    ]) {
      expect(tsv, banned).not.toContain(banned);
    }
  } finally {
    releaseSlow();
  }
  expectNoUnexpectedErrors(errors);
});

test('English and Traditional Chinese placeholders, aria labels and lightbox controls follow the locale', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const before = (await (
    await request.get('/api/preferences', {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json()) as { appearance?: Record<string, unknown> };
  const appearance = before.appearance ?? { themeMode: 'system', uiFontSize: 14, codeFontSize: 14 };

  const busy = 'busy-locale.png';
  const textOnly = 'notes-locale.txt';
  const slow = 'slow-locale.png';
  const text = [
    `![照片](${FIXTURE_REL})`,
    `![](${FIXTURE_REL})`,
    `![照片](${busy})`,
    `![照片](${textOnly})`,
    `![照片](${slow})`,
  ].join('\n\n');
  await mockDetail(page, singleTurn(base, text));
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let slowRequests = 0;
  await mockReads(page, async (readPath, route) => {
    if (readPath === busy) {
      await route.fulfill({
        status: 503,
        json: { code: 'file_search_busy', error: '文件搜索繁忙，请稍后重试' },
      });
      return true;
    }
    if (readPath === textOnly) {
      await route.fulfill({
        status: 200,
        json: {
          path: textOnly,
          name: textOnly,
          kind: 'text',
          content: 'hello',
          truncated: false,
          size: 5,
        },
      });
      return true;
    }
    if (readPath === slow) {
      slowRequests += 1;
      await slowGate;
      await route.fulfill({ status: 404, json: { code: 'file_missing', error: '文件不存在' } });
      return true;
    }
    return false;
  });

  try {
    await page.addInitScript(
      ({ key, prefs }) => {
        if (localStorage.getItem(key) !== null) return;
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
      { key: DEVICE_PREFS_KEY, prefs: { appearance, locale: 'en' } },
    );
    await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

    const busyState = stateByPath(page, busy);
    const textState = stateByPath(page, textOnly);
    const slowState = stateByPath(page, slow);
    await expect(busyState).toContainText('File search is busy, please retry later');
    await expect(textState).toContainText('Image cannot be displayed');
    await expect(slowState).toContainText('Loading…');
    await expect(busyState.locator('.md-image-state-body')).toHaveAttribute(
      'aria-label',
      '照片: File search is busy, please retry later',
    );
    await expect(textState.locator('.md-image-state-body')).toHaveAttribute(
      'aria-label',
      '照片: Image cannot be displayed',
    );
    await expect(slowState.locator('.md-image-state-body')).toHaveAttribute('aria-label', '照片: Loading…');
    expect(await busyState.locator('.md-image-state-body').getAttribute('aria-label')).not.toContain('：');
    for (const state of [busyState, textState, slowState]) await expectTile(state);
    await expect(page.locator('.message-list .turn-text .md-image-state-label')).toHaveCount(0);
    await expect.poll(() => slowRequests).toBe(1);
    releaseSlow();

    const labelled = page.locator('.message-list .md-image-open[aria-label="照片: Enlarge image"]');
    const unlabelled = page.locator('.message-list .md-image-open[aria-label="Enlarge image"]');
    await expect(labelled).toBeVisible();
    await expect(unlabelled).toBeVisible();
    await unlabelled.click();
    const lightbox = page.locator('.image-lightbox[role="dialog"]');
    await expect(lightbox).toBeVisible();
    await expect(page.locator('.lightbox-close')).toHaveAttribute('aria-label', 'Close preview');
    await page.keyboard.press('Escape');
    await expect(lightbox).toHaveCount(0);

    const englishMarkdown = await openFilesFixturePreview(page);
    await expect(englishMarkdown.locator('.md-image-state')).toContainText('Local images are not shown here');
    await expect(englishMarkdown.locator('.md-image-state-label')).toHaveText('shot');
    await expect(englishMarkdown.locator('.md-image-state-tile')).toHaveCount(0);

    await setDevicePrefs(page, { appearance, locale: 'zh-TW' });
    await page.reload();
    const twBusy = stateByPath(page, busy);
    const twText = stateByPath(page, textOnly);
    await expect(twBusy).toContainText('檔案搜尋繁忙，請稍後重試');
    await expect(twText).toContainText('圖片無法顯示');
    await expect(twBusy.locator('.md-image-state-body')).toHaveAttribute(
      'aria-label',
      '照片：檔案搜尋繁忙，請稍後重試',
    );
    await expect(twText.locator('.md-image-state-body')).toHaveAttribute('aria-label', '照片：圖片無法顯示');
    await expect(page.locator('.message-list .md-image-open[aria-label="照片：放大圖片"]')).toBeVisible();
    await expect(page.locator('.message-list .md-image-open[aria-label="放大圖片"]')).toBeVisible();
    const twMarkdown = await openFilesFixturePreview(page);
    await expect(twMarkdown.locator('.md-image-state')).toContainText('此處不顯示本地圖片');
    await expect(twMarkdown.locator('.md-image-state-label')).toHaveText('shot');
    await expect(twMarkdown.locator('.md-image-state-tile')).toHaveCount(0);
  } finally {
    releaseSlow();
  }
  expectNoUnexpectedErrors(errors);
});

test('virtualized remounts and fold toggles reuse the cached image read', async ({ page, request }) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  await withCompact(page, false);
  const turns = 120;
  const items: Item[] = [];
  const turnIds: string[] = [];
  for (let index = 0; index < turns; index += 1) {
    const turnId = `t-${index}`;
    turnIds.push(turnId);
    items.push({
      kind: 'user',
      id: `u-${index}`,
      text: index === 60 ? 'VIRTUALIMGNEEDLE 滚动目标' : `第 ${index} 轮`,
      timestamp: itemTime(index * 2),
      turnId,
    });
    const blocks: Block[] = [
      {
        kind: 'text',
        text: index === 60 ? `中间图片\n\n![虚拟图](${FIXTURE_REL})` : `第 ${index} 条回答`,
      },
    ];
    items.push({
      kind: 'assistant',
      id: `a-${index}`,
      messageId: `m-${index}`,
      turnId,
      timestamp: itemTime(index * 2 + 1),
      blocks,
    });
  }
  const detail = singleTurn(base, '');
  const virtual: SessionDetail = {
    ...detail,
    summary: { ...detail.summary, messageCount: items.length, lastTurnId: `t-${turns - 1}` },
    items,
    turns: turnIds.map((id, index) => ({
      id,
      startedAt: itemTime(index * 2),
      endedAt: itemTime(index * 2 + 1),
      source: 'span' as const,
    })),
    hasMoreBefore: false,
    before: items[0]?.id ?? null,
  };
  await mockDetail(page, virtual);
  const reads = trackFileReads(page);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible({ timeout: 30_000 });

  const find = async () => {
    await page.keyboard.press(`${MOD}+KeyF`);
    const bar = page.locator('.find-bar');
    await expect(bar).toBeVisible();
    await bar.locator('.find-bar-input').fill('VIRTUALIMGNEEDLE');
    await expect(bar.locator('.find-bar-count')).toHaveText('1/1', { timeout: 10_000 });
    await page.keyboard.press('Enter');
  };
  await find();
  const image = page.locator('.message-list img[alt="虚拟图"]');
  await waitImageLoaded(image);
  await expectSquareThumb(image);
  await expect.poll(() => countRead(reads, FIXTURE_REL)).toBe(1);
  const rowKey = await image.evaluate(
    (node) => node.closest('[data-transcript-row]')?.getAttribute('data-transcript-row') ?? '',
  );
  expect(rowKey).not.toBe('');
  await page.keyboard.press('Escape');

  await page.locator('.messages').evaluate((node) => {
    const scroller = node as HTMLElement;
    scroller.scrollTop = scroller.scrollHeight;
  });
  await expect
    .poll(() =>
      page
        .locator('.message-list')
        .evaluate(
          (list, key) =>
            [...list.querySelectorAll<HTMLElement>('[data-transcript-row]')].some(
              (row) => row.dataset.transcriptRow === key,
            ),
          rowKey,
        ),
    )
    .toBe(false);
  await expect(page.locator('.message-list img[alt="虚拟图"]')).toHaveCount(0);

  await find();
  await waitImageLoaded(page.locator('.message-list img[alt="虚拟图"]'));
  expect(countRead(reads, FIXTURE_REL)).toBe(1);
  expectNoUnexpectedErrors(errors);
});

test('folding and unfolding thinking remounts the image without another read', async ({ page, request }) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  await withCompact(page, true);
  const detail = singleTurn(base, '');
  detail.items = [
    { kind: 'user', id: 'u-1', text: '思考图片', timestamp: itemTime(0), turnId: 't-1' },
    {
      kind: 'assistant',
      id: 'a-1',
      messageId: 'm-1',
      turnId: 't-1',
      timestamp: itemTime(2),
      blocks: [
        { kind: 'thinking', text: `![思考图](${FIXTURE_REL})`, done: true },
        { kind: 'text', text: '正文回答' },
      ],
    },
  ];
  await mockDetail(page, detail);
  const reads = trackFileReads(page);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.turn-digest')).toBeVisible();
  await expect(page.locator('.message-list img[alt="思考图"]')).toHaveCount(0);
  expect(countRead(reads, FIXTURE_REL)).toBe(0);

  await page.locator('.turn-digest').click();
  await expect(page.locator('.thinking-head')).toBeVisible();
  await page.locator('.thinking-head').click();
  const thinkingImage = page.locator('.thinking-body img[alt="思考图"]');
  await waitImageLoaded(thinkingImage);
  await expectSquareThumb(thinkingImage);
  expect(countRead(reads, FIXTURE_REL)).toBe(1);

  await page.locator('.thinking-head').click();
  await expect(thinkingImage).toHaveCount(0);
  await page.locator('.thinking-head').click();
  await waitImageLoaded(page.locator('.thinking-body img[alt="思考图"]'));
  expect(countRead(reads, FIXTURE_REL)).toBe(1);

  await page.locator('.turn-digest').click();
  await expect(page.locator('.thinking-body img[alt="思考图"]')).toHaveCount(0);
  await page.locator('.turn-digest').click();
  await expect(page.locator('.thinking-head')).toBeVisible();
  if ((await page.locator('.thinking-body').count()) === 0) await page.locator('.thinking-head').click();
  await waitImageLoaded(page.locator('.thinking-body img[alt="思考图"]'));
  expect(countRead(reads, FIXTURE_REL)).toBe(1);
  expectNoUnexpectedErrors(errors);
});

test('no-provider markdown surfaces keep the original image layout while the conversation uses thumbnails', async ({
  page,
  context,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const text = [
    '![第一张](https://example.com/wide-1.png)',
    '![第二张](https://example.com/wide-2.png)',
    '[外链文档](tests/e2e/fixtures/markdown-external-images.md)',
  ].join('\n\n');
  await mockDetail(page, singleTurn(base, text));
  await context.route('https://example.com/**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'image/png', body: WIDE_PNG });
  });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const conversationImages = page.locator('.message-list .turn-text img');
  await expect(conversationImages).toHaveCount(2);
  await waitImageLoaded(conversationImages.nth(0));
  await waitImageLoaded(conversationImages.nth(1));
  await expectSquareThumb(conversationImages.nth(0));
  await expectSquareThumb(conversationImages.nth(1));
  await expect(page.locator('.message-list .turn-text .md-image-gallery')).toHaveCount(1);
  await expect(page.locator('.message-list .turn-text .md-image-open')).toHaveCount(2);

  const expectWideNaturalLayout = async (scope: Locator) => {
    const images = scope.locator('img');
    await expect(images).toHaveCount(2);
    for (let index = 0; index < 2; index += 1) {
      const image = images.nth(index);
      await waitImageLoaded(image);
      await expect(image).not.toHaveClass(/\bmd-image-thumb\b/);
      await expect(image).not.toHaveCSS('object-fit', 'cover');
      const box = await image.boundingBox();
      if (!box) throw new Error('missing no-provider image box');
      expect(Math.round(box.width)).toBe(64);
      expect(Math.round(box.height)).toBe(16);
    }
  };

  // File preview overlay: an independent renderer with no image provider.
  await page.locator('.message-list .turn-text a', { hasText: '外链文档' }).click();
  const overlay = page.locator('.file-preview-backdrop');
  await expect(overlay).toBeVisible();
  const overlayMarkdown = overlay.locator('.file-preview-markdown');
  await expect(overlayMarkdown).toBeVisible();
  await expectWideNaturalLayout(overlayMarkdown);
  await expect(overlayMarkdown.locator('.md-image-gallery')).toHaveCount(0);
  await expect(overlayMarkdown.locator('.md-image-open')).toHaveCount(0);
  await expect(overlayMarkdown.locator('.md-image-thumb')).toHaveCount(0);
  await overlayMarkdown.locator('img').first().click();
  await expect(page.locator('.image-lightbox')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);

  // Files tab Markdown preview: same no-provider layout, no grouping, no zoom.
  const markdown = await openFilesFixturePreview(page, 'markdown-external-images.md');
  await expectWideNaturalLayout(markdown);
  await expect(markdown.locator('.md-image-gallery')).toHaveCount(0);
  await expect(markdown.locator('.md-image-open')).toHaveCount(0);
  await expect(markdown.locator('.md-image-thumb')).toHaveCount(0);
  await expect(markdown.locator('button')).toHaveCount(0);
  await markdown.locator('img').first().click();
  await expect(page.locator('.image-lightbox')).toHaveCount(0);
  expectNoUnexpectedErrors(errors);
});

test('same-origin and cross-origin save actions stay away from navigating the app and copy failures surface a toast', async ({
  page,
  context,
  request,
}) => {
  const errors = watchErrors(page);
  const base = await baseDetail(request);
  const text = [`![本地保存](${FIXTURE_REL})`, '![外链保存](https://example.com/remote.png)'].join('\n\n');
  await mockDetail(page, singleTurn(base, text));
  let copyMode: 'abort' | 'http-error' = 'abort';
  await context.route('https://example.com/**', async (route) => {
    if (route.request().resourceType() === 'fetch') {
      if (copyMode === 'abort') await route.abort('failed');
      else await route.fulfill({ status: 500, contentType: 'image/png', body: '' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: FIXTURE_PNG });
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);

  const openers = page.locator('.message-list .turn-text .md-image-open');
  await expect(openers).toHaveCount(2);
  await waitImageLoaded(page.locator('.message-list .turn-text img[alt="本地保存"]'));
  await waitImageLoaded(page.locator('.message-list .turn-text img[alt="外链保存"]'));

  const lightbox = page.locator('.image-lightbox[role="dialog"]');
  const title = lightbox.locator('.lightbox-title');
  const count = lightbox.locator('.lightbox-count');
  const saveLink = lightbox.locator('.lightbox-toolbar a[aria-label="另存为"]');

  await openers.nth(0).click();
  await expect(lightbox).toBeVisible();
  await expect(count).toHaveText('1/2');
  await expect(title).toHaveText(/^markdown-shot\.png/);
  await expect(saveLink).toHaveAttribute('href', /^\/api\/files\/image\?/);
  await expect(saveLink).toHaveAttribute('download', 'markdown-shot.png');
  await expect(saveLink).not.toHaveAttribute('target');

  const [download] = await Promise.all([page.waitForEvent('download'), saveLink.click()]);
  expect(download.suggestedFilename()).toBe('markdown-shot.png');
  await expect(page).toHaveURL(new RegExp(`/session/${SESSION}`));
  await expect(lightbox).toBeVisible();

  await lightbox.locator('.lightbox-nav.next').click();
  await expect(count).toHaveText('2/2');
  await expect(title).toHaveText(/^外链保存/);
  await expect(saveLink).toHaveAttribute('href', 'https://example.com/remote.png');
  await expect(saveLink).toHaveAttribute('target', '_blank');
  await expect(saveLink).toHaveAttribute('rel', 'noreferrer noopener');
  await expect(saveLink).not.toHaveAttribute('download');

  const [popup] = await Promise.all([context.waitForEvent('page'), saveLink.click()]);
  await expect.poll(() => popup.url()).toContain('https://example.com/remote.png');
  expect(new URL(page.url()).pathname).toBe(`/session/${SESSION}`);
  await expect(lightbox).toBeVisible();
  await expect(page.locator('.message-list')).toBeVisible();
  await popup.close();

  // Cross-origin fetch without CORS aborts -> generic copy failure.
  copyMode = 'abort';
  await lightbox.getByRole('button', { name: '复制图片' }).click();
  await expect(page.locator('.hm-toast')).toContainText('复制失败');
  await expect(page.locator('.hm-toast')).toHaveClass(/is-error/);
  await expect(page.locator('.hm-toast .hm-notice-close')).toBeVisible();
  await expect(lightbox).toBeVisible();

  // A non-2xx response asks the reader to save the image instead.
  copyMode = 'http-error';
  await lightbox.getByRole('button', { name: '复制图片' }).click();
  await expect(page.locator('.hm-toast')).toContainText('图片读取失败，请另存为');
  await expect(page.locator('.hm-toast')).toHaveClass(/is-error/);
  await expect(lightbox).toBeVisible();
  expectNoUnexpectedErrors(errors);
});

test.describe('phone layout', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('images, placeholders and the lightbox fit the viewport and back only closes the lightbox', async ({
    page,
    request,
  }) => {
    const errors = watchErrors(page);
    const base = await baseDetail(request);
    const missing = 'tests/e2e/fixtures/no-such-mobile.png';
    const text = [`![手机图](${FIXTURE_REL})`, `![缺失手机图](${missing})`].join('\n\n');
    await mockDetail(page, singleTurn(base, text));
    await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();

    const image = page.locator('.message-list .turn-text img[alt="手机图"]');
    await waitImageLoaded(image);
    await expectSquareThumb(image);
    const placeholder = stateByPath(page, missing);
    await expect(placeholder).toContainText('文件不存在');
    await expectTile(placeholder);

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
    for (const locator of [image, placeholder]) {
      const box = await locator.boundingBox();
      if (!box) throw new Error('missing mobile image box');
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }

    const opener = page.locator('.message-list .md-image-open');
    await expect(opener).toHaveCount(1);
    await expect(opener).toHaveAttribute('aria-label', '手机图：放大图片');
    await opener.click();
    const lightbox = page.locator('.image-lightbox[role="dialog"]');
    await expect(lightbox).toBeVisible();
    const lightboxBox = await lightbox.boundingBox();
    if (!lightboxBox) throw new Error('missing lightbox box');
    expect(lightboxBox.width).toBeLessThanOrEqual(390);
    await page.locator('.lightbox-close').click();
    await expect(lightbox).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/session/${SESSION}`));
    await expect(opener).toBeFocused();

    await opener.click();
    await expect(lightbox).toBeVisible();
    await page.evaluate(() => history.back());
    await expect(lightbox).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/session/${SESSION}`));
    expectNoUnexpectedErrors(errors);
  });

  test('three thumbnails wrap in the grid and touch swipes change images only while unzoomed', async ({
    page,
    request,
  }) => {
    const errors = watchErrors(page);
    const base = await baseDetail(request);
    const missing = 'tests/e2e/fixtures/no-such-swipe.png';
    const text = [
      `![手机图](${FIXTURE_REL})`,
      '![外链图](https://example.com/remote-phone.png)',
      `![宽图](${WIDE_REL})`,
      `![缺图](${missing})`,
    ].join('\n\n');
    await mockDetail(page, singleTurn(base, text));
    await page.route('https://example.com/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: FIXTURE_PNG });
    });
    await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();

    const openers = page.locator('.message-list .md-image-open');
    await expect(openers).toHaveCount(3);
    for (let index = 0; index < 3; index += 1) {
      await waitImageLoaded(openers.nth(index).locator('img'));
      await expectSquareThumb(openers.nth(index).locator('img'));
    }
    const tile = stateByPath(page, missing);
    await expect(tile).toContainText('文件不存在');
    await expectTile(tile);

    // Three 96px cells fit one row; the placeholder wraps below them.
    const boxes = await Promise.all([0, 1, 2].map((index) => openers.nth(index).boundingBox()));
    for (const box of boxes) {
      if (!box) throw new Error('missing mobile thumbnail box');
    }
    const [first, second, third] = boxes as Array<NonNullable<(typeof boxes)[number]>>;
    expect(Math.abs(first.y - second.y)).toBeLessThan(1);
    expect(Math.abs(second.y - third.y)).toBeLessThan(1);
    expect(first.x).toBeLessThan(second.x);
    expect(second.x).toBeLessThan(third.x);
    const tileBox = await tile.boundingBox();
    if (!tileBox) throw new Error('missing mobile placeholder box');
    expect(tileBox.y).toBeGreaterThan(first.y);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);

    await openers.nth(0).click();
    const lightbox = page.locator('.image-lightbox[role="dialog"]');
    await expect(lightbox).toBeVisible();
    const count = lightbox.locator('.lightbox-count');
    const title = lightbox.locator('.lightbox-title');
    const stageImage = lightbox.locator('.lightbox-stage img');
    await expect(count).toHaveText('1/3');
    await expect(title).toHaveText(/^markdown-shot\.png/);

    // The buttons remain available alongside the swipe gesture.
    await lightbox.locator('.lightbox-nav.next').click();
    await expect(count).toHaveText('2/3');
    await lightbox.locator('.lightbox-nav.prev').click();
    await expect(count).toHaveText('1/3');

    // Real touch pipeline through CDP: left is next, right is previous.
    await touchSwipe(page, -120);
    await expect(count).toHaveText('2/3');
    await expect(title).toHaveText(/^外链图/);
    await touchSwipe(page, 120);
    await expect(count).toHaveText('1/3');
    await touchSwipe(page, 120);
    await expect(count).toHaveText('3/3');
    await expect(title).toHaveText(/^markdown-wide\.png/);
    await touchSwipe(page, -120);
    await expect(count).toHaveText('1/3');

    // Vertical and too-short gestures do not switch.
    await touchSwipe(page, 0, 120);
    await expect(count).toHaveText('1/3');
    await touchSwipe(page, -30);
    await expect(count).toHaveText('1/3');

    // Zoomed images pan with the finger; the image does not change.
    await lightbox.getByRole('button', { name: '放大' }).click();
    await expect(lightbox.locator('.lightbox-zoom')).toHaveText('150%');
    const beforeDrag = await stageImage.evaluate((node) => node.style.transform);
    await touchSwipe(page, -120);
    await expect(count).toHaveText('1/3');
    await expect.poll(() => stageImage.evaluate((node) => node.style.transform)).not.toBe(beforeDrag);

    // Resetting the zoom brings swipe navigation back.
    await lightbox.getByRole('button', { name: '重置缩放' }).click();
    await expect(lightbox.locator('.lightbox-zoom')).toHaveText('100%');
    await touchSwipe(page, -120);
    await expect(count).toHaveText('2/3');

    // The system back gesture still only closes the preview.
    await page.evaluate(() => history.back());
    await expect(lightbox).toHaveCount(0);
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/session/${SESSION}`));
    await expect(openers.nth(0)).toBeFocused();
    expectNoUnexpectedErrors(errors);
  });
});
