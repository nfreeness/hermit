import fs from 'node:fs';
import path from 'node:path';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import type { SessionChanges, SessionDetail, SessionSummary } from '@hermit/protocol';
import { E2E_SANDBOX_DIR } from './sandbox';
import { readToken } from './token';
import { SESSION_IDS, TITLES } from './corpus';
import { CODEX_MARKERS, CODEX_SESSION_IDS, codexHomeFor } from './codex-corpus';

/**
 * Native rename write-through, end to end.
 *
 * The sidebar, incremental changes, tail and pool detail must all show the
 * title the server actually wrote as soon as the PATCH answers; the debounce
 * window before the dirty parse must not flash the old title back. Codex names
 * live in the runtime index outside the rollout, so a temporary index write
 * exercises the overlay, external replacement and fallback to the rollout.
 */

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SESSION = SESSION_IDS.short;
const ORIGINAL = TITLES.short;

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

function rowTitle(page: Page, id: string) {
  return row(page, id).locator('.session-title-text');
}

async function startTitleSampler(page: Page, id: string) {
  await page.evaluate((sessionId) => {
    const target = window as unknown as {
      __renameSamples?: string[];
      __renameObserver?: MutationObserver;
      __renameTimer?: number;
    };
    const samples: string[] = [];
    target.__renameSamples = samples;
    let last = '';
    const sample = () => {
      const rowElement = document.querySelector<HTMLElement>(`.session-row[data-session-id="${sessionId}"]`);
      if (!rowElement) return;
      const title = rowElement.querySelector('.session-title-text')?.textContent?.trim() ?? '';
      if (title && title !== last) {
        last = title;
        samples.push(title);
      }
    };
    sample();
    target.__renameObserver?.disconnect();
    if (target.__renameTimer) window.clearInterval(target.__renameTimer);
    target.__renameObserver = new MutationObserver(sample);
    target.__renameObserver.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    target.__renameTimer = window.setInterval(sample, 20);
  }, id);
}

async function titleSamples(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const target = window as unknown as {
      __renameSamples?: string[];
      __renameObserver?: MutationObserver;
      __renameTimer?: number;
    };
    target.__renameObserver?.disconnect();
    if (target.__renameTimer) window.clearInterval(target.__renameTimer);
    return target.__renameSamples ?? [];
  });
}

function assertNoFlashAfter(samples: string[], oldTitle: string, newTitle: string) {
  const firstNew = samples.indexOf(newTitle);
  expect(firstNew, `samples: ${JSON.stringify(samples)}`).toBeGreaterThanOrEqual(0);
  expect(
    samples.slice(firstNew).includes(oldTitle),
    `title flashed back to "${oldTitle}" after "${newTitle}": ${JSON.stringify(samples)}`,
  ).toBe(false);
}

interface ApiTitles {
  list: string | undefined;
  changes: string | undefined;
  detail: string | undefined;
}

async function apiTitles(request: APIRequestContext, id: string): Promise<ApiTitles> {
  const [listRes, changesRes, detailRes] = await Promise.all([
    request.get('/api/sessions', { headers }),
    request.post('/api/sessions/changes', { headers, data: { ids: [id] } }),
    request.get(`/api/sessions/${id}`, { headers }),
  ]);
  expect(listRes.status()).toBe(200);
  expect(changesRes.status()).toBe(200);
  expect(detailRes.status()).toBe(200);
  const list = (await listRes.json()) as SessionSummary[];
  const changes = (await changesRes.json()) as SessionChanges;
  const detail = (await detailRes.json()) as SessionDetail;
  return {
    list: list.find((entry) => entry.id === id)?.title,
    changes: changes.sessions?.find((entry) => entry.id === id)?.title,
    detail: detail.summary.title,
  };
}

async function restoreTitle(request: APIRequestContext, id: string, title: string) {
  await request.patch(`/api/sessions/${id}`, { headers, data: { title } }).catch(() => undefined);
  await expect
    .poll(async () => {
      const response = await request.get('/api/sessions', { headers });
      const list = (await response.json()) as SessionSummary[];
      return list.find((entry) => entry.id === id)?.title;
    })
    .toBe(title);
}

test.beforeEach(async ({ request }) => {
  await restoreTitle(request, SESSION, ORIGINAL);
});

test('UI rename shows the written title without flashing the old one in two windows, and survives reload', async ({
  page,
  context,
  request,
}) => {
  const newTitle = '同步标题 B';
  const second = await context.newPage();
  try {
    await openApp(page);
    await expandProjects(page);
    await expect(rowTitle(page, SESSION)).toHaveText(ORIGINAL);

    await openApp(second);
    await expandProjects(second);
    await expect(rowTitle(second, SESSION)).toHaveText(ORIGINAL);

    await startTitleSampler(page, SESSION);
    await startTitleSampler(second, SESSION);

    await row(page, SESSION).dblclick();
    const input = page.locator('.session-row-wrap.renaming .rename-input');
    await expect(input).toBeFocused();
    await input.fill(newTitle);
    const responsePromise = page.waitForResponse(
      (response) => response.url().includes(`/api/sessions/${SESSION}`) && response.request().method() === 'PATCH',
    );
    await input.press('Enter');
    const response = await responsePromise;
    const responseText = await response.text();
    expect(response.status(), responseText).toBe(200);
    expect((JSON.parse(responseText) as { title?: string }).title).toBe(newTitle);

    await expect(rowTitle(page, SESSION)).toHaveText(newTitle);
    // The PATCH has already answered: every immediate read sees the new title,
    // not the pre-parse snapshot of the transcript.
    await expect
      .poll(async () => apiTitles(request, SESSION))
      .toEqual({
        list: newTitle,
        changes: newTitle,
        detail: newTitle,
      });

    await expect(rowTitle(second, SESSION)).toHaveText(newTitle);
    // Let the previous reparse window elapse before checking what both windows
    // actually painted throughout the transition.
    await page.waitForTimeout(900);
    assertNoFlashAfter(await titleSamples(page), ORIGINAL, newTitle);
    assertNoFlashAfter(await titleSamples(second), ORIGINAL, newTitle);

    await page.reload();
    await expandProjects(page);
    await expect(rowTitle(page, SESSION)).toHaveText(newTitle);
  } finally {
    await second.close();
    await restoreTitle(request, SESSION, ORIGINAL);
  }
});

