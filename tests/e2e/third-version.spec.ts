import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type Page, type APIRequestContext, type Locator } from '@playwright/test';
import type { Item, ProjectInfo, SessionDetail, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';
import { loadWholeTranscript } from './transcript';
import { SESSION_IDS } from './corpus';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };

const COMPACT_SESSIONS = [SESSION_IDS.compact, SESSION_IDS.compactAlt];
const NAV_SESSION = SESSION_IDS.nav;
const SUBAGENT_SESSION = SESSION_IDS.subagent;

/** Left edge of the rendered text (ignores element padding), rounded to px. */
async function textLeft(locator: Locator): Promise<number> {
  return locator.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return Math.round(range.getBoundingClientRect().left);
  });
}

async function loadDetail(request: APIRequestContext, sessionId: string): Promise<SessionDetail | null> {
  const response = await request.get(`/api/sessions/${sessionId}`, { headers });
  if (!response.ok()) return null;
  return (await response.json()) as SessionDetail;
}

async function openSession(page: Page, detail: SessionDetail) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await page.locator('.sidebar').waitFor();
  // The app persists the active session once its first list arrives. Setting
  // the key before that write completes lets it overwrite the target and the
  // reload lands on a fresh chat, so wait for the projects to render first.
  await page.locator('.project-group').first().waitFor();
  await page.waitForTimeout(150);
  // The active conversation is window-local now: sessionStorage is the live
  // value, localStorage only the default a new window inherits.
  await page.evaluate(
    ({ projectPath, sessionId }) => {
      sessionStorage.setItem('hermit.active.v1', JSON.stringify({ projectPath, sessionId }));
    },
    {
      projectPath: detail.summary.projectPath,
      sessionId: detail.summary.id,
    },
  );
  await page.reload();
  await page.locator('.messages').waitFor();
  await expect(page.locator('.head-title')).toHaveText(detail.summary.title);
}

/**
 * Wait for a project's disclosure to finish opening.
 *
 * While `grid-template-rows` animates from 0fr to 1fr, `collapse-inner` is
 * shorter than its content and therefore scrollable. Playwright scrolls a
 * target into view before clicking; the animation then moves it and the click
 * lands elsewhere. The row count reaches its expanded value before the
 * animation ends, so the count is not the signal — wait until the row has
 * grown to the content height.
 */
async function waitForProjectOpen(group: Locator, timeout = 5_000): Promise<void> {
  await expect
    .poll(
      () =>
        group.evaluate((node) => {
          const toggle = node.querySelector<HTMLElement>('.project-toggle');
          const collapse = node.querySelector<HTMLElement>('.collapse');
          const inner = collapse?.querySelector<HTMLElement>('.collapse-inner');
          if (!toggle || !collapse || !inner) return false;
          if (toggle.getAttribute('aria-expanded') !== 'true') return false;
          const content = inner.scrollHeight;
          if (content === 0) return false;
          const rowSize = Number.parseFloat(getComputedStyle(collapse).gridTemplateRows);
          return Math.abs(rowSize - content) <= 1;
        }),
      { timeout, message: 'the project disclosure never finished opening' },
    )
    .toBe(true);
}

/**
 * Open a project and wait for the disclosure to settle. The active project's
 * auto-expand can land between reading `aria-expanded` and the click, which
 * would collapse the group instead; ask again when that happens.
 */
async function ensureProjectOpen(group: Locator): Promise<void> {
  const toggle = group.locator('.project-toggle');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    try {
      await waitForProjectOpen(group, 1_500);
      return;
    } catch {
      // The auto-expand landed under the click; read the state again.
    }
  }
  await waitForProjectOpen(group);
}

/**
 * The project group this checkout belongs to, and the rows it should show.
 *
 * The sidebar groups sessions by the project's `paths`, not by the literal
 * checkout path: a linked worktree (and a checkout nested inside another repo)
 * is a spelling of the same project, so sessions from nested projects can
 * appear in the same group. Resolve membership the same way the UI does, or a
 * worktree run counts a different list than the one on screen.
 */
