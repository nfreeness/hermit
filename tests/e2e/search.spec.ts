import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import type { SessionDetail, SessionSummary } from '@hermit/protocol';
import { token } from './token';
import { loadWholeTranscript } from './transcript';

/** The app binds `mod` to Meta on macOS and Control elsewhere. */
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

const headers = { authorization: `Bearer ${token}` };

/**
 * The palette and the find bar share one idea: the query is plain text from
 * the transcript, not a command. These cover the two entry points and the
 * jump/flash the palette promises after Enter.
 */

/**
 * Open a session that actually has assistant text.
 *
 * The sidebar's first row changes as Claude writes jsonl, so "the first
 * session" is not a stable transcript to sample a query from. Pick one whose
 * detail has a text block, then deep-link to it.
 */
async function openSessionWithText(page: Page, request: APIRequestContext) {
  const list = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
  let chosen: { id: string; title: string } | null = null;
  for (const summary of list.slice(0, 40)) {
    if (summary.archivedAt) continue;
    const detail = (await (
      await request.get(`/api/sessions/${encodeURIComponent(summary.id)}`, { headers })
    ).json()) as SessionDetail;
    const hasText = detail.items.some(
      (item) =>
        item.kind === 'assistant' &&
        item.blocks.some((block) => block.kind === 'text' && block.text.trim().length >= 8),
    );
    if (hasText) {
      chosen = { id: summary.id, title: summary.title };
      break;
    }
  }
  test.skip(!chosen, 'no session with assistant text on this machine');

  await page.goto(`/session/${chosen!.id}?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.head-title')).toHaveText(chosen!.title);
  // The search runs over the rendered transcript; load all of it so the query
  // and the match count do not depend on where the first page ends.
  await loadWholeTranscript(page);
  await expect(page.locator('.message-list .turn-text').first()).toBeVisible();
}

/** A word run that survives both Markdown stripping and rendered text. */
async function sampleWord(page: Page, length: number): Promise<string> {
  const word = await page.evaluate(() => {
    const root = document.querySelector('.turn-text');
    if (!root) return '';
    // Stay inside one text node: the find bar matches per node, so a phrase
    // split by inline formatting would be a false negative. Take the longest
    // run on the page: a Chinese transcript's first run can be exactly four
    // characters, which is still a distinctive query.
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let best = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const runs = (node.nodeValue ?? '').match(/[一-龥A-Za-z0-9]{4,}/g) ?? [];
      for (const run of runs) if (run.length > best.length) best = run;
    }
    return best;
  });
  expect(word.length).toBeGreaterThanOrEqual(4);
  return word.slice(0, length);
}

test('⌘K searches the transcript and opens the hit', async ({ page, request }) => {
  await openSessionWithText(page, request);
  const query = await sampleWord(page, 6);

  await page.keyboard.press(`${MOD}+KeyK`);
  const dialog = page.getByRole('dialog', { name: '搜索会话' });
  await expect(dialog).toBeVisible();
  const input = dialog.locator('.search-input');
  await expect(input).toBeFocused();
  await input.fill(query);
  await expect(dialog.locator('.search-row').first()).toBeVisible({ timeout: 30_000 });
  // Title-only rows from the sidebar's local list appear before the server
  // answers. Wait for the first row itself to carry a content hit: that is
  // what gives Enter an anchor to jump to.
  await expect(dialog.locator('.search-row').first().locator('.search-row-snippet')).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: 'artifacts/search-palette.png' });

  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  // The row is marked briefly so the reader can see where the hit landed.
  await expect(page.locator('.search-flash').first()).toBeVisible();
});

test('⌘F counts and steps through matches in the open conversation', async ({ page, request }) => {
  await openSessionWithText(page, request);
  const query = await sampleWord(page, 4);

  await page.keyboard.press(`${MOD}+KeyF`);
  const bar = page.locator('.find-bar');
  await expect(bar).toBeVisible();
  await bar.locator('.find-bar-input').fill(query);
  // "0/0" is also a valid count; wait for the debounced scan to produce a hit.
  await expect(bar.locator('.find-bar-count')).not.toHaveText('0/0', { timeout: 10_000 });
  const count = await bar.locator('.find-bar-count').textContent();
  expect(count).toMatch(/\d+\/\d+/);
  const total = Number(count?.split('/')[1] ?? 0);

  await page.keyboard.press('Enter');
  await expect(bar.locator('.find-bar-count')).toHaveText(/\d+\/\d+/);
  const stepped = await bar.locator('.find-bar-count').textContent();

  // The registry uses ⌘G on macOS; Windows/Linux keep Ctrl+Shift+G for the
  // changes panel and use F3 there instead.
  if (total > 1) {
    const nextKey = process.platform === 'darwin' ? `${MOD}+KeyG` : 'F3';
    const previousKey = process.platform === 'darwin' ? `Shift+${MOD}+KeyG` : 'Shift+F3';
    await page.keyboard.press(nextKey);
    await expect(bar.locator('.find-bar-count')).not.toHaveText(stepped!);
    await page.keyboard.press(previousKey);
    await expect(bar.locator('.find-bar-count')).toHaveText(stepped!);
  }

  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
});

test('a palette hit from settings returns to the conversation', async ({ page, request }) => {
  await openSessionWithText(page, request);
  const query = await sampleWord(page, 6);

  await page.locator('.app-rail button[aria-label="设置"]').click();
  await expect(page.locator('.settings-view')).toBeVisible();

  await page.keyboard.press(`${MOD}+KeyK`);
  const dialog = page.getByRole('dialog', { name: '搜索会话' });
  await expect(dialog).toBeVisible();
  await dialog.locator('.search-input').fill(query);
  await expect(dialog.locator('.search-row').first()).toBeVisible({ timeout: 30_000 });
  await expect(dialog.locator('.search-row').first().locator('.search-row-snippet')).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press('Enter');

  // The palette must leave settings and land in the transcript, not close on
  // the settings screen with nothing to scroll.
  await expect(page.locator('.settings-view')).toBeHidden();
  await expect(page.locator('.message-list')).toBeVisible();
  await expect(page.locator('.search-flash').first()).toBeVisible();
});
