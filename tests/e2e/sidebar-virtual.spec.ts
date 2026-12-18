import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { SessionDetail, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';

/**
 * A project with more than 120 sessions must mount only the visible slice of
 * its expanded list while keeping the "显示全部" footer clickable outside the
 * virtualized rows.
 */

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SYNTHETIC_COUNT = 120;
const headers = { authorization: `Bearer ${token}` };

function syntheticId(index: number): string {
  return `synthetic-${String(index).padStart(3, '0')}`;
}

async function loadSessions(request: APIRequestContext): Promise<SessionSummary[]> {
  const response = await request.get('/api/sessions?compact=1', { headers });
  expect(response.ok()).toBe(true);
  return (await response.json()) as SessionSummary[];
}

function projectContains(project: { path: string; paths?: string[] }, projectPath: string | undefined): boolean {
  return Boolean(projectPath) && (project.path === projectPath || project.paths?.includes(projectPath!) === true);
}

async function mockLargeProject(
  page: Page,
  baseSessions: SessionSummary[],
  options: { preferredSuffix?: string } = {},
): Promise<{
  projectPath: string;
  template: SessionSummary;
  detail: SessionDetail;
}> {
  const projectsResponse = await page.request.get('/api/projects', { headers });
  expect(projectsResponse.ok()).toBe(true);
  const projects = (await projectsResponse.json()) as { path: string; paths?: string[] }[];
  const eligible = (session: SessionSummary): boolean =>
    !session.pinnedAt &&
    !session.archivedAt &&
    Boolean(session.projectPath) &&
    Boolean(session.projectId) &&
    projects.some((project) => projectContains(project, session.projectPath));
  const preferred = options.preferredSuffix
    ? projects.find(
        (project) =>
          project.path.endsWith(options.preferredSuffix!) ||
          project.paths?.some((item) => item.endsWith(options.preferredSuffix!)) === true,
      )
    : undefined;
  const template =
    (preferred
      ? baseSessions.find((session) => eligible(session) && projectContains(preferred, session.projectPath))
      : undefined) ?? baseSessions.find(eligible);
  expect(template).toBeTruthy();
  const picked = template!;
  const project = projects.find((candidate) => projectContains(candidate, picked.projectPath))!;
  const detailResponse = await page.request.get(`/api/sessions/${picked.id}`, { headers });
  expect(detailResponse.ok()).toBe(true);
  const baseDetail = (await detailResponse.json()) as SessionDetail;
  const preferencesResponse = await page.request.get('/api/preferences', { headers });
  expect(preferencesResponse.ok()).toBe(true);
  const preferences = await preferencesResponse.json();

  const synthetic: SessionSummary[] = [];
  for (let index = 0; index < SYNTHETIC_COUNT; index += 1) {
    const id = syntheticId(index);
    synthetic.push({
      ...picked,
      id,
      title: `虚拟列表会话 ${index}`,
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: new Date(Date.UTC(2025, 0, 1, 0, index)).toISOString(),
      pinnedAt: undefined,
      archivedAt: undefined,
      unreadAt: undefined,
      running: false,
      held: false,
      messageCount: 2,
      size: 1024,
      costUsd: 0,
    });
  }
  const all = [...baseSessions, ...synthetic];

  await page.route('**/api/sessions*', async (route) => {
    const url = new URL(route.request().url());
    if (
      url.pathname === '/api/sessions' &&
      route.request().method() === 'GET' &&
      url.searchParams.get('compact') === '1'
    ) {
      await route.fulfill({ json: all });
      return;
    }
    await route.continue();
  });

  await page.route('**/api/sessions/synthetic-**', async (route) => {
    const url = new URL(route.request().url());
    const match = url.pathname.match(/^\/api\/sessions\/(synthetic-\d+)(?:\/(.*))?$/);
    if (!match) {
      await route.continue();
      return;
    }
    const [, id, rest] = match;
    if (rest === 'goal') {
      await route.fulfill({ json: { goal: null, native: false } });
      return;
    }
    if (rest === 'subagents') {
      await route.fulfill({ json: [] });
      return;
    }
    if (rest === 'pin' && route.request().method() === 'POST') {
      const body = (route.request().postDataJSON() ?? {}) as { pinned?: boolean };
      const summary = synthetic.find((session) => session.id === id)!;
      const pinnedAt = body.pinned === false ? undefined : '2026-12-01T00:00:00.000Z';
      summary.pinnedAt = pinnedAt;
      await route.fulfill({ json: { ok: true, session: { ...summary, pinnedAt }, preferences } });
      return;
    }
    if (rest) {
      await route.continue();
      return;
    }
    const summary = synthetic.find((session) => session.id === id)!;
    await route.fulfill({
      json: {
        ...baseDetail,
        summary: { ...baseDetail.summary, ...summary },
      },
    });
  });

  return { projectPath: project.path, template: picked, detail: baseDetail };
}

test('large project session list virtualizes rows and keeps show-all clickable', async ({ page, request }) => {
  const baseSessions = await loadSessions(request);
  const { projectPath, template } = await mockLargeProject(page, baseSessions);

  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  const group = page.locator(`.project-group[data-project-path="${projectPath}"]`);
  await expect(group).toBeVisible();
  const toggle = group.locator('.project-toggle');
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  // Compact preview: five rows plus the "显示全部" footer.
  await expect(group.locator('.session-row')).toHaveCount(5);
  const footer = group.locator('.session-show-all');
  await expect(footer).toBeVisible();
  await footer.click();
  await expect(footer).toHaveCount(0);

  // Expanded: the list is virtualized, so only a viewport-sized slice is mounted.
  const rows = group.locator('.session-row');
  await expect(group.locator('[data-virtual-row]').first()).toBeVisible();
  await expect.poll(async () => rows.count()).toBeGreaterThan(0);
  const mounted = await rows.count();
  expect(mounted).toBeLessThan(SYNTHETIC_COUNT);
  await expect(group.locator('.sidebar-session-list')).toBeVisible();

  // Scroll to the bottom of the sidebar and wait until the virtual window has
  // recomputed and a synthetic row is fully inside the viewport — the same
  // condition the click below relies on.
  await page.locator('.sidebar-scroll').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const clickedHandle = await page.waitForFunction(
    () => {
      const scroller = document.querySelector('.sidebar-scroll') as HTMLElement | null;
      if (!scroller) return null;
      const viewport = scroller.getBoundingClientRect();
      const mountedRows = [...scroller.querySelectorAll<HTMLElement>('.session-row[data-session-id^="synthetic-"]')];
      const hit = mountedRows.find((element) => {
        const rect = element.getBoundingClientRect();
        return rect.top >= viewport.top + 8 && rect.bottom <= viewport.bottom - 8;
      });
      return hit?.dataset.sessionId ?? null;
    },
    undefined,
    { timeout: 10_000 },
  );
  const clickedId = (await clickedHandle.jsonValue()) as string | null;
  expect(clickedId).toBeTruthy();
  expect(await rows.count()).toBeLessThan(SYNTHETIC_COUNT);
  await page.locator(`.session-row[data-session-id="${clickedId}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/session/${clickedId}`));
  await expect(page.locator(`.session-row[data-session-id="${clickedId}"]`)).toHaveClass(/active/);

  // A base session in the same project stays reachable by scrolling back up.
  await page.locator('.sidebar-scroll').evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(page.locator(`.session-row[data-session-id="${template.id}"]`)).toBeVisible();
  expect(await rows.count()).toBeLessThan(SYNTHETIC_COUNT);
});

