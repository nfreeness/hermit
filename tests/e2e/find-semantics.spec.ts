import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { Block, Item, SessionDetail, TurnInfo } from '@hermit/protocol';
import { encodeSessionReferenceUri } from '@hermit/protocol/session-reference';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';
import { withCompact } from './display';
import { disableTailCapability } from './tail';

/**
 * Find must search what the page actually renders: rendered Markdown rather
 * than source syntax, only the text currently visible in the fold and row
 * disclosures, and the exact rendered occurrence when several items share a
 * turn row. These specs mock a small transcript so each shape is deterministic.
 */

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SESSION = SESSION_IDS.short;
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

function itemTime(index: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
}

function makeDetail(base: SessionDetail, items: Item[], turnIds: string[]): SessionDetail {
  const turns: TurnInfo[] = turnIds.map((id, index) => ({
    id,
    startedAt: itemTime(index * 2),
    endedAt: itemTime(index * 2 + 1),
    source: 'span',
  }));
  const lastTurnId = turnIds.at(-1);
  return {
    ...base,
    summary: {
      ...base.summary,
      messageCount: items.length,
      ...(lastTurnId ? { lastTurnId } : {}),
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
  const headers = { authorization: `Bearer ${token}` };
  const response = await request.get(`/api/sessions/${SESSION}`, { headers });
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

async function openFind(page: Page): Promise<ReturnType<Page['locator']>> {
  const bar = page.locator('.find-bar');
  if (!(await bar.isVisible().catch(() => false))) {
    await page.keyboard.press(`${MOD}+KeyF`);
  }
  await expect(bar).toBeVisible();
  return bar;
}

async function queryCount(page: Page, query: string, expected?: string): Promise<string> {
  const bar = await openFind(page);
  await bar.locator('.find-bar-input').fill(query);
  const count = bar.locator('.find-bar-count');
  if (expected !== undefined) {
    await expect(count).toHaveText(expected, { timeout: 10_000 });
  } else {
    // Let the debounced rescan settle before reading a zero result, which
    // would otherwise still show the previous query's text.
    await page.waitForTimeout(400);
    await expect(count).toHaveText(/\d+\/\d+/, { timeout: 10_000 });
  }
  return (await count.textContent()) ?? '';
}

async function activeHighlightText(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const registry = (
      CSS as unknown as { highlights?: Map<string, { forEach?: (cb: (range: Range) => void) => void }> }
    ).highlights;
    const highlight = registry?.get('hermit-find-active');
    if (!highlight || typeof highlight.forEach !== 'function') return [];
    const out: string[] = [];
    highlight.forEach((range) => {
      const parent = range.startContainer.parentElement;
      out.push(parent?.textContent ?? range.toString());
    });
    return out;
  });
}

function mountedRowKeys(page: Page): Promise<string[]> {
  return page
    .locator('.message-list')
    .evaluate((node) =>
      [...node.querySelectorAll<HTMLElement>('[data-transcript-row]')].map((row) => row.dataset.transcriptRow ?? ''),
    );
}

/** Scroll the transcript to the floor so top rows leave the virtual window. */
async function scrollTranscriptToBottom(page: Page): Promise<void> {
  await page.locator('.messages').evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
}

/**
 * Follow the server's crash breadcrumb: after the first hello on a socket,
 * deliver the same `run_interrupted` frame the server sends when it restarts
 * with a live run, so the client notice row renders.
 */
async function injectInterruptedRun(page: Page, sessionId: string): Promise<void> {
  await page.addInitScript((sid: string) => {
    const Original = window.WebSocket;
    window.WebSocket = class extends Original {
      set onmessage(fn) {
        if (!fn) {
          super.onmessage = null;
          return;
        }
        let injected = false;
        super.onmessage = (event: MessageEvent) => {
          fn.call(this, event);
          if (injected || typeof event.data !== 'string' || !event.data.includes('"type":"hello"')) return;
          injected = true;
          window.setTimeout(() => {
            fn.call(
              this,
              new MessageEvent('message', {
                data: JSON.stringify({ type: 'run_interrupted', sessionId: sid, reason: 'server_restart' }),
              }),
            );
          }, 0);
        };
      }

      get onmessage() {
        return super.onmessage;
      }
    };
  }, sessionId);
}

const VIRTUAL_TURNS = 120;
const SPECIAL_TURNS = new Set([5, 60]);

function virtualItems(): { items: Item[]; turnIds: string[] } {
  const items: Item[] = [];
  const turnIds: string[] = [];
  const mention = `@[旧会话](${encodeSessionReferenceUri('old-session')})`;
  for (let i = 0; i < VIRTUAL_TURNS; i += 1) {
    const turnId = `t-${i}`;
    turnIds.push(turnId);
    items.push({
      kind: 'user',
      id: `u-${i}`,
      text: i === 60 ? `参考 ${mention} 和 @src/App.tsx 的说明 SESSNEEDLE` : `第 ${i} 轮提问`,
      timestamp: itemTime(i * 4),
      turnId,
    });
    items.push({
      kind: 'assistant',
      id: `a-${i}`,
      messageId: `m-${i}`,
      turnId,
      timestamp: itemTime(i * 4 + 1),
      blocks: [{ kind: 'text', text: `第 ${i} 条回答。` }],
    });
    if (!SPECIAL_TURNS.has(i)) continue;
    items.push({
      kind: 'notice',
      id: `n-${i}`,
      level: 'info',
      code: 'goal_met',
      detail: `NOTICENEEDLE ${i}`,
      text: `原始 FALLBACKNEEDLE ${i}`,
      timestamp: itemTime(i * 4 + 2),
      turnId,
    });
    items.push({
      kind: 'plan',
      id: `p-${i}`,
      timestamp: itemTime(i * 4 + 2),
      turnId,
      plan: { scope: `范围 PLANNEEDLE ${i}`, items: [{ content: `步骤 PLANNEEDLE ${i}`, status: 'pending' }] },
    });
    items.push({
      kind: 'wrap_up',
      id: `w-${i}`,
      timestamp: itemTime(i * 4 + 3),
      turnId,
      recap: i === 60 ? `小结正文 WRAPNEEDLE ${i}（本轮被中断，列表可能不完整）` : `小结正文 WRAPNEEDLE ${i}`,
      ask: `追问 WRAPNEEDLE ${i}`,
    });
  }
  return { items, turnIds };
}

test('multi-item turn: stepping to the second match highlights the second item', async ({ page, request }) => {
  const base = await baseDetail(request);
  const items: Item[] = [
    { kind: 'user', id: 'u-1', text: 'prompt', timestamp: itemTime(0), turnId: 't-1' },
    {
      kind: 'assistant',
      id: 'a-1',
      messageId: 'm-1',
      turnId: 't-1',
      timestamp: itemTime(1),
      blocks: [{ kind: 'text', text: 'first NEEDLEORDINAL here' }],
    },
    {
      kind: 'assistant',
      id: 'a-2',
      messageId: 'm-2',
      turnId: 't-1',
      timestamp: itemTime(2),
      blocks: [{ kind: 'text', text: 'second NEEDLEORDINAL here' }],
    },
  ];
  await mockDetail(page, makeDetail(base, items, ['t-1']));
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list .turn-text')).toBeVisible();

  const bar = await openFind(page);
  await bar.locator('.find-bar-input').fill('NEEDLEORDINAL');
  await expect(bar.locator('.find-bar-count')).toHaveText('1/2', { timeout: 10_000 });
  await page.keyboard.press('Enter');
  await expect(bar.locator('.find-bar-count')).toHaveText('2/2');
  await expect
    .poll(async () => {
      const texts = await activeHighlightText(page);
      return texts.length > 0 && texts.some((text) => text.includes('second NEEDLEORDINAL'));
    })
    .toBe(true);
  const active = await activeHighlightText(page);
  expect(active.some((text) => text.includes('first NEEDLEORDINAL'))).toBe(false);
  await page.keyboard.press('Escape');
});

test('Markdown: rendered words are counted, source syntax is not', async ({ page, request }) => {
  const base = await baseDetail(request);
  const items: Item[] = [
    { kind: 'user', id: 'u-1', text: 'prompt', timestamp: itemTime(0), turnId: 't-1' },
    {
      kind: 'assistant',
      id: 'a-1',
      messageId: 'm-1',
      turnId: 't-1',
      timestamp: itemTime(1),
      blocks: [{ kind: 'text', text: '**bo**ld word and **raw** marker.' }],
    },
  ];
  await mockDetail(page, makeDetail(base, items, ['t-1']));
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list .turn-text strong')).toHaveCount(2);
  await expect(page.locator('.message-list .turn-text strong').first()).toHaveText('bo');

  expect(await queryCount(page, 'bold', '1/1')).toBe('1/1');
  expect(await queryCount(page, 'raw', '1/1')).toBe('1/1');
  expect(await queryCount(page, '**raw**')).toBe('0/0');
  await page.keyboard.press('Escape');
});

test('collapsed thinking and tool bodies are not counted until opened', async ({ page, request }) => {
  const base = await baseDetail(request);
  const blocks: Block[] = [
    { kind: 'thinking', text: 'THINKNEEDLE hidden thought', done: true },
    {
      kind: 'tool',
      id: 'tool-1',
      name: 'Read',
      input: { file_path: '/repo/TOOLNEEDLE.ts' },
      result: 'TOOLNEEDLE result',
    },
    { kind: 'text', text: 'visible answer' },
  ];
  const items: Item[] = [
    { kind: 'user', id: 'u-1', text: 'prompt', timestamp: itemTime(0), turnId: 't-1' },
    {
      kind: 'assistant',
      id: 'a-1',
      messageId: 'm-1',
      turnId: 't-1',
      timestamp: itemTime(1),
      blocks,
    },
  ];
  await mockDetail(page, makeDetail(base, items, ['t-1']));
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.turn-digest')).toBeVisible();

  // Folded finished turn: process is not on the page at all.
  expect(await queryCount(page, 'THINKNEEDLE')).toBe('0/0');
  expect(await queryCount(page, 'TOOLNEEDLE')).toBe('0/0');
  expect(await queryCount(page, 'visible answer', '1/1')).toBe('1/1');

  await page.locator('.turn-digest').click();
  await expect(page.locator('.thinking-head')).toBeVisible();
  await expect(page.locator('.tool-head')).toBeVisible();
  // Opening the turn reveals the process rows, but their bodies are still closed.
  expect(await queryCount(page, 'THINKNEEDLE')).toBe('0/0');
  expect(await queryCount(page, 'TOOLNEEDLE')).toBe('0/0');

  await page.locator('.thinking-head').click();
  await expect(page.locator('.thinking-body')).toBeVisible();
  expect(await queryCount(page, 'THINKNEEDLE', '1/1')).toBe('1/1');

  await page.locator('.tool-head').click();
  await expect(page.locator('.tool-body')).toBeVisible();
  expect(await queryCount(page, 'TOOLNEEDLE', '1/1')).toBe('1/1');
  await page.keyboard.press('Escape');
});

test('folded turn and closed compact summary are not counted; opening them makes text findable', async ({
  page,
  request,
}) => {
  const base = await baseDetail(request);
  const items: Item[] = [
    { kind: 'user', id: 'u-1', text: 'prompt', timestamp: itemTime(0), turnId: 't-1' },
    {
      kind: 'assistant',
      id: 'a-1',
      messageId: 'm-1',
      turnId: 't-1',
      timestamp: itemTime(1),
      blocks: [{ kind: 'text', text: 'answer text' }],
    },
    {
      kind: 'compact',
      id: 'c-1',
      trigger: 'auto',
      summary: 'COMPACTNEEDLE summary text',
      timestamp: itemTime(2),
      turnId: 't-1',
    },
  ];
  await mockDetail(page, makeDetail(base, items, ['t-1']));
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.turn-digest')).toBeVisible();

  expect(await queryCount(page, 'COMPACTNEEDLE')).toBe('0/0');
  expect(await queryCount(page, 'answer text', '1/1')).toBe('1/1');

  await page.locator('.turn-digest').click();
  await expect(page.locator('.compact-item')).toBeVisible();
  await expect(page.locator('.compact-summary')).toHaveCount(0);
  expect(await queryCount(page, 'COMPACTNEEDLE')).toBe('0/0');

  await page.locator('.compact-head').click();
  await expect(page.locator('.compact-summary')).toBeVisible();
  expect(await queryCount(page, 'COMPACTNEEDLE', '1/1')).toBe('1/1');
  await page.keyboard.press('Escape');
});

test('footnote chrome is excluded while the note body stays searchable', async ({ page, request }) => {
  const base = await baseDetail(request);
  const items: Item[] = [
    { kind: 'user', id: 'u-1', text: 'prompt', timestamp: itemTime(0), turnId: 't-1' },
    {
      kind: 'assistant',
      id: 'a-1',
      messageId: 'm-1',
      turnId: 't-1',
      timestamp: itemTime(1),
      blocks: [
        {
          kind: 'text',
          text: '正文 FOOTNEEDLE[^1] 说明\n\n[^1]: 脚注 FOOTNEEDLE 说明\n\n    ## 脚注标题 FOOTHEAD',
        },
      ],
    },
  ];
  await mockDetail(page, makeDetail(base, items, ['t-1']));
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list .turn-text')).toBeVisible();

  expect(await queryCount(page, 'FOOTNEEDLE', '1/2')).toBe('1/2');
  expect(await queryCount(page, '脚注', '1/2')).toBe('1/2');
  // Only the footnote heading is chrome; a heading inside the note body counts.
  expect(await queryCount(page, 'FOOTHEAD', '1/1')).toBe('1/1');
  expect(await queryCount(page, 'Footnotes')).toBe('0/0');
  expect(await queryCount(page, '↩')).toBe('0/0');
  await page.keyboard.press('Escape');
});

test('virtualized rows count wrap-ups, plans, notices and prompt refs the same mounted and unmounted', async ({
  page,
  request,
}) => {
  const base = await baseDetail(request);
  const { items, turnIds } = virtualItems();
  await mockDetail(page, makeDetail(base, items, turnIds));
  // Detailed keeps finished turns open so the plan cards are rendered.
  await withCompact(page, false);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-119')).toBe(true);
  expect(await mountedRowKeys(page)).not.toContain('turn:t-60');

  // Prompt references: the session chip is a control (not counted), the file
  // mention renders its name. u-60 is unmounted first, then mounted.
  expect(await queryCount(page, '旧会话')).toBe('0/0');
  expect(await queryCount(page, '@src')).toBe('0/0');
  expect(await queryCount(page, 'App.tsx', '1/1')).toBe('1/1');
  await expect.poll(async () => (await mountedRowKeys(page)).includes('u-60')).toBe(true);
  expect(await queryCount(page, '旧会话')).toBe('0/0');
  expect(await queryCount(page, 'App.tsx', '1/1')).toBe('1/1');

  const bar = await openFind(page);
  const input = bar.locator('.find-bar-input');
  const count = bar.locator('.find-bar-count');

  // Wrap-up heads ("小结") are chrome in both paths; only the recap counts.
  await input.fill('小结');
  await expect(count).toHaveText('1/2', { timeout: 10_000 });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-5')).toBe(true);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('1/2');
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('2/2');
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-60')).toBe(true);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('2/2');
  await expect
    .poll(async () => (await activeHighlightText(page)).some((text) => text.includes('小结正文 WRAPNEEDLE 60')))
    .toBe(true);
  expect(await activeHighlightText(page)).not.toContain('小结');

  // Plan title and count are chrome; the scope and items are content.
  await input.fill('计划');
  await page.waitForTimeout(400);
  await expect(count).toHaveText('0/0', { timeout: 10_000 });
  await input.fill('0/1');
  await page.waitForTimeout(400);
  await expect(count).toHaveText('0/0', { timeout: 10_000 });

  await input.fill('范围 PLANNEEDLE');
  await expect(count).toHaveText('1/2', { timeout: 10_000 });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-5')).toBe(true);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('1/2');
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('2/2');
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-60')).toBe(true);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('2/2');
  await expect
    .poll(async () => (await activeHighlightText(page)).some((text) => text.includes('范围 PLANNEEDLE 60')))
    .toBe(true);

  await input.fill('PLANNEEDLE');
  await expect(count).toHaveText('1/4', { timeout: 10_000 });
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('2/4');
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('3/4');
  await expect
    .poll(async () => (await activeHighlightText(page)).some((text) => text.includes('范围 PLANNEEDLE 60')))
    .toBe(true);
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('4/4');
  await expect
    .poll(async () => (await activeHighlightText(page)).some((text) => text.includes('步骤 PLANNEEDLE 60')))
    .toBe(true);

  // Coded notices index their localized text, not the server fallback.
  await input.fill('NOTICENEEDLE');
  await expect(count).toHaveText('1/2', { timeout: 10_000 });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-5')).toBe(true);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('1/2');
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('2/2');
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-60')).toBe(true);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('2/2');
  await expect
    .poll(async () => (await activeHighlightText(page)).some((text) => text.includes('NOTICENEEDLE 60')))
    .toBe(true);
  await input.fill('目标已达成');
  await expect(count).toHaveText('1/2', { timeout: 10_000 });
  await input.fill('FALLBACKNEEDLE');
  await page.waitForTimeout(400);
  await expect(count).toHaveText('0/0', { timeout: 10_000 });
  await page.keyboard.press('Escape');
});

test('virtualized interrupted turn counts its changes-card note the same mounted and unmounted', async ({
  page,
  request,
}) => {
  const base = await baseDetail(request);
  const { items, turnIds } = virtualItems();
  const detail = makeDetail(base, items, turnIds);
  detail.turns = (detail.turns ?? []).map(
    (turn): TurnInfo =>
      turn.id === 't-60'
        ? {
            ...turn,
            aborted: true,
            changes: {
              turnId: 't-60',
              files: [{ path: 'src/a.ts', status: 'modified', additions: 2, deletions: 1 }],
              total: 1,
              additions: 2,
              deletions: 1,
              partial: ['interrupted'],
            },
          }
        : turn,
  );
  await mockDetail(page, detail);
  await withCompact(page, false);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-119')).toBe(true);
  expect(await mountedRowKeys(page)).not.toContain('turn:t-60');

  const bar = await openFind(page);
  const input = bar.locator('.find-bar-input');
  const count = bar.locator('.find-bar-count');

  // The card note ("本轮被中断，列表可能不完整") and the wrap-up recap share the
  // phrase; DOM order puts the note first.
  await input.fill('本轮被中断');
  await expect(count).toHaveText('1/2', { timeout: 10_000 });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-60')).toBe(true);
  await expect(page.locator('.tc-note')).toHaveText('本轮被中断，列表可能不完整');
  await page.waitForTimeout(400);
  await expect(count).toHaveText('1/2');
  await expect.poll(async () => (await activeHighlightText(page)).includes('本轮被中断，列表可能不完整')).toBe(true);

  // Unmount the turn row: the data path still counts the note and keeps the
  // same ordinals.
  await scrollTranscriptToBottom(page);
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-60')).toBe(false);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('1/2');

  await page.keyboard.press('Enter');
  await expect(count).toHaveText('2/2');
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-60')).toBe(true);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('2/2');
  await expect
    .poll(async () => (await activeHighlightText(page)).some((text) => text.includes('WRAPNEEDLE 60')))
    .toBe(true);
  await page.keyboard.press('Escape');
});

test('client history notice counts the same mounted and unmounted', async ({ page, request }) => {
  const base = await baseDetail(request);
  const { items, turnIds } = virtualItems();
  const detail = { ...makeDetail(base, items, turnIds), historyTruncated: true };
  await mockDetail(page, detail);
  await withCompact(page, false);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-119')).toBe(true);
  expect(await mountedRowKeys(page)).not.toContain('notice:history');

  const bar = await openFind(page);
  const input = bar.locator('.find-bar-input');
  const count = bar.locator('.find-bar-count');
  await input.fill('更早的消息');
  await expect(count).toHaveText('1/1', { timeout: 10_000 });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('notice:history')).toBe(true);
  const historyNotice = page.locator('.hm-notice.tone-neutral[data-transcript-row="notice:history"]');
  await expect(historyNotice).toHaveText('更早的消息已被运行时在压缩时删除，无法显示');
  expect(
    await historyNotice.evaluate((element) => ({
      role: element.getAttribute('role'),
      live: element.getAttribute('aria-live'),
    })),
  ).toEqual({ role: null, live: null });
  await expect
    .poll(async () => (await activeHighlightText(page)).some((text) => text.includes('更早的消息')))
    .toBe(true);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('1/1');

  // Unmounted again: the localized data text keeps the count and reveal works.
  await scrollTranscriptToBottom(page);
  await expect.poll(async () => (await mountedRowKeys(page)).includes('notice:history')).toBe(false);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('1/1');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await mountedRowKeys(page)).includes('notice:history')).toBe(true);
  await expect(count).toHaveText('1/1');
  await expect
    .poll(async () => (await activeHighlightText(page)).some((text) => text.includes('更早的消息')))
    .toBe(true);
  await page.keyboard.press('Escape');
});

