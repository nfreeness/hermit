import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import type { Block, Item, SessionDetail, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';
import { withCompact } from './display';
import { loadWholeTranscript, openAllTurns } from './transcript';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

import { DUPLICATE_MARKER, SESSION_IDS } from './corpus';

const DUPLICATE_SESSION = SESSION_IDS.duplicate;
const COMPACT_SESSION = SESSION_IDS.compact;

async function loadDetail(request: APIRequestContext, sessionId: string): Promise<SessionDetail | null> {
  const response = await request.get(`/api/sessions/${sessionId}`, { headers });
  if (!response.ok()) return null;
  return (await response.json()) as SessionDetail;
}

async function sessions(request: APIRequestContext): Promise<SessionSummary[]> {
  const response = await request.get('/api/sessions', { headers });
  if (!response.ok()) return [];
  return (await response.json()) as SessionSummary[];
}

async function openSession(page: Page, detail: SessionDetail) {
  await page.goto(`/session/${detail.summary.id}${TOKEN_QUERY}`);
  await page.locator('.messages').waitFor();
  await expect(page.locator('.head-title')).toHaveText(detail.summary.title);
}

function userTexts(items: Item[]): string[] {
  return items
    .filter((item): item is Extract<Item, { kind: 'user' }> => item.kind === 'user')
    .map((item) => item.text.trim())
    .filter(Boolean);
}

/** Text as the rendered DOM sees it (markdown markers removed). */
function plain(text: string): string {
  return text
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_`~#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function assistantTexts(items: Item[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (item.kind !== 'assistant') continue;
    for (const block of item.blocks) {
      if (block.kind === 'text' && block.text.trim()) out.push(block.text.trim());
    }
  }
  return out;
}

test('session URL is a real deep link and survives reload', async ({ page, request }) => {
  const list = await sessions(request);
  test.skip(list.length === 0, 'no sessions on this machine');
  const detail = (await loadDetail(request, DUPLICATE_SESSION)) ?? (await loadDetail(request, list[0].id));
  test.skip(!detail, 'session detail unavailable');

  await openSession(page, detail!);
  expect(new URL(page.url()).pathname).toBe(`/session/${detail!.summary.id}`);
  // The one-time handoff token is consumed and stored, never left in the URL.
  expect(new URL(page.url()).search).not.toContain('token=');

  await page.reload();
  await expect(page.locator('.head-title')).toHaveText(detail!.summary.title);
  expect(new URL(page.url()).pathname).toBe(`/session/${detail!.summary.id}`);

  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/');

  await page.goBack();
  await expect(page.locator('.head-title')).toHaveText(detail!.summary.title);
  expect(new URL(page.url()).pathname).toBe(`/session/${detail!.summary.id}`);
});

test('a streamed answer is rendered once after the run ends', async ({ page, request }) => {
  const detail = await loadDetail(request, DUPLICATE_SESSION);
  test.skip(!detail, 'duplicate-render session not present');
  const marker = DUPLICATE_MARKER;
  const hasMarker = assistantTexts(detail!.items).some((text) => text.includes(marker));
  test.skip(!hasMarker, 'marker text not in transcript');

  const restore = await withCompact(page, false);
  try {
    await openSession(page, detail!);
    // The marker lives in an early turn, but a cold open only loads the newest
    // page; walk up until the whole transcript is on screen. Finished turns
    // start folded, so open them before looking for intermediate prose.
    await loadWholeTranscript(page);
    await openAllTurns(page);
    const answers = page.locator('.markdown', { hasText: marker });
    await expect(answers).toHaveCount(1);
    // Detail reloads after a run transition must not append a second copy.
    await page.waitForTimeout(1_500);
    await expect(answers).toHaveCount(1);
  } finally {
    await restore();
  }
});

test('compaction keeps early user messages reachable and unique', async ({ page, request }) => {
  const detail = await loadDetail(request, COMPACT_SESSION);
  test.skip(!detail?.items.some((item) => item.kind === 'compact'), 'compact session not present');
  const users = userTexts(detail!.items);
  test.skip(users.length < 3, 'need early user messages');
  const target = users[0].slice(0, 24);
  const duplicateTargets = users.filter((text) => text.startsWith(target));
  test.skip(duplicateTargets.length !== 1, 'first user text is not unique');

  const restore = await withCompact(page, false);
  try {
    await openSession(page, detail!);
    // The early user messages live above the first page.
    await loadWholeTranscript(page);
    const message = page.locator('.message-user', { hasText: target });
    await expect(message).toHaveCount(1);
    await expect(page.locator('.compact-item').first()).toHaveCount(1);
  } finally {
    await restore();
  }
});

test('nav rail appears at two user messages and tracks the current tick', async ({ page, request }) => {
  const detail = await loadDetail(request, SESSION_IDS.compactAlt);
  test.skip(!detail, 'two-message session not present');
  const users = userTexts(detail!.items);
  expect(users.length).toBe(2);

  await openSession(page, detail!);
  // The rail counts questions in the loaded window; load the rest first.
  await loadWholeTranscript(page);
  const nav = page.locator('.message-nav');
  await expect(nav).toBeVisible();
  const ticks = page.locator('.message-tick');
  await expect(ticks.first()).toBeVisible();
  await expect(ticks).toHaveCount(2);
  await expect(page.locator('.message-tick.active')).toHaveCount(1);

  await ticks.first().hover({ force: true });
  await expect(page.locator('.message-nav-preview')).toBeVisible();
  await expect(page.locator('.message-nav-preview .preview-question')).not.toBeEmpty();
});

test('new-chat draft survives session and project switches', async ({ page, request }) => {
  const projects = (await sessions(request)).map((session) => session.projectPath);
  const uniqueProjects = [...new Set(projects)];
  test.skip(uniqueProjects.length === 0, 'no projects on this machine');

  await page.goto(`/${TOKEN_QUERY}`);
  await page.evaluate(() => {
    localStorage.removeItem('hermit.active.v1');
    sessionStorage.removeItem('hermit.active.v1');
  });
  await page.goto(`/${TOKEN_QUERY}`);
  await page.locator('.sidebar').waitFor();
  await expect(page.locator('.new-chat-view')).toBeVisible();

  const textarea = page.locator('.composer-input');
  const draft = '草稿保留测试 · 第四版';
  await textarea.fill(draft);
  await expect(textarea).toHaveText(draft);
  await page
    .locator('.composer input[type="file"]')
    .setInputFiles([{ name: 'draft.png', mimeType: 'image/png', buffer: PNG }]);
  await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(1);

  if (uniqueProjects.length > 1) {
    await page.locator('.new-chat-controls .project-pill').click();
    const options = page.locator('.project-popover-item');
    const count = await options.count();
    for (let index = 0; index < count; index += 1) {
      const option = options.nth(index);
      const selected = await option.evaluate((node) => node.classList.contains('selected'));
      if (!selected) {
        await option.click();
        break;
      }
    }
    await expect(textarea).toHaveText(draft);
  }

  // Go to a session and back: the draft is saved and restored.
  const firstSession = page.locator('.session-row').first();
  test.skip((await firstSession.count()) === 0, 'current project has no sessions');
  await firstSession.click();
  await expect(page.locator('.session-row-wrap.active')).toHaveCount(1);
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await expect(page.locator('.composer-input')).toHaveText(draft);
  await expect(page.locator('.image-chip:not(.uploading)')).toHaveCount(1);
});

test('a permission choice stays in its own conversation', async ({ page, request }) => {
  const list = await sessions(request);
  test.skip(list.length === 0, 'no sessions on this machine');
  // Claude Code records the permission mode per session. A draft's pick becomes
  // the default for the next new conversation, but it must never rewrite the
  // recorded mode of a conversation that is already open.
  const target = list.find(
    (session) =>
      Boolean(session.title) &&
      !session.archivedAt &&
      !session.running &&
      session.permissionMode !== 'plan' &&
      session.permissionMode !== 'bypassPermissions',
  );
  test.skip(!target, 'no idle session with a non-bypass mode');
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    lastPermissionMode?: string | null;
  };

  try {
    await page.goto(`/${TOKEN_QUERY}`);
    // Both planes: localStorage holds shared defaults, sessionStorage this
    // window's live view. A fresh-window reset has to clear both.
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.goto(`/${TOKEN_QUERY}`);
    await page.locator('.sidebar').waitFor();
    await expect(page.locator('.new-chat-view')).toBeVisible();

    await page.locator('.permission-chip').click();
    await page.getByRole('menuitem', { name: /全部放行/ }).click();
    await expect(page.locator('.permission-chip')).toContainText('全部放行');

    // Open another conversation: its recorded mode wins, and the draft's pick
    // must not turn into a process-wide setting.
    await page.goto(`/session/${target!.id}${TOKEN_QUERY}`);
    await page.locator('.composer-input').waitFor();
    await expect(page.locator('.permission-chip')).not.toContainText('全部放行');

    await page.reload();
    await page.locator('.composer-input').waitFor();
    await expect(page.locator('.permission-chip')).not.toContainText('全部放行');
  } finally {
    // The pick is remembered server-side now, so leaving it behind would change
    // the user's next real conversation.
    await request.patch('/api/preferences', {
      headers,
      data: { lastPermissionMode: before.lastPermissionMode ?? null },
    });
  }
});

test('a new conversation starts from the last picked permission mode', async ({ page, request }) => {
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    lastPermissionMode?: string | null;
  };
  try {
    // Start from the built-in default so the pick below is always a change.
    await request.patch('/api/preferences', {
      headers,
      data: { lastPermissionMode: null },
    });
    await page.goto(`/${TOKEN_QUERY}`);
    // Both planes: localStorage holds shared defaults, sessionStorage this
    // window's live view. A fresh-window reset has to clear both.
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.goto(`/${TOKEN_QUERY}`);
    await page.locator('.new-chat-view').waitFor();
    await expect(page.locator('.permission-chip')).toContainText('自动');

    await page.locator('.permission-chip').click();
    const saved = page.waitForResponse(
      (response) => response.url().includes('/api/preferences') && response.request().method() === 'PATCH',
    );
    await page.getByRole('menuitem', { name: /^手动 / }).click();
    await saved;
    await expect(page.locator('.permission-chip')).toContainText('手动');

    // A reload loses all component state; the mode has to come back from the
    // server's remembered value rather than from what is still on screen.
    await page.reload();
    await page.locator('.new-chat-view').waitFor();
    await expect(page.locator('.permission-chip')).toContainText('手动');

    // Starting another new chat while already in a same-project draft must
    // keep the last pick too. This path changes no state dependency, so the
    // fallback has to be resolved where the new chat is applied.
    await page.locator('.new-chat-btn').click();
    await expect(page.locator('.new-chat-view')).toBeVisible();
    await expect(page.locator('.permission-chip')).toContainText('手动');

    // Back from settings re-enters the draft through the long-lived popstate
    // handler, whose render may predate the preference update.
    await page.locator('button[aria-label="设置"]').click();
    await expect(page).toHaveURL(/\/settings/);
    await page.goBack();
    await expect(page.locator('.new-chat-view')).toBeVisible();
    await expect(page.locator('.permission-chip')).toContainText('手动');
  } finally {
    await request.patch('/api/preferences', {
      headers,
      data: { lastPermissionMode: before.lastPermissionMode ?? null },
    });
  }
});

test('a new conversation starts in auto when no mode was picked', async ({ page, request }) => {
  const before = (await (await request.get('/api/preferences', { headers })).json()) as {
    lastPermissionMode?: string | null;
  };
  try {
    await request.patch('/api/preferences', {
      headers,
      data: { lastPermissionMode: null },
    });
    await page.goto(`/${TOKEN_QUERY}`);
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.goto(`/${TOKEN_QUERY}`);
    await page.locator('.new-chat-view').waitFor();
    await expect(page.locator('.permission-chip')).toContainText('自动');
  } finally {
    await request.patch('/api/preferences', {
      headers,
      data: { lastPermissionMode: before.lastPermissionMode ?? null },
    });
  }
});

test('a folded turn is its digest and its prose in order, runs folded away', async ({ page, request }) => {
  const detail = await loadDetail(request, SESSION_IDS.group);
  test.skip(!detail, 'focus session not present');

  // Scan from the end for a turn that both explains itself before its tools
  // and concludes after them. The newest turn may open directly on a tool, and
  // the fold contract (digest plus conclusion) only covers turns with prose on
  // both sides of the work.
  const turns: Item[][] = [];
  for (const item of detail!.items) {
    if (item.kind === 'user') turns.push([]);
    else if (turns.length > 0) turns[turns.length - 1].push(item);
  }
  const prose = (blocks: Block[]) =>
    blocks
      .filter((block): block is Extract<Block, { kind: 'text' }> => block.kind === 'text')
      .map((block) => block.text.trim())
      .filter((text) => text.length > 30);
  let chosen: { before: string[]; after: string[] } | null = null;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const flat = turns[index].flatMap((item) => (item.kind === 'assistant' ? item.blocks : []));
    let lastTool = -1;
    flat.forEach((block, blockIndex) => {
      if (block.kind === 'tool') lastTool = blockIndex;
    });
    const shape = {
      before: prose(flat.slice(0, lastTool)),
      after: prose(flat.slice(lastTool + 1)),
    };
    if (shape.before.length > 0 && shape.after.length > 0) {
      chosen = shape;
      break;
    }
  }
  test.skip(!chosen, 'no turn with prose before and after its tools');

  const restore = await withCompact(page, true);
  try {
    await openSession(page, detail!);
    const finalText = plain(chosen!.after[chosen!.after.length - 1]).slice(0, 24);
    const earlierText = plain(chosen!.before[0]).slice(0, 24);
    // Folded groups keep their conclusion on screen, which identifies the turn.
    const group = page.locator('.focus-group').filter({ hasText: finalText }).last();
    await expect(group).toBeVisible();
    // A folded turn keeps its digest and its closing answer only; every
    // earlier paragraph and all process sit behind the digest, the way Desktop
    // folds a turn into "Worked for 12m 35s".
    await expect(group.locator('.turn-digest')).toBeVisible();
    const timeline = group.locator('.turn-timeline');
    await expect(timeline).toBeVisible();
    const final = timeline.locator('.turn-text .markdown', { hasText: finalText }).first();
    await expect(final).toHaveCount(1);
    await expect(timeline.locator('.turn-text .markdown', { hasText: earlierText })).toHaveCount(0);
    await expect(group.locator('.turn-segment')).toHaveCount(0);
    await expect(group.locator('.tool-card')).toHaveCount(0);

    // The digest restores the whole turn in place: earlier prose returns in
    // transcript order, and standard opens every run with its calls inside.
    await group.locator('.turn-digest').click();
    await expect(group.locator('.turn-segment').first()).toBeVisible();
    const earlier = timeline.locator('.turn-text .markdown', { hasText: earlierText }).first();
    await expect(earlier).toHaveCount(1);
    expect(
      await earlier.evaluate(
        (node, other) => (node.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        await final.elementHandle(),
      ),
    ).toBe(true);
    await expect(group.locator('.tool-card').first()).toBeVisible();
    // A run still folds by hand, and its calls go with it.
    const head = group.locator('.turn-segment-head').first();
    await expect(head).toHaveAttribute('aria-expanded', 'true');
    await head.click();
    await expect(head).toHaveAttribute('aria-expanded', 'false');
    await expect(group.locator('.turn-segment').first()).not.toHaveClass(/\bopen\b/);
  } finally {
    await restore();
  }
});