test('virtualized sidebar survives collapsing a group above and pin/unpin', async ({ page, request }) => {
  const baseSessions = await loadSessions(request);
  const { projectPath } = await mockLargeProject(page, baseSessions, { preferredSuffix: '/server' });

  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  const group = page.locator(`.project-group[data-project-path="${projectPath}"]`);
  await expect(group).toBeVisible();
  const toggle = group.locator('.project-toggle');
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const footer = group.locator('.session-show-all');
  if ((await footer.count()) > 0) await footer.click();
  await expect(group.locator('[data-virtual-key]').first()).toBeVisible();

  // The pinned section above the virtualized project collapses without
  // scrolling the target list; VirtualList must remeasure its shared-scroller
  // listTop and keep the mounted window aligned with the visible list area.
  const above = page.locator('.sidebar-section[data-block-id="@pinned"]');
  await expect(above).toBeVisible();
  const aboveToggle = above.locator('.section-toggle');
  if ((await aboveToggle.getAttribute('aria-expanded')) === 'false') await aboveToggle.click();
  await expect(aboveToggle).toHaveAttribute('aria-expanded', 'true');
  await aboveToggle.click();
  await expect(aboveToggle).toHaveAttribute('aria-expanded', 'false');
  await group.scrollIntoViewIfNeeded();

  const layout = await group.locator('.sidebar-session-list').evaluate((list) => {
    const rows = [...list.querySelectorAll<HTMLElement>('[data-virtual-key]')].sort(
      (a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top,
    );
    let overlaps = 0;
    let gaps = 0;
    let keyMismatch = 0;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      const button = row.querySelector<HTMLElement>('.session-row');
      if (!button || row.dataset.virtualKey !== button.dataset.sessionId) keyMismatch += 1;
      if (index > 0) {
        const delta = row.getBoundingClientRect().top - rows[index - 1]!.getBoundingClientRect().bottom;
        if (delta < -0.5) overlaps += 1;
        if (delta > 2) gaps += 1;
      }
    }
    return { count: rows.length, overlaps, gaps, keyMismatch };
  });
  expect(layout.count).toBeGreaterThan(0);
  expect(layout.overlaps).toBe(0);
  expect(layout.gaps).toBe(0);
  expect(layout.keyMismatch).toBe(0);

  // Pin a synthetic row: it moves into the pinned section, and unpinning it
  // returns it to the project's virtualized list without losing measurements.
  const syntheticRow = group.locator('.session-row[data-session-id^="synthetic-"]').first();
  await expect(syntheticRow).toBeVisible();
  const id = (await syntheticRow.getAttribute('data-session-id'))!;
  const wrap = page.locator(`.session-row-wrap:has(> .session-row[data-session-id="${id}"])`).first();
  await wrap.hover();
  await wrap.locator('button[aria-label^="置顶："]').click();
  const pinnedRow = page.locator(`.session-row[data-session-id="${id}"]`);
  if ((await aboveToggle.getAttribute('aria-expanded')) === 'false') await aboveToggle.click();
  await expect(aboveToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(pinnedRow).toHaveCount(1);
  await expect(pinnedRow.locator('xpath=..').locator('button[aria-label^="取消置顶："]')).toHaveCount(1);

  await pinnedRow.locator('xpath=..').hover();
  await pinnedRow.locator('xpath=..').locator('button[aria-label^="取消置顶："]').click();
  await expect(group.locator(`.session-row[data-session-id="${id}"]`)).toHaveCount(1);
  await expect(group.locator('[data-virtual-key]').first()).toBeVisible();

  const mountedAfter = await group.locator('[data-virtual-key]').count();
  expect(mountedAfter).toBeLessThan(SYNTHETIC_COUNT);
});
