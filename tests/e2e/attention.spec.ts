import { test, expect, type Locator, type Page } from '@playwright/test';
import { token } from './token';

/**
 * Attention is the one behaviour in this feature that cannot be unit tested
 * end to end: `state/attention.ts` proves the set arithmetic, but only the real
 * component tree proves the dot, the count and the acknowledgement are wired to
 * it.
 *
 * The mark itself is server-owned now. This test drives it through the real
 * API and checks the UI follows; the automatic paths (a turn ending, an
 * external CLI writing) are covered by the server tests, because faking a
 * `turn_end` would only exercise the old client-side state.
 */

const headers = { authorization: `Bearer ${token}` };

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

/** The tab-title prefix is the only place the total is exposed to a test. */
function readCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const match = document.title.match(/^\((\d+)\)/);
    return match ? Number(match[1]) : 0;
  });
}

/** Idle rows only: a running conversation shows a spinner instead of the dot. */
function idleRows(page: Page) {
  return page.locator('.session-row:not(:has(.session-spinner))');
}

async function twoIdleSessions(page: Page): Promise<[string, string] | null> {
  const rows = idleRows(page);
  if ((await rows.count()) < 2) return null;
  const first = await rows.nth(0).getAttribute('data-session-id');
  const second = await rows.nth(1).getAttribute('data-session-id');
  if (!first || !second) return null;
  return [first, second];
}

function row(page: Page, id: string) {
  return page.locator(`.session-row[data-session-id="${id}"]`);
}

test('an unread mark shows a dot and a count, and opening clears it', async ({ page, request }) => {
  await openApp(page);
  // The sidebar paints before the session list arrives; wait for the rows so
  // the pair lookup does not race the first refresh.
  await expect(idleRows(page).first()).toBeVisible();
  const pair = await twoIdleSessions(page);
  test.skip(!pair, '需要至少两个可见且空闲的会话');
  const [target, watching] = pair!;
  const dot = row(page, target).locator('.session-unread');

  // The sandbox seeds the developer's app state; start from a known read
  // state so the count arithmetic does not depend on today's usage.
  await request.post(`/api/sessions/${target}/unread`, {
    headers,
    data: { unread: false },
  });
  await expect(dot).toHaveCount(0);

  // Read a different conversation, so the target is not the one on screen.
  await row(page, watching).click();
  await expect(row(page, watching)).toHaveClass(/active/);

  const before = await readCount(page);

  try {
    await request.post(`/api/sessions/${target}/unread`, {
      headers,
      data: { unread: true },
    });
    await expect(dot).toBeVisible();
    await expect.poll(() => readCount(page)).toBe(before + 1);

    // Opening the conversation is the acknowledgement; no separate dismiss.
    await row(page, target).click();
    await expect(row(page, target)).toHaveClass(/active/);
    await expect(dot).toHaveCount(0);
    await expect.poll(() => readCount(page)).toBe(before);
  } finally {
    // Do not leave the shared state.json marked for the next run.
    await request.post(`/api/sessions/${target}/unread`, {
      headers,
      data: { unread: false },
    });
  }
});

test('a mark that lands on the open conversation is acknowledged', async ({ page, request }) => {
  await openApp(page);
  await expect(idleRows(page).first()).toBeVisible();
  const pair = await twoIdleSessions(page);
  test.skip(!pair, '需要至少两个可见且空闲的会话');
  const [target] = pair!;
  const dot = row(page, target).locator('.session-unread');

  await request.post(`/api/sessions/${target}/unread`, {
    headers,
    data: { unread: false },
  });
  await expect(dot).toHaveCount(0);

  await row(page, target).click();
  await expect(row(page, target)).toHaveClass(/active/);

  try {
    // This is the race the client-side acknowledgement exists for: the turn
    // ended while this page was switching to it, before the server saw its
    // viewer, so the mark landed on the conversation already on screen.
    await request.post(`/api/sessions/${target}/unread`, {
      headers,
      data: { unread: true },
    });
    await expect(dot).toHaveCount(0);
  } finally {
    await request.post(`/api/sessions/${target}/unread`, {
      headers,
      data: { unread: false },
    });
  }
});

