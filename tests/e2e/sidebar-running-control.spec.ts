import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page, type Route } from '@playwright/test';
import type { SessionChanges, SessionControl, SessionDetail, SessionSummary } from '@hermit/protocol';
import { SESSION_IDS } from './corpus';
import { E2E_SANDBOX_DIR } from './sandbox';
import { readToken } from './token';

/**
 * The sidebar's running signal is derived once from local runs and the
 * server-published `control`. These specs drive it through intercepted list
 * responses on corpus sessions, so no real Claude process or backend fixture
 * is involved.
 */

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

/** Shift the fixed corpus timestamps into the activity view's window. */
const SHIFT = Date.now() - Date.parse('2026-11-15T09:00:00.000Z');

interface TargetState {
  control?: SessionControl;
  held?: boolean;
  heldBy?: SessionSummary['heldBy'];
  running?: boolean;
  turnEnded?: boolean;
  runningSource?: SessionSummary['runningSource'];
  waitingEpisode?: string;
  waitingAcked?: boolean;
  unreadAt?: string | null;
}

function background(phase: 'running' | 'blocked' | 'finished'): SessionControl {
  return {
    holder: 'background',
    phase,
    action: phase === 'finished' ? 'release' : 'stop',
    ...(phase === 'finished' ? {} : { fork: { mode: 'none' as const, token: 'tok' } }),
    revision: `rev-${phase}`,
  } as SessionControl;
}

function external(
  phase: 'running' | 'waiting' | 'background' | 'idle',
  extra: Partial<Extract<SessionControl, { holder: 'external' }>> = {},
): SessionControl {
  return { holder: 'external', phase, revision: `rev-${phase}`, ...extra };
}

function applyTarget(summary: SessionSummary, state: TargetState): SessionSummary {
  const next: SessionSummary = { ...summary };
  if (state.control) next.control = state.control;
  else delete next.control;
  delete next.held;
  delete next.heldBy;
  delete next.running;
  delete next.turnEnded;
  delete next.runningSource;
  delete next.waitingEpisode;
  delete next.waitingAcked;
  delete next.unreadAt;
  if (state.held !== undefined) next.held = state.held;
  if (state.heldBy !== undefined) next.heldBy = state.heldBy;
  if (state.running !== undefined) next.running = state.running;
  if (state.turnEnded !== undefined) next.turnEnded = state.turnEnded;
  if (state.runningSource !== undefined) next.runningSource = state.runningSource;
  if (state.waitingEpisode !== undefined) next.waitingEpisode = state.waitingEpisode;
  if (state.waitingAcked !== undefined) next.waitingAcked = state.waitingAcked;
  if (state.unreadAt) next.unreadAt = state.unreadAt;
  return next;
}

async function fulfillJson(route: Route, response: Awaited<ReturnType<Route['fetch']>>, body: unknown): Promise<void> {
  const responseHeaders: Record<string, string> = {
    ...response.headers(),
    'content-type': 'application/json',
  };
  delete responseHeaders['content-length'];
  delete responseHeaders.etag;
  delete responseHeaders['content-encoding'];
  await route.fulfill({ status: response.status(), headers: responseHeaders, body: JSON.stringify(body) });
}

