import { test, expect, type APIRequestContext, type ElementHandle, type Page } from '@playwright/test';
import type { Block, SessionDetail } from '@hermit/protocol';
import { readToken } from './token';
import { withCompact } from './display';
import { openAllProcessGroups, openAllTurns } from './transcript';
import { SESSION_IDS } from './corpus';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const TIMELINE_SESSION = SESSION_IDS.timeline;
const PAGED_TIMELINE_SESSION = SESSION_IDS.pagedTimeline;
const NO_TOOL_SESSION = SESSION_IDS.noTool;

async function loadDetail(
  request: APIRequestContext,
  sessionId: string = TIMELINE_SESSION,
): Promise<SessionDetail | null> {
  const response = await request.get(`/api/sessions/${sessionId}`, { headers });
  if (!response.ok()) return null;
  return (await response.json()) as SessionDetail;
}

/**
 * A turn whose process is thinking only, with prose but no tool call. Compact
 * mode used to fold these into an empty shell: the digest was gated on tools,
 * and the preference closed the timeline, so the reply disappeared.
 */
function noToolTurn(detail: SessionDetail): { marker: string } | null {
  for (const turn of detail.turns ?? []) {
    const blocks = detail.items
      .filter((item) => item.turnId === turn.id)
      .flatMap((item) => (item.kind === 'assistant' ? item.blocks : []));
    if (blocks.some((block) => block.kind === 'tool')) continue;
    if (!blocks.some((block) => block.kind === 'thinking')) continue;
    const texts = blocks.filter(
      (block): block is Extract<Block, { kind: 'text' }> => block.kind === 'text' && Boolean(block.text.trim()),
    );
    if (texts.length === 0) continue;
    // Markdown drops its inline markers in the DOM; match the rendered text.
    const marker = texts[texts.length - 1].text
      .replace(/[`*_~]/g, '')
      .trim()
      .slice(0, 12);
    return { marker };
  }
  return null;
}

/**
 * Folding hides process only. A finished turn whose process is just thinking
 * keeps its digest, its prose and one summary per run; the thinking rows
 * themselves stay behind that summary.
 */
test('a turn without tool calls keeps its conclusion when compact', async ({ page, request }) => {
  const detail = await loadDetail(request, NO_TOOL_SESSION);
  test.skip(!detail, 'no-tool sample session not present');
  const turn = noToolTurn(detail!);
  test.skip(!turn, 'sample has no finished thinking-only turn with prose');

  const restore = await withCompact(page, true);
  try {
    await page.goto(`/session/${detail!.summary.id}${TOKEN_QUERY}`);
    await page.locator('.messages').waitFor();
    const group = page.locator('.focus-group').filter({ hasText: turn!.marker }).first();
    await expect(group).toBeVisible();
    await expect(group.locator('.turn-digest')).toBeVisible();
    // The timeline is always there now; compact folds the runs inside it, it
    // does not hide the prose the turn was built from.
    await expect(group.locator('.turn-timeline')).toContainText(turn!.marker);
    await expect(group.locator('.turn-segment.open')).toHaveCount(0);
    await expect(group.locator('.thinking-head')).toHaveCount(0);
  } finally {
    await restore();
  }
});

/**
 * Opening a folded turn near the bottom of the transcript. Both the browser's
 * scroll anchoring and the bottom pin used to keep the *content* still, so the
 * process grew upward, out of view: the reader had to scroll back up to find
 * where they had clicked. The header must stay put and the runs grow down.
 */
test('opening a turn at the bottom grows it downward from the header', async ({ page, request }) => {
  const detail = await loadDetail(request);
  test.skip(!detail, 'timeline sample session not present');

  const restore = await withCompact(page, true);
  try {
    await page.goto(`/session/${detail!.summary.id}${TOKEN_QUERY}`);
    await page.locator('.messages').waitFor();
    const digest = page.locator('.turn-digest').last();
    await expect(digest).toBeVisible();
    // Put the header itself above the composer: the turn's own prose now
    // follows it, so scrolling the transcript to its end would leave the
    // header far above the viewport. A wheel toward the top is also what
    // detaches the bottom pin.
    //
    // The session is still settling its remembered position when the first
    // page lands, and that restore can pull the scroller back to the top after
    // this runs; repeat until the header stays put.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await digest.evaluate((node) => {
        const scroller = node.closest('.messages') as HTMLElement;
        const top = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
        scroller.scrollTop = Math.max(0, top - (scroller.clientHeight - 320));
        scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      });
      await page.waitForTimeout(400);
      const placed = await digest.evaluate((node) => {
        const scroller = node.closest('.messages') as HTMLElement;
        const top = node.getBoundingClientRect().top;
        return top > 0 && top < scroller.clientHeight - 160;
      });
      if (placed) break;
    }

    // A click scrolls an off-screen target into view first, which would move
    // the reference point between the two measurements.
    expect(
      await digest.evaluate((node) => {
        const box = node.getBoundingClientRect();
        return box.top > 0 && box.bottom < window.innerHeight - 40;
      }),
    ).toBe(true);

    const group = page
      .locator('.focus-group')
      .filter({ has: page.locator('.turn-digest') })
      .last();
    // A folded turn shows no runs at all; opening it reveals them as rows.
    await expect(group.locator('.turn-segment')).toHaveCount(0);
    const before = (await digest.boundingBox())!;
    await digest.click();
    await expect(digest).toHaveAttribute('aria-expanded', 'true');
    await expect(group.locator('.turn-segment').first()).toBeVisible();
    await page.waitForTimeout(200);
    const after = (await digest.boundingBox())!;
    expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(2);

    const timeline = (await group.locator('.turn-timeline').boundingBox())!;
    expect(timeline.y).toBeGreaterThan(after.y);
  } finally {
    await restore();
  }
});

/** A screenshot result is not a reason to unfold the row it arrived in. */ test('image results stay folded until the reader opens the row', async ({
  page,
  request,
}) => {
  const detail = await loadDetail(request);
  test.skip(!detail, 'timeline sample session not present');

  const restore = await withCompact(page, false);
  try {
    await page.goto(`/session/${detail!.summary.id}${TOKEN_QUERY}`);
    await page.locator('.messages').waitFor();
    // This level keeps a finished turn open; open every group holding a call
    // before asserting what a result does once visible.
    await openAllTurns(page);
    await openAllProcessGroups(page);
    await expect(page.locator('.tool-card').first()).toBeVisible();
    await expect(page.locator('.tool-card.open')).toHaveCount(0);
    await expect(page.locator('.tool-images img')).toHaveCount(0);
  } finally {
    await restore();
  }
});

/**
 * Scrolling a thinking row into view can reach the older edge, and the
 * transcript then prefetches the previous page in the background. Wait for
 * that page to land and the row to hold still before hovering. The target is
 * pinned to the DOM node selected before the scroll: `.thinking-head` `.first()`
 * resolves by DOM order, so once an older page is prepended the locator names
 * an offscreen row above the viewport instead of the one being hovered.
 */
async function settleOlderLoad(page: Page, row: ElementHandle<Element>): Promise<void> {
  let previous = '';
  let still = 0;
  let loadingSeen = false;
  await expect
    .poll(
      async () => {
        const [list, target] = await Promise.all([
          page.locator('.message-list').evaluate((node) => ({
            hasMore: node.getAttribute('data-has-more-before'),
            loading: node.getAttribute('data-loading-older'),
            rows: node.querySelectorAll('[data-transcript-row]').length,
          })),
          row.evaluate((node) => {
            const box = node.getBoundingClientRect();
            return {
              connected: node.isConnected,
              key: node.closest('[data-transcript-row]')?.getAttribute('data-transcript-row') ?? '',
              top: Math.round(box.top),
              height: Math.round(box.height),
            };
          }),
        ]);
        const loading = list.loading === 'true';
        if (loading) loadingSeen = true;
        const ready = !loading && (list.hasMore === 'false' || loadingSeen);
        const sample = `${list.hasMore}:${list.rows}:${target.key}:${target.top}:${target.height}`;
        still = ready && sample === previous ? still + 1 : 0;
        previous = sample;
        return still;
      },
      { timeout: 15_000, intervals: [100] },
    )
    .toBeGreaterThanOrEqual(3);
}

/** Thinking rows behave like tool rows: text only, never a hover surface. */
test('thinking row hover deepens text without a surface', async ({ page, request }) => {
  const detail = await loadDetail(request, PAGED_TIMELINE_SESSION);
  test.skip(!detail, 'paged timeline sample session not present');

  const restore = await withCompact(page, false);
  try {
    await page.goto(`/session/${detail!.summary.id}${TOKEN_QUERY}`);
    await page.locator('.messages').waitFor();
    await openAllTurns(page);
    await openAllProcessGroups(page);
    const head = page.locator('.thinking-head').first();
    await expect(head).toBeVisible();
    // Pin before scrolling can prefetch an older page above it.
    const target = await head.elementHandle();
    expect(target).not.toBeNull();
    if (!target) return;
    await target.scrollIntoViewIfNeeded();
    await settleOlderLoad(page, target);
    const color = () =>
      target.evaluate((node) => {
        const title = node.querySelector('.thinking-title');
        return title ? getComputedStyle(title).color : null;
      });
    const resting = await color();
    await target.hover();
    await expect.poll(color).not.toBe(resting);
    expect(await target.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  } finally {
    await restore();
  }
});

/**
 * A background older page prepended while the pointer rests on a thinking row
 * must keep that row (same DOM node, same viewport position) and its hover
 * under the pointer. The `before` response is held so the prepend lands at a
 * known moment instead of racing the hover action.
 */
test('an older page prepended while hovering keeps the thinking row and its hover', async ({ page, request }) => {
  const detail = await loadDetail(request, PAGED_TIMELINE_SESSION);
  test.skip(!detail, 'paged timeline sample session not present');

  const restore = await withCompact(page, false);
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  try {
    let beforeRequests = 0;
    await page.route(
      (url) => url.pathname === `/api/sessions/${detail!.summary.id}`,
      async (route) => {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.searchParams.has('before')) {
          beforeRequests += 1;
          await gate;
        }
        await route.continue();
      },
    );
    await page.goto(`/session/${detail!.summary.id}${TOKEN_QUERY}`);
    await page.locator('.messages').waitFor();
    await openAllTurns(page);
    await openAllProcessGroups(page);
    const head = page.locator('.thinking-head').first();
    await expect(head).toBeVisible();
    await head.scrollIntoViewIfNeeded();
    await expect.poll(() => beforeRequests, { timeout: 10_000 }).toBe(1);

    const target = await head.elementHandle();
    expect(target).not.toBeNull();
    if (!target) return;
    const read = () =>
      target.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const title = node.querySelector('.thinking-title');
        const scroller = node.closest('.messages');
        return {
          top: Math.round(box.top),
          height: Math.round(box.height),
          color: title ? getComputedStyle(title).color : null,
          background: getComputedStyle(node).backgroundColor,
          scrollHeight: scroller?.scrollHeight ?? 0,
        };
      });
    const resting = (await read()).color;
    await target.hover();
    await expect.poll(async () => (await read()).color).not.toBe(resting);
    const hovered = await read();

    releaseGate();
    await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });
    await expect
      .poll(async () => (await read()).scrollHeight, { timeout: 10_000 })
      .toBeGreaterThan(hovered.scrollHeight);
    const after = await read();
    expect(Math.abs(after.top - hovered.top)).toBeLessThanOrEqual(2);
    expect(after.height).toBe(hovered.height);
    expect(after.color).toBe(hovered.color);
    expect(after.background).toBe('rgba(0, 0, 0, 0)');
  } finally {
    releaseGate();
    await restore();
  }
});

/**
 * On a touch screen there is no hover, so the group header cannot reveal its
 * affordance on hover. The inline caret has to be visible at rest; otherwise a
 * closed group looks like plain text with no way to open it. The category icon
 * stays as it is — the caret never replaces it.
 */
test.describe('touch input', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('a closed process group keeps its expand caret and icon on touch', async ({ page, request }) => {
    const detail = await loadDetail(request);
    test.skip(!detail, 'timeline sample session not present');

    const restore = await withCompact(page, true);
    try {
      await page.goto(`/session/${detail!.summary.id}${TOKEN_QUERY}`);
      await page.locator('.messages').waitFor();
      const digest = page.locator('.turn-digest').last();
      await expect(digest).toBeVisible();
      await digest.click();

      const group = page
        .locator('.focus-group')
        .filter({ has: page.locator('.turn-digest') })
        .last();
      const segment = group.locator('.turn-segment').first();
      await expect(segment).toBeVisible();
      // Standard opens group bodies by default; close one to check the closed
      // affordance the touch reader relies on.
      await expect(segment).toHaveClass(/\bopen\b/);
      await segment.locator('.turn-segment-head').click();
      await expect(segment).not.toHaveClass(/\bopen\b/);
      expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true);

      const opacity = (selector: string) =>
        segment
          .locator(selector)
          .first()
          .evaluate((node) => getComputedStyle(node).opacity);
      expect(await opacity('.turn-segment-caret')).toBe('1');
      // The leading glyph is part of the group's identity and stays visible in
      // every input mode; the touch branch must not drop it with the caret.
      await expect(segment.locator('.turn-segment-head .swap-leading').first()).toBeVisible();
    } finally {
      await restore();
    }
  });
});

/**
 * Group titles are summarized through a memo. Locale is runtime state, so a
 * switch in another window must recompute those titles in place: the rest of
 * the transcript already follows the new language.
 */
test('a language switch retitles open process groups without a reload', async ({ page, context, request }) => {
  const detail = await loadDetail(request);
  test.skip(!detail, 'timeline sample session not present');

  const restore = await withCompact(page, false);
  try {
    await page.goto(`/session/${detail!.summary.id}${TOKEN_QUERY}`);
    await page.locator('.messages').waitFor();
    // Group headers live inside the turn, so make sure the turns are open first.
    await openAllTurns(page);
    const labels = page.locator('.turn-segment-label');
    const beforeTexts = await labels.allTextContents();
    const index = beforeTexts.findIndex((text) => text.includes('执行了命令'));
    test.skip(index < 0, 'sample has no command group');
    const label = labels.nth(index);
    const before = beforeTexts[index];
    await expect(label).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __localeSwitchKeptDocument?: boolean }).__localeSwitchKeptDocument = true;
    });

    const settings = await context.newPage();
    await settings.goto(`/settings${TOKEN_QUERY}`);
    await settings.locator('.settings-nav-item').filter({ hasText: '通用' }).click();
    await settings.getByRole('combobox', { name: '界面语言' }).click();
    await settings.getByRole('option', { name: 'English' }).click();

    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(label).toContainText('Ran commands');
    await expect(label).not.toHaveText(before);
    expect(
      await page.evaluate(
        () => (window as unknown as { __localeSwitchKeptDocument?: boolean }).__localeSwitchKeptDocument === true,
      ),
    ).toBe(true);
    await settings.close();
  } finally {
    await restore();
  }
});

/**
 * Opening a tool or thinking row is a reading gesture. While the transcript
 * still follows the tail, the body grows under the row and the resize
 * observer used to re-pin the bottom on every frame, dragging the row out of
 * view. The row must stay where the reader clicked it, and the tail resumes
 * only when they land on the floor again.
 */
test('opening a tool or thinking row keeps the reader in place', async ({ page, request }) => {
  const detail = await loadDetail(request);
  test.skip(!detail, 'timeline sample session not present');

  const restore = await withCompact(page, false);
  try {
    await page.goto(`/session/${detail!.summary.id}${TOKEN_QUERY}`);
    await page.locator('.messages').waitFor();
    await openAllTurns(page);
    await openAllProcessGroups(page);
    // Start at the tail, where the bottom pin owns the offset.
    await page.locator('.messages').evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await page.waitForTimeout(300);

    for (const selector of ['.tool-head', '.thinking-head']) {
      const head = page.locator(selector).last();
      await expect(head).toBeVisible();
      // A programmatic scroll puts the row in view without the wheel gesture
      // that detaches the tail, so this keeps the follow state under test.
      await head.evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(300);
      const before = await head.evaluate((node) => {
        const scroller = node.closest('.messages') as HTMLElement;
        return { top: node.getBoundingClientRect().top, scrollTop: scroller.scrollTop };
      });
      await head.evaluate((node) => (node as HTMLElement).click());
      await expect(head).toHaveAttribute('aria-expanded', 'true');
      await page.waitForTimeout(350);
      const after = await head.evaluate((node) => {
        const scroller = node.closest('.messages') as HTMLElement;
        return { top: node.getBoundingClientRect().top, scrollTop: scroller.scrollTop };
      });
      expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);
      expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(2);
      // Fold it again for the next selector.
      await head.evaluate((node) => (node as HTMLElement).click());
      await page.waitForTimeout(350);
    }
  } finally {
    await restore();
  }
});
