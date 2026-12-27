import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';
import { withCompact } from './display';
import { SESSION_IDS } from './corpus';

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const LONG_SESSION = SESSION_IDS.scroll;
/** Two messages: the transcript never exceeds the viewport. */
const SHORT_SESSION = SESSION_IDS.short;

interface ScrollState {
  top: number;
  floor: number;
  pills: number;
}

function scrollState(page: Page): Promise<ScrollState> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    return {
      top: Math.round(element.scrollTop),
      floor: Math.round(element.scrollHeight - element.clientHeight),
      pills: document.querySelectorAll('.scroll-bottom').length,
    };
  });
}

function distanceToBottom(page: Page): Promise<number> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    return Math.round(element.scrollHeight - element.clientHeight - element.scrollTop);
  });
}

/**
 * Leave the followed bottom with the same intent a wheel creates. The
 * transcript detaches on the gesture, not on the scroll event, so the wheel
 * must be dispatched in the same task as the movement.
 */
function scrollTranscriptUp(page: Page, distance = 360): Promise<void> {
  return page.locator('.messages').evaluate((node, d) => {
    const element = node as HTMLElement;
    element.scrollTop = Math.max(0, element.scrollTop - d);
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  }, distance);
}

function scrollTranscriptToBottom(page: Page): Promise<void> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = element.scrollHeight;
  });
}

/** A keyed row visible in the viewport, and its offset from the scroller top. */
interface VisibleRow {
  key: string;
  top: number;
}

/**
 * The rows the reader can see, keyed by their timeline node, and their offsets
 * from the scroller top. The checks watch the visible content itself instead of
 * the row the app chooses to anchor on, so they do not repeat its rule.
 */
function visibleRows(page: Page): Promise<VisibleRow[]> {
  return page.locator('.messages').evaluate((node) => {
    const scroller = node as HTMLElement;
    const viewport = scroller.getBoundingClientRect();
    return [...scroller.querySelectorAll<HTMLElement>('.message-list [data-timeline-key]')]
      .filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > viewport.top && rect.top < viewport.bottom;
      })
      .slice(0, 8)
      .map((row) => ({
        key: row.dataset.timelineKey!,
        top: row.getBoundingClientRect().top - viewport.top,
      }));
  });
}

/** Current offsets of the named rows; null when the row no longer exists. */
function rowTops(page: Page, keys: string[]): Promise<Array<number | null>> {
  return page.locator('.messages').evaluate((node, wanted) => {
    const scroller = node as HTMLElement;
    const top = scroller.getBoundingClientRect().top;
    return wanted.map((key) => {
      const row = scroller.querySelector<HTMLElement>(`[data-timeline-key="${CSS.escape(key)}"]`);
      return row ? row.getBoundingClientRect().top - top : null;
    });
  }, keys);
}

/**
 * Let rows at a new scroll position measure before recording a baseline.
 * Placeholder heights become real in the frames after a jump; a baseline taken
 * before that would blame the prepend for a shift that happened beforehand.
 */
async function settleVisibleRows(page: Page): Promise<void> {
  let previous = '';
  await expect
    .poll(
      async () => {
        const rows = await visibleRows(page);
        const sample = JSON.stringify(rows.map((row) => [row.key, Math.round(row.top * 100)]));
        const settled = sample === previous;
        previous = sample;
        return settled;
      },
      { timeout: 5_000, intervals: [80, 120, 160, 200] },
    )
    .toBe(true);
}

/**
 * Wait for the transcript offset and content height to hold still across three
 * samples.
 *
 * A nav jump re-aligns its target after the smooth scroll stops: rows that
 * measured late move it, and the settle pass writes the correction. A fixed
 * wait for "the animation" races that write, and a late correction then looks
 * like a second party moving the viewport. Waiting for the height as well as
 * the offset also covers an older page / first page whose placeholders measure
 * after they mount.
 */
async function settleScroll(page: Page, timeout = 8_000): Promise<void> {
  let previous = '';
  let still = 0;
  await expect
    .poll(
      async () => {
        const { top, floor } = await scrollState(page);
        const sample = `${top}:${floor}`;
        still = sample === previous ? still + 1 : 0;
        previous = sample;
        return still;
      },
      { timeout, intervals: [100] },
    )
    .toBeGreaterThanOrEqual(3);
}

/**
 * Wait until the reader's row has held its offset for three samples.
 *
 * The app re-applies the anchor while placeholders above the viewport measure,
 * so the offset can leave and come back inside that window; what must hold is
 * the position it settles on. Sampling a fixed window instead fails on the
 * machine whose correction lands late, and one good frame is not enough: the
 * next correction would move the row after the assertion already passed.
 */
