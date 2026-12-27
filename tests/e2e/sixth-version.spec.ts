import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import type { Block, SessionDetail } from '@hermit/protocol';
import { readToken } from './token';
import { setCompact, withCompact } from './display';
import { loadWholeTranscript, openAllProcessGroups, openAllTurns } from './transcript';
import { SESSION_IDS } from './corpus';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;

const GROUP_SESSION = SESSION_IDS.group;
const LONG_SESSION = SESSION_IDS.long;
const TIMELINE_SESSION = SESSION_IDS.timeline;

async function loadDetail(request: APIRequestContext, sessionId: string): Promise<SessionDetail | null> {
  const response = await request.get(`/api/sessions/${sessionId}`, { headers });
  if (!response.ok()) return null;
  return (await response.json()) as SessionDetail;
}

async function openSession(page: Page, detail: SessionDetail) {
  await page.goto(`/session/${detail.summary.id}${TOKEN_QUERY}`);
  await page.locator('.messages').waitFor();
  await expect(page.locator('.head-title')).toHaveText(detail.summary.title);
}

/** The x-scale of a tick's ::before, read from the computed transform. */
async function tickScales(page: Page): Promise<number[]> {
  return page.locator('.message-tick').evaluateAll((nodes) =>
    nodes.map((node) => {
      const transform = getComputedStyle(node, '::before').transform;
      const match = transform.match(/matrix\(([^,]+)/);
      return match ? Number(match[1]) : Number.NaN;
    }),
  );
}

test('long sent user messages collapse at 400px and expand in place', async ({ page, request }) => {
  const detail = await loadDetail(request, LONG_SESSION);
  test.skip(!detail, 'long-message session not present');

  await openSession(page, detail!);
  // A cold open only holds the newest page. Older pages get prepended while
  // the test is already looking at `.first()`, which would swap the bubble
  // under the locator mid-click; load the whole transcript first.
  await loadWholeTranscript(page);
  const bubble = page
    .locator('.user-bubble')
    .filter({ has: page.locator('.bubble-more') })
    .first();
  test.skip((await bubble.count()) === 0, 'no user message taller than 400px');

  await bubble.scrollIntoViewIfNeeded();
  const content = bubble.locator('.user-bubble-content');
  const more = bubble.locator('.bubble-more');
  await expect(more).toContainText('显示更多');

  const collapsed = await content.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    maxHeight: getComputedStyle(element).maxHeight,
  }));
  expect(collapsed.maxHeight).toBe('400px');
  expect(collapsed.scrollHeight).toBeGreaterThan(collapsed.clientHeight);

  await more.click();
  await expect(more).toContainText('收起');
  expect(await content.evaluate((element) => getComputedStyle(element).maxHeight)).toBe('none');
  await expect
    .poll(() => content.evaluate((element) => Math.abs(element.scrollHeight - element.clientHeight) <= 1))
    .toBe(true);

  await more.click();
  await expect(more).toContainText('显示更多');
  expect(await content.evaluate((element) => getComputedStyle(element).maxHeight)).toBe('400px');
});