test('a failed rename rolls back the row and shows the error', async ({ page, request }) => {
  const failedTitle = '会失败的标题';
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/sessions/${SESSION}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    await gate;
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'rename failed for test', code: 'session_rename_failed' }),
    });
  });
  try {
    await openApp(page);
    await expandProjects(page);
    await row(page, SESSION).dblclick();
    const input = page.locator('.session-row-wrap.renaming .rename-input');
    await input.fill(failedTitle);
    await input.press('Enter');
    await expect(rowTitle(page, SESSION)).toHaveText(failedTitle);
    release();
    await expect(rowTitle(page, SESSION)).toHaveText(ORIGINAL);
    await expect(page.locator('.hm-toast-message')).toContainText('重命名会话失败');
  } finally {
    release();
    await page.unroute(`**/api/sessions/${SESSION}`);
    await restoreTitle(request, SESSION, ORIGINAL);
  }
});

test('rapid renames B then C settle on C', async ({ page, request }) => {
  const bTitle = '快速重命名 B';
  const cTitle = '快速重命名 C';
  let patchCount = 0;
  await page.route(`**/api/sessions/${SESSION}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    patchCount += 1;
    const response = await route.fetch();
    if (patchCount === 1) await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({ response });
  });
  try {
    await openApp(page);
    await expandProjects(page);
    await row(page, SESSION).dblclick();
    await page.locator('.session-row-wrap.renaming .rename-input').fill(bTitle);
    await page.locator('.session-row-wrap.renaming .rename-input').press('Enter');
    await expect(rowTitle(page, SESSION)).toHaveText(bTitle);

    await row(page, SESSION).dblclick();
    await page.locator('.session-row-wrap.renaming .rename-input').fill(cTitle);
    await page.locator('.session-row-wrap.renaming .rename-input').press('Enter');
    await expect(rowTitle(page, SESSION)).toHaveText(cTitle);
    await expect.poll(async () => (await apiTitles(request, SESSION)).list).toBe(cTitle);
    await page.waitForTimeout(700);
    await expect(rowTitle(page, SESSION)).toHaveText(cTitle);
    expect((await apiTitles(request, SESSION)).list).toBe(cTitle);
  } finally {
    await page.unroute(`**/api/sessions/${SESSION}`);
    await restoreTitle(request, SESSION, ORIGINAL);
  }
});

test('a Codex index name reaches list, sidebar and pool detail, then falls back when removed', async ({
  page,
  request,
}) => {
  const id = CODEX_SESSION_IDS.main;
  const index = path.join(codexHomeFor(E2E_SANDBOX_DIR), 'session_index.jsonl');
  const initial = await request.get(`/api/sessions/${id}`, { headers });
  expect(initial.status()).toBe(200);
  const original = ((await initial.json()) as SessionDetail).summary.title;
  const writeName = (name: string) => {
    fs.mkdirSync(path.dirname(index), { recursive: true });
    fs.appendFileSync(index, `${JSON.stringify({ id, thread_name: name })}\n`);
  };
  const detailTitle = async () => {
    const response = await request.get(`/api/sessions/${id}`, { headers });
    expect(response.status()).toBe(200);
    return ((await response.json()) as SessionDetail).summary.title;
  };

  fs.rmSync(index, { force: true });
  try {
    await openApp(page);
    await expandProjects(page);
    await expect(rowTitle(page, id)).toHaveText(original);

    writeName('Codex 索引标题');
    await expect.poll(detailTitle).toBe('Codex 索引标题');
    expect((await apiTitles(request, id)).list).toBe('Codex 索引标题');
    expect((await apiTitles(request, id)).changes).toBe('Codex 索引标题');
    await expect(rowTitle(page, id)).toHaveText('Codex 索引标题');
    const plain = await request.get(`/api/sessions/${id}`, { headers });
    expect(plain.status()).toBe(200);
    expect(((await plain.json()) as SessionDetail).summary.title).toBe('Codex 索引标题');

    // A later external name is newer in the index and wins.
    writeName('Codex 外部标题');
    await expect.poll(detailTitle).toBe('Codex 外部标题');
    await expect(rowTitle(page, id)).toHaveText('Codex 外部标题');

    // Removing the runtime index falls back to the rollout-derived title.
    fs.rmSync(index, { force: true });
    await expect.poll(detailTitle).toBe(original);
    expect((await apiTitles(request, id)).list).toBe(original);
    await expect(rowTitle(page, id)).toHaveText(original);
  } finally {
    fs.rmSync(index, { force: true });
  }
});

test('the Codex fallback title matches the rollout base', () => {
  // Guard the corpus contract the test above assumes for its initial title.
  expect(CODEX_MARKERS.title).toBe('检查 Codex 读侧');
});
