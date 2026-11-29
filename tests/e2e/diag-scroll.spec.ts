import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';

const TOKEN_QUERY = `?token=${encodeURIComponent(readToken())}`;
const LONG_SESSION = SESSION_IDS.scroll;

interface VisibleRow {
  key: string;
  top: number;
}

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
      .map((row) => ({ key: row.dataset.timelineKey!, top: row.getBoundingClientRect().top - viewport.top }));
  });
}

async function scrollTranscriptUp(page: Page, distance = 360): Promise<void> {
  await page.locator('.messages').evaluate((node, d) => {
    const element = node as HTMLElement;
    element.scrollTop = Math.max(0, element.scrollTop - d);
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  }, distance);
}

async function requestOlderPage(page: Page): Promise<void> {
  await page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    element.scrollTop = 0;
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  });
}

function distanceToBottom(page: Page): Promise<number> {
  return page.locator('.messages').evaluate((node) => {
    const element = node as HTMLElement;
    return Math.round(element.scrollHeight - element.clientHeight - element.scrollTop);
  });
}

async function openLongSession(page: Page): Promise<void> {
  await page.goto(`/session/${LONG_SESSION}${TOKEN_QUERY}`);
  await page.waitForSelector('.messages', { timeout: 30_000 });
  await expect.poll(() => distanceToBottom(page), { timeout: 30_000 }).toBeLessThanOrEqual(2);
  await page.waitForTimeout(500);
}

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

/** Start recording every layout change of the transcript list, per frame. */
async function startSampler(page: Page): Promise<void> {
  await page.evaluate(() => {
    const log: unknown[] = [];
    let last = '';
    let frames = 0;
    const sample = () => {
      frames += 1;
      const scroller = document.querySelector('.messages') as HTMLElement | null;
      if (!scroller) {
        if (last !== 'none') {
          last = 'none';
          log.push({ t: Math.round(performance.now()), none: true });
        }
        if (frames < 1200) requestAnimationFrame(sample);
        return;
      }
      const top = scroller.getBoundingClientRect().top;
      const rows = [...scroller.querySelectorAll<HTMLElement>('.message-list > *')].slice(0, 80).map((el) => {
        const r = el.getBoundingClientRect();
        return {
          c: el.className,
          k: String(el.dataset.timelineKey ?? el.dataset.itemId ?? el.dataset.turnId ?? ''),
          top: Math.round((r.top - top) * 100) / 100,
          h: Math.round(r.height * 100) / 100,
        };
      });
      const state = JSON.stringify({ st: scroller.scrollTop, sh: scroller.scrollHeight, ch: scroller.clientHeight, rows });
      if (state !== last) {
        last = state;
        log.push({ t: Math.round(performance.now()), st: scroller.scrollTop, sh: scroller.scrollHeight, ch: scroller.clientHeight, rows });
      }
      if (frames < 1200) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    (window as unknown as { __diagLog: () => unknown[] }).__diagLog = () => log;
  });
}

async function readSampler(page: Page): Promise<unknown[]> {
  return page.evaluate(() => (window as unknown as { __diagLog: () => unknown[] }).__diagLog());
}

function visibleState(page: Page) {
  return page.locator('.messages').evaluate((node) => {
    const scroller = node as HTMLElement;
    const top = scroller.getBoundingClientRect().top;
    const rows = [...scroller.querySelectorAll<HTMLElement>('.message-list [data-timeline-key]')]
      .slice(0, 10)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { key: el.dataset.timelineKey, top: r.top - top, h: r.height, cls: el.className };
      });
    const turns = [...scroller.querySelectorAll<HTMLElement>('[data-turn-id]')].slice(0, 6).map((el) => {
      const r = el.getBoundingClientRect();
      return { turn: el.dataset.turnId, top: r.top - top, h: r.height };
    });
    const digests = [...scroller.querySelectorAll<HTMLElement>('.turn-digest, .turn-running')].slice(0, 6).map((el) => {
      const r = el.getBoundingClientRect();
      return { cls: el.className, top: r.top - top, h: r.height, text: el.textContent?.slice(0, 12) };
    });
    return {
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      rows,
      turns,
      digests,
    };
  });
}

test('diag returning from another tab', async ({ page }) => {
  test.setTimeout(120_000);
  await openLongSession(page);
  await scrollTranscriptUp(page);
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);
  const before = await visibleState(page);
  console.log('DIAG-BEFORE', JSON.stringify({ anchor, before }));
  await startSampler(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.waitForURL(/\/settings/, { timeout: 10_000 });
  await page.getByRole('button', { name: '会话', exact: true }).click();
  await page.waitForSelector('.messages', { timeout: 10_000 });
  await page.waitForTimeout(500);
  console.log('DIAG-EARLY', JSON.stringify({ log: await readSampler(page), state: await visibleState(page) }));
  await page.waitForTimeout(2500);
  console.log('DIAG-AFTER', JSON.stringify({ anchor, log: await readSampler(page) }));
  console.log('DIAG-END', JSON.stringify({ after: await visibleState(page) }));
});

test('diag older page', async ({ page }) => {
  test.setTimeout(120_000);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/sessions/**', async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has('before')) return route.continue();
    await gate;
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  await openLongSession(page);
  const more = await page.locator('.message-list').getAttribute('data-has-more-before');
  console.log('DIAG-MORE', more);
  if (more !== 'true') return;
  await requestOlderPage(page);
  await page.waitForSelector('.chat-pane-inner > .older-loading', { timeout: 10_000 });
  await settleVisibleRows(page);
  const anchor = await visibleRows(page);
  const before = await visibleState(page);
  console.log('DIAG-BEFORE', JSON.stringify({ anchor, before }));
  await startSampler(page);
  release();
  await expect(page.locator('.message-list')).toHaveAttribute('data-loading-older', 'false', { timeout: 20_000 });
  await page.waitForTimeout(300);
  console.log('DIAG-EARLY', JSON.stringify({ log: await readSampler(page), state: await visibleState(page) }));
  await page.waitForTimeout(2500);
  console.log('DIAG-AFTER', JSON.stringify({ anchor, log: await readSampler(page) }));
  console.log('DIAG-END', JSON.stringify({ after: await visibleState(page) }));
});