test('client interrupt notice counts the same mounted and unmounted', async ({ page, request }) => {
  await injectInterruptedRun(page, SESSION);
  const base = await baseDetail(request);
  const { items, turnIds } = virtualItems();
  await mockDetail(page, makeDetail(base, items, turnIds));
  await withCompact(page, false);
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list.virtualized')).toBeVisible();
  await expect.poll(async () => (await mountedRowKeys(page)).includes('turn:t-119')).toBe(true);
  expect(await mountedRowKeys(page)).not.toContain('notice:interrupt');

  const bar = await openFind(page);
  const input = bar.locator('.find-bar-input');
  const count = bar.locator('.find-bar-count');
  await input.fill('上次生成');
  await expect(count).toHaveText('1/1', { timeout: 10_000 });
  await expect.poll(async () => (await mountedRowKeys(page)).includes('notice:interrupt')).toBe(true);
  const interruptNotice = page.locator('.hm-notice.tone-warning[data-transcript-row="notice:interrupt"]');
  await expect(interruptNotice).toHaveText('上次生成因服务端重启中断');
  expect(
    await interruptNotice.evaluate((element) => ({
      role: element.getAttribute('role'),
      live: element.getAttribute('aria-live'),
    })),
  ).toEqual({ role: null, live: null });
  await expect.poll(async () => (await activeHighlightText(page)).some((text) => text.includes('上次生成'))).toBe(true);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('1/1');

  await scrollTranscriptToBottom(page);
  await expect.poll(async () => (await mountedRowKeys(page)).includes('notice:interrupt')).toBe(false);
  await page.waitForTimeout(400);
  await expect(count).toHaveText('1/1');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await mountedRowKeys(page)).includes('notice:interrupt')).toBe(true);
  await expect(count).toHaveText('1/1');
  await expect.poll(async () => (await activeHighlightText(page)).some((text) => text.includes('上次生成'))).toBe(true);
  await page.keyboard.press('Escape');
});