async function mockControlStates(
  page: Page,
  states: Map<string, TargetState>,
): Promise<{ changesRequests: () => number }> {
  let changesRequests = 0;
  const patchList = (sessions: SessionSummary[]): SessionSummary[] =>
    sessions.map((session) => {
      const updatedAt = new Date(Date.parse(session.updatedAt) + SHIFT).toISOString();
      const state = states.get(session.id);
      return state ? applyTarget({ ...session, updatedAt }, state) : { ...session, updatedAt };
    });
  const guard = (handler: (route: Route) => Promise<void>) => async (route: Route) => {
    try {
      await handler(route);
    } catch (error) {
      // The app keeps polling while the test runs; a late request can still be
      // in flight when Playwright tears the page down.
      const message = error instanceof Error ? error.message : String(error);
      if (
        page.isClosed() ||
        message.includes('Response has been disposed') ||
        message.includes('Target page, context or browser has been closed')
      ) {
        return;
      }
      throw error;
    }
  };

  await page.route(
    (url) => url.pathname === '/api/sessions' || url.pathname === '/api/sessions/changes',
    guard(async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/api/sessions') {
        if (request.method() !== 'GET') return route.continue();
        const requestHeaders = { ...request.headers() };
        delete requestHeaders['if-none-match'];
        delete requestHeaders['if-modified-since'];
        const response = await route.fetch({ headers: requestHeaders });
        if (!response.ok()) return route.fulfill({ response });
        const sessions = (await response.json()) as SessionSummary[];
        await fulfillJson(route, response, patchList(sessions));
        return;
      }
      if (request.method() !== 'POST') return route.continue();
      changesRequests += 1;
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const changes = (await response.json()) as SessionChanges;
      changes.sessions = patchList(changes.sessions);
      await fulfillJson(route, response, changes);
    }),
  );

  return { changesRequests: () => changesRequests };
}

function projectRow(page: Page, name: string) {
  return page.locator('.project-row').filter({ has: page.locator('.project-name', { hasText: name }) });
}

function sessionRow(page: Page, sessionId: string) {
  return page.locator(`.session-row[data-session-id="${sessionId}"]`);
}

function activitySection(page: Page, label: string) {
  return page
    .locator('.sidebar-scroll > .sidebar-section')
    .filter({ has: page.locator(':scope > .section-head .section-label', { hasText: label }) });
}

