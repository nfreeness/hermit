import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { Block, Item, SessionDetail, SessionOutlinePage, TurnInfo } from '@hermit/protocol';
import { readToken } from './token';
import { withCompact } from './display';
import { disableTailCapability } from './tail';
import { SESSION_IDS } from './corpus';

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SESSION = SESSION_IDS.short;
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

interface SyntheticOptions {
  turns: number;
  /** First turn included in the initial page (inclusive). */
  pageStart?: number;
  /** Turns above the initial page, loaded by a `before=` page. */
  olderTurns?: number;
  /** Mark the last turn with process blocks (thinking + tool + text). */
  processAt?: number[];
}

function itemTime(index: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
}

function makeSyntheticDetail(
  base: SessionDetail,
  options: SyntheticOptions,
  range: { start: number; end: number },
  hasMoreBefore: boolean,
): SessionDetail {
  const { turns, processAt = [] } = options;
  const process = new Set(processAt);
  const items: Item[] = [];
  for (let i = range.start; i < range.end; i += 1) {
    const turnId = `t-${i}`;
    const timestamp = itemTime(i * 2);
    items.push({
      kind: 'user',
      id: `u-${i}`,
      text: `第 ${i} 轮提问：请检查第 ${i} 项配置并给出结论。`,
      timestamp,
      turnId,
    });
    const blocks: Block[] = [];
    if (process.has(i)) {
      blocks.push({ kind: 'thinking', text: `第 ${i} 轮的思考过程，用于展开和折叠。`, done: true });
      blocks.push({
        kind: 'tool',
        id: `tool-${i}`,
        name: 'Read',
        input: { file_path: `/tmp/file-${i}.txt` },
        result: `第 ${i} 个文件的内容。`,
      });
    }
    blocks.push({
      kind: 'text',
      text: `第 ${i} 条回答：这段文字用于虚拟化、查找和复制测试。${i % 7 === 0 ? '\n\n补充一段较长的说明，让行高与其他行不同。'.repeat(3) : ''}`,
    });
    items.push({
      kind: 'assistant',
      id: `a-${i}`,
      timestamp: itemTime(i * 2 + 1),
      blocks,
      messageId: `m-${i}`,
      turnId,
    });
  }
  const turnsOut: TurnInfo[] = [];
  for (let i = range.start; i < range.end; i += 1) {
    turnsOut.push({
      id: `t-${i}`,
      startedAt: itemTime(i * 2),
      endedAt: itemTime(i * 2 + 1),
      source: 'span',
    });
  }
  const summary = {
    ...base.summary,
    id: base.summary.id,
    messageCount: turns * 2,
    lastTurnId: `t-${turns - 1}`,
    running: false,
    held: false,
  };
  return {
    summary,
    items,
    turns: turnsOut,
    hasMoreBefore,
    before: items[0]?.id ?? null,
  };
}

async function baseDetail(request: APIRequestContext): Promise<SessionDetail> {
  const headers = { authorization: `Bearer ${token}` };
  const response = await request.get(`/api/sessions/${SESSION}`, { headers });
  expect(response.ok()).toBe(true);
  return (await response.json()) as SessionDetail;
}