test('message nav ticks stay equal until hovered, then grow progressively', async ({ page, request }) => {
  const detail = await loadDetail(request, LONG_SESSION);
  test.skip(!detail, 'long-message session not present');

  await openSession(page, detail!);
  // The rail counts every user message; a cold open only loads the newest
  // page, so load the rest before counting its ticks.
  await loadWholeTranscript(page);
  const ticks = page.locator('.message-tick');
  await expect(ticks.first()).toBeVisible();
  const count = await ticks.count();
  test.skip(count < 4, 'not enough user messages for the rail');

  await expect(page.locator('.message-tick.active')).toHaveCount(1);
  await expect.poll(async () => (await tickScales(page)).every((scale) => Math.abs(scale - 0.2308) < 0.001)).toBe(true);

  const activeScale = await page
    .locator('.message-tick.active')
    .evaluate((node) => Number(getComputedStyle(node, '::before').transform.match(/matrix\(([^,]+)/)?.[1]));
  expect(activeScale).toBeCloseTo(0.2308, 3);

  await ticks.nth(2).hover({ force: true });
  await expect(page.locator('.message-nav-preview')).toBeVisible();
  await expect.poll(async () => (await tickScales(page))[2], { timeout: 2000 }).toBeCloseTo(1, 2);
  const hoveredScales = await tickScales(page);
  expect(hoveredScales[1]).toBeCloseTo(0.7692, 2);
  expect(hoveredScales[3]).toBeCloseTo(0.7692, 2);
  expect(hoveredScales[0]).toBeCloseTo(0.5385, 2);
  if (hoveredScales.length > 4) expect(hoveredScales[4]).toBeCloseTo(0.5385, 2);
  if (hoveredScales.length > 5) expect(hoveredScales[5]).toBeCloseTo(0.3846, 2);

  await page.mouse.move(760, 300);
  await expect
    .poll(async () => (await tickScales(page)).every((scale) => Math.abs(scale - 0.2308) < 0.001), {
      timeout: 2000,
    })
    .toBe(true);
});

test('a turn reads as prose, tool calls, prose; folding a call and folding a turn restore', async ({
  page,
  request,
}) => {
  const detail = await loadDetail(request, GROUP_SESSION);
  test.skip(!detail, 'work-group session not present');

  const restore = await withCompact(page, false);
  try {
    await openSession(page, detail!);
    // The turn under test may start above the first page; load it before
    // choosing a group by position.
    await loadWholeTranscript(page);
    // The transcript arrives with the detail reload, so wait for a turn before
    // deciding whether this session has any tool call at all.
    await expect(page.locator('.focus-group').first()).toBeVisible();
    // This level keeps a finished turn and its runs open; open anything still
    // folded so the calls are on screen and a turn can be chosen by position.
    await openAllTurns(page);
    await openAllProcessGroups(page);
    // Keep the turn by position: a filter on `.tool-card` stops matching the
    // very turn we folded, and would silently re-resolve to a different one.
    // The first tool-bearing turn ends on work with no closing answer (it keeps
    // its process visible), so choose the next tool-bearing turn that ends on
    // a closing answer and folds to that prose.
    const toolGroupIndexes = await page
      .locator('.focus-group')
      .evaluateAll((nodes) => nodes.flatMap((node, index) => (node.querySelector('.tool-card') ? [index] : [])));
    test.skip(toolGroupIndexes.length < 2, 'session has no tool turn with a closing answer');
    const toolGroupIndex = toolGroupIndexes[1]!;
    const group = page.locator('.focus-group').nth(toolGroupIndex);

    // An opened detailed turn groups like every level, with the completion
    // header above it. Every call is its own row; there is no aggregate run
    // summary.
    await expect(group.locator('.turn-timeline')).toBeVisible();
    await expect(group.locator('.tool-card').first()).toBeVisible();
    await expect(group.locator('.turn-digest')).toBeVisible();
    await expect(group.locator('.turn-digest')).toContainText('已完成');
    await expect(group.locator('.tool-title').first()).toBeVisible();
    const textBlocks = await group.locator('.turn-text .markdown').allTextContents();
    const earlierText = textBlocks[0]?.trim() ?? '';
    const closingText = textBlocks.at(-1)?.trim() ?? '';
    test.skip(
      textBlocks.length < 2 || !earlierText || !closingText || earlierText === closingText,
      'chosen turn has no closing answer after its process',
    );
    const earlierMarker = earlierText.slice(0, 16);
    const closingMarker = closingText.slice(0, 16);

    // Opening one call restores its input/output in place; closing hides it.
    const head = group.locator('.tool-head').first();
    await head.click();
    await expect(head).toHaveAttribute('aria-expanded', 'true');
    await expect(group.locator('.tool-body').first()).toBeVisible();
    await head.click();
    await expect(head).toHaveAttribute('aria-expanded', 'false');
    await expect(group.locator('.tool-body')).toHaveCount(0);

    // A finished turn stays folded across a level change; the digest is the
    // header that reopens it. The preference is global now, so the change
    // arrives over the websocket instead of a header button. Folding keeps the
    // closing answer beside the digest and hides the earlier prose and process.
    await group.locator('.turn-digest').click();
    await expect(group.locator('.turn-digest')).toHaveAttribute('aria-expanded', 'false');
    const timeline = group.locator('.turn-timeline');
    await expect(timeline).toBeVisible();
    await expect(timeline).toContainText(closingMarker);
    await expect(timeline).not.toContainText(earlierMarker);
    await expect(group.locator('.turn-text')).toHaveCount(1);
    await expect(group.locator('.turn-segment')).toHaveCount(0);
    await expect(group.locator('.tool-card')).toHaveCount(0);
    await setCompact(page, true);
    const folded = page.locator('.focus-group').nth(toolGroupIndex);
    await expect(folded.locator('.turn-timeline')).toBeVisible();
    await expect(folded.locator('.turn-timeline')).toContainText(closingMarker);
    await expect(folded.locator('.turn-timeline')).not.toContainText(earlierMarker);
    await expect(folded.locator('.turn-text')).toHaveCount(1);
    await expect(folded.locator('.turn-digest')).toBeVisible();
    await expect(folded.locator('.turn-digest')).toHaveAttribute('aria-expanded', 'false');
    await expect(folded.locator('.turn-segment')).toHaveCount(0);
    await expect(folded.locator('.tool-card')).toHaveCount(0);

    // The digest reopens the turn; standard also opens each run's body, so
    // the calls are on screen without another click.
    await folded.locator('.turn-digest').click();
    await expect(folded.locator('.turn-digest')).toHaveAttribute('aria-expanded', 'true');
    await expect(folded.locator('.turn-timeline')).toContainText(earlierMarker);
    await expect(folded.locator('.turn-segment').first()).toBeVisible();
    await expect(folded.locator('.tool-card').first()).toBeVisible();
    // A run folds by hand, and its calls go with it.
    const runHead = folded.locator('.turn-segment-head').first();
    await expect(runHead).toHaveAttribute('aria-expanded', 'true');
    await runHead.click();
    await expect(folded.locator('.turn-segment').first()).not.toHaveClass(/\bopen\b/);
    await folded.locator('.turn-digest').click();
    await expect(folded.locator('.turn-digest')).toHaveAttribute('aria-expanded', 'false');
    await expect(folded.locator('.tool-card')).toHaveCount(0);

    // A fresh mount at the detailed level keeps the finished turn open, with
    // every run open and uncapped; the digest is its manual fold control.
    await setCompact(page, false);
    await page.reload();
    const reopened = page.locator('.focus-group').nth(toolGroupIndex);
    await expect(reopened.locator('.turn-digest')).toBeVisible();
    await expect(reopened.locator('.turn-digest')).toHaveAttribute('aria-expanded', 'true');
    await expect(reopened.locator('.turn-segment').first()).toBeVisible();
    await expect(reopened.locator('.turn-segment-body.capped')).toHaveCount(0);
    await reopened.locator('.turn-digest').click();
    await expect(reopened.locator('.turn-digest')).toHaveAttribute('aria-expanded', 'false');
    await expect(reopened.locator('.turn-segment')).toHaveCount(0);
  } finally {
    await restore();
  }
});

test('jump-to-bottom pill stays above the composer as it grows', async ({ page, request }) => {
  const detail = await loadDetail(request, GROUP_SESSION);
  test.skip(!detail, 'work-group session not present');

  await openSession(page, detail!);
  // The pill needs a scrollable transcript; the first page alone may fit.
  await loadWholeTranscript(page);
  const scroller = page.locator('.messages');
  await scroller.evaluate((element) => {
    element.scrollTop = Math.max(0, element.scrollHeight / 2);
    element.dispatchEvent(new Event('scroll'));
  });

  const jump = page.locator('.scroll-bottom');
  await expect(jump).toBeVisible();
  const composerBox = page.locator('.composer-box');

  const composerGap = async () => {
    const button = (await jump.boundingBox())!;
    const composer = (await composerBox.boundingBox())!;
    return composer.y - (button.y + button.height);
  };

  // The pill sits just above the composer, not at a fixed offset from the pane.
  expect(await composerGap()).toBeGreaterThanOrEqual(0);
  expect(await composerGap()).toBeLessThanOrEqual(16);

  await page.locator('.composer-input').fill(Array.from({ length: 14 }, (_, index) => `第 ${index} 行`).join('\n'));
  await expect.poll(async () => (await composerBox.boundingBox())!.height).toBeGreaterThan(150);

  // The taller composer pushes the pill up; it must not cover the box.
  const grownGap = await composerGap();
  expect(grownGap).toBeGreaterThanOrEqual(0);
  expect(grownGap).toBeLessThanOrEqual(16);
  await expect(jump).toBeVisible();

  await jump.click();
  await expect(jump).toHaveCount(0);
});

test('expanded thinking shows its Markdown body and hover deepens the text', async ({ page, request }) => {
  const detail = await loadDetail(request, GROUP_SESSION);
  test.skip(!detail, 'work-group session not present');

  await openSession(page, detail!);
  // A cold open holds only the newest page; opening rows near its top would
  // prepend older pages and swap the locator's target mid-click.
  await loadWholeTranscript(page);
  // The finished turn is folded; open it and its runs to reach the rows.
  await openAllTurns(page);
  await openAllProcessGroups(page);
  const expandable = page.locator('.thinking-head').first();
  if ((await expandable.count()) > 0) {
    await expandable.scrollIntoViewIfNeeded();
    await expandable.click();
    await expect(expandable).toHaveClass(/open/);
    await expect(expandable).toHaveAttribute('aria-expanded', 'true');
    expect(await expandable.evaluate((node) => getComputedStyle(node).alignItems)).toBe('center');

    // The row keeps one line; the block's Markdown replaces the preview.
    const row = page.locator('.thinking-block').first();
    await expect(row.locator('.thinking-body .markdown')).toBeVisible();
    await expect(row.locator('.thinking-summary')).toHaveCount(0);

    // Like a tool row: hover deepens the text and adds no surface behind it.
    const color = () => expandable.locator('.thinking-title').evaluate((node) => getComputedStyle(node).color);
    // The click left the pointer on the row, so move away before reading the
    // resting colour; otherwise the baseline is already the hover colour.
    await page.mouse.move(0, 0);
    await page.waitForTimeout(200);
    const resting = await color();
    await expandable.hover();
    await expect.poll(color).not.toBe(resting);
    expect(await expandable.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
    expect(
      await expandable.locator('.thinking-toggle').evaluate((node) => getComputedStyle(node).backgroundColor),
    ).toBe('rgba(0, 0, 0, 0)');
  }
});

/**
 * The long sample turn is the regression baseline for the timeline. Numbers
 * come from the rendered transcript, not the raw jsonl: the server keeps only
 * the active branch, so 277 tools render where the file counts 289, and all
 * 164 thinking blocks are visible rows instead of being folded into runs.
 */
test('the long sample turn keeps 36 prose steps, 277 tool rows and every block', async ({ page, request }) => {
  // Opening 277 rows is heavier on a CI runner than on a developer machine.
  test.setTimeout(180_000);
  const detail = await loadDetail(request, TIMELINE_SESSION);
  test.skip(!detail, 'timeline sample session not present');

  const restore = await withCompact(page, false);
  try {
    await openSession(page, detail!);
    // The baseline numbers are for the whole turn, not one page of it.
    await loadWholeTranscript(page);
    await expect(page.locator('.focus-group').first()).toBeVisible();
    // This level keeps a finished turn and its runs open; open anything still
    // folded before counting the rows they hold.
    await openAllTurns(page);
    await openAllProcessGroups(page);

    await expect(page.locator('.turn-text')).toHaveCount(36);
    await expect(page.locator('.tool-card')).toHaveCount(277);
    await expect(page.locator('.turn-thinking')).toHaveCount(164);
    await expect(page.locator('.thinking-block')).toHaveCount(164);
    // The header names the turn, never an aggregate of its calls.
    await expect(page.locator('.tool-label', { hasText: /^运行 \d+ 条命令$/ })).toHaveCount(0);

    // A finished turn keeps one completion line: the duration, no work
    // summary. The work itself stays one click away in the timeline.
    await setCompact(page, true);
    const digests = page.locator('.turn-digest');
    await expect(digests).toHaveCount(3);
    await expect(digests.nth(0)).toContainText('已完成');
    await expect(digests.nth(0)).not.toContainText('运行 122 条命令');
    await expect(digests.nth(1)).toContainText('已完成');
    await setCompact(page, false);
    await expect(page.locator('.tool-card').first()).toBeVisible();

    // Expanding every call restores its input and output in place. Click the
    // verb, not the row's centre: a file target there is a link to the preview
    // and would open it instead of the call.
    const closed = page.locator('.tool-head[aria-expanded="false"]');
    for (let guard = 0; guard < 300; guard += 1) {
      if ((await closed.count()) === 0) break;
      const head = closed.first();
      await head.scrollIntoViewIfNeeded();
      await head.locator('.tool-title').click();
    }
    await expect(page.locator('.tool-body')).toHaveCount(277);
    // Image results open on their own: 25 images across 25 tool cards.
    await expect(page.locator('.tool-card.open .tool-images img')).toHaveCount(25);
  } finally {
    await restore();
  }
});

/**
 * The reading cap and its edge fades belong together. Switching levels keeps
 * the same mounted turn, so a capped body that overflowed must not leave its
 * bottom fade behind once the detailed level removes the cap.
 */
test('switching to the detailed level drops the reading cap and its edge fades', async ({ page, request }) => {
  const detail = await loadDetail(request, TIMELINE_SESSION);
  test.skip(!detail, 'timeline sample session not present');

  const restore = await withCompact(page, true);
  try {
    await openSession(page, detail!);
    await loadWholeTranscript(page);
    await expect(page.locator('.focus-group').first()).toBeVisible();
    // Standard opens every run behind the reading cap; the long sample
    // overflows it, so the bottom fade is the affordance being shown.
    await openAllTurns(page);
    await expect(page.locator('.turn-segment-body.capped').first()).toBeVisible();
    await expect(page.locator('.turn-segment-body.fade-bottom').first()).toBeVisible();

    // Same mount, no reload: detailed removes the cap, and the fade with it.
    await setCompact(page, false);
    await expect(page.locator('.turn-segment-body.capped')).toHaveCount(0);
    await expect(page.locator('.turn-segment-body.fade-bottom')).toHaveCount(0);
  } finally {
    await restore();
  }
});

/**
 * A turn does not have to end on prose. The first turn of this sample writes a
 * line, runs a tool, and stops on the last tool call. Trailing process rows do
 * not cancel the prose it already wrote, so folding keeps that last prose and
 * hides the tool run; opening restores the process.
 */
const TOOL_END_SESSION = SESSION_IDS.toolEnd;

test('a turn that ends on a tool run folds to its last prose and restores the process on open', async ({
  page,
  request,
}) => {
  const detail = await loadDetail(request, TOOL_END_SESSION);
  test.skip(!detail, 'tool-ended sample session not present');

  const blocks: Block[] = [];
  for (const item of detail!.items) {
    if (item.kind === 'user' && blocks.length > 0) break;
    if (item.kind === 'assistant') blocks.push(...item.blocks);
  }
  const texts = blocks.filter(
    (block): block is Extract<Block, { kind: 'text' }> => block.kind === 'text' && Boolean(block.text.trim()),
  );
  test.skip(
    blocks[blocks.length - 1]?.kind !== 'tool' || texts.length === 0,
    'first turn does not end on tools with prose',
  );
  const marker = texts[texts.length - 1].text.trim().slice(0, 12);

  const restore = await withCompact(page, true);
  try {
    await openSession(page, detail!);
    const group = page.locator('.focus-group').first();
    const digest = group.locator('.turn-digest');
    await expect(digest).toBeVisible();
    await expect(digest).toHaveAttribute('aria-expanded', 'false');
    const timeline = group.locator('.turn-timeline');
    await expect(timeline).toBeVisible();
    await expect(timeline).toContainText(marker);
    await expect(group.locator('.turn-segment')).toHaveCount(0);
    await expect(group.locator('.tool-card')).toHaveCount(0);
    await digest.click();
    await expect(digest).toHaveAttribute('aria-expanded', 'true');
    await expect(timeline).toContainText(marker);
    await expect(group.locator('.turn-segment').first()).toBeVisible();
    await expect(group.locator('.tool-card').first()).toBeVisible();
  } finally {
    await restore();
  }
});

test('a folded turn keeps its conclusion and surfaces the recap', async ({ page, request }) => {
  const detail = await loadDetail(request, GROUP_SESSION);
  test.skip(!detail?.items.some((item) => item.kind === 'recap'), 'no recap in sample session');

  const restore = await withCompact(page, true);
  try {
    await openSession(page, detail!);
    // The last turn's conclusion is followed by a recap that belongs to the
    // same turn. That trailing divider used to make the fold believe the turn
    // had no conclusion at all.
    const group = page.locator('.focus-group').last();
    await expect(group.locator('.turn-digest')).toBeVisible();
    await expect(group.locator('.turn-timeline')).toContainText('已合并到');
    // Claude Code shows the recap as a divider in the turn's timeline, in
    // transcript order; a folded turn must not hide it.
    await expect(group.locator('.recap-item')).toBeVisible();
  } finally {
    await restore();
  }
});