async function projectUnderTest(
  request: APIRequestContext,
  sessions: SessionSummary[],
): Promise<{ project: ProjectInfo; rows: string[] } | null> {
  const projects = (await (await request.get('/api/projects', { headers })).json()) as ProjectInfo[];
  const cwd = process.cwd();
  const project = projects.find((candidate) => {
    const paths = candidate.paths?.length ? candidate.paths : [candidate.path];
    return paths.includes(cwd);
  });
  if (!project) return null;
  const paths = new Set(project.paths?.length ? project.paths : [project.path]);
  const rows = sessions
    .filter((session) => paths.has(session.projectPath) && !session.pinnedAt && !session.archivedAt)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    .map((session) => session.title);
  return { project, rows };
}

test('compact summary stays collapsed and is not a user bubble', async ({ page, request }) => {
  let detail: SessionDetail | null = null;
  for (const id of COMPACT_SESSIONS) {
    const candidate = await loadDetail(request, id);
    if (candidate?.items.some((item) => item.kind === 'compact')) {
      detail = candidate;
      break;
    }
  }
  test.skip(!detail, 'no session with a compact boundary on this machine');
  const compact = detail!.items.find((item) => item.kind === 'compact')!;
  const compactSummary = compact.summary;
  test.skip(!compactSummary, 'compact boundary has no summary');
  await openSession(page, detail!);
  // The compact boundary is at the start of the file; the first page only has
  // the newest rows.
  await loadWholeTranscript(page);
  // Standard keeps a finished turn folded to its digest; open it to reach the
  // compact boundary inside.
  const digest = page.locator('.turn-digest').first();
  await digest.click();
  await expect(digest).toHaveAttribute('aria-expanded', 'true');

  const compactItem = page.locator('.compact-item');
  await expect(compactItem).toBeVisible();
  await expect(compactItem.locator('.compact-title')).toHaveText('上下文已压缩');
  await expect(compactItem.locator('.compact-summary')).toHaveCount(0);
  await expect(page.locator('.message-user', { hasText: compactSummary!.slice(0, 48) })).toHaveCount(0);

  await compactItem.locator('.compact-head').click();
  await expect(compactItem.locator('.compact-summary')).toBeVisible();
  await expect(compactItem.locator('.compact-head')).toHaveAttribute('aria-expanded', 'true');

  await page.locator('.context-ring').click();
  await expect(page.locator('.context-meta').first()).toContainText(/估算|快照|实时/);
});

test('message rail previews and jumps to an earlier question', async ({ page, request }) => {
  const list = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
  let detail = await loadDetail(request, NAV_SESSION);
  const usersOf = (value: SessionDetail | null) =>
    value?.items.filter((item): item is Extract<Item, { kind: 'user' }> => item.kind === 'user') ?? [];
  if (!detail || usersOf(detail).length < 4) {
    detail = null;
    for (const summary of list) {
      const candidate = await loadDetail(request, summary.id);
      if (candidate && usersOf(candidate).length >= 4) {
        detail = candidate;
        break;
      }
    }
  }
  test.skip(!detail, 'no session with four user messages');
  const users = usersOf(detail);
  await openSession(page, detail!);
  // The rail shows one tick per loaded question; the earliest ones are on
  // pages above the first.
  await loadWholeTranscript(page);

  const nav = page.locator('.message-nav');
  await expect(nav).toBeVisible();
  const ticks = page.locator('.message-tick');
  await expect(ticks).toHaveCount(users.length);
  await ticks.last().hover({ force: true });
  await expect(page.locator('.message-nav-preview')).toBeVisible();
  await expect(page.locator('.message-nav-preview .preview-question')).not.toBeEmpty();

  await ticks.first().click();
  const anchor = page.locator(`[data-item-id="${users[0].id}"]`);
  await expect(anchor).toHaveCount(1);
  await page.waitForTimeout(700);
  await expect(anchor).toBeInViewport();
});

test('a project collapses to five sessions and resets after reopening', async ({ page, request }) => {
  const sessions = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
  const under = await projectUnderTest(request, sessions);
  if (!under) {
    test.skip(true, 'Hermit project is not listed');
    return;
  }
  const { project, rows: expected } = under;
  test.skip(expected.length <= 5, 'Hermit project has no collapsed preview');

  await page.goto(`/?token=${encodeURIComponent(token)}`);
  const group = page.locator(`.project-group[data-project-path="${project.path}"]`).first();
  await expect(group).toBeVisible();
  const toggle = group.locator('.project-toggle');
  await ensureProjectOpen(group);

  const rows = group.locator('.session-row');
  await expect(rows).toHaveCount(5);
  await expect(group.locator('.session-show-all')).toContainText(`显示全部 ${expected.length} 项`);
  expect(await group.locator('.session-title-text').allTextContents()).toEqual(expected.slice(0, 5));

  await group.locator('.session-show-all').click();
  await expect(rows).toHaveCount(expected.length);
  await expect(group.locator('.session-show-all')).toHaveCount(0);

  await toggle.click();
  await expect(rows).toHaveCount(0);
  await toggle.click();
  await expect(rows).toHaveCount(5);
  await expect(group.locator('.session-show-all')).toBeVisible();
});