/**
 * Open the first small project whose visible rows are all plain idle rows.
 *
 * The sandbox keeps the developer's live registry, so a row can already be
 * pending or waiting on an external CLI. Those outrank unread in the group
 * aggregate, and asserting a specific dot on a mixed group would fail for a
 * correct UI. A small project (no "显示全部" footer) lets the whole group be
 * inspected before it is trusted.
 */
async function openUncontaminatedProject(page: Page) {
  const groups = page.locator('.project-group');
  const count = Math.min(await groups.count(), 20);
  for (let index = 0; index < count; index += 1) {
    const group = groups.nth(index);
    const toggle = group.locator('.project-toggle');
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    // A five-row preview hides the rest of the group from this inspection.
    if ((await group.locator('.session-show-all').count()) > 0) continue;
    if ((await group.locator('.session-pending, .session-waiting').count()) > 0) continue;
    const candidate = group.locator('.session-row:not(.active):not(:has(.session-spinner))').first();
    if ((await candidate.count()) > 0) {
      return { group, id: (await candidate.getAttribute('data-session-id'))! };
    }
  }
  return null;
}

test('a collapsed project shows a dot for the unread conversations it hides', async ({ page, request }) => {
  await openApp(page);
  await expect(idleRows(page).first()).toBeVisible();
  const opened = await openUncontaminatedProject(page);
  test.skip(!opened, '需要一个内容全部可见且无待处理的项目');
  const { group, id } = opened!;
  const projectRow = group.locator('.project-row');
  const toggle = projectRow.locator('.project-toggle');
  const groupDot = projectRow.locator('.session-unread');

  await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: false } });

  try {
    // Expanded, the row itself carries the dot and the project row stays quiet.
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: true } });
    await expect(row(page, id).locator('.session-unread')).toBeVisible();
    await expect(groupDot).toHaveCount(0);

    // Collapsed, the rows unmount and the badge moves to the project head.
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(row(page, id)).toHaveCount(0);
    await expect(groupDot).toBeVisible();
    await expect(groupDot).toHaveAttribute('aria-label', '其中有未读会话');

    // At rest only the dot's own cell is reserved; the hidden strip waits one
    // cell to its left, so nothing fades across the dot and the title keeps
    // the buttons' width until the pointer arrives.
    await page.mouse.move(2, 2);
    const projectRest = await projectRow.evaluate((element) => ({
      padding: getComputedStyle(element.querySelector('.project-toggle')!).paddingRight,
      gap:
        element.querySelector('.project-toggle > .session-slot')!.getBoundingClientRect().left -
        [...element.querySelectorAll('.project-action')].at(-1)!.getBoundingClientRect().right,
    }));
    expect(projectRest.padding).toBe('8px');
    expect(projectRest.gap).toBeGreaterThanOrEqual(3);
    expect(projectRest.gap).toBeLessThanOrEqual(5);

    // The dot holds a button-sized cell, centred, one 4px gap before the
    // hover actions — the same rhythm as the buttons between themselves.
    await projectRow.hover();
    await expect(projectRow.locator('.project-actions')).toHaveCSS('opacity', '1');
    const projectGeometry = await projectRow.evaluate((element) => {
      const slot = element.querySelector('.project-toggle > .session-slot')!.getBoundingClientRect();
      const actions = [...element.querySelectorAll('.project-action')];
      const last = actions[actions.length - 1]!.getBoundingClientRect();
      const dot = element.querySelector('.session-unread')!.getBoundingClientRect();
      return {
        slotWidth: slot.width,
        gap: slot.left - last.right,
        centreOffset: Math.abs((dot.left + dot.right - slot.left - slot.right) / 2),
        padding: getComputedStyle(element.querySelector('.project-toggle')!).paddingRight,
      };
    });
    expect(projectGeometry.slotWidth).toBeGreaterThanOrEqual(21);
    expect(projectGeometry.slotWidth).toBeLessThanOrEqual(23);
    expect(projectGeometry.gap).toBeGreaterThanOrEqual(3);
    expect(projectGeometry.gap).toBeLessThanOrEqual(5);
    expect(projectGeometry.centreOffset).toBeLessThanOrEqual(1);
    expect(projectGeometry.padding).toBe('76px');

    // Reopening moves it back down; the unread itself is untouched.
    await toggle.click();
    await expect(groupDot).toHaveCount(0);
    await expect(row(page, id).locator('.session-unread')).toBeVisible();
  } finally {
    await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: false } });
  }
});

