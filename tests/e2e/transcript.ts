import { expect, type Page } from '@playwright/test';

const SCROLLER = '.messages';
const LIST = '.message-list';

interface OlderState {
  hasMore: boolean;
  loading: boolean;
  rows: number;
}

/**
 * The transcript's own view of the background load, read without waiting.
 *
 * Older pages are fetched as the reader scrolls up, so there is no button to
 * poll: the list exposes `data-has-more-before` / `data-loading-older`, and the
 * row count tells whether the last request landed. A locator action would wait
 * for the element to be attached; `evaluate` answers immediately, which is what
 * a loop over "did anything change" needs.
 */
function olderState(page: Page): Promise<OlderState> {
  return page.locator(LIST).evaluate((node) => ({
    hasMore: node.getAttribute('data-has-more-before') === 'true',
    loading: node.getAttribute('data-loading-older') === 'true',
    rows: node.querySelectorAll('.message-anchor').length,
  }));
}

/**
 * Ask for the next page the way a reader does: a wheel toward the top of the
 * transcript. The app listens on wheel (and touch) because the browser reports
 * the intent before it moves the scroller, and a page prepended at the very top
 * produces no further scroll event.
 */
function scrollUp(page: Page): Promise<void> {
  return page.locator(SCROLLER).evaluate((node) => {
    node.scrollTop = 0;
    node.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
  });
}

/**
 * Load the whole transcript before asserting on its shape.
 *
 * The first page is capped (row limit + byte budget), so a long conversation
 * opens with only its newest rows; scrolling up keeps pulling older pages until
 * `hasMoreBefore` turns false. Tests that count rows or look for the compact
 * boundary must do this first, or they assert against a partial page.
 */
export async function loadWholeTranscript(page: Page): Promise<void> {
  await expect(page.locator(LIST)).toBeVisible();
  for (let guard = 0; guard < 200; guard += 1) {
    const state = await olderState(page);
    if (!state.hasMore) return;
    if (state.loading) {
      await page.waitForTimeout(100);
      continue;
    }
    await scrollUp(page);
    // One page at a time: a wheel while a request is in flight is a no-op, and
    // the next iteration would then loop on the same cursor. The wheel is
    // repeated on every poll because the first one can land while the session
    // is still restoring its scroll position, which the app ignores.
    await expect
      .poll(
        async () => {
          const next = await olderState(page);
          if (next.hasMore && !next.loading) await scrollUp(page);
          return !next.loading && (!next.hasMore || next.rows > state.rows);
        },
        { timeout: 20_000, intervals: [250, 500, 1000] },
      )
      .toBe(true);
  }
  throw new Error('transcript still reports older pages after 200 loads');
}

/**
 * Open every finished turn the reader can see.
 *
 * Concise and standard fold a finished turn behind its digest; detailed keeps
 * it open, so this is a no-op there. Specs that assert on the process rows must
 * first ask for the timeline the way a reader does; the helper leaves the
 * groups themselves as the level placed them.
 */
export async function openAllTurns(page: Page): Promise<void> {
  await expect(page.locator('.focus-group').first()).toBeVisible();
  const folded = page.locator('.turn-digest[aria-expanded="false"]');
  for (let guard = 0; guard < 500; guard += 1) {
    const remaining = await folded.count();
    if (remaining === 0) return;
    // Dispatch the click without scrolling: these opens are setup, not the
    // reader gesture a spec is measuring. The locator re-resolves after the
    // state change, so confirm the click by the folded count instead.
    await folded.first().evaluate((node) => (node as HTMLElement).click());
    await expect.poll(() => folded.count()).toBeLessThan(remaining);
  }
  throw new Error('turns still folded after 500 opens');
}

/** Open every process group on screen, after `openAllTurns`. */
export async function openAllProcessGroups(page: Page): Promise<void> {
  const closed = page.locator('.turn-segment-head[aria-expanded="false"]');
  for (let guard = 0; guard < 1000; guard += 1) {
    const remaining = await closed.count();
    if (remaining === 0) return;
    await closed.first().evaluate((node) => (node as HTMLElement).click());
    await expect.poll(() => closed.count()).toBeLessThan(remaining);
  }
  throw new Error('process groups still closed after 1000 opens');
}