async function expandProject(page: Page, name: string) {
  const row = projectRow(page, name);
  const toggle = row.locator('.project-toggle');
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

test('项目视图与活动视图：control 各相位驱动转圈、项目图标呼吸与等待点', async ({ page }) => {
  const errors = collectErrors(page);
  const states = new Map<string, TargetState>([
    [SESSION_IDS.residue, { control: external('running') }],
    [SESSION_IDS.short, { control: background('running'), unreadAt: '2026-12-20T00:00:00.000Z' }],
    [
      SESSION_IDS.toolEnd,
      {
        control: external('waiting'),
        held: true,
        heldBy: 'terminal',
        running: false,
        waitingEpisode: 'ep-1',
        waitingAcked: false,
        unreadAt: '2026-12-20T00:00:00.000Z',
      },
    ],
    [SESSION_IDS.noTool, { control: background('finished') }],
    [SESSION_IDS.scroll, { control: background('blocked') }],
  ]);
  await mockControlStates(page, states);
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();

  // Collapsed project heads breathe only for a project with a running row.
  const hermit = projectRow(page, 'Hermit');
  await expect(hermit.locator('.project-folder-icon')).toHaveClass(/\brunning\b/);
  await expect(page.locator('.project-folder-icon.running')).toHaveCount(1);

  await expandProject(page, 'Hermit');
  await expect(sessionRow(page, SESSION_IDS.residue).locator('.session-spinner')).toHaveCount(1);
  await expect(sessionRow(page, SESSION_IDS.short).locator('.session-spinner')).toHaveCount(1);
  // Running wins over unread: a spinner, never the unread dot.
  await expect(sessionRow(page, SESSION_IDS.short).locator('.session-unread')).toHaveCount(0);
  await expect(sessionRow(page, SESSION_IDS.short).locator('.session-waiting')).toHaveCount(0);

  // Waiting shows the external wait dot, not a spinner or unread dot.
  const waitingRow = sessionRow(page, SESSION_IDS.toolEnd);
  await expect(waitingRow.locator('.session-spinner')).toHaveCount(0);
  await expect(waitingRow.locator('.session-waiting')).toHaveCount(1);
  await expect(waitingRow.locator('.session-unread')).toHaveCount(0);

  // Finished, blocked and idle occupancy never read as running or waiting.
  for (const id of [SESSION_IDS.noTool, SESSION_IDS.scroll]) {
    const row = sessionRow(page, id);
    await expect(row.locator('.session-spinner')).toHaveCount(0);
    await expect(row.locator('.session-waiting')).toHaveCount(0);
    await expect(row.locator('.session-unread')).toHaveCount(0);
  }
  await page.screenshot({ path: path.join(artifacts, 'sidebar-running-control-project-light.png') });

  // Activity view: the same resolved set decides the running group.
  await page.locator('.sidebar .view-toggle').click();
  const running = activitySection(page, '正在运行');
  await expect(running).toBeVisible();
  await expect(running.locator(`.session-row[data-session-id="${SESSION_IDS.residue}"]`)).toBeVisible();
  await expect(running.locator(`.session-row[data-session-id="${SESSION_IDS.short}"]`)).toBeVisible();
  await expect(running.locator('.session-row')).toHaveCount(2);
  // The other targets sit in a date group, not in running.
  for (const id of [SESSION_IDS.toolEnd, SESSION_IDS.noTool, SESSION_IDS.scroll]) {
    await expect(running.locator(`.session-row[data-session-id="${id}"]`)).toHaveCount(0);
    const row = sessionRow(page, id);
    await expect(row).toBeVisible();
    await expect(row.locator('.session-spinner')).toHaveCount(0);
  }
  await expect(sessionRow(page, SESSION_IDS.toolEnd).locator('.session-waiting')).toHaveCount(1);
  await expect(page.locator('.sidebar-scroll .session-spinner')).toHaveCount(2);
  await page.screenshot({ path: path.join(artifacts, 'sidebar-running-control-activity-light.png') });

  // Round two: the remaining phases and the finished-SDK busy correction.
  states.set(SESSION_IDS.residue, { control: external('background') });
  states.set(SESSION_IDS.short, { control: external('idle') });
  states.set(SESSION_IDS.toolEnd, {
    control: external('running'),
    turnEnded: true,
    runningSource: 'external',
  });
  await page.reload();
  await expect(page.locator('.sidebar')).toBeVisible();
  const runningAfter = activitySection(page, '正在运行');
  await expect(runningAfter.locator('.session-row')).toHaveCount(1);
  await expect(
    runningAfter.locator(`.session-row[data-session-id="${SESSION_IDS.residue}"] .session-spinner`),
  ).toHaveCount(1);
  // external/background runs; external/idle and a finished external SDK turn do not.
  for (const id of [SESSION_IDS.short, SESSION_IDS.toolEnd, SESSION_IDS.noTool, SESSION_IDS.scroll]) {
    await expect(runningAfter.locator(`.session-row[data-session-id="${id}"]`)).toHaveCount(0);
    const row = sessionRow(page, id);
    await expect(row).toBeVisible();
    await expect(row.locator('.session-spinner')).toHaveCount(0);
  }
  await expect(sessionRow(page, SESSION_IDS.toolEnd).locator('.session-waiting')).toHaveCount(0);
  await expect(page.locator('.sidebar-scroll .session-spinner')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('sessions_changed 广播驱动 running→非 running，无需刷新面板', async ({ page, request }) => {
  const errors = collectErrors(page);
  const sessionId = SESSION_IDS.short;
  const states = new Map<string, TargetState>([[sessionId, { control: background('running') }]]);
  const mock = await mockControlStates(page, states);

  const before = (await (await request.get('/api/sessions', { headers })).json()) as SessionSummary[];
  const summary = before.find((session) => session.id === sessionId);
  test.skip(!summary, 'short sample session not present');
  const originalMessageCount = summary!.messageCount;
  const transcriptFile = path.join(
    E2E_SANDBOX_DIR,
    'claude',
    'projects',
    summary!.projectPath.replace(/[^A-Za-z0-9]/g, '-'),
    `${sessionId}.jsonl`,
  );
  const original = fs.existsSync(transcriptFile) ? fs.readFileSync(transcriptFile, 'utf8') : null;
  test.skip(original === null, 'short transcript fixture not present');

  try {
    await page.goto(`/${TOKEN_QUERY}`);
    await expect(page.locator('.sidebar')).toBeVisible();
    await page.locator('.sidebar .view-toggle').click();
    const running = activitySection(page, '正在运行');
    await expect(running.locator(`.session-row[data-session-id="${sessionId}"]`)).toBeVisible();
    await expect(running.locator(`.session-row[data-session-id="${sessionId}"] .session-spinner`)).toHaveCount(1);
    const changesBefore = mock.changesRequests();

    // The server finishes the job; a real transcript append makes it broadcast
    // `sessions_changed` with this id (metadata-only signals stay empty-ids).
    // The `/api/sessions/changes` delta follows that content signal.
    states.set(sessionId, { control: background('finished') });
    const lastUuid = (() => {
      for (const line of original!.split('\n').reverse()) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as { uuid?: unknown };
          if (typeof row.uuid === 'string') return row.uuid;
        } catch {
          // Ignore non-JSON lines; the fixture ends with a valid row.
        }
      }
      return null;
    })();
    const now = Date.now();
    const promptUuid = `${sessionId}-e2e-prompt-${now}`;
    const answerUuid = `${sessionId}-e2e-answer-${now}`;
    const durationUuid = `${sessionId}-e2e-duration-${now}`;
    const base = { sessionId, cwd: summary!.projectPath, isSidechain: false, isMeta: false };
    const appended = [
      {
        ...base,
        type: 'user',
        uuid: promptUuid,
        promptId: promptUuid,
        ...(lastUuid ? { parentUuid: lastUuid } : {}),
        timestamp: new Date(now).toISOString(),
        permissionMode: 'default',
        message: { role: 'user', content: '侧栏运行态刷新：真实追加的提问' },
      },
      {
        ...base,
        type: 'assistant',
        uuid: answerUuid,
        parentUuid: promptUuid,
        timestamp: new Date(now + 1000).toISOString(),
        message: {
          id: `${sessionId}-e2e-msg-${now}`,
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 1_200,
            output_tokens: 180,
            cache_read_input_tokens: 400,
            cache_creation_input_tokens: 80,
            cache_creation: { ephemeral_5m_input_tokens: 80, ephemeral_1h_input_tokens: 0 },
          },
          content: [{ type: 'text', text: '侧栏运行态刷新：真实追加的回答。' }],
        },
      },
      {
        ...base,
        type: 'system',
        subtype: 'turn_duration',
        uuid: durationUuid,
        parentUuid: answerUuid,
        timestamp: new Date(now + 2000).toISOString(),
        durationMs: 42_000,
        messageCount: 4,
      },
    ];
    fs.appendFileSync(transcriptFile, `${appended.map((row) => JSON.stringify(row)).join('\n')}\n`);
    await expect.poll(() => mock.changesRequests(), { timeout: 20_000 }).toBeGreaterThan(changesBefore);

    await expect(running.locator(`.session-row[data-session-id="${sessionId}"]`)).toHaveCount(0);
    const row = sessionRow(page, sessionId);
    await expect(row).toBeVisible();
    await expect(row.locator('.session-spinner')).toHaveCount(0);
    await expect(row.locator('.session-waiting')).toHaveCount(0);
    await expect(row.locator('.session-unread')).toHaveCount(0);
    await page.screenshot({ path: path.join(artifacts, 'sidebar-running-control-finished-light.png') });
    expect(errors).toEqual([]);
  } finally {
    if (original !== null) {
      fs.writeFileSync(transcriptFile, original);
      await expect
        .poll(
          async () => {
            const response = await request.get(`/api/sessions/${sessionId}`, { headers });
            if (!response.ok()) return null;
            const detail = (await response.json()) as SessionDetail;
            return detail.summary.messageCount;
          },
          { timeout: 20_000 },
        )
        .toBe(originalMessageCount);
    }
  }
});