/** The dot's cell, its gap to the action strip, and how well it is centred. */
function dotGeometry(target: Locator) {
  return target.evaluate((element) => {
    const slot = element.querySelector('.session-slot')!.getBoundingClientRect();
    const actions = [...element.closest('.session-row-wrap')!.querySelectorAll('.session-action')];
    const last = actions[actions.length - 1]!.getBoundingClientRect();
    const dot = element.querySelector('.session-unread, .session-waiting')!.getBoundingClientRect();
    return {
      slotWidth: slot.width,
      gap: slot.left - last.right,
      centreOffset: Math.abs((dot.left + dot.right - slot.left - slot.right) / 2),
      padding: getComputedStyle(element).paddingRight,
    };
  });
}

test('hovering an unread row keeps the dot beside the actions', async ({ page, request }) => {
  await openApp(page);
  await expect(idleRows(page).first()).toBeVisible();
  const opened = await openUncontaminatedProject(page);
  test.skip(!opened, '需要一个内容全部可见且无待处理的项目');
  const { id } = opened!;
  const target = row(page, id);

  try {
    await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: true } });
    await expect(target.locator('.session-unread')).toBeVisible();

    // At rest only the dot's cell is reserved (the row keeps its own padding),
    // so the title keeps the buttons' width until the pointer arrives; the
    // hidden strip waits one cell to the dot's left so it never fades across
    // the dot.
    await page.mouse.move(2, 2);
    const atRest = await dotGeometry(target);
    await target.hover();
    // The strip fades in; wait for the transition before measuring the rest.
    await expect(target.locator('..').locator('.session-actions')).toHaveCSS('opacity', '1');
    const hovered = await dotGeometry(target);

    // Same 22px button cell, same 4px gap the buttons have between them, and
    // the dot centred in its cell.
    for (const geometry of [atRest, hovered]) {
      expect(geometry.slotWidth).toBeGreaterThanOrEqual(21);
      expect(geometry.slotWidth).toBeLessThanOrEqual(23);
      expect(geometry.gap).toBeGreaterThanOrEqual(3);
      expect(geometry.gap).toBeLessThanOrEqual(5);
      expect(geometry.centreOffset).toBeLessThanOrEqual(1);
    }
    // The two action cells are reserved only while they are on screen.
    expect(atRest.padding).toBe('8px');
    expect(hovered.padding).toBe('76px');
    await expect(target.locator('.session-unread')).toBeVisible();
  } finally {
    await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: false } });
  }
});

test('the five-row preview badges unread rows on "显示全部"', async ({ page, request }) => {
  await openApp(page);
  await expect(idleRows(page).first()).toBeVisible();

  // Find a long project with no pending/waiting rows, and reveal it once so
  // the whole group can be inspected. Any other project is left expanded.
  const groups = page.locator('.project-group');
  let path: string | null = null;
  let id: string | null = null;
  const count = Math.min(await groups.count(), 20);
  for (let index = 0; index < count; index += 1) {
    const candidate = groups.nth(index);
    const toggle = candidate.locator('.project-toggle');
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    const footer = candidate.locator('.session-show-all');
    if ((await footer.count()) === 0) continue;
    await footer.click();
    if ((await candidate.locator('.session-pending, .session-waiting').count()) > 0) continue;
    const tail = candidate.locator('.session-row:not(.active):not(:has(.session-spinner))').nth(5);
    if ((await tail.count()) === 0) continue;
    path = await candidate.getAttribute('data-project-path');
    id = await tail.getAttribute('data-session-id');
    break;
  }
  test.skip(path === null || id === null, '需要任一超过 5 条、无待处理且第 6 条空闲的项目');
  const targetId = id as string;
  await request.post(`/api/sessions/${targetId}/unread`, { headers, data: { unread: false } });

  // Reload: the five-row cap is component state, so the preview comes back
  // while the stored expansion stays.
  await page.reload();
  await expect(page.locator('.sidebar')).toBeVisible();

  const project = page.locator(`.project-group[data-project-path="${path}"]`);
  const footerDot = project.locator('.session-show-all .session-unread');
  await expect(project.locator('.session-show-all')).toBeVisible();

  try {
    await request.post(`/api/sessions/${targetId}/unread`, { headers, data: { unread: true } });
    await expect(row(page, targetId)).toHaveCount(0);
    await expect(project.locator('.project-row .session-unread')).toHaveCount(0);
    await expect(footerDot).toBeVisible();
    await expect(footerDot).toHaveAttribute('aria-label', '其中有未读会话');

    // Collapsing moves the badge up to the project head: now every row is
    // hidden, so the footer is gone with its dot.
    await project.locator('.project-toggle').click();
    await expect(project.locator('.session-show-all')).toHaveCount(0);
    await expect(project.locator('.project-row .session-unread')).toBeVisible();

    // Expanding and revealing everything puts the dot back on the row.
    await project.locator('.project-toggle').click();
    await expect(footerDot).toBeVisible();
    await project.locator('.session-show-all').click();
    // Rows slide up under the pointer and hover swaps the status slot for the
    // action strip; park the cursor before asserting a row-level dot.
    await page.mouse.move(2, 2);
    await expect(project.locator('.session-show-all')).toHaveCount(0);
    await expect(row(page, targetId).locator('.session-unread')).toBeVisible();
  } finally {
    await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: false } });
  }
});