async function expectReadingPositionSettles(page: Page, anchor: VisibleRow[], timeout = 10_000): Promise<void> {
  expect(anchor.length).toBeGreaterThan(0);
  let still = 0;
  await expect
    .poll(
      async () => {
        const tops = await rowTops(
          page,
          anchor.map((row) => row.key),
        );
        const index = tops.findIndex((top) => top !== null);
        const current = index < 0 ? null : tops[index];
        const expected = index < 0 ? undefined : anchor[index];
        if (current === null || current === undefined || expected === undefined) {
          still = 0;
          return still;
        }
        const delta = Math.round(current - expected.top);
        still = Math.abs(delta) <= 2 ? still + 1 : 0;
        return still;
      },
      {
        timeout,
        intervals: [100],
        message: 'the row under the viewport top did not settle back to where it started',
      },
    )
    .toBeGreaterThanOrEqual(3);
}

/** The first row of the loaded window; a prepended page would replace it. */
function firstItemId(page: Page): Promise<string | null> {
  return page
    .locator('.messages')
    .evaluate(
      (node) =>
        (node as HTMLElement).querySelector<HTMLElement>('.message-list [data-item-id]')?.dataset.itemId ?? null,
    );
}

/** Every mounted transcript row id, for telling a no-op page from a dropped one. */
function itemIds(page: Page): Promise<string[]> {
  return page
    .locator('.message-list [data-item-id]')
    .evaluateAll((nodes) =>
      nodes.flatMap((node) => ((node as HTMLElement).dataset.itemId ? [(node as HTMLElement).dataset.itemId!] : [])),
    );
}

/** Rendered timeline rows; a prepended page adds rows to the window. */
function timelineRowCount(page: Page): Promise<number> {
  return page
    .locator('.messages')
    .evaluate((node) => (node as HTMLElement).querySelectorAll('.message-list [data-timeline-key]').length);
}

/** Ask for the page above the loaded window the way a reader does. */
function requestOlderPage(page: Page): Promise<void> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  });
}

/**
 * Hold older-page responses until the returned release is called. The item
 * count of the last held page tells a test whether this machine's long session
 * actually has rows above the first page, instead of leaving it to wait for a
 * page the server sends empty.
 */
async function holdOlderPages(page: Page): Promise<{
  release: () => void;
  delayed: () => number;
  lastPageIds: () => string[];
  lastPageRows: () => { id: string; kind: string }[];
}> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let delayed = 0;
  let lastPageIds: string[] = [];
  let lastPageRows: { id: string; kind: string }[] = [];
  await page.route('**/api/sessions/**', async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has('before')) return route.continue();
    delayed += 1;
    await gate;
    const response = await route.fetch();
    try {
      const body = (await response.json()) as { items?: { id?: unknown; kind?: unknown }[] };
      const rows = Array.isArray(body.items)
        ? body.items.flatMap((item) =>
            typeof item.id === 'string' && typeof item.kind === 'string' ? [{ id: item.id, kind: item.kind }] : [],
          )
        : [];
      lastPageIds = rows.map((row) => row.id);
      lastPageRows = rows;
    } catch {
      lastPageIds = [];
      lastPageRows = [];
    }
    await route.fulfill({ response });
  });
  return { release, delayed: () => delayed, lastPageIds: () => lastPageIds, lastPageRows: () => lastPageRows };
}

async function openLongSession(page: Page): Promise<void> {
  await page.goto(`/session/${LONG_SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible();
  await expect.poll(async () => (await scrollState(page)).floor, { timeout: 30_000 }).toBeGreaterThan(200);
  // A conversation the reader has not left starts at its newest row.
  await expect.poll(() => distanceToBottom(page), { timeout: 15_000 }).toBeLessThanOrEqual(2);
  await expect(page.locator('.scroll-bottom')).toHaveCount(0);
  // The first page keeps measuring rows after it mounts (placeholder heights
  // become real ones). Let that finish before a test moves the window, or the
  // anchor captured for an older page races the first page's own layout.
  await settleScroll(page);
  await expect.poll(() => distanceToBottom(page), { timeout: 5_000 }).toBeLessThanOrEqual(2);
}

/**
 * Older-page behaviour needs history above the first page. The suite runs
 * against whatever sessions exist on this machine; when the local long session
 * already includes all of its history there is nothing to prepend, and the
 * test would wait forever for a page the server will not send. Skip with the
 * reason instead of weakening the assertions.
 */
async function skipWithoutOlderPages(page: Page): Promise<void> {
  const more = await page.locator('.message-list').getAttribute('data-has-more-before');
  test.skip(more !== 'true', '本地长会话没有更早页可加载');
}

/**
 * Leaving the chat pane for settings unmounts the scroller without changing
 * the session. The remembered row has to be read again when the transcript
 * comes back; a memory keyed only on `activeSessionId` used to reopen at the
 * newest row.
 */
test('returning from another tab restores the reading position', async ({ page }) => {
  await openLongSession(page);

  await scrollTranscriptUp(page);
  await expect(page.locator('.scroll-bottom')).toBeVisible();
  const before = await scrollState(page);
  expect(before.top).toBeLessThan(before.floor - 100);
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);
  expect(anchor.length).toBeGreaterThan(0);

  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page).toHaveURL(/\/settings/);
  await expect(page.locator('.messages')).toHaveCount(0);

  await page.getByRole('button', { name: '会话', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/session/${LONG_SESSION}`));
  await expect(page.locator('.messages')).toBeVisible();

  // The reading position is the row under the viewport top, not the pixel
  // offset: rows above it can finish measuring while the pane is unmounted.
  await expectReadingPositionSettles(page, anchor, 15_000);
  // Content still exists below the viewport, so the return button stays.
  await expect(page.locator('.scroll-bottom')).toBeVisible();
});