async function mockTranscript(
  page: Page,
  base: SessionDetail,
  options: SyntheticOptions,
): Promise<{ olderRequests: () => number }> {
  const { turns, olderTurns = 0 } = options;
  await disableTailCapability(page);
  const pageStart = options.pageStart ?? olderTurns;
  const initial = makeSyntheticDetail(base, options, { start: pageStart, end: turns }, pageStart > 0);
  const older = olderTurns > 0 ? makeSyntheticDetail(base, options, { start: 0, end: olderTurns }, false) : null;
  const outline: SessionOutlinePage = {
    sessionId: SESSION,
    outlineVersion: 'synthetic-virtual-outline',
    total: turns,
    items: Array.from({ length: turns }, (_, index) => ({
      index,
      itemId: `u-${index}`,
      turnId: `t-${index}`,
      preview: `第 ${index} 轮提问：请检查第 ${index} 项配置并给出结论。`,
    })),
    olderCursor: null,
  };
  let olderRequests = 0;
  await page.route(`**/api/sessions/${SESSION}**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === `/api/sessions/${SESSION}/outline`) {
      await route.fulfill({ json: outline });
      return;
    }
    if (url.pathname !== `/api/sessions/${SESSION}`) {
      await route.continue();
      return;
    }
    if (url.searchParams.has('before')) {
      olderRequests += 1;
      if (older) {
        await route.fulfill({ json: older });
      } else {
        await route.fulfill({ json: { ...initial, items: [], hasMoreBefore: false } });
      }
      return;
    }
    if (url.searchParams.has('after')) {
      await route.fulfill({
        json: {
          summary: initial.summary,
          after: url.searchParams.get('after'),
          items: [],
          turns: initial.turns,
        },
      });
      return;
    }
    await route.fulfill({ json: initial });
  });
  return { olderRequests: () => olderRequests };
}

function mountedRowKeys(page: Page): Promise<string[]> {
  return page
    .locator('.message-list')
    .evaluate((node) =>
      [...node.querySelectorAll<HTMLElement>('[data-transcript-row]')].map((row) => row.dataset.transcriptRow ?? ''),
    );
}

function spacerHeights(page: Page): Promise<number[]> {
  return page
    .locator('.message-list')
    .evaluate((node) =>
      [...node.querySelectorAll<HTMLElement>('.transcript-spacer')].map((row) => row.getBoundingClientRect().height),
    );
}

function rowTopInScroller(page: Page, key: string): Promise<number | null> {
  return page.locator('.messages').evaluate((node, wanted) => {
    const scroller = node as HTMLElement;
    const row = scroller.querySelector<HTMLElement>(`[data-transcript-row="${CSS.escape(wanted)}"]`);
    return row ? row.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null;
  }, key);
}

async function settle(page: Page): Promise<void> {
  let last = '';
  await expect
    .poll(
      async () => {
        const values = await page.locator('.messages').evaluate((node) => {
          const scroller = node as HTMLElement;
          return [Math.round(scroller.scrollTop), Math.round(scroller.scrollHeight)];
        });
        await page.waitForTimeout(80);
        const next = await page.locator('.messages').evaluate((node) => {
          const scroller = node as HTMLElement;
          return [Math.round(scroller.scrollTop), Math.round(scroller.scrollHeight)];
        });
        last = `${JSON.stringify(values)} -> ${JSON.stringify(next)}`;
        return JSON.stringify(values) === JSON.stringify(next);
      },
      { timeout: 3_000, intervals: [100] },
    )
    .toBe(true)
    .catch((error) => {
      throw new Error(`${String(error)} (settle ${last})`);
    });
}

test('virtualized transcript unmounts off-screen rows, keeps overscan and measured heights', async ({
  page,
  request,
}) => {
  const base = await baseDetail(request);
  await mockTranscript(page, base, { turns: 120 });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await settle(page);

  const keysAtBottom = await mountedRowKeys(page);
  expect(keysAtBottom.length).toBeGreaterThan(4);
  expect(keysAtBottom.length).toBeLessThan(60);
  expect(keysAtBottom).toContain('turn:t-119');
  expect(keysAtBottom).not.toContain('u-0');
  expect(keysAtBottom).not.toContain('turn:t-0');
  const bottomSpacers = await spacerHeights(page);
  expect(bottomSpacers.length).toBeGreaterThanOrEqual(1);
  expect(Math.max(...bottomSpacers)).toBeGreaterThan(1000);

  // Jump to the middle: old tail rows unmount, middle rows mount, both spacers exist.
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = element.scrollHeight / 2;
  });
  await expect
    .poll(async () =>
      (await mountedRowKeys(page)).some(
        (k) => k === 'turn:t-60' || k === 'u-60' || k === 'turn:t-59' || k === 'turn:t-61',
      ),
    )
    .toBe(true);
  const keysMiddle = await mountedRowKeys(page);
  expect(keysMiddle.length).toBeLessThan(60);
  const visibleCount = await page.locator('.message-list').evaluate((node) => {
    const viewport = (node.closest('.messages') as HTMLElement).getBoundingClientRect();
    return [...node.querySelectorAll<HTMLElement>('[data-transcript-row]')].filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    }).length;
  });
  expect(visibleCount).toBeGreaterThan(0);
  // Overscan is a bounded band around the viewport, not the whole window.
  expect(keysMiddle.length).toBeLessThanOrEqual(visibleCount + 14);
  expect(keysMiddle.length).toBeGreaterThan(visibleCount);
  expect(keysMiddle).not.toContain('turn:t-119');
  expect(keysMiddle).not.toContain('u-0');
  await expect.poll(async () => (await spacerHeights(page)).length).toBe(2);

  // Measured height survives unmount/remount.
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
  });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('u-0')).toBe(true);
  await settle(page);
  const first = page.locator('[data-transcript-row="u-0"]');
  const heightTop = await first.evaluate((node) => (node as HTMLElement).getBoundingClientRect().height);
  const topBefore = await rowTopInScroller(page, 'u-0');
  expect(topBefore).not.toBeNull();
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = element.scrollHeight / 2;
  });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('u-0')).toBe(false);
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
  });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('u-0')).toBe(true);
  await settle(page);
  const heightBack = await first.evaluate((node) => (node as HTMLElement).getBoundingClientRect().height);
  expect(Math.abs(heightBack - heightTop)).toBeLessThan(1);
  expect(await rowTopInScroller(page, 'u-0')).toBe(topBefore);
});

test('fold and expand remeasure a virtualized row while keeping its header in place', async ({ page, request }) => {
  const base = await baseDetail(request);
  await mockTranscript(page, base, { turns: 100, processAt: [99] });
  const restore = await withCompact(page, true);
  try {
    await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
    await expect(page.locator('.message-list.virtualized')).toBeVisible();
    await settle(page);
    const digest = page.locator('.turn-digest').last();
    await expect(digest).toBeVisible();
    await expect(digest).toHaveAttribute('aria-expanded', 'false');
    const before = await digest.evaluate((node) => {
      const row = node.closest<HTMLElement>('[data-transcript-row]')!;
      const scroller = node.closest('.messages') as HTMLElement;
      return {
        row: row.getBoundingClientRect().height,
        top: row.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
        mounted: document.querySelectorAll('[data-transcript-row]').length,
      };
    });
    await digest.click();
    await expect(digest).toHaveAttribute('aria-expanded', 'true');
    await settle(page);
    const after = await digest.evaluate((node) => {
      const row = node.closest<HTMLElement>('[data-transcript-row]')!;
      const scroller = node.closest('.messages') as HTMLElement;
      return {
        row: row.getBoundingClientRect().height,
        top: row.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
        mounted: document.querySelectorAll('[data-transcript-row]').length,
      };
    });
    expect(after.row).toBeGreaterThan(before.row + 20);
    expect(Math.abs(after.top - before.top)).toBeLessThan(3);
    expect(after.mounted).toBeLessThan(60);
  } finally {
    await restore();
  }
});

test('find counts unmounted virtualized rows and reveals the hit on navigation', async ({ page, request }) => {
  const base = await baseDetail(request);
  await mockTranscript(page, base, { turns: 120 });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await settle(page);

  // The needle only exists in turn 10, far above the mounted tail.
  await page
    .locator('[data-transcript-row]')
    .first()
    .evaluate((node) => {
      const row = node as HTMLElement;
      row.dataset.transcriptRow = row.dataset.transcriptRow ?? '';
    });
  const query = '用于虚拟化、查找和复制测试';
  await page.keyboard.press(`${MOD}+KeyF`);
  const bar = page.locator('.find-bar');
  await expect(bar).toBeVisible();
  await bar.locator('.find-bar-input').fill(query);
  // 120 turns × 1 assistant row each carry the phrase; the count covers all rows.
  await expect(bar.locator('.find-bar-count')).toHaveText('1/120', { timeout: 10_000 });

  // Step to a match in an unmounted row and wait for it to mount.
  await page.keyboard.press('Enter');
  await expect(bar.locator('.find-bar-count')).toHaveText('2/120');
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-1')).toBe(true);
  await expect(page.locator('[data-transcript-row="turn:t-1"]')).toBeVisible();
  // The reveal moved the scroller away from the tail.
  const distance = await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    return element.scrollHeight - element.clientHeight - element.scrollTop;
  });
  expect(distance).toBeGreaterThan(500);
  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
});

test('folded process in an unmounted row is excluded from find until revealed and expanded', async ({
  page,
  request,
}) => {
  const base = await baseDetail(request);
  await mockTranscript(page, base, { turns: 120, processAt: [10] });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await settle(page);
  expect(await mountedRowKeys(page)).not.toContain('turn:t-10');

  await page.keyboard.press(`${MOD}+KeyF`);
  const bar = page.locator('.find-bar');
  await expect(bar).toBeVisible();
  const input = bar.locator('.find-bar-input');
  const count = bar.locator('.find-bar-count');

  // Turn 10 is off-screen and folded; its thinking body is not rendered text.
  await input.fill('第 10 轮的思考过程');
  await expect(count).toHaveText(/\d+\/\d+/, { timeout: 10_000 });
  await page.waitForTimeout(400);
  await expect(count).toHaveText('0/0');

  // Navigate to the visible answer of turn 10 to mount and reveal that row.
  await input.fill('第 10 条回答');
  await expect(count).toHaveText('1/1', { timeout: 10_000 });
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-10')).toBe(true);
  const row = page.locator('[data-transcript-row="turn:t-10"]');
  await expect(row).toBeVisible();

  // Expanding the turn shows the process row header; the body stays closed.
  await row.locator('.turn-digest').click();
  await expect(row.locator('.thinking-head')).toBeVisible();
  await input.fill('第 10 轮的思考过程');
  await expect(count).toHaveText(/\d+\/\d+/, { timeout: 10_000 });
  await page.waitForTimeout(400);
  await expect(count).toHaveText('0/0');

  // Opening the thinking body makes its text findable.
  await row.locator('.thinking-head').click();
  await expect(row.locator('.thinking-body')).toBeVisible();
  await input.fill('第 10 轮的思考过程');
  await expect(count).toHaveText('1/1', { timeout: 10_000 });
  await page.keyboard.press('Escape');
});

test('older page prepend keeps the reading position in a virtualized transcript', async ({ page, request }) => {
  const base = await baseDetail(request);
  const mock = await mockTranscript(page, base, { turns: 180, pageStart: 80, olderTurns: 80 });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await expect(page.locator('.message-list')).toHaveAttribute('data-has-more-before', 'true');
  await settle(page);

  // Scroll to the top of the initial page, where older rows will be prepended.
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
  });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('u-80')).toBe(true);
  await settle(page);
  const beforeTop = await rowTopInScroller(page, 'u-80');
  expect(beforeTop).not.toBeNull();
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => mock.olderRequests()).toBeGreaterThan(0);
  await expect(page.locator('.message-list')).toHaveAttribute('data-has-more-before', 'false', { timeout: 20_000 });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('u-80')).toBe(true);
  await settle(page);
  const top = await rowTopInScroller(page, 'u-80');
  expect(top).not.toBeNull();
  expect(Math.abs(top! - beforeTop!)).toBeLessThan(8);
});

test('cross-row copy keeps the selection pinned while rows scroll out of view', async ({ page, request }) => {
  const base = await baseDetail(request);
  await mockTranscript(page, base, { turns: 120 });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await settle(page);

  const selection = await page.locator('.messages').evaluate((node) => {
    const scroller = node as HTMLElement;
    scroller.scrollTop = scroller.scrollHeight / 2;
    return null;
  });
  void selection;
  await settle(page);
  // Select from a row near the top of the viewport to a row below it.
  const chosen = await page.evaluate(() => {
    const scroller = document.querySelector('.messages') as HTMLElement;
    const rect = scroller.getBoundingClientRect();
    const rows = [...scroller.querySelectorAll<HTMLElement>('[data-transcript-row]')].filter((row) => {
      const r = row.getBoundingClientRect();
      return r.top >= rect.top + 20 && r.bottom <= rect.bottom - 20;
    });
    if (rows.length < 2) return null;
    const startRow = rows[0]!;
    const endRow = rows[rows.length - 1]!;
    const startText = startRow.querySelector('.turn-text')?.firstChild ?? startRow;
    const endText = endRow.querySelector('.turn-text')?.firstChild ?? endRow;
    const range = document.createRange();
    range.setStart(startText, 0);
    range.setEnd(endText, endText.childNodes.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return {
      startKey: startRow.dataset.transcriptRow!,
      endKey: endRow.dataset.transcriptRow!,
      text: selection.toString(),
    };
  });
  expect(chosen).not.toBeNull();
  expect(chosen!.text.length).toBeGreaterThan(10);
  const pinned = await mountedRowKeys(page);
  expect(pinned).toContain(chosen!.startKey);
  expect(pinned).toContain(chosen!.endKey);

  // Scrolling the viewport far away must not unmount the selected rows.
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
  });
  await settle(page);
  const afterScroll = await mountedRowKeys(page);
  expect(afterScroll).toContain(chosen!.startKey);
  expect(afterScroll).toContain(chosen!.endKey);
  expect(afterScroll.length).toBeLessThan(80);
  const copied = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(copied).toBe(chosen!.text);
});

test('message nav jumps to an unmounted virtualized row', async ({ page, request }) => {
  const base = await baseDetail(request);
  await mockTranscript(page, base, { turns: 120 });
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await expect(page.locator('.message-nav')).toBeVisible();
  await settle(page);
  expect(await mountedRowKeys(page)).not.toContain('u-10');

  const target = page.locator('.message-tick[aria-label^="第 10 轮提问"]');
  await expect(target).toHaveCount(1);
  await target.click();
  await expect.poll(async () => (await mountedRowKeys(page)).includes('u-10'), { timeout: 10_000 }).toBe(true);
  await expect
    .poll(
      async () => {
        const top = await rowTopInScroller(page, 'u-10');
        return top === null ? 999 : Math.abs(top - 12);
      },
      { timeout: 10_000, intervals: [100] },
    )
    .toBeLessThan(8);
  await expect(target).toHaveClass(/active/);
});

test.describe('phone transcript virtualization', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('a virtualized transcript keeps its window bounded and the composer usable on a phone', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const base = await baseDetail(request);
    await mockTranscript(page, base, { turns: 120 });
    await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
    await expect(page.locator('.message-list.virtualized')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.mobile-chat-page')).toBeVisible();
    await settle(page);
    const mounted = await mountedRowKeys(page);
    expect(mounted.length).toBeGreaterThan(2);
    expect(mounted.length).toBeLessThan(60);

    await page.locator('.messages').evaluate((node) => {
      const element = node as HTMLElement;
      element.scrollTop = element.scrollHeight / 2;
    });
    await expect
      .poll(async () => (await mountedRowKeys(page)).some((key) => /^u-(5[5-9]|6[0-5])$/.test(key)))
      .toBe(true);
    await expect.poll(async () => (await mountedRowKeys(page)).length).toBeLessThan(60);

    const composer = page.locator('.composer-input');
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type('手机端草稿');
    await expect(composer).toContainText('手机端草稿');
  });
});