test('an empty project expands to a “暂无会话” hint', async ({ page, request }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-empty-'));
  const name = path.basename(dir);
  const created = await request.post('/api/projects', { headers, data: { path: dir } });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: string };
  try {
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    const group = page.locator('.project-group').filter({ hasText: name }).first();
    await expect(group).toBeVisible();
    const toggle = group.locator('.project-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(group.locator('.session-empty')).toHaveText('暂无会话');
    await expect(group.locator('.session-row')).toHaveCount(0);
    // 项目名与“暂无会话”必须共用同一条文字左边界。
    expect(await textLeft(group.locator('.session-empty'))).toBe(await textLeft(group.locator('.project-name')));
  } finally {
    await request.delete(`/api/projects/${encodeURIComponent(id)}`, { headers });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('“显示全部” has no chevron icon', async ({ page, request }) => {
  const sessions = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
  const under = await projectUnderTest(request, sessions);
  if (!under) {
    test.skip(true, 'Hermit project is not listed');
    return;
  }
  const { project, rows } = under;
  const count = rows.length;
  test.skip(count <= 5, 'Hermit project has no collapsed preview');

  await page.goto(`/?token=${encodeURIComponent(token)}`);
  const group = page.locator(`.project-group[data-project-path="${project.path}"]`).first();
  const toggle = group.locator('.project-toggle');
  // The active project may still be opening; wait for that animation instead
  // of guessing how long it takes, or the toggle below can collapse it.
  await ensureProjectOpen(group);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const showAll = group.locator('.session-show-all');
  await expect(showAll).toBeVisible();
  await expect(showAll.locator('svg')).toHaveCount(0);
  expect((await showAll.innerText()).trim()).toBe(`显示全部 ${count} 项`);
  // 项目名、会话标题、“显示全部”共用同一条文字左边界。
  const nameLeft = await textLeft(group.locator('.project-name'));
  expect(await textLeft(group.locator('.session-title-text').first())).toBe(nameLeft);
  expect(await textLeft(showAll)).toBe(nameLeft);
});

test('subagent tab lists agents and opens a detail transcript', async ({ page, request }) => {
  const detail = await loadDetail(request, SUBAGENT_SESSION);
  const agents = await (await request.get(`/api/sessions/${SUBAGENT_SESSION}/subagents`, { headers }))
    .json()
    .catch(() => null);
  test.skip(!detail || !Array.isArray(agents) || agents.length === 0, 'no subagents on this machine');
  await openSession(page, detail!);

  // The closed workbench keeps the pane's own width and hides it inside a
  // zero-width shell, so the shell is what tells us whether it is shown.
  if (
    (await page
      .locator('.right-shell')
      .boundingBox()
      .then((box) => box?.width ?? 0)) < 100
  ) {
    await page.getByRole('button', { name: '展开辅助侧栏' }).click();
    // The workbench animates open. Opening a menu while the shell is still
    // resizing lets the browser's scroll-into-view dismiss it mid-click, so
    // wait until the shell matches the pane's width.
    await expect
      .poll(async () => {
        const shell = await page.locator('.right-shell').boundingBox();
        const pane = await page.locator('.right-sidebar').boundingBox();
        return Boolean(shell && pane && Math.abs(shell.width - pane.width) < 1);
      })
      .toBe(true);
  }
  // Subagents and background commands share the tasks pane; agent rows carry
  // the agent kind and open a conversation instead of unfolding in place.
  await page.locator('.rsb-tool-card[data-tool="tasks"]').click();

  const rows = page.locator('.process-item:has(.process-row[data-process-kind="agent"])');
  await expect(rows).toHaveCount(agents.length);
  await rows.first().click();
  await expect(page.locator('.process-view')).toBeVisible();
  await expect(page.locator('.subagent-message-list .message').first()).toBeVisible();
});