/**
 * The counterpart: a conversation that was being followed has no remembered
 * position, so coming back must land on the newest row instead of reviving a
 * stale offset.
 */
test('returning from another tab keeps following the newest row', async ({ page }) => {
  await openLongSession(page);

  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page).toHaveURL(/\/settings/);
  await page.getByRole('button', { name: '会话', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/session/${LONG_SESSION}`));
  await expect(page.locator('.messages')).toBeVisible();

  await expect.poll(() => distanceToBottom(page), { timeout: 15_000 }).toBeLessThanOrEqual(2);
  await expect(page.locator('.scroll-bottom')).toHaveCount(0);
});

/**
 * The reading position belongs to the sitting, not to the conversation: a
 * reload or app restart forgets it. Panel layout is stored separately and is
 * the only thing that survives.
 */
test('a reload opens the conversation at the newest row', async ({ page }) => {
  await openLongSession(page);

  await scrollTranscriptUp(page);
  await expect(page.locator('.scroll-bottom')).toBeVisible();
  expect(await distanceToBottom(page)).toBeGreaterThan(100);

  await page.reload();
  await expect(page.locator('.messages')).toBeVisible();
  await expect
    .poll(
      async () => {
        const state = await scrollState(page);
        // Ignore the empty scroller before the first page lands.
        return state.floor > 200 ? state.floor - state.top : 999;
      },
      { timeout: 30_000 },
    )
    .toBeLessThanOrEqual(2);
  await expect(page.locator('.scroll-bottom')).toHaveCount(0);
});

/**
 * A transcript that fits the viewport has nothing to return to. An upward
 * wheel used to detach here as well, stranding the next streamed row below the
 * fold and showing a button that could not do anything.
 */
test('a transcript that cannot scroll never shows the return button', async ({ page }) => {
  await page.goto(`/session/${SHORT_SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible();
  await expect.poll(async () => (await scrollState(page)).floor, { timeout: 15_000 }).toBeLessThanOrEqual(1);

  await page.locator('.messages').hover();
  await page.mouse.wheel(0, -320);
  await page.waitForTimeout(300);

  const state = await scrollState(page);
  expect(state.top).toBe(0);
  await expect(page.locator('.scroll-bottom')).toHaveCount(0);
});

/**
 * Not every way of leaving the tail goes through the transcript's own gesture
 * handlers: a native ⌘F match, a focused control, a selection autoscroll, and
 * anything else that scrolls from outside move the scroller with no wheel,
 * touch or key event of its own. The scroll event that reports the move is
 * the only evidence, and it must detach — the next streamed token would
 * otherwise pin the reader back to the newest row.
 */
test('a programmatic scroll away from the bottom is not pulled back', async ({ page }) => {
  await openLongSession(page);
  const size = page.viewportSize()!;
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = Math.max(0, element.scrollTop - 400);
  });
  await expect(page.locator('.scroll-bottom')).toBeVisible();
  const before = await scrollState(page);
  expect(before.top).toBeLessThan(before.floor - 100);
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);

  // A resize pins only while the transcript is still following the tail. The
  // scroll offset can still change when a placeholder above the reader
  // measures; what must not move is the row the reader is looking at.
  await page.setViewportSize({ width: size.width, height: size.height + 100 });
  await expectReadingPositionSettles(page, anchor);
});

/**
 * With a live run every streamed token pins the transcript and leaves a scroll
 * event behind within a pixel of the floor. A click on the rail detaches, but
 * that echo used to re-arm following: the next token pinned the viewport back,
 * the jump's own correction pushed it up again, and the two fought. The jump
 * must survive the echo and stay where it landed.
 */
