import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { Item, SessionDetail, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

async function detail(request: APIRequestContext, id: string): Promise<SessionDetail> {
  const response = await request.get(`/api/sessions/${encodeURIComponent(id)}`, { headers });
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as SessionDetail;
}

async function pickTarget(
  request: APIRequestContext,
): Promise<{ session: SessionSummary; projectName: string; detail: SessionDetail } | null> {
  const projects = (await (await request.get('/api/projects', { headers })).json()) as Array<{
    name: string;
    path: string;
  }>;
  const configured = new Map(projects.map((project) => [project.path, project.name]));
  const response = await request.get('/api/sessions', { headers });
  const sessions = (await response.json()) as SessionSummary[];
  for (const session of sessions.slice(0, 30)) {
    if (session.archivedAt || session.running) continue;
    const projectName = configured.get(session.projectPath);
    if (!projectName) continue;
    const sessionDetail = await detail(request, session.id);
    const users = sessionDetail.items.filter((item) => item.kind === 'user');
    // Two turns make "fork the first one" observable as a shorter transcript.
    // Count turns, not replies: a prompt the CLI answered nothing to (a
    // `/clear` line) opens a turn with no focus group, and the first group
    // would then be the last one, where forking keeps the whole transcript.
    const forkableTurns = new Set(
      sessionDetail.items
        .filter((item) => item.kind === 'assistant' && Boolean(item.chainUuid))
        .map((item) => item.turnId)
        .filter((turnId): turnId is string => Boolean(turnId)),
    );
    if (users.length >= 2 && forkableTurns.size >= 2) {
      return { session, projectName, detail: sessionDetail };
    }
  }
  return null;
}

async function openSession(page: Page, session: SessionSummary, projectName: string): Promise<boolean> {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  // Projects arrive after the first `/api/projects` + WS sync; checking the
  // count right after the sidebar paints races that render and silently skips
  // the test. Wait for the list, then decide whether this project is missing.
  await expect.poll(async () => page.locator('.project-row').count(), { timeout: 15_000 }).toBeGreaterThan(0);
  const projectRow = page.locator('.project-row', { hasText: projectName });
  if ((await projectRow.count()) === 0) return false;
  const expanded = await projectRow.locator('.project-toggle').getAttribute('aria-expanded');
  if (expanded !== 'true') await projectRow.locator('.project-toggle').click();
  const showAll = projectRow.locator('.session-show-all');
  if (await showAll.isVisible().catch(() => false)) await showAll.click();
  const row = page.locator('.session-row', { hasText: session.title }).first();
  if ((await row.count()) === 0) return false;
  await row.scrollIntoViewIfNeeded();
  // The list can re-render while Claude writes jsonl; a DOM click skips
  // Playwright's stability wait on a detached row.
  await row.evaluate((element) => (element as HTMLElement).click());
  await expect(page.locator('.focus-group').first()).toBeVisible();
  return true;
}

test('fork a conversation right after an AI reply', async ({ page, request }) => {
  const target = await pickTarget(request);
  test.skip(!target, 'no idle session with two assistant turns');
  const beforeCount = target!.detail.items.length;

  const opened = await openSession(page, target!.session, target!.projectName);
  test.skip(!opened, 'session is not reachable from the sidebar');

  const firstGroup = page.locator('.focus-group').first();
  const forkButton = firstGroup.locator('[aria-label="从这里分叉"]');
  await expect(forkButton).toHaveCount(1);
  await expect(forkButton).toBeVisible();
  await page.screenshot({ path: path.join(artifacts, 'fork-button-light.png') });

  // The fork is named after its origin, with the marker up front. Capture the
  // ids first so cleanup only ever deletes the session this test created.
  const baseTitle = target!.session.title
    .replace(/^(?:\[Fork\]\s*)+/i, '')
    .replace(/\s*\(fork\)$/i, '')
    .trim();
  const expectedTitle = `[Fork] ${baseTitle}`;
  const beforeIds = new Set(
    ((await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[]).map((session) => session.id),
  );
  const findFork = (sessions: SessionSummary[]) =>
    sessions
      .filter((session) => !beforeIds.has(session.id))
      .filter((session) => session.title === expectedTitle)
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];

  await forkButton.click();
  await expect(page.locator('.hm-toast')).toContainText('已从这条回复分叉');

  // The fork shows up as its own session and ends on the AI reply we clicked.
  // The list is written asynchronously; poll instead of reading once, so a
  // failed read cannot skip cleanup and leave a real transcript in ~/.claude.
  let forked: SessionSummary | undefined;
  try {
    await expect
      .poll(
        async () => {
          const list = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
          forked = findFork(list);
          return Boolean(forked);
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    const forkedDetail = await detail(request, forked!.id);
    expect(forkedDetail.items.length).toBeLessThan(beforeCount);
    // The fork can end on a trailing bookkeeping row (queue/system events with
    // no uuid). It never renders, so "the fork ends on the reply" is about the
    // last visible item, not the last line of the file.
    const visible = forkedDetail.items.filter((item) => item.kind !== 'internal');
    const last: Item | undefined = visible.at(-1);
    expect(last?.kind).toBe('assistant');
    expect((last as Extract<Item, { kind: 'assistant' }>).chainUuid).toBeTruthy();
    // The original transcript is untouched.
    expect((await detail(request, target!.session.id)).items.length).toBe(beforeCount);
    await page.screenshot({ path: path.join(artifacts, 'forked-session-light.png') });
  } finally {
    if (!forked) {
      // It may have landed after the last poll; look once more so a failed
      // assertion does not leave a real transcript behind.
      const list = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
      forked = findFork(list);
    }
    if (forked) {
      await request.delete(`/api/sessions/${encodeURIComponent(forked.id)}`, { headers });
    }
  }
});