test('a collapsed 置顶 head badges the unread pinned conversations', async ({ page, request }) => {
  await openApp(page);
  await expect(idleRows(page).first()).toBeVisible();

  const opened = await openUncontaminatedProject(page);
  test.skip(!opened, '需要一个内容全部可见且无待处理的项目');
  const { id } = opened!;
  const head = page.locator('.section-toggle-head').filter({ hasText: '置顶' }).first();
  const headDot = head.locator('.session-unread');

  // The sandbox seeds the developer's pins, and one of them could be waiting
  // on an external CLI. Clear them so the head's aggregate is only this test's,
  // and restore them afterwards: later specs pick rows from the pinned block.
  const all = (await (await request.get('/api/sessions', { headers })).json()) as Array<{
    id: string;
    pinnedAt?: string;
  }>;
  const seeded = all.filter((session) => session.pinnedAt).map((session) => session.id);

  try {
    for (const pinned of seeded) {
      await request.post(`/api/sessions/${pinned}/pin`, { headers, data: { pinned: false } });
    }
    await request.post(`/api/sessions/${id}/pin`, { headers, data: { pinned: true } });
    await expect(head).toBeVisible();
    await expect(row(page, id)).toBeVisible();
    const toggle = head.locator('.section-toggle');
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();

    // Expanded, the pinned row carries the dot and the head stays quiet.
    await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: true } });
    await page.mouse.move(2, 2);
    await expect(row(page, id).locator('.session-unread')).toBeVisible();
    await expect(headDot).toHaveCount(0);

    // Collapsed, the block hides its rows and the badge moves to the head.
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(row(page, id)).toHaveCount(0);
    await expect(headDot).toBeVisible();
    await expect(headDot).toHaveAttribute('aria-label', '其中有未读会话');

    await toggle.click();
    await expect(headDot).toHaveCount(0);
    await expect(row(page, id).locator('.session-unread')).toBeVisible();
  } finally {
    await request.post(`/api/sessions/${id}/unread`, { headers, data: { unread: false } });
    await request.post(`/api/sessions/${id}/pin`, { headers, data: { pinned: false } });
    for (const pinned of seeded) {
      await request.post(`/api/sessions/${pinned}/pin`, { headers, data: { pinned: true } });
    }
  }
});

test('the context menu marks a conversation unread and read', async ({ page, request }) => {
  await openApp(page);
  await expect(idleRows(page).first()).toBeVisible();
  const pair = await twoIdleSessions(page);
  test.skip(!pair, '需要至少两个可见且空闲的会话');
  const [target, watching] = pair!;
  const targetRow = row(page, target);
  const dot = targetRow.locator('.session-unread');

  // The seeded state may already mark this conversation; the menu wording
  // depends on starting read.
  await request.post(`/api/sessions/${target}/unread`, {
    headers,
    data: { unread: false },
  });
  await expect(dot).toHaveCount(0);

  await row(page, watching).click();
  await expect(row(page, watching)).toHaveClass(/active/);

  try {
    await targetRow.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '标记为未读' }).click();
    await expect(dot).toBeVisible();

    await targetRow.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '标记为已读' }).click();
    await expect(dot).toHaveCount(0);
  } finally {
    await request.post(`/api/sessions/${target}/unread`, {
      headers,
      data: { unread: false },
    });
  }
});