test('a jump from the bottom is not pulled back by the pin echo', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLongSession(page);
  // The click and the echo share one task, the way a live pin's scroll event
  // arrives next to the click: the jump's first frame has not run yet. A tick
  // in the middle of the loaded window keeps the destination away from both
  // ends: the newest row would pin below it, and the oldest tick sits at the
  // older-page edge, where prefetching and prepending are a separate contract.
  const jumpStartedAt = Date.now();
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    const ticks = document.querySelectorAll<HTMLElement>('.message-tick');
    ticks[Math.floor(ticks.length / 2)]?.click();
    element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 1);
  });
  // The jump has to leave the tail before "still" means anything: waiting for
  // stillness alone would accept the echo's own landing if the first frame of
  // the jump ran late.
  await expect
    .poll(
      async () => {
        const { top, floor } = await scrollState(page);
        return floor - top;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThan(100);
  // The jump can keep correcting until its 3s destination lease expires
  // (App.tsx `DESTINATION_LEASE_MS`), including an 80ms correction cadence at
  // the end. Waiting for stillness alone can land between two corrections and
  // then blame the resize for the last one, so wait out the lease before
  // recording where the jump landed.
  await expect
    .poll(() => Date.now() - jumpStartedAt, { timeout: 10_000, intervals: [100] })
    .toBeGreaterThanOrEqual(3_200);
  await settleScroll(page);
  const landed = await scrollState(page);
  const landedAnchor = await visibleRows(page);
  expect(landedAnchor.length).toBeGreaterThan(0);
  // A resize pins only while the transcript is still following the tail.
  await page.locator('.messages').evaluate(() => {
    window.dispatchEvent(new Event('resize'));
  });
  // What must hold is the row the reader is looking at. `scrollTop` can shift
  // when a placeholder above the viewport measures, which is not the pin.
  await expectReadingPositionSettles(page, landedAnchor, 5_000);

  // The first question sits above the loaded tail.
  expect(landed.floor - landed.top).toBeGreaterThan(100);
});

/**
 * A reader selecting text in the transcript owns the offset. A streamed pin
 * (here reproduced by a viewport resize, which also pins) must not move the
 * selection out from under them; the return pill is the way back.
 */
test('a transcript selection is not pulled to the bottom by a pin', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openLongSession(page);
  const selected = await page.evaluate(() => {
    const text = document.querySelector('.message-list p');
    if (!text?.firstChild) return false;
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return selection !== null && !selection.isCollapsed;
  });
  expect(selected).toBe(true);
  const anchor = await visibleRows(page);
  expect(anchor.length).toBeGreaterThan(0);

  await page.setViewportSize({ width: 1440, height: 820 });
  await expectReadingPositionSettles(page, anchor, 5_000);
  await expect(page.locator('.scroll-bottom')).toHaveCount(1);

  // The explicit return is still allowed, and following resumes after it.
  await page.locator('.scroll-bottom').click();
  await expect.poll(() => distanceToBottom(page), { timeout: 10_000 }).toBeLessThanOrEqual(2);
});

/**
 * A nav jump asks for a smooth scroll; the reader's reduced-motion preference
 * turns every explicit destination into an instant write. The probe records
 * the behavior of each `scrollTo`, so this proves the branch instead of only
 * checking where the viewport ended up.
 */
test('a nav jump respects prefers-reduced-motion', async ({ page }) => {
  await page.addInitScript(() => {
    const store = window as unknown as { __scrollBehaviors: unknown[] };
    store.__scrollBehaviors = [];
    const original = Element.prototype.scrollTo;
    Element.prototype.scrollTo = function (this: Element, ...args: unknown[]) {
      store.__scrollBehaviors.push((args[0] as ScrollToOptions | undefined)?.behavior);
      return (original as (...callArgs: unknown[]) => void).apply(this, args);
    } as typeof Element.prototype.scrollTo;
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openLongSession(page);
  await page.locator('.message-tick').first().click();
  await page.waitForTimeout(600);
  expect(
    await page.evaluate(() => (window as unknown as { __scrollBehaviors: unknown[] }).__scrollBehaviors),
  ).not.toContain('smooth');

  // Control run: without the preference the same click does animate.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.reload();
  await expect(page.locator('.messages')).toBeVisible();
  await expect.poll(async () => (await scrollState(page)).floor, { timeout: 30_000 }).toBeGreaterThan(200);
  await page.locator('.message-tick').first().click();
  await page.waitForTimeout(600);
  expect(
    await page.evaluate(() => (window as unknown as { __scrollBehaviors: unknown[] }).__scrollBehaviors),
  ).toContain('smooth');
});

/**
 * Closing a folded turn shrinks the list. That is a layout change, not a
 * reader gesture: the transcript has to stay pinned to the newest row. Only
 * opening a fold (the reader asking to see more) may detach.
 */
test('closing a folded turn at the bottom keeps following', async ({ page }) => {
  const restore = await withCompact(page, true);
  try {
    await openLongSession(page);

    const digest = page.locator('.turn-digest').last();
    await expect(digest).toBeVisible();
    if ((await digest.getAttribute('aria-expanded')) === 'true') {
      await digest.click();
      await expect(digest).toHaveAttribute('aria-expanded', 'false');
    }

    // Opening is a reader intent: it may stop following.
    await digest.click();
    await expect(digest).toHaveAttribute('aria-expanded', 'true');
    await scrollTranscriptToBottom(page);
    await expect.poll(() => distanceToBottom(page), { timeout: 15_000 }).toBeLessThanOrEqual(2);
    await expect(page.locator('.scroll-bottom')).toHaveCount(0);

    // Closing must not.
    await digest.click();
    await expect(digest).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => distanceToBottom(page), { timeout: 15_000 }).toBeLessThanOrEqual(2);
    await expect(page.locator('.scroll-bottom')).toHaveCount(0);
  } finally {
    await restore();
  }
});

/**
 * Older pages load with a quiet top-edge status that overlays the transcript:
 * no flow row and no layout change while a page is on the wire. The list still
 * exposes the data attribute, and the overlay has no failure button while
 * loading.
 */
test('the older-page loading state does not change the transcript layout', async ({ page }) => {
  const held = await holdOlderPages(page);
  await openLongSession(page);
  await skipWithoutOlderPages(page);

  const listHeight = () => page.locator('.message-list').evaluate((node) => (node as HTMLElement).offsetHeight);
  const list = page.locator('.message-list');

  await requestOlderPage(page);
  await expect(list).toHaveAttribute('data-loading-older', 'true');
  expect(await held.delayed()).toBeGreaterThan(0);
  // Scrolling to the older edge lays out rows that were never in view, which
  // changes the list height on its own. Baseline after that settle so only the
  // loading state is under test.
  await page.waitForTimeout(400);
  const before = await listHeight();
  await expect(page.locator('.older-loading')).toHaveCount(0);
  await expect(page.locator('.older-entry[data-older-state="loading"]')).toBeVisible();
  await expect(page.locator('.older-entry button')).toHaveCount(0);
  expect(await listHeight()).toBe(before);

  held.release();
  await expect(list).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });
});

/**
 * Prepending a page changes where every row sits in the document, not where it
 * sits in the scroll content. The reader's row must therefore stay at the same
 * viewport offset, across the insert and the late layout that follows it.
 */
test('an older page keeps the reading position', async ({ page }) => {
  const held = await holdOlderPages(page);
  await openLongSession(page);
  await skipWithoutOlderPages(page);
  const idsBefore = await itemIds(page);
  const firstBefore = await firstItemId(page);
  await requestOlderPage(page);
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'true');
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);
  expect(anchor.length).toBeGreaterThan(0);

  held.release();
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', {
    timeout: 20_000,
  });
  const pageNewMessages = held
    .lastPageRows()
    .filter((row) => (row.kind === 'user' || row.kind === 'assistant') && !idsBefore.includes(row.id));
  test.skip(pageNewMessages.length === 0, '本机长会话的更早页只有已加载过的行');
  // The page was prepended, not dropped: the window's first row came from it.
  // Row counts are not proof here — folded turns merge the inserted rows into
  // the same timeline nodes.
  expect(await firstItemId(page)).not.toBe(firstBefore);

  // Sample while placeholders measure and images decode; the rows must end
  // where they started. The helper waits for the layout to stop re-aligning
  // instead of guessing how long this fixture's many internal rows take.
  await expectReadingPositionSettles(page, anchor);
});

/**
 * The server aligns pages to prompts, but a single turn can be longer than a
 * page. The next page then lands inside the turn the reader is already in: the
 * turn container starts at its digest and stays put while every body row below
 * the insertion moves. The row under the viewport top must be the anchor here,
 * not the container.
 */
test('an older page inside the same turn keeps the reading position', async ({ page }) => {
  const held = await holdOlderPages(page);
  await openLongSession(page);
  await skipWithoutOlderPages(page);
  const idsBefore = await itemIds(page);
  await requestOlderPage(page);
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'true');
  const firstBefore = await firstItemId(page);
  // Move into the turn body while the page is on the wire; the insert will
  // land above this row.
  await page.locator('.messages').evaluate((node) => {
    const scroller = node as HTMLElement;
    scroller.scrollTop = 800;
    scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
  });
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);
  expect(anchor.length).toBeGreaterThan(0);

  held.release();
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', {
    timeout: 20_000,
  });
  const pageNewMessages = held
    .lastPageRows()
    .filter((row) => (row.kind === 'user' || row.kind === 'assistant') && !idsBefore.includes(row.id));
  test.skip(pageNewMessages.length === 0, '本机长会话的更早页只有已加载过的行');
  expect(await firstItemId(page)).not.toBe(firstBefore);
  await expectReadingPositionSettles(page, anchor);
});

test('a second older page also keeps the reading position', async ({ page }) => {
  await openLongSession(page);
  await skipWithoutOlderPages(page);

  await requestOlderPage(page);
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });
  await page.waitForTimeout(600);
  // A page large enough to cover the whole window leaves nothing more to ask
  // for; the merge itself is unit-tested, so there is no second insert here.
  if ((await page.locator('.message-list').getAttribute('data-has-more-before')) === 'false') return;

  // The first page moved the reader down into the content; ask again from the
  // new top and watch the same visible rows. The request is held so the insert
  // happens at a known scroll position.
  const held = await holdOlderPages(page);
  const rowsBefore = await timelineRowCount(page);
  await requestOlderPage(page);
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'true');
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);
  expect(anchor.length).toBeGreaterThan(0);
  held.release();
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', {
    timeout: 20_000,
  });

  await expect.poll(() => timelineRowCount(page), { timeout: 5_000 }).toBeGreaterThan(rowsBefore);
  await expectReadingPositionSettles(page, anchor);
});

/**
 * A page keeps settling after it arrives: placeholder rows measure, images
 * decode, highlighting rewrites spans. A wheel during that window is reader
 * intent, but it must not discard the anchor — growth above the viewport still
 * has to be compensated. The padding stands in for that late layout and is
 * applied right after the first compensation, inside the settle window.
 */
test('late layout after a wheel still keeps the reading position', async ({ page }) => {
  const held = await holdOlderPages(page);
  await openLongSession(page);
  await skipWithoutOlderPages(page);
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    const list = element.querySelector<HTMLElement>('.message-list');
    if (!list) throw new Error('no message list');
    const observer = new MutationObserver(() => {
      if (list.getAttribute('data-loading-older') !== 'false') return;
      observer.disconnect();
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
      list.style.paddingTop = '100px';
    });
    observer.observe(list, { attributes: true, attributeFilter: ['data-loading-older'] });
  });
  await requestOlderPage(page);
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'true');
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'true');
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);
  held.release();
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', {
    timeout: 20_000,
  });
  await expectReadingPositionSettles(page, anchor);
});

/**
 * A window too short to read above is filled by applying the page, but only a
 * reader still following the tail is pinned to it. A reader who scrolled up
 * inside that window owns the offset; the page is prepended under them. A tall
 * scrollport reproduces the short-window geometry, which the fixtures' own
 * sessions do not offer: their first page either fits or scrolls for thousands
 * of pixels.
 */
test('a reader above the tail in a short window is not pinned', async ({ page }) => {
  const held = await holdOlderPages(page);
  await openLongSession(page);
  await skipWithoutOlderPages(page);
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.style.flex = '0 0 auto';
    element.style.height = `${element.scrollHeight - 200}px`;
  });
  // Rows that enter the taller scrollport are measured for the first time, so
  // the content height changes after the first write. Re-settle the height
  // until the floor lands near 200px instead of trusting the pre-measure value.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.waitForTimeout(150);
    const adjusted = await page.locator('.messages').evaluate((node) => {
      const element = node as HTMLElement;
      const floor = element.scrollHeight - element.clientHeight;
      if (floor <= 240) return false;
      element.style.height = `${element.clientHeight + floor - 200}px`;
      return true;
    });
    if (!adjusted) break;
  }
  await expect.poll(async () => (await scrollState(page)).floor, { timeout: 5_000 }).toBeLessThanOrEqual(240);
  expect((await scrollState(page)).floor).toBeGreaterThan(2);

  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 10;
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => held.delayed()).toBeGreaterThan(0);
  const anchor = await visibleRows(page);
  held.release();
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', {
    timeout: 20_000,
  });
  // The page was prepended under the reader; it did not jump to the newest row.
  await expectReadingPositionSettles(page, anchor);
  expect(await distanceToBottom(page)).toBeGreaterThan(4);
});

/**
 * A page fetched while the reader was higher up is unwanted once they return to
 * the newest row: prepending it there would insert rows above a reader who is
 * looking at the tail.
 */
test('an older page is dropped when the reader returns to the bottom', async ({ page }) => {
  const held = await holdOlderPages(page);
  await openLongSession(page);
  await skipWithoutOlderPages(page);
  const rowsBefore = await timelineRowCount(page);
  const firstBefore = await firstItemId(page);

  await requestOlderPage(page);
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'true');
  expect(await held.delayed()).toBeGreaterThan(0);
  // Back to the tail while the response is still on the wire.
  await scrollTranscriptToBottom(page);
  await expect.poll(() => distanceToBottom(page), { timeout: 10_000 }).toBeLessThanOrEqual(2);

  held.release();
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', {
    timeout: 20_000,
  });
  // No rows were added and no older row became the window's first row: the
  // page was dropped.
  expect(await timelineRowCount(page)).toBe(rowsBefore);
  expect(await firstItemId(page)).toBe(firstBefore);
  await expect.poll(() => distanceToBottom(page), { timeout: 10_000 }).toBeLessThanOrEqual(2);
});

/**
 * A first page shorter than the viewport cannot be scrolled, so no scroll event
 * can ask for the rows above it. The app fills it by itself; the fetched page
 * belongs to that fill and must be applied, not discarded like a reader page.
 */
test('a short first page fills itself until the transcript scrolls', async ({ page }) => {
  let truncated = false;
  await page.route('**/api/sessions/**', async (route) => {
    const url = new URL(route.request().url());
    // Leave deltas and older pages to the real server.
    if (truncated || url.searchParams.has('before') || url.searchParams.has('after')) return route.continue();
    truncated = true;
    const response = await route.fetch();
    const body = (await response.json()) as { items?: { id: string }[] };
    const items = Array.isArray(body.items) ? body.items.slice(-2) : [];
    if (items.length === 0) return route.continue();
    await route.fulfill({
      response,
      json: { ...body, items, hasMoreBefore: true, before: items[0]!.id },
    });
  });

  await page.goto(`/session/${LONG_SESSION}${TOKEN_QUERY}`);
  await expect(page.locator('.messages')).toBeVisible();
  await expect.poll(async () => (await scrollState(page)).floor, { timeout: 30_000 }).toBeGreaterThan(240);
  // The fill follows the tail; the reader is still at the newest row.
  await expect.poll(() => distanceToBottom(page), { timeout: 15_000 }).toBeLessThanOrEqual(2);
  await expect(page.locator('.scroll-bottom')).toHaveCount(0);
});

/**
 * One upward gesture has to be enough. A page is measured in transcript rows,
 * and a folded turn can swallow hundreds of them, so a reader who scrolls to
 * the top used to wait for the next page again at every stop. The window now
 * fills itself until either the start is reached or a screen of loaded history
 * sits above the viewport.
 */
test('one upward gesture fills the history without a second one', async ({ page }) => {
  await openLongSession(page);
  await requestOlderPage(page);

  await expect
    .poll(
      async () =>
        page.locator('.messages').evaluate((node) => {
          const element = node as HTMLElement;
          const more = document.querySelector('.message-list')?.getAttribute('data-has-more-before');
          return more === 'false' || element.scrollTop >= element.clientHeight;
        }),
      { timeout: 30_000 },
    )
    .toBe(true);
});

test('a single jump to the top without a wheel loads history to the first marker', async ({ page }) => {
  let releaseOlder!: () => void;
  const olderGate = new Promise<void>((resolve) => {
    releaseOlder = resolve;
  });
  let holdNextOlder = true;
  const olderPages: { before: string | null; ids: string[]; hasMoreBefore: boolean }[] = [];
  await page.route('**/api/sessions/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== `/api/sessions/${LONG_SESSION}` || route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    if (url.searchParams.has('before') && holdNextOlder) {
      holdNextOlder = false;
      await olderGate;
    }
    const response = await route.fetch();
    if (url.searchParams.has('before')) {
      try {
        const body = (await response.json()) as { items?: { id?: unknown }[]; hasMoreBefore?: unknown };
        olderPages.push({
          before: url.searchParams.get('before'),
          ids: Array.isArray(body.items)
            ? body.items.flatMap((item) => (typeof item.id === 'string' ? [item.id] : []))
            : [],
          hasMoreBefore: body.hasMoreBefore === true,
        });
      } catch {
        /* non-detail response; leave it to the app */
      }
    }
    await route.fulfill({ response });
  });

  await openLongSession(page);
  await skipWithoutOlderPages(page);
  const firstBefore = await firstItemId(page);

  // No wheel intent: a bare scroll jump from the followed tail to the top must
  // detach the follow state and still request the older page.
  await page.locator('.messages').evaluate((node) => {
    (node as HTMLElement).scrollTop = 0;
  });
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'true', { timeout: 10_000 });
  releaseOlder();
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });
  expect(olderPages.length).toBeGreaterThan(0);
  expect(await firstItemId(page)).not.toBe(firstBefore);

  // Keep jumping to the top until the history is exhausted (first marker).
  for (let round = 0; round < 12; round += 1) {
    const more = await page.locator('.message-list').getAttribute('data-has-more-before');
    if (more !== 'true') break;
    const pagesBefore = olderPages.length;
    await page.locator('.messages').evaluate((node) => {
      (node as HTMLElement).scrollTop = 0;
    });
    await expect
      .poll(
        async () =>
          (await page.locator('.message-list').getAttribute('data-has-more-before')) === 'false' ||
          olderPages.length > pagesBefore,
        {
          timeout: 20_000,
        },
      )
      .toBe(true);
    await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });
  }
  await expect(page.locator('.message-list')).toHaveAttribute('data-has-more-before', 'false');
  const loadedIds = olderPages.flatMap((entry) => entry.ids);
  expect(loadedIds.length).toBeGreaterThan(0);
  expect(new Set(loadedIds).size).toBe(loadedIds.length);
  expect(olderPages.every((entry) => entry.ids.length > 0)).toBe(true);

  // Virtualization keeps the mounted transcript bounded and duplicate-free.
  const mountedIds = await itemIds(page);
  expect(new Set(mountedIds).size).toBe(mountedIds.length);
  expect(mountedIds.length).toBeLessThan(500);
});

/**
 * A failed older page leaves the manual retry entry. Pressing it while the
 * automatic cooldown is still active is an explicit retry and must reach the
 * server at once, not disappear into the cooldown guard.
 */
const FAILED_RETRY_COPY = [
  { locale: 'zh-CN', label: '加载失败，重试', action: 'enter' },
  { locale: 'en', label: 'Retry loading earlier messages', action: 'click' },
  { locale: 'zh-TW', label: '載入失敗，重試', action: 'enter' },
] as const;

for (const { locale, label, action } of FAILED_RETRY_COPY) {
  test(`a failed older page retries immediately (${locale})`, async ({ page }) => {
    await page.addInitScript(
      ({ key, locale }) => {
        localStorage.setItem(
          key,
          JSON.stringify({ version: 1, revision: Date.now(), source: 'e2e', values: { locale } }),
        );
      },
      { key: 'hermit.prefs.v1', locale },
    );
    await openLongSession(page);
    await skipWithoutOlderPages(page);

    let beforeRequests = 0;
    await page.route('**/api/sessions/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== `/api/sessions/${LONG_SESSION}` || !url.searchParams.has('before')) {
        await route.continue();
        return;
      }
      beforeRequests += 1;
      if (beforeRequests === 1) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'e2e older page failure' }),
        });
        return;
      }
      await route.continue();
    });

    const rowsBefore = await timelineRowCount(page);
    const firstBefore = await firstItemId(page);
    await requestOlderPage(page);
    await expect.poll(() => beforeRequests, { timeout: 10_000 }).toBe(1);

    const entry = page.locator('.older-entry button');
    await expect(entry).toBeVisible({ timeout: 10_000 });
    await expect(entry).toHaveText(label);
    await expect(entry).toHaveAttribute('aria-label', label);

    // The cooldown is 2s; one press right after the failure must still send.
    await entry.focus();
    const pressedAt = Date.now();
    if (action === 'enter') await page.keyboard.press('Enter');
    else await entry.click();
    await expect.poll(() => beforeRequests, { timeout: 1_500 }).toBe(2);
    expect(Date.now() - pressedAt).toBeLessThan(1_500);

    await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });
    await expect(entry).toHaveCount(0);
    await expect.poll(() => timelineRowCount(page), { timeout: 5_000 }).toBeGreaterThan(rowsBefore);
    expect(await firstItemId(page)).not.toBe(firstBefore);
  });
}

test.describe('phone transcript', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('an older page keeps the reading position on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/session/${LONG_SESSION}${TOKEN_QUERY}`);
    await expect(page.locator('.messages')).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await scrollState(page)).floor, { timeout: 30_000 }).toBeGreaterThan(200);
    await expect.poll(() => distanceToBottom(page), { timeout: 15_000 }).toBeLessThanOrEqual(2);
    await skipWithoutOlderPages(page);

    const held = await holdOlderPages(page);
    const rowsBefore = await timelineRowCount(page);
    await requestOlderPage(page);
    const list = page.locator('.message-list');
    await expect(list).toHaveAttribute('data-loading-older', 'true');
    await settleVisibleRows(page);
    const anchor = await visibleRows(page);
    expect(anchor.length).toBeGreaterThan(0);
    held.release();
    await expect(list).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });

    await expect.poll(() => timelineRowCount(page), { timeout: 5_000 }).toBeGreaterThan(rowsBefore);
    await expectReadingPositionSettles(page, anchor);
    // The page was applied, not dropped: the anchor correction moved the
    // scrollport down past the prepended rows.
    expect((await scrollState(page)).top).toBeGreaterThan(0);
  });
});
