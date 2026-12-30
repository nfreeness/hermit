import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Locator, type Page, type Route } from '@playwright/test';
import type { SessionDetail, SessionSummary } from '@hermit/protocol';
import { readToken } from './token';

/**
 * Visible motion for the sidebar: collapse closing, the leave ghost, arrival
 * cues, `显示全部` rows, non-scope entry points, cleanup and reduced motion.
 *
 * The suite defaults to `reducedMotion: 'reduce'`; these assertions are about
 * the smooth branch, so they opt into `no-preference` explicitly and keep a
 * dedicated reduced-motion block at the end.
 */

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const headers = { authorization: `Bearer ${token}` };
const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

test.use({ reducedMotion: 'no-preference' });

interface ProjectInfo {
  name: string;
  path: string;
  paths?: string[];
}

interface ProbeGhost {
  rect: { left: number; top: number; width: number; height: number };
  position: string;
  pointerEvents: string;
  zIndex: string;
  ariaHidden: string | null;
  inert: boolean;
  parentTag: string;
  animationName: string;
  animations: string[];
  cloneIsRowWrap: boolean;
  childAnimationNames: string[];
  childTransitionProperties: string[];
  childTransitionDurations: string[];
  dataSessionIdsInGhost: number;
  idsInGhost: number;
  draggableInGhost: number;
  totalSessionIds: number;
  sidebarSessionIds: number;
}

interface ProbeClassEvent {
  kind: 'row' | 'title';
  action: 'add' | 'remove';
  sessionId: string | null;
  blockId: string;
  projectPath: string;
  text: string;
  animationName: string;
  at: number;
}

interface ProbeData {
  ghosts: ProbeGhost[];
  classEvents: ProbeClassEvent[];
}

type ProbeWindow = Window & { __motionProbe?: ProbeData };

/**
 * Installed before the app boots. It snapshots a leave ghost the moment it is
 * appended (before the 140ms fade removes it) and records every arrival class
 * add/remove so short windows never depend on Playwright polling timing.
 */
function motionProbeInit() {
  const probe: { ghosts: unknown[]; classEvents: unknown[] } = { ghosts: [], classEvents: [] };
  (window as unknown as { __motionProbe: typeof probe }).__motionProbe = probe;

  const snapshotGhost = (ghost: Element) => {
    const element = ghost as HTMLElement;
    const clone = element.firstElementChild as HTMLElement | null;
    const nodes: HTMLElement[] = clone ? [clone, ...Array.from(clone.querySelectorAll<HTMLElement>('*'))] : [];
    const computed = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    const animations = element.getAnimations().map((animation) => {
      const named = animation as Animation & { animationName?: string };
      return named.animationName ?? named.constructor?.name ?? 'unknown';
    });
    probe.ghosts.push({
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      position: computed.position,
      pointerEvents: computed.pointerEvents,
      zIndex: computed.zIndex,
      ariaHidden: element.getAttribute('aria-hidden'),
      inert: element.hasAttribute('inert'),
      parentTag: element.parentElement?.tagName ?? '',
      animationName: computed.animationName,
      animations,
      cloneIsRowWrap: clone?.classList.contains('session-row-wrap') ?? false,
      childAnimationNames: nodes.map((node) => window.getComputedStyle(node).animationName),
      childTransitionProperties: nodes.map((node) => window.getComputedStyle(node).transitionProperty),
      childTransitionDurations: nodes.map((node) => window.getComputedStyle(node).transitionDuration),
      dataSessionIdsInGhost: element.querySelectorAll('[data-session-id]').length,
      idsInGhost: element.querySelectorAll('[id]').length,
      draggableInGhost: element.querySelectorAll('[draggable]').length,
      totalSessionIds: document.querySelectorAll('[data-session-id]').length,
      sidebarSessionIds: document.querySelectorAll('.sidebar [data-session-id]').length,
    });
  };

  const describeTarget = (kind: 'row' | 'title', action: 'add' | 'remove', target: Element) => {
    let sessionId: string | null = null;
    let animationName = '';
    let text = '';
    if (kind === 'row') {
      const row =
        target.querySelector('.session-row[data-session-id]') ?? target.closest('.session-row[data-session-id]');
      sessionId = row?.getAttribute('data-session-id') ?? null;
      animationName = window.getComputedStyle(target).animationName;
    } else {
      const label = target.querySelector('.section-label, .project-name');
      animationName = label ? window.getComputedStyle(label).animationName : '';
      text = (label?.textContent ?? target.textContent ?? '').trim().slice(0, 40);
    }
    return {
      kind,
      action,
      sessionId,
      blockId: target.closest('.sidebar-section')?.getAttribute('data-block-id') ?? '',
      projectPath: target.closest('.project-group')?.getAttribute('data-project-path') ?? '',
      text,
      animationName,
      at: performance.now(),
    };
  };

  const hasToken = (value: string | null, token: string): boolean =>
    Boolean(value && value.split(/\s+/).includes(token));

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'childList') {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof Element)) continue;
          if (node.matches('.sidebar-leave-ghost')) snapshotGhost(node);
          for (const ghost of Array.from(node.querySelectorAll('.sidebar-leave-ghost'))) snapshotGhost(ghost);
        }
        continue;
      }
      if (record.type !== 'attributes' || record.attributeName !== 'class') continue;
      const target = record.target as Element;
      const current = target.getAttribute('class') ?? '';
      const previous = record.oldValue ?? '';
      for (const [kind, className] of [
        ['row', 'sidebar-row-arriving'],
        ['title', 'sidebar-title-arriving'],
      ] as const) {
        const now = hasToken(current, className);
        const before = hasToken(previous, className);
        if (now && !before) probe.classEvents.push(describeTarget(kind, 'add', target));
        if (!now && before) probe.classEvents.push(describeTarget(kind, 'remove', target));
      }
    }
  });
  observer.observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class'],
    attributeOldValue: true,
  });
}

async function openApp(page: Page) {
  await page.addInitScript(motionProbeInit);
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.project-row').first()).toBeVisible();
}

async function readProbe(page: Page): Promise<ProbeData> {
  return page.evaluate(() => {
    const data = (window as unknown as ProbeWindow).__motionProbe;
    return data ? JSON.parse(JSON.stringify(data)) : { ghosts: [], classEvents: [] };
  });
}

async function resetProbe(page: Page) {
  await page.evaluate(() => {
    const data = (window as unknown as ProbeWindow).__motionProbe;
    if (!data) return;
    data.ghosts.length = 0;
    data.classEvents.length = 0;
  });
}

function arrivalAdds(probe: ProbeData, kind?: 'row' | 'title'): ProbeClassEvent[] {
  return probe.classEvents.filter((event) => event.action === 'add' && (!kind || event.kind === kind));
}

async function waitForProbe(page: Page, check: (probe: ProbeData) => boolean, timeout = 4000) {
  await expect.poll(async () => check(await readProbe(page)), { timeout }).toBe(true);
}

async function waitForArrivalCleanup(page: Page) {
  await expect(page.locator('.sidebar-row-arriving, .sidebar-title-arriving')).toHaveCount(0, { timeout: 3000 });
}

async function hermitProject(request: APIRequestContext): Promise<ProjectInfo> {
  const response = await request.get('/api/projects', { headers });
  expect(response.ok()).toBe(true);
  const projects = (await response.json()) as ProjectInfo[];
  const hermit = projects.find((item) => item.name === 'Hermit') ?? projects[0];
  expect(hermit, 'the Hermit project should be seeded').toBeTruthy();
  return hermit!;
}

async function projectPaths(request: APIRequestContext): Promise<{ hermit: string }> {
  return { hermit: (await hermitProject(request)).path };
}

function projectContains(project: { path: string; paths?: string[] }, projectPath: string | undefined): boolean {
  return Boolean(projectPath) && (project.path === projectPath || project.paths?.includes(projectPath!) === true);
}

function idleProjectSessions(sessions: SessionSummary[], project: ProjectInfo): SessionSummary[] {
  return sessions.filter(
    (session) =>
      !session.pinnedAt &&
      !session.archivedAt &&
      !session.running &&
      !session.held &&
      projectContains(project, session.projectPath),
  );
}

/** Shift the fixed corpus timestamps into the activity view's last seven days. */
async function shiftSessionsIntoActivityWindow(page: Page) {
  const newest = Date.parse('2026-11-15T09:00:00.000Z');
  const shift = Date.now() - newest;
  // The app keeps polling while the test runs; a late request can still be in
  // flight when Playwright tears the page down and disposes its response.
  const guard = (handler: (route: Route) => Promise<void>) => async (route: Route) => {
    try {
      await handler(route);
    } catch (error) {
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
    (url) => url.pathname === '/api/sessions',
    guard(async (route) => {
      const requestHeaders = { ...route.request().headers() };
      delete requestHeaders['if-none-match'];
      delete requestHeaders['if-modified-since'];
      const response = await route.fetch({ headers: requestHeaders });
      const raw = await response.text();
      const rows = JSON.parse(raw) as Array<{ updatedAt: string }>;
      const body = rows.map((row) => ({
        ...row,
        updatedAt: new Date(Date.parse(row.updatedAt) + shift).toISOString(),
      }));
      await route.fulfill({ response, body: JSON.stringify(body) });
    }),
  );
  await page.route(
    (url) => url.pathname === '/api/sessions/changes',
    guard(async (route) => {
      const response = await route.fetch();
      if (!response.ok()) {
        await route.fulfill({ response });
        return;
      }
      const payload = (await response.json()) as { sessions?: Array<{ updatedAt: string }> };
      if (Array.isArray(payload.sessions)) {
        payload.sessions = payload.sessions.map((row) => ({
          ...row,
          updatedAt: new Date(Date.parse(row.updatedAt) + shift).toISOString(),
        }));
      }
      await route.fulfill({ response, json: payload });
    }),
  );
  // Pin/unpin responses also carry the updated row (and later deltas), so the
  // same shift must apply or the row drops out of the recent-seven-days list.
  await page.route(
    (url) => /^\/api\/sessions\/[^/]+\/pin$/.test(url.pathname),
    guard(async (route) => {
      const response = await route.fetch();
      if (!response.ok()) {
        await route.fulfill({ response });
        return;
      }
      const payload = (await response.json()) as { session?: { updatedAt: string } };
      if (payload.session) {
        payload.session.updatedAt = new Date(Date.parse(payload.session.updatedAt) + shift).toISOString();
      }
      await route.fulfill({ response, json: payload });
    }),
  );
}

async function setPinned(request: APIRequestContext, id: string, pinned: boolean) {
  const response = await request.post(`/api/sessions/${id}/pin`, { headers, data: { pinned } });
  expect(response.ok()).toBe(true);
}

async function setArchived(request: APIRequestContext, id: string, archived: boolean) {
  const response = await request.post(`/api/sessions/${id}/archive`, { headers, data: { archived } });
  expect(response.ok()).toBe(true);
}

async function createSection(request: APIRequestContext, name: string): Promise<string> {
  const response = await request.post('/api/preferences/sidebar', {
    headers,
    data: { command: { type: 'create-section', name } },
  });
  expect(response.ok()).toBe(true);
  const preferences = (await response.json()) as { sidebarSections?: Array<{ id: string; name: string }> };
  const section = preferences.sidebarSections?.find((item) => item.name === name);
  expect(section).toBeTruthy();
  return section!.id;
}

async function deleteSection(request: APIRequestContext, sectionId: string) {
  await request.post('/api/preferences/sidebar', {
    headers,
    data: { command: { type: 'delete-section', sectionId } },
  });
}

async function moveSessionToSection(request: APIRequestContext, sessionId: string, sectionId: string) {
  const response = await request.post('/api/preferences/sidebar', {
    headers,
    data: { command: { type: 'move-session-to-section', sessionId, sectionId } },
  });
  expect(response.ok()).toBe(true);
}

async function loadSessions(request: APIRequestContext): Promise<SessionSummary[]> {
  const response = await request.get('/api/sessions?compact=1', { headers });
  expect(response.ok()).toBe(true);
  return (await response.json()) as SessionSummary[];
}

async function ensureProjectOpen(page: Page, path: string, settle = true): Promise<Locator> {
  const group = page.locator(`.project-group[data-project-path="${path}"]`);
  await expect(group).toHaveCount(1);
  const toggle = group.locator('.project-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(group.locator(':scope > .collapse')).toHaveClass(/open/);
    if (settle) await page.waitForTimeout(260);
  } else {
    await expect(group.locator(':scope > .collapse')).toHaveClass(/open/);
    if (settle) await page.waitForTimeout(260);
  }
  return group;
}

async function ensureSectionOpen(page: Page, sectionId: string, settle = true): Promise<Locator> {
  const section = page.locator(`.sidebar-section.custom-section[data-block-id="${sectionId}"]`);
  await expect(section).toHaveCount(1);
  const toggle = section.locator(':scope > .section-head .section-label');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(section.locator(':scope > .collapse')).toHaveClass(/open/);
    if (settle) await page.waitForTimeout(260);
  } else {
    await expect(section.locator(':scope > .collapse')).toHaveClass(/open/);
    if (settle) await page.waitForTimeout(260);
  }
  return section;
}

async function ensurePinnedOpen(page: Page, settle = true): Promise<Locator> {
  const section = page.locator('.sidebar-section[data-block-id="@pinned"]');
  await expect(section).toHaveCount(1);
  const toggle = section.locator(':scope > .section-head .section-label');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(section.locator(':scope > .collapse')).toHaveClass(/open/);
    if (settle) await page.waitForTimeout(260);
  } else {
    await expect(section.locator(':scope > .collapse')).toHaveClass(/open/);
    if (settle) await page.waitForTimeout(260);
  }
  return section;
}

async function clickRowAction(page: Page, sessionId: string, action: 'pin' | 'unpin' | 'archive') {
  const wrap = page.locator(`.session-row-wrap:has(.session-row[data-session-id="${sessionId}"])`);
  await wrap.scrollIntoViewIfNeeded();
  await wrap.hover();
  const prefix = action === 'pin' ? '置顶：' : action === 'unpin' ? '取消置顶：' : '归档：';
  await wrap.locator(`button[aria-label^="${prefix}"]`).click();
}

async function visibleIdleIds(group: Locator): Promise<string[]> {
  return group.locator('.session-row:not(.active):not(:has(.session-spinner))').evaluateAll((rows) =>
    rows
      .filter((row) => (row as HTMLElement).getClientRects().length > 0)
      .map((row) => row.getAttribute('data-session-id'))
      .filter((id): id is string => Boolean(id)),
  );
}

async function firstIdleId(group: Locator, exclude: string[] = []): Promise<string> {
  const ids = (await visibleIdleIds(group)).filter((id) => !exclude.includes(id));
  expect(ids.length, 'expected a visible idle session row').toBeGreaterThan(0);
  return ids[0]!;
}

function rowRect(wrap: Element): { left: number; top: number; width: number; height: number } {
  const rect = wrap.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function expectGhostMatchesRect(
  ghost: ProbeGhost | undefined,
  expected: { left: number; top: number; width: number; height: number },
) {
  expect(ghost, 'a leave ghost should have been captured').toBeTruthy();
  if (!ghost) return;
  expect(ghost.position).toBe('fixed');
  expect(ghost.pointerEvents).toBe('none');
  expect(ghost.zIndex).toBe('70');
  expect(ghost.ariaHidden).toBe('true');
  expect(ghost.inert).toBe(true);
  expect(ghost.parentTag).toBe('BODY');
  expect(Math.abs(ghost.rect.left - expected.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(ghost.rect.top - expected.top)).toBeLessThanOrEqual(1);
  expect(Math.abs(ghost.rect.width - expected.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(ghost.rect.height - expected.height)).toBeLessThanOrEqual(1);
  expect(ghost.animationName).toContain('sidebar-leave-fade');
  expect(ghost.animations.some((name) => name.includes('sidebar-leave-fade'))).toBe(true);
  expect(ghost.cloneIsRowWrap).toBe(true);
  expect(ghost.childAnimationNames.every((name) => name === 'none')).toBe(true);
  expect(ghost.childTransitionProperties.every((name) => name === 'none')).toBe(true);
  expect(ghost.childTransitionDurations.every((value) => /^(0s|0ms)(,\s*(0s|0ms))*$/.test(value))).toBe(true);
  expect(ghost.dataSessionIdsInGhost).toBe(0);
  expect(ghost.idsInGhost).toBe(0);
  expect(ghost.draggableInGhost).toBe(0);
  expect(ghost.totalSessionIds).toBe(ghost.sidebarSessionIds);
}

/** Phone long-press opens the shared SessionMenu as a bottom sheet. */
async function longPress(page: Page, target: Locator) {
  const box = await target.boundingBox();
  if (!box) throw new Error('long-press target has no box');
  const point = {
    pointerId: 1,
    pointerType: 'touch',
    isPrimary: true,
    button: 0,
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height / 2,
  };
  await target.dispatchEvent('pointerdown', point);
  await page.waitForTimeout(560);
  await target.dispatchEvent('pointerup', point);
}

/* --------------------------------------------------------------------- */
/* Collapse                                                              */
/* --------------------------------------------------------------------- */

test('closing keeps the last open subtree inert until transition end, then unmounts', async ({ page, request }) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  await expect(group.locator('.session-row')).toHaveCount(5);

  const close = await page.evaluate(async (path) => {
    const target = document.querySelector<HTMLElement>(`.project-group[data-project-path="${CSS.escape(path)}"]`)!;
    const toggle = target.querySelector<HTMLButtonElement>('.project-toggle')!;
    const collapse = target.querySelector<HTMLElement>(':scope > .collapse')!;
    const rows = () => target.querySelectorAll('.session-row').length;
    toggle.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const row = target.querySelector<HTMLElement>('.session-row');
    let focusable = false;
    let hitInside = false;
    if (row) {
      row.focus();
      focusable = document.activeElement === row;
      const rect = row.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      hitInside = Boolean(hit && collapse.contains(hit));
    }
    const during = {
      className: collapse.className,
      hidden: collapse.hasAttribute('hidden'),
      inert: collapse.hasAttribute('inert'),
      ariaHidden: collapse.getAttribute('aria-hidden'),
      pointerEvents: getComputedStyle(collapse).pointerEvents,
      rows: rows(),
      expanded: toggle.getAttribute('aria-expanded'),
      focusable,
      hitInside,
    };
    const started = performance.now();
    while (!collapse.hasAttribute('hidden') && performance.now() - started < 1500) {
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    return {
      during,
      after: {
        className: collapse.className,
        hidden: collapse.hasAttribute('hidden'),
        inert: collapse.hasAttribute('inert'),
        ariaHidden: collapse.getAttribute('aria-hidden'),
        rows: rows(),
        elapsed: performance.now() - started,
      },
    };
  }, paths.hermit);

  expect(close.during.className).toContain('closing');
  expect(close.during.className).not.toContain(' open');
  expect(close.during.hidden).toBe(false);
  expect(close.during.inert).toBe(true);
  expect(close.during.ariaHidden).toBe('true');
  expect(close.during.pointerEvents).toBe('none');
  expect(close.during.rows).toBe(5);
  expect(close.during.expanded).toBe('false');
  expect(close.during.focusable).toBe(false);
  expect(close.during.hitInside).toBe(false);
  expect(close.after.hidden).toBe(true);
  expect(close.after.rows).toBe(0);
  expect(close.after.className).not.toContain('closing');
  expect(close.after.inert).toBe(false);
  expect(close.after.ariaHidden).toBeNull();
  expect(close.after.elapsed).toBeLessThan(1200);

  // Reopening after a settled close mounts the rows again and exposes them.
  await group.locator('.project-toggle').click();
  await expect(group.locator('.project-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(group.locator(':scope > .collapse')).toHaveClass(/open/);
  await expect(group.locator(':scope > .collapse')).not.toHaveAttribute('hidden', '');
  await expect(group.locator('.session-row')).toHaveCount(5);
  await page.waitForTimeout(260);
});

test('reopening during the close cancels the pending unmount', async ({ page, request }) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  await expect(group.locator('.session-row')).toHaveCount(5);

  const state = await page.evaluate(async (path) => {
    const target = document.querySelector<HTMLElement>(`.project-group[data-project-path="${CSS.escape(path)}"]`)!;
    const toggle = target.querySelector<HTMLButtonElement>('.project-toggle')!;
    const collapse = target.querySelector<HTMLElement>(':scope > .collapse')!;
    const rows = () => target.querySelectorAll('.session-row').length;
    const read = () => ({
      className: collapse.className,
      hidden: collapse.hasAttribute('hidden'),
      inert: collapse.hasAttribute('inert'),
      ariaHidden: collapse.getAttribute('aria-hidden'),
      rows: rows(),
      expanded: toggle.getAttribute('aria-expanded'),
    });
    toggle.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const during = read();
    toggle.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const reopened = read();
    // Past the original closing timeout: it must not have unmounted.
    await new Promise((resolve) => setTimeout(resolve, 420));
    const settled = read();
    return { during, reopened, settled };
  }, paths.hermit);

  expect(state.during.className).toContain('closing');
  expect(state.during.rows).toBe(5);
  expect(state.reopened.className).toContain('open');
  expect(state.reopened.className).not.toContain('closing');
  expect(state.reopened.hidden).toBe(false);
  expect(state.reopened.inert).toBe(false);
  expect(state.reopened.ariaHidden).toBeNull();
  expect(state.reopened.rows).toBe(5);
  expect(state.reopened.expanded).toBe('true');
  expect(state.settled.className).toContain('open');
  expect(state.settled.className).not.toContain('closing');
  expect(state.settled.hidden).toBe(false);
  expect(state.settled.rows).toBe(5);
  expect(state.settled.expanded).toBe('true');
});

test('closing unmounts on its computed timeout even when transitionend is suppressed', async ({ page, request }) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  await expect(group.locator('.session-row')).toHaveCount(5);

  const result = await page.evaluate(async (path) => {
    const target = document.querySelector<HTMLElement>(`.project-group[data-project-path="${CSS.escape(path)}"]`)!;
    const toggle = target.querySelector<HTMLButtonElement>('.project-toggle')!;
    const collapse = target.querySelector<HTMLElement>(':scope > .collapse')!;
    const durationMs = Number.parseFloat(getComputedStyle(collapse).transitionDuration) * 1000;
    // Suppress the collapse's own transitionend listener instead of racing a
    // document listener: under a busy main thread the fallback timeout can
    // unmount before the native event is dispatched, which would test the
    // timeout but never actually exercise the missing-event path.
    let suppressed = 0;
    const originalAdd = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (this === collapse && type === 'transitionend') {
        suppressed += 1;
        return;
      }
      return originalAdd.call(this, type, listener, options);
    };
    try {
      const start = performance.now();
      toggle.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const closingAtStart = collapse.classList.contains('closing');
      const hiddenAtStart = collapse.hasAttribute('hidden');
      const rowsAtStart = target.querySelectorAll('.session-row').length;
      while (!collapse.hasAttribute('hidden') && performance.now() - start < 1600) {
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      return {
        durationMs,
        suppressed,
        closingAtStart,
        hiddenAtStart,
        rowsAtStart,
        hidden: collapse.hasAttribute('hidden'),
        closingAfter: collapse.classList.contains('closing'),
        rows: target.querySelectorAll('.session-row').length,
        elapsed: performance.now() - start,
      };
    } finally {
      EventTarget.prototype.addEventListener = originalAdd;
    }
  }, paths.hermit);

  expect(result.durationMs).toBeGreaterThan(0);
  expect(result.suppressed).toBeGreaterThan(0);
  expect(result.closingAtStart).toBe(true);
  expect(result.hiddenAtStart).toBe(false);
  expect(result.rowsAtStart).toBe(5);
  expect(result.hidden).toBe(true);
  expect(result.closingAfter).toBe(false);
  expect(result.rows).toBe(0);
  expect(result.elapsed).toBeGreaterThan(100);
  expect(result.elapsed).toBeLessThan(1200);
});

test('adjacent project spacing follows the collapse transition, and collapse-all closes every group', async ({
  page,
  request,
}) => {
  const paths = await projectPaths(request);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-motion-adjacent-'));
  const dir = path.join(parent, 'second');
  fs.mkdirSync(dir);
  const created = await request.post('/api/projects', { headers, data: { path: dir } });
  expect(created.ok()).toBe(true);
  const { id: projectId } = (await created.json()) as { id: string };
  try {
    await openApp(page);
    // The seeded checkout folds linked worktrees into one project; a temporary
    // second project guarantees an adjacent group on every checkout shape.
    for (let guard = 0; guard < 10; guard += 1) {
      const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
      if ((await collapsed.count()) === 0) break;
      await collapsed.first().click();
      await page.waitForTimeout(280);
    }
    const hermit = page.locator(`.project-group[data-project-path="${paths.hermit}"]`);
    await expect(hermit).toHaveCount(1);
    await expect(hermit.locator('.session-row')).toHaveCount(5);

    const spacing = await page.evaluate(async (path) => {
      const group = document.querySelector<HTMLElement>(`.project-group[data-project-path="${CSS.escape(path)}"]`)!;
      const next = group.nextElementSibling as HTMLElement | null;
      if (!next) return null;
      const toggle = group.querySelector<HTMLButtonElement>('.project-toggle')!;
      const sample = (duration: number) =>
        new Promise<number[]>((resolve) => {
          const values: number[] = [];
          const started = performance.now();
          const tick = () => {
            values.push(Number.parseFloat(getComputedStyle(next).marginTop));
            if (performance.now() - started < duration) requestAnimationFrame(tick);
            else resolve(values);
          };
          tick();
        });
      const initial = Number.parseFloat(getComputedStyle(next).marginTop);
      toggle.click();
      const closing = await sample(340);
      toggle.click();
      const opening = await sample(340);
      return {
        initial,
        closing,
        opening,
        finalClosing: closing[closing.length - 1],
        finalOpening: opening[opening.length - 1],
        openNow: getComputedStyle(next).marginTop,
      };
    }, paths.hermit);

    expect(spacing).toBeTruthy();
    if (spacing) {
      expect(spacing.initial).toBeCloseTo(14, 1);
      expect(spacing.closing.some((value) => value > 1 && value < 14)).toBe(true);
      expect(spacing.finalClosing).toBeCloseTo(1, 1);
      expect(spacing.opening.some((value) => value > 1 && value < 14)).toBe(true);
      expect(spacing.finalOpening).toBeCloseTo(14, 1);
    }
    await page.waitForTimeout(260);

    // Collapse all: every open project group enters closing in the same frame,
    // keeps its rows while animating, then settles hidden.
    await expect(hermit.locator('.session-row')).toHaveCount(5);
    const collapseAll = await page.evaluate(async () => {
      const button = document.querySelector<HTMLButtonElement>(
        '.sidebar-section[data-block-id="@projects"] button[aria-label="收起所有分组"]',
      )!;
      button.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const groups = Array.from(document.querySelectorAll<HTMLElement>('.project-group'));
      const collapses = groups.map((group) => group.querySelector<HTMLElement>(':scope > .collapse')!);
      const during = {
        closing: collapses.filter((collapse) => collapse.classList.contains('closing')).length,
        open: collapses.filter((collapse) => collapse.classList.contains('open')).length,
        rows: groups.reduce((sum, group) => sum + group.querySelectorAll('.session-row').length, 0),
      };
      await new Promise((resolve) => setTimeout(resolve, 380));
      const after = {
        closing: collapses.filter((collapse) => collapse.classList.contains('closing')).length,
        hidden: collapses.filter((collapse) => collapse.hasAttribute('hidden')).length,
        total: collapses.length,
        rows: groups.reduce((sum, group) => sum + group.querySelectorAll('.session-row').length, 0),
      };
      return { during, after };
    });

    expect(collapseAll.during.closing).toBeGreaterThan(1);
    expect(collapseAll.during.open).toBe(0);
    expect(collapseAll.during.rows).toBeGreaterThan(0);
    expect(collapseAll.after.closing).toBe(0);
    expect(collapseAll.after.hidden).toBe(collapseAll.after.total);
    expect(collapseAll.after.rows).toBe(0);

    await page.evaluate(() => {
      document
        .querySelector<HTMLButtonElement>(
          '.sidebar-section[data-block-id="@projects"] button[aria-label="展开所有分组"]',
        )
        ?.click();
    });
    await expect(page.locator('.project-toggle[aria-expanded="false"]')).toHaveCount(0);
    await expect(hermit.locator(':scope > .collapse')).toHaveClass(/open/);
    await expect(hermit.locator(':scope > .collapse')).not.toHaveAttribute('hidden', '');
    await expect(hermit.locator('.session-row')).toHaveCount(5);
    await page.waitForTimeout(260);
  } finally {
    await request.delete(`/api/projects/${encodeURIComponent(projectId)}`, { headers });
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('section heads and activity buckets use the same closing collapse and chevron rotation', async ({ page }) => {
  await shiftSessionsIntoActivityWindow(page);
  await openApp(page);
  await ensurePinnedOpen(page);
  const pinned = page.locator('.sidebar-section[data-block-id="@pinned"]');
  await expect(pinned.locator('.session-row')).toHaveCount(2);
  const chevron = pinned.locator('.section-head .section-chevron');
  await expect(chevron).toHaveClass(/open/);
  const openTransform = await chevron.locator('svg').evaluate((element) => getComputedStyle(element).transform);
  expect(openTransform).not.toBe('none');

  const close = await page.evaluate(async () => {
    const section = document.querySelector<HTMLElement>('.sidebar-section[data-block-id="@pinned"]')!;
    const label = section.querySelector<HTMLButtonElement>(':scope > .section-head .section-label')!;
    const collapse = section.querySelector<HTMLElement>(':scope > .collapse')!;
    label.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const during = {
      closing: collapse.classList.contains('closing'),
      rows: section.querySelectorAll('.session-row').length,
      chevron: section.querySelector('.section-chevron')?.className ?? '',
      expanded: label.getAttribute('aria-expanded'),
    };
    const started = performance.now();
    while (!collapse.hasAttribute('hidden') && performance.now() - started < 1500) {
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    return { during, hidden: collapse.hasAttribute('hidden'), rows: section.querySelectorAll('.session-row').length };
  });
  expect(close.during.closing).toBe(true);
  expect(close.during.rows).toBe(2);
  expect(close.during.chevron).toContain('collapsed');
  expect(close.during.expanded).toBe('false');
  expect(close.hidden).toBe(true);
  expect(close.rows).toBe(0);
  await page.waitForTimeout(240);
  expect(await chevron.locator('svg').evaluate((element) => getComputedStyle(element).transform)).toBe('none');

  await pinned.locator(':scope > .section-head .section-label').click();
  await expect(chevron).toHaveClass(/open/);
  await expect(pinned.locator('.session-row')).toHaveCount(2);
  await page.waitForTimeout(260);
  expect(await chevron.locator('svg').evaluate((element) => getComputedStyle(element).transform)).not.toBe('none');

  // Activity buckets share the component and the same closing semantics.
  await page.locator('.sidebar .view-toggle').click();
  const activitySection = page.locator('.sidebar-scroll > .sidebar-section').first();
  await expect(activitySection).toBeVisible();
  const activity = await page.evaluate(async () => {
    const section = document.querySelector<HTMLElement>('.sidebar-scroll > .sidebar-section')!;
    const label = section.querySelector<HTMLButtonElement>(':scope > .section-head .section-label')!;
    const collapse = section.querySelector<HTMLElement>(':scope > .collapse')!;
    const wasOpen = label.getAttribute('aria-expanded') === 'true';
    if (!wasOpen) {
      label.click();
      await new Promise((resolve) => setTimeout(resolve, 280));
    }
    const rowsBefore = section.querySelectorAll('.session-row').length;
    label.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const during = {
      closing: collapse.classList.contains('closing'),
      rows: section.querySelectorAll('.session-row').length,
      chevron: section.querySelector('.section-chevron')?.className ?? '',
    };
    const started = performance.now();
    while (!collapse.hasAttribute('hidden') && performance.now() - started < 1500) {
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    return {
      rowsBefore,
      during,
      hidden: collapse.hasAttribute('hidden'),
      rowsAfter: section.querySelectorAll('.session-row').length,
    };
  });
  expect(activity.rowsBefore).toBeGreaterThan(0);
  expect(activity.during.closing).toBe(true);
  expect(activity.during.rows).toBe(activity.rowsBefore);
  expect(activity.during.chevron).toContain('collapsed');
  expect(activity.hidden).toBe(true);
  expect(activity.rowsAfter).toBe(0);
});

test('a custom section closes to zero and reopens with its rows', async ({ page, request }) => {
  const project = await hermitProject(request);
  const sessions = await loadSessions(request);
  const candidates = idleProjectSessions(sessions, project);
  expect(candidates.length).toBeGreaterThanOrEqual(2);
  const sectionId = await createSection(request, `动效分区-${Date.now()}`);
  const moved = [candidates[0]!.id, candidates[1]!.id];
  try {
    for (const id of moved) await moveSessionToSection(request, id, sectionId);
    await openApp(page);
    const section = await ensureSectionOpen(page, sectionId);
    await expect(section.locator('.session-row')).toHaveCount(moved.length);

    const close = await page.evaluate(async (id) => {
      const target = document.querySelector<HTMLElement>(
        `.sidebar-section.custom-section[data-block-id="${CSS.escape(id)}"]`,
      )!;
      const label = target.querySelector<HTMLButtonElement>(':scope > .section-head .section-label')!;
      const collapse = target.querySelector<HTMLElement>(':scope > .collapse')!;
      label.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const during = {
        closing: collapse.classList.contains('closing'),
        inert: collapse.hasAttribute('inert'),
        pointerEvents: getComputedStyle(collapse).pointerEvents,
        rows: target.querySelectorAll('.session-row').length,
        chevron: target.querySelector('.section-chevron')?.className ?? '',
      };
      const started = performance.now();
      while (!collapse.hasAttribute('hidden') && performance.now() - started < 1500) {
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      return {
        during,
        hidden: collapse.hasAttribute('hidden'),
        rows: target.querySelectorAll('.session-row').length,
        chevron: target.querySelector('.section-chevron')?.className ?? '',
      };
    }, sectionId);
    expect(close.during.closing).toBe(true);
    expect(close.during.inert).toBe(true);
    expect(close.during.pointerEvents).toBe('none');
    expect(close.during.rows).toBe(2);
    expect(close.during.chevron).toContain('collapsed');
    expect(close.hidden).toBe(true);
    expect(close.rows).toBe(0);
    expect(close.chevron).toContain('collapsed');

    await section.locator(':scope > .section-head .section-label').click();
    await expect(section.locator(':scope > .section-head .section-label')).toHaveAttribute('aria-expanded', 'true');
    await expect(section.locator(':scope > .collapse')).toHaveClass(/open/);
    await expect(section.locator('.session-row')).toHaveCount(2);
    await expect(section.locator('.section-chevron')).toHaveClass(/open/);
  } finally {
    await deleteSection(request, sectionId);
  }
});

test('show-all animates only the newly rendered rows, does not replay, and collapses with rows frozen', async ({
  page,
  request,
}) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  await expect(group.locator('.session-row')).toHaveCount(5);
  const beforeIds = await group
    .locator('.session-row')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-session-id') ?? ''));
  const footer = group.locator('.session-show-all');
  await expect(footer).toBeVisible();
  const total = Number.parseInt((await footer.textContent())?.match(/\d+/)?.[0] ?? '0', 10);
  expect(total).toBeGreaterThan(5);

  await resetProbe(page);
  await footer.click();
  await expect(footer).toHaveCount(0);
  await expect(group.locator('.session-row')).toHaveCount(total);
  const afterIds = await group
    .locator('.session-row')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-session-id') ?? ''));
  expect(afterIds.slice(0, 5)).toEqual(beforeIds);
  const addedIds = afterIds.filter((id) => !beforeIds.includes(id));
  expect(addedIds.length).toBe(total - 5);
  // The sidebar navigates above the list, so the expanded group can extend
  // below the scroll viewport; only the newly revealed visible rows animate.
  const visibleAddedIds = await page.evaluate(
    ({ projectPath, previousIds }) => {
      const scroller = document.querySelector<HTMLElement>('.sidebar-scroll');
      const group = document.querySelector<HTMLElement>(
        `.project-group[data-project-path="${CSS.escape(projectPath)}"]`,
      );
      if (!scroller || !group) return [];
      const view = scroller.getBoundingClientRect();
      return Array.from(group.querySelectorAll<HTMLElement>('.session-row-wrap'))
        .filter((wrap) => {
          const rect = wrap.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > view.top &&
            rect.top < view.bottom &&
            rect.right > view.left &&
            rect.left < view.right
          );
        })
        .map((wrap) => wrap.querySelector<HTMLElement>('.session-row')?.dataset.sessionId ?? '')
        .filter((id) => id.length > 0 && !previousIds.includes(id));
    },
    { projectPath: paths.hermit, previousIds: beforeIds },
  );
  expect(visibleAddedIds.length).toBeGreaterThan(0);

  await waitForProbe(page, (probe) => {
    const rows = arrivalAdds(probe, 'row').filter((event) => event.animationName.includes('sidebar-row-in'));
    const ids = new Set(rows.map((event) => event.sessionId));
    return (
      visibleAddedIds.every((id) => ids.has(id)) &&
      rows.every((event) => event.sessionId !== null && !beforeIds.includes(event.sessionId))
    );
  });
  const duringProbe = await readProbe(page);
  const rowAdds = arrivalAdds(duringProbe, 'row');
  expect(rowAdds.every((event) => event.blockId === '@projects' && event.projectPath === paths.hermit)).toBe(true);
  expect(rowAdds.every((event) => event.animationName.includes('sidebar-row-in'))).toBe(true);
  // No height animation wrapper: the project collapse stays open throughout.
  await expect(group.locator(':scope > .collapse')).toHaveClass(/open/);
  await expect(group.locator(':scope > .collapse')).not.toHaveClass(/closing/);
  await waitForArrivalCleanup(page);

  // Rerendering the sidebar for an unrelated section toggle must not replay.
  const addsBeforeToggle = arrivalAdds(await readProbe(page), 'row').length;
  const pinned = page.locator('.sidebar-section[data-block-id="@pinned"]');
  await pinned.locator(':scope > .section-head .section-label').click();
  await page.waitForTimeout(320);
  await pinned.locator(':scope > .section-head .section-label').click();
  await page.waitForTimeout(320);
  expect(arrivalAdds(await readProbe(page), 'row').length).toBe(addsBeforeToggle);

  // Closing while expanded freezes all N rows from the open render; only
  // finalize unmounts them, and reopening returns to the compact preview.
  const close = await page.evaluate(async (path) => {
    const target = document.querySelector<HTMLElement>(`.project-group[data-project-path="${CSS.escape(path)}"]`)!;
    const toggle = target.querySelector<HTMLButtonElement>('.project-toggle')!;
    const collapse = target.querySelector<HTMLElement>(':scope > .collapse')!;
    toggle.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const during = {
      closing: collapse.classList.contains('closing'),
      inert: collapse.hasAttribute('inert'),
      rows: target.querySelectorAll('.session-row').length,
      footer: target.querySelectorAll('.session-show-all').length,
    };
    const started = performance.now();
    while (!collapse.hasAttribute('hidden') && performance.now() - started < 1500) {
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    return { during, hidden: collapse.hasAttribute('hidden'), rows: target.querySelectorAll('.session-row').length };
  }, paths.hermit);
  expect(close.during.closing).toBe(true);
  expect(close.during.inert).toBe(true);
  expect(close.during.rows).toBe(total);
  expect(close.hidden).toBe(true);
  expect(close.rows).toBe(0);

  await resetProbe(page);
  await group.locator('.project-toggle').click();
  await expect(group.locator(':scope > .collapse')).toHaveClass(/open/);
  await expect(group.locator('.session-row')).toHaveCount(5);
  await expect(group.locator('.session-show-all')).toBeVisible();
  await page.waitForTimeout(260);
  expect(arrivalAdds(await readProbe(page))).toEqual([]);
});

/* --------------------------------------------------------------------- */
/* Leave ghost                                                           */
/* --------------------------------------------------------------------- */

test('desktop row pin creates one frozen ghost and unpin can finish through animationend', async ({
  page,
  request,
}) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  const id = await firstIdleId(group);
  try {
    const before = await page.evaluate((sessionId) => {
      const wrap = document
        .querySelector(`.session-row[data-session-id="${CSS.escape(sessionId)}"]`)
        ?.closest<HTMLElement>('.session-row-wrap');
      if (!wrap) return null;
      const rect = wrap.getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    }, id);
    expect(before).toBeTruthy();
    await resetProbe(page);
    await clickRowAction(page, id, 'pin');
    await waitForProbe(page, (probe) => probe.ghosts.length >= 1);
    const probe = await readProbe(page);
    expect(probe.ghosts).toHaveLength(1);
    expectGhostMatchesRect(probe.ghosts[0], before!);

    const pinnedRow = page.locator(`.sidebar-section[data-block-id="@pinned"] .session-row[data-session-id="${id}"]`);
    await expect(pinnedRow).toHaveCount(1);
    // The natural 140ms fade removes the body ghost without waiting for fallback.
    await expect(page.locator('.sidebar-leave-ghost')).toHaveCount(0, { timeout: 1000 });
    await waitForArrivalCleanup(page);

    // Unpin: a descendant's bubbling animationend is ignored; the wrapper's
    // own event removes the ghost immediately.
    await resetProbe(page);
    const unpin = await page.evaluate((sessionId) => {
      const wrap = document.querySelector<HTMLElement>(
        `.session-row-wrap:has(.session-row[data-session-id="${CSS.escape(sessionId)}"])`,
      )!;
      const button = wrap.querySelector<HTMLButtonElement>('button[aria-label^="取消置顶："]')!;
      button.click();
      const ghost = document.querySelector<HTMLElement>('.sidebar-leave-ghost');
      if (!ghost) return { found: false };
      const animations = ghost.getAnimations().map((animation) => {
        const named = animation as Animation & { animationName?: string };
        return named.animationName ?? '';
      });
      const descendant = ghost.querySelector<HTMLElement>('*');
      descendant?.dispatchEvent(
        new AnimationEvent('animationend', { animationName: 'sidebar-leave-fade', bubbles: true }),
      );
      const afterDescendant = document.querySelectorAll('.sidebar-leave-ghost').length;
      ghost.dispatchEvent(new AnimationEvent('animationend', { animationName: 'sidebar-leave-fade' }));
      const afterWrapper = document.querySelectorAll('.sidebar-leave-ghost').length;
      return { found: true, animations, afterDescendant, afterWrapper };
    }, id);
    expect(unpin.found).toBe(true);
    expect(unpin.animations?.some((name) => name.includes('sidebar-leave-fade'))).toBe(true);
    expect(unpin.afterDescendant).toBe(1);
    expect(unpin.afterWrapper).toBe(0);
    await expect(group.locator(`.session-row[data-session-id="${id}"]`)).toHaveCount(1);
    await waitForArrivalCleanup(page);
    expect((await readProbe(page)).ghosts).toHaveLength(1);
  } finally {
    await setPinned(request, id, false);
  }
});

test('sidebar context menu pin and archive leave ghosts; archive has no arrival', async ({ page, request }) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  const [pinId, archiveId] = await (async () => {
    const ids = await visibleIdleIds(group);
    expect(ids.length).toBeGreaterThanOrEqual(2);
    return [ids[0]!, ids[1]!];
  })();
  try {
    await resetProbe(page);
    const pinRow = page.locator(`.session-row[data-session-id="${pinId}"]`);
    await pinRow.click({ button: 'right' });
    const menu = page.getByRole('menu').filter({ has: page.getByRole('menuitem', { name: /^置顶/ }) });
    await expect(menu).toBeVisible();
    await resetProbe(page);
    await menu.getByRole('menuitem', { name: /^置顶/ }).click();
    await waitForProbe(page, (probe) => probe.ghosts.length >= 1 && arrivalAdds(probe, 'row').length >= 1);
    const pinProbe = await readProbe(page);
    expect(pinProbe.ghosts).toHaveLength(1);
    expect(pinProbe.ghosts[0]!.rect.width).toBeGreaterThan(0);
    const pinRowEvents = arrivalAdds(pinProbe, 'row').filter((event) => event.sessionId === pinId);
    expect(pinRowEvents.length).toBeGreaterThanOrEqual(1);
    expect(arrivalAdds(pinProbe, 'title').some((event) => event.blockId === '@pinned')).toBe(true);
    await expect(page.locator('.sidebar-leave-ghost')).toHaveCount(0, { timeout: 1000 });
    await waitForArrivalCleanup(page);

    await resetProbe(page);
    const archiveRow = page.locator(`.session-row[data-session-id="${archiveId}"]`);
    await archiveRow.click({ button: 'right' });
    const archiveMenu = page.getByRole('menu').filter({ has: page.getByRole('menuitem', { name: /^归档/ }) });
    await expect(archiveMenu).toBeVisible();
    await resetProbe(page);
    await archiveMenu.getByRole('menuitem', { name: /^归档/ }).click();
    await waitForProbe(page, (probe) => probe.ghosts.length >= 1);
    await expect(group.locator(`.session-row[data-session-id="${archiveId}"]`)).toHaveCount(0);
    await page.waitForTimeout(360);
    const archiveProbe = await readProbe(page);
    expect(archiveProbe.ghosts).toHaveLength(1);
    expect(arrivalAdds(archiveProbe)).toEqual([]);
    expect(await page.locator('.sidebar-leave-ghost').count()).toBe(0);
  } finally {
    await setPinned(request, pinId, false);
    await setArchived(request, archiveId, false);
  }
});

test('drag, mode switching and selecting a row clear an active leave ghost', async ({ page, request }) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  const ids = await visibleIdleIds(group);
  expect(ids.length).toBeGreaterThanOrEqual(4);
  const [first, second, third, fourth] = [ids[0]!, ids[1]!, ids[2]!, ids[3]!];
  try {
    // Dragging starts in the same task while the ghost is still fading.
    await resetProbe(page);
    const dragResult = await page.evaluate((sessionId) => {
      const wrap = document.querySelector<HTMLElement>(
        `.session-row-wrap:has(.session-row[data-session-id="${CSS.escape(sessionId)}"])`,
      )!;
      wrap.querySelector<HTMLButtonElement>('button[aria-label^="置顶："]')!.click();
      const ghostAfterClick = document.querySelectorAll('.sidebar-leave-ghost').length;
      const source = document.querySelector<HTMLElement>(
        `.project-group .session-row[data-session-id]:not([data-session-id="${CSS.escape(sessionId)}"])`,
      )!;
      const transfer = new DataTransfer();
      source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }));
      const ghostDuringDrag = document.querySelectorAll('.sidebar-leave-ghost').length;
      source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: transfer }));
      return {
        ghostAfterClick,
        ghostDuringDrag,
        ghostAfterDrag: document.querySelectorAll('.sidebar-leave-ghost').length,
        dragGhost: document.querySelectorAll('.sidebar-drag-ghost').length,
      };
    }, first);
    expect(dragResult.ghostAfterClick).toBe(1);
    expect(dragResult.ghostDuringDrag).toBe(0);
    expect(dragResult.ghostAfterDrag).toBe(0);
    expect(dragResult.dragGhost).toBe(0);
    await waitForArrivalCleanup(page);

    // Mode switch clears a ghost created moments before.
    await resetProbe(page);
    const modeResult = await page.evaluate(async (sessionId) => {
      const wrap = document.querySelector<HTMLElement>(
        `.session-row-wrap:has(.session-row[data-session-id="${CSS.escape(sessionId)}"])`,
      )!;
      wrap.querySelector<HTMLButtonElement>('button[aria-label^="置顶："]')!.click();
      const ghostAfterClick = document.querySelectorAll('.sidebar-leave-ghost').length;
      document.querySelector<HTMLButtonElement>('.sidebar .view-toggle')!.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 32));
      return { ghostAfterClick, ghostAfterSwitch: document.querySelectorAll('.sidebar-leave-ghost').length };
    }, second);
    expect(modeResult.ghostAfterClick).toBe(1);
    expect(modeResult.ghostAfterSwitch).toBe(0);
    // Return to projects for the next assertion.
    await page.locator('.sidebar .view-toggle').click();
    await expect(page.locator('.sidebar .view-toggle')).toHaveAttribute('aria-pressed', 'false');
    await page.waitForTimeout(320);
    await waitForArrivalCleanup(page);

    // Selecting another row clears an active ghost before navigation.
    const rows = page.locator('.project-group .session-row:not(.active)');
    const rowCount = await rows.count();
    expect(rowCount).toBeGreaterThan(1);
    const selectResult = await page.evaluate(
      ([pinId, selectId]) => {
        const wrap = document.querySelector<HTMLElement>(
          `.session-row-wrap:has(.session-row[data-session-id="${CSS.escape(pinId)}"])`,
        )!;
        const pinButton = wrap.querySelector<HTMLButtonElement>('button[aria-label^="置顶："]');
        if (!pinButton) return { skipped: true };
        pinButton.click();
        const ghostAfterClick = document.querySelectorAll('.sidebar-leave-ghost').length;
        const targetRow = document.querySelector<HTMLElement>(
          `.project-group .session-row[data-session-id="${CSS.escape(selectId)}"]`,
        )!;
        targetRow.click();
        return { ghostAfterClick, ghostAfterSelect: document.querySelectorAll('.sidebar-leave-ghost').length };
      },
      [third, fourth],
    );
    expect(selectResult.skipped ?? false).toBe(false);
    expect(selectResult.ghostAfterClick).toBe(1);
    expect(selectResult.ghostAfterSelect).toBe(0);
  } finally {
    await setPinned(request, first, false);
    await setPinned(request, second, false);
    await setPinned(request, third, false);
  }
});

test('consecutive actions keep one ghost and no-op menu actions create none', async ({ page, request }) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  const ids = await visibleIdleIds(group);
  expect(ids.length).toBeGreaterThanOrEqual(3);
  const [first, second, staleId] = [ids[0]!, ids[1]!, ids[2]!];
  try {
    await resetProbe(page);
    const consecutive = await page.evaluate(
      ([a, b]) => {
        const wrapA = document.querySelector<HTMLElement>(
          `.session-row-wrap:has(.session-row[data-session-id="${CSS.escape(a)}"])`,
        )!;
        wrapA.querySelector<HTMLButtonElement>('button[aria-label^="置顶："]')!.click();
        const afterFirst = document.querySelectorAll('.sidebar-leave-ghost').length;
        const wrapB = document.querySelector<HTMLElement>(
          `.session-row-wrap:has(.session-row[data-session-id="${CSS.escape(b)}"])`,
        )!;
        wrapB.querySelector<HTMLButtonElement>('button[aria-label^="置顶："]')!.click();
        const ghosts = Array.from(document.querySelectorAll<HTMLElement>('.sidebar-leave-ghost'));
        return {
          afterFirst,
          afterSecond: ghosts.length,
          rects: ghosts.map((ghost) => ghost.getBoundingClientRect().width),
        };
      },
      [first, second],
    );
    expect(consecutive.afterFirst).toBe(1);
    expect(consecutive.afterSecond).toBe(1);
    expect(consecutive.rects.every((width) => width > 0)).toBe(true);
    await expect(page.locator('.sidebar-leave-ghost')).toHaveCount(0, { timeout: 1000 });
    await waitForArrivalCleanup(page);

    // Open the menu on an unpinned row, let another writer pin it through the
    // API, then pick the stale "置顶" item: the pre-check sees a no-op.
    await page.locator(`.session-row[data-session-id="${staleId}"]`).click({ button: 'right' });
    await expect(page.getByRole('menu')).toBeVisible();
    await setPinned(request, staleId, true);
    await expect(
      page.locator(`.sidebar-section[data-block-id="@pinned"] .session-row[data-session-id="${staleId}"]`),
    ).toHaveCount(1);
    await resetProbe(page);
    await page.getByRole('menuitem', { name: /^置顶/ }).click();
    await page.waitForTimeout(260);
    const noopProbe = await readProbe(page);
    expect(noopProbe.ghosts).toEqual([]);
    expect(arrivalAdds(noopProbe)).toEqual([]);
  } finally {
    await setPinned(request, first, false);
    await setPinned(request, second, false);
    await setPinned(request, staleId, false);
  }
});

/* --------------------------------------------------------------------- */
/* Arrival                                                               */
/* --------------------------------------------------------------------- */

test('pin and unpin mark the destination row and title, and unrelated updates do not replay', async ({
  page,
  request,
}) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  await ensurePinnedOpen(page);
  const thirdId = (await visibleIdleIds(group))[2]!;
  const id = (await firstIdleId(group, [thirdId])) ?? '';
  expect(id).not.toBe('');
  try {
    await resetProbe(page);
    await clickRowAction(page, id, 'pin');
    await waitForProbe(page, (probe) => {
      const rows = arrivalAdds(probe, 'row').filter((event) => event.sessionId === id);
      const titles = arrivalAdds(probe, 'title').filter((event) => event.blockId === '@pinned');
      return rows.length > 0 && titles.length > 0;
    });
    const pinnedProbe = await readProbe(page);
    const pinnedRowEvent = arrivalAdds(pinnedProbe, 'row').find((event) => event.sessionId === id);
    const pinnedTitleEvent = arrivalAdds(pinnedProbe, 'title').find((event) => event.blockId === '@pinned');
    expect(pinnedRowEvent?.blockId).toBe('@pinned');
    expect(pinnedRowEvent?.animationName).toContain('sidebar-row-in');
    expect(pinnedTitleEvent?.animationName).toContain('sidebar-title-in');
    expect(pinnedTitleEvent?.text).toContain('置顶');
    await waitForArrivalCleanup(page);

    await resetProbe(page);
    await clickRowAction(page, id, 'unpin');
    await waitForProbe(page, (probe) => {
      const rows = arrivalAdds(probe, 'row').filter((event) => event.sessionId === id && event.blockId === '@projects');
      const titles = arrivalAdds(probe, 'title').filter((event) => event.projectPath === paths.hermit);
      return rows.length > 0 && titles.length > 0;
    });
    const unpinProbe = await readProbe(page);
    const projectRowEvent = arrivalAdds(unpinProbe, 'row').find(
      (event) => event.sessionId === id && event.projectPath === paths.hermit,
    );
    const projectTitleEvent = arrivalAdds(unpinProbe, 'title').find(
      (event) => event.projectPath === paths.hermit && event.blockId === '@projects',
    );
    expect(projectRowEvent?.blockId).toBe('@projects');
    expect(projectTitleEvent?.text).toContain('Hermit');
    await waitForArrivalCleanup(page);

    // An unrelated structure refresh (another writer pinning a third row)
    // has no pending arrival and must not replay any cue.
    const baselineAdds = arrivalAdds(await readProbe(page)).length;
    await setPinned(request, thirdId, true);
    await expect(
      page.locator(`.sidebar-section[data-block-id="@pinned"] .session-row[data-session-id="${thirdId}"]`),
    ).toHaveCount(1);
    await page.waitForTimeout(360);
    const unrelatedProbe = await readProbe(page);
    expect(arrivalAdds(unrelatedProbe).length).toBe(baselineAdds);
    expect(await page.locator('.sidebar-row-arriving, .sidebar-title-arriving').count()).toBe(0);
  } finally {
    await setPinned(request, id, false);
    await setPinned(request, thirdId, false);
  }
});

test('unpin into a collapsed custom section highlights only its title', async ({ page, request }) => {
  const project = await hermitProject(request);
  const sessions = await loadSessions(request);
  const candidate = idleProjectSessions(sessions, project)[0];
  expect(candidate).toBeTruthy();
  if (!candidate) return;
  const sectionId = await createSection(request, `回转分区-${Date.now()}`);
  try {
    await moveSessionToSection(request, candidate.id, sectionId);
    await setPinned(request, candidate.id, true);
    await openApp(page);
    await ensurePinnedOpen(page);
    const section = page.locator(`.sidebar-section.custom-section[data-block-id="${sectionId}"]`);
    await expect(section).toHaveCount(1);
    // Collapse the target section so only its head can accept the arrival.
    const label = section.locator(':scope > .section-head .section-label');
    if ((await label.getAttribute('aria-expanded')) === 'true') {
      await label.click();
      await expect(section.locator(':scope > .collapse')).not.toHaveClass(/open/);
      await page.waitForTimeout(340);
    }
    const pinnedRow = page.locator(
      `.sidebar-section[data-block-id="@pinned"] .session-row[data-session-id="${candidate.id}"]`,
    );
    await expect(pinnedRow).toHaveCount(1);
    await resetProbe(page);
    await clickRowAction(page, candidate.id, 'unpin');
    await waitForProbe(page, (probe) =>
      arrivalAdds(probe, 'title').some(
        (event) => event.blockId === sectionId && event.animationName.includes('sidebar-title-in'),
      ),
    );
    const probe = await readProbe(page);
    const titles = arrivalAdds(probe, 'title').filter((event) => event.blockId === sectionId);
    expect(titles.length).toBeGreaterThanOrEqual(1);
    expect(titles[0]!.text).toContain('回转分区');
    expect(arrivalAdds(probe, 'row').filter((event) => event.sessionId === candidate.id)).toEqual([]);
    expect(await section.locator('.session-row').count()).toBe(0);
    await waitForArrivalCleanup(page);
  } finally {
    await setPinned(request, candidate.id, false);
    await deleteSection(request, sectionId);
  }
});

test('unpin into a collapsed project highlights the project title only; a collapsed projects block degrades to its head', async ({
  page,
  request,
}) => {
  const paths = await projectPaths(request);
  const project = await hermitProject(request);
  const sessions = await loadSessions(request);
  const candidates = idleProjectSessions(sessions, project);
  expect(candidates.length).toBeGreaterThanOrEqual(2);
  const [first, second] = [candidates[0]!, candidates[1]!];
  try {
    await setPinned(request, first.id, true);
    await openApp(page);
    const group = page.locator(`.project-group[data-project-path="${paths.hermit}"]`);
    await expect(group).toHaveCount(1);
    const toggle = group.locator('.project-toggle');
    if ((await toggle.getAttribute('aria-expanded')) === 'true') {
      await toggle.click();
      await expect(group.locator(':scope > .collapse')).not.toHaveClass(/open/);
      await page.waitForTimeout(340);
    }
    await ensurePinnedOpen(page);
    const firstPinned = page.locator(
      `.sidebar-section[data-block-id="@pinned"] .session-row[data-session-id="${first.id}"]`,
    );
    await expect(firstPinned).toHaveCount(1);
    await resetProbe(page);
    await clickRowAction(page, first.id, 'unpin');
    await waitForProbe(page, (probe) =>
      arrivalAdds(probe, 'title').some((event) => event.projectPath === paths.hermit),
    );
    const collapsedProject = await readProbe(page);
    expect(arrivalAdds(collapsedProject, 'row').filter((event) => event.sessionId === first.id)).toEqual([]);
    const projectTitle = arrivalAdds(collapsedProject, 'title').find((event) => event.projectPath === paths.hermit);
    expect(projectTitle?.text).toContain('Hermit');
    expect(projectTitle?.animationName).toContain('sidebar-title-in');
    await waitForArrivalCleanup(page);

    // Pin a second row while the page is live, then close the whole projects
    // block: its groups unmount, so the projects section head takes the cue.
    await setPinned(request, second.id, true);
    const secondPinned = page.locator(
      `.sidebar-section[data-block-id="@pinned"] .session-row[data-session-id="${second.id}"]`,
    );
    await expect(secondPinned).toHaveCount(1);
    const projectsHead = page.locator('.sidebar-section[data-block-id="@projects"] > .section-head');
    const projectsLabel = projectsHead.locator('.section-label');
    if ((await projectsLabel.getAttribute('aria-expanded')) === 'true') {
      await projectsLabel.click();
    }
    await expect(projectsLabel).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.sidebar-scroll .project-group')).toHaveCount(0);
    await page.waitForTimeout(320);
    await resetProbe(page);
    await clickRowAction(page, second.id, 'unpin');
    await waitForProbe(page, (probe) => arrivalAdds(probe, 'title').some((event) => event.blockId === '@projects'));
    const degraded = await readProbe(page);
    const degradedTitle = arrivalAdds(degraded, 'title').find((event) => event.blockId === '@projects');
    expect(degradedTitle?.text).toContain('项目');
    expect(degradedTitle?.animationName).toContain('sidebar-title-in');
    expect(arrivalAdds(degraded, 'row').filter((event) => event.sessionId === second.id)).toEqual([]);
    await waitForArrivalCleanup(page);
  } finally {
    await setPinned(request, first.id, false);
    await setPinned(request, second.id, false);
  }
});

test('arrival stays silent when both the row and destination title are out of view', async ({ page, request }) => {
  const paths = await projectPaths(request);
  const project = await hermitProject(request);
  const sessions = await loadSessions(request);
  const candidates = idleProjectSessions(sessions, project);
  expect(candidates.length).toBeGreaterThanOrEqual(2);
  const target = candidates[0]!;
  const sectionId = await createSection(request, `静默分区-${Date.now()}`);
  const originalPreferences = (await (await request.get('/api/preferences', { headers })).json()) as {
    sidebarBlockOrder?: string[];
  };
  try {
    await moveSessionToSection(request, target.id, sectionId);
    await setPinned(request, target.id, true);
    // Move the custom section below the project list so the expanded project
    // pushes its head below the fold at a short viewport; the pinned row stays
    // visible at the top.
    await request.post('/api/preferences/sidebar', {
      headers,
      data: { command: { type: 'reorder-blocks', order: ['@pinned', '@projects', sectionId] } },
    });
    await openApp(page);
    await page.setViewportSize({ width: 1440, height: 360 });
    await page.waitForTimeout(120);
    await ensureProjectOpen(page, paths.hermit);
    await ensurePinnedOpen(page);
    const section = page.locator(`.sidebar-section.custom-section[data-block-id="${sectionId}"]`);
    await expect(section).toHaveCount(1);
    const label = section.locator(':scope > .section-head .section-label');
    if ((await label.getAttribute('aria-expanded')) === 'true') {
      await page.evaluate((id) => {
        document
          .querySelector<HTMLButtonElement>(
            `.sidebar-section.custom-section[data-block-id="${CSS.escape(id)}"] > .section-head .section-label`,
          )
          ?.click();
      }, sectionId);
      await page.waitForTimeout(340);
    }
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.sidebar-scroll');
      if (scroller) scroller.scrollTop = 0;
    });
    await page.waitForTimeout(60);
    const visibility = await page.evaluate((id) => {
      const scroller = document.querySelector<HTMLElement>('.sidebar-scroll')!;
      const scrollerRect = scroller.getBoundingClientRect();
      const viewport = { top: 0, bottom: window.innerHeight };
      const intersects = (rect: DOMRect) =>
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > Math.max(scrollerRect.top, viewport.top) &&
        rect.top < Math.min(scrollerRect.bottom, viewport.bottom) &&
        rect.right > Math.max(scrollerRect.left, 0) &&
        rect.left < Math.min(scrollerRect.right, window.innerWidth);
      const pinnedRow = document.querySelector<HTMLElement>(
        '.sidebar-section[data-block-id="@pinned"] .session-row-wrap',
      );
      const head = document
        .querySelector<HTMLElement>(`.sidebar-section.custom-section[data-block-id="${CSS.escape(id)}"]`)
        ?.querySelector<HTMLElement>(':scope > .section-head');
      return {
        pinnedVisible: pinnedRow ? intersects(pinnedRow.getBoundingClientRect()) : false,
        headVisible: head ? intersects(head.getBoundingClientRect()) : false,
        scrollTop: scroller.scrollTop,
        pinnedTop: pinnedRow?.getBoundingClientRect().top ?? -1,
        headTop: head?.getBoundingClientRect().top ?? -1,
        scrollerBottom: scrollerRect.bottom,
      };
    }, sectionId);
    expect(visibility.pinnedVisible).toBe(true);
    expect(visibility.headVisible).toBe(false);

    await resetProbe(page);
    await page.evaluate((id) => {
      const wrap = document.querySelector<HTMLElement>(
        `.sidebar-row-wrap:has(.session-row[data-session-id="${CSS.escape(id)}"])`,
      );
      const button =
        wrap?.querySelector<HTMLButtonElement>('button[aria-label^="取消置顶："]') ??
        wrap?.querySelector<HTMLButtonElement>('button[aria-label^="置顶："]');
      button?.click();
    }, target.id);
    await page.waitForTimeout(420);
    const probe = await readProbe(page);
    expect(probe.ghosts.length).toBeGreaterThanOrEqual(0);
    expect(arrivalAdds(probe)).toEqual([]);
  } finally {
    await setPinned(request, target.id, false);
    await deleteSection(request, sectionId);
    if (originalPreferences.sidebarBlockOrder) {
      await request.post('/api/preferences/sidebar', {
        headers,
        data: { command: { type: 'reorder-blocks', order: originalPreferences.sidebarBlockOrder } },
      });
    }
  }
});

test('activity view pin/unpin neither ghosts nor highlights, while its collapse still animates', async ({
  page,
  request,
}) => {
  const sessions = await loadSessions(request);
  const futureIds = sessions
    .filter((session) => Date.parse(session.updatedAt) > Date.parse('2026-11-15T09:00:00.000Z'))
    .map((session) => session.id);
  await shiftSessionsIntoActivityWindow(page);
  await openApp(page);
  await page.locator('.sidebar .view-toggle').click();
  await expect(page.locator('.sidebar .view-toggle')).toHaveAttribute('aria-pressed', 'true');
  const activitySection = page.locator('.sidebar-scroll > .sidebar-section').first();
  await expect(activitySection).toBeVisible();
  const id =
    (await page.evaluate((excluded) => {
      for (const wrap of Array.from(
        document.querySelectorAll('.sidebar-scroll > .sidebar-section .session-row-wrap'),
      )) {
        const row = wrap.querySelector<HTMLElement>('.session-row');
        if (!row || row.classList.contains('active') || row.querySelector('.session-spinner')) continue;
        if (wrap.querySelector('button[aria-label^="取消置顶："]')) continue;
        const sessionId = row.getAttribute('data-session-id');
        if (sessionId && !excluded.includes(sessionId)) return sessionId;
      }
      return null;
    }, futureIds)) ?? '';
  expect(id).toBeTruthy();
  let changed = false;
  try {
    await resetProbe(page);
    const rowWrap = page.locator(`.session-row-wrap:has(.session-row[data-session-id="${id}"])`).first();
    await expect(rowWrap).toBeVisible();
    await rowWrap.hover();
    await rowWrap.locator('button[aria-label^="置顶："]').click();
    await expect(rowWrap.locator('button[aria-label^="取消置顶："]')).toHaveCount(1);
    changed = true;
    await page.waitForTimeout(220);
    let probe = await readProbe(page);
    expect(probe.ghosts).toEqual([]);
    expect(arrivalAdds(probe)).toEqual([]);

    await resetProbe(page);
    await rowWrap.hover();
    await rowWrap.locator('button[aria-label^="取消置顶："]').click();
    await expect(rowWrap.locator('button[aria-label^="置顶："]')).toHaveCount(1);
    changed = false;
    await page.waitForTimeout(220);
    probe = await readProbe(page);
    expect(probe.ghosts).toEqual([]);
    expect(arrivalAdds(probe)).toEqual([]);

    // Its section still uses the shared closing collapse.
    const closed = await page.evaluate(async () => {
      const section = document.querySelector<HTMLElement>('.sidebar-scroll > .sidebar-section')!;
      const label = section.querySelector<HTMLButtonElement>(':scope > .section-head .section-label')!;
      const collapse = section.querySelector<HTMLElement>(':scope > .collapse')!;
      if (label.getAttribute('aria-expanded') !== 'true') {
        label.click();
        await new Promise((resolve) => setTimeout(resolve, 280));
      }
      const before = section.querySelectorAll('.session-row').length;
      label.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const during = {
        closing: collapse.classList.contains('closing'),
        rows: section.querySelectorAll('.session-row').length,
      };
      const started = performance.now();
      while (!collapse.hasAttribute('hidden') && performance.now() - started < 1500) {
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      return {
        before,
        during,
        hidden: collapse.hasAttribute('hidden'),
        rows: section.querySelectorAll('.session-row').length,
      };
    });
    expect(closed.before).toBeGreaterThan(0);
    expect(closed.during.closing).toBe(true);
    expect(closed.during.rows).toBe(closed.before);
    expect(closed.hidden).toBe(true);
    expect(closed.rows).toBe(0);
  } finally {
    if (changed) await setPinned(request, id, false);
  }
});

/* --------------------------------------------------------------------- */
/* Large virtualized project and show-all                                */
/* --------------------------------------------------------------------- */

const SYNTHETIC_COUNT = 120;

async function mockLargeProject(page: Page, baseSessions: SessionSummary[], preferredSuffix = '/server') {
  const projectsResponse = await page.request.get('/api/projects', { headers });
  expect(projectsResponse.ok()).toBe(true);
  const projects = (await projectsResponse.json()) as Array<{ path: string; paths?: string[] }>;
  const eligible = (session: SessionSummary): boolean =>
    !session.pinnedAt &&
    !session.archivedAt &&
    Boolean(session.projectPath) &&
    Boolean(session.projectId) &&
    projects.some((project) => projectContains(project, session.projectPath));
  const preferred = projects.find(
    (project) =>
      project.path.endsWith(preferredSuffix) || project.paths?.some((item) => item.endsWith(preferredSuffix)) === true,
  );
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
    const id = `synthetic-${String(index).padStart(3, '0')}`;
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
      json: { ...baseDetail, summary: { ...baseDetail.summary, ...summary } },
    });
  });

  return { projectPath: project.path, template: picked };
}

test('a virtualized project only animates rendered show-all rows and survives collapse/expand', async ({
  page,
  request,
}) => {
  const baseSessions = await loadSessions(request);
  const { projectPath } = await mockLargeProject(page, baseSessions);
  await openApp(page);
  const group = page.locator(`.project-group[data-project-path="${projectPath}"]`);
  await expect(group).toBeVisible();
  const toggle = group.locator('.project-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await page.waitForTimeout(260);
  }
  await expect(group.locator('.session-row')).toHaveCount(5);
  const footer = group.locator('.session-show-all');
  await expect(footer).toBeVisible();
  const previewIds = await group
    .locator('.session-row')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-session-id') ?? ''));
  await resetProbe(page);
  await footer.click();
  await expect(footer).toHaveCount(0);
  await expect.poll(async () => group.locator('.session-row').count()).toBeGreaterThan(5);
  const mounted = await group.locator('.session-row').count();
  expect(mounted).toBeLessThan(SYNTHETIC_COUNT + 1);

  await waitForProbe(page, (probe) => arrivalAdds(probe, 'row').length > 0);
  const probe = await readProbe(page);
  const adds = arrivalAdds(probe, 'row');
  expect(adds.length).toBeLessThanOrEqual(mounted - 5 + 1);
  expect(adds.every((event) => event.sessionId !== null && !previewIds.includes(event.sessionId))).toBe(true);
  // Unmounted tail rows were never marked; only the mounted slice was handled.
  const mountedIds = await group
    .locator('.session-row')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-session-id') ?? ''));
  expect(adds.every((event) => mountedIds.includes(event.sessionId ?? ''))).toBe(true);
  await waitForArrivalCleanup(page);

  // Collapsing the virtualized group keeps its mounted slice until finalize.
  const closed = await page.evaluate(async (path) => {
    const target = document.querySelector<HTMLElement>(`.project-group[data-project-path="${CSS.escape(path)}"]`)!;
    const button = target.querySelector<HTMLButtonElement>('.project-toggle')!;
    const collapse = target.querySelector<HTMLElement>(':scope > .collapse')!;
    button.click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const during = {
      closing: collapse.classList.contains('closing'),
      rows: target.querySelectorAll('.session-row').length,
    };
    const started = performance.now();
    while (!collapse.hasAttribute('hidden') && performance.now() - started < 1500) {
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    return { during, hidden: collapse.hasAttribute('hidden'), rows: target.querySelectorAll('.session-row').length };
  }, projectPath);
  expect(closed.during.closing).toBe(true);
  expect(closed.during.rows).toBeGreaterThan(5);
  expect(closed.hidden).toBe(true);
  expect(closed.rows).toBe(0);

  await resetProbe(page);
  await group.locator('.project-toggle').click();
  await expect(group.locator(':scope > .collapse')).toHaveClass(/open/);
  await expect(group.locator(':scope > .collapse')).not.toHaveAttribute('hidden', '');
  await expect.poll(async () => group.locator('.session-row').count()).toBeGreaterThan(0);
  expect(await group.locator('.session-row').count()).toBeLessThan(SYNTHETIC_COUNT + 1);
  await page.waitForTimeout(260);
  expect(arrivalAdds(await readProbe(page))).toEqual([]);
});

/* --------------------------------------------------------------------- */
/* Non-scope entries                                                      */
/* --------------------------------------------------------------------- */

test('header menu, shortcuts and archive undo stay instant', async ({ page, request }) => {
  const paths = await projectPaths(request);
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  const ids = await visibleIdleIds(group);
  expect(ids.length).toBeGreaterThanOrEqual(2);
  const id = ids[0]!;
  try {
    await page.locator(`.session-row[data-session-id="${id}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/session/${id}`));
    await expect(page.locator('.workspace-header')).toBeVisible();
    const pinnedRow = page.locator(`.sidebar-section[data-block-id="@pinned"] .session-row[data-session-id="${id}"]`);

    await resetProbe(page);
    await page.locator('.workspace-header button[aria-label="会话操作"]').click();
    await page.getByRole('menuitem', { name: /^置顶/ }).click();
    await expect(pinnedRow).toHaveCount(1);
    await page.waitForTimeout(620);
    let probe = await readProbe(page);
    expect(probe.ghosts).toEqual([]);
    expect(arrivalAdds(probe)).toEqual([]);

    await resetProbe(page);
    await page.locator('.workspace-header button[aria-label="会话操作"]').click();
    await page.getByRole('menuitem', { name: /^取消置顶/ }).click();
    await expect(pinnedRow).toHaveCount(0);
    await expect(group.locator(`.session-row[data-session-id="${id}"]`)).toHaveCount(1);
    await page.waitForTimeout(620);
    probe = await readProbe(page);
    expect(probe.ghosts).toEqual([]);
    expect(arrivalAdds(probe)).toEqual([]);

    // Global shortcuts call the app action directly.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await resetProbe(page);
    await page.keyboard.press(`${MOD_KEY}+Alt+KeyP`);
    await expect(pinnedRow).toHaveCount(1);
    await page.waitForTimeout(620);
    probe = await readProbe(page);
    expect(probe.ghosts).toEqual([]);
    expect(arrivalAdds(probe)).toEqual([]);
    await page.keyboard.press(`${MOD_KEY}+Alt+KeyP`);
    await expect(pinnedRow).toHaveCount(0);
    await page.waitForTimeout(620);

    await resetProbe(page);
    await page.keyboard.press(`${MOD_KEY}+Shift+KeyA`);
    const toast = page.locator('.hm-toast').last();
    await expect(toast).toContainText('会话已归档');
    await expect(toast.locator('.hm-notice-close')).toBeVisible();
    await page.waitForTimeout(620);
    probe = await readProbe(page);
    expect(probe.ghosts).toEqual([]);
    expect(arrivalAdds(probe)).toEqual([]);
    await toast.getByRole('button', { name: '撤销' }).click();
    await expect(toast).toContainText('会话已恢复');
    await expect(group.locator(`.session-row[data-session-id="${id}"]`)).toHaveCount(1);
    await page.waitForTimeout(620);
    probe = await readProbe(page);
    expect(probe.ghosts).toEqual([]);
    expect(arrivalAdds(probe)).toEqual([]);
  } finally {
    await setPinned(request, id, false);
    await setArchived(request, id, false);
  }
});

test('restoring an archived conversation from settings stays instant', async ({ page, request }) => {
  const project = await hermitProject(request);
  const sessions = await loadSessions(request);
  const candidates = idleProjectSessions(sessions, project);
  expect(candidates.length).toBeGreaterThan(0);
  const target = candidates[0]!;
  let archived = false;
  try {
    await setArchived(request, target.id, true);
    archived = true;
    await openApp(page);
    await page.locator('.sidebar [data-nav-id="settings"]').click();
    await expect(page.locator('.settings-nav')).toBeVisible();
    await page.locator('.settings-nav-item').filter({ hasText: '归档' }).click();
    const archivedRow = page
      .locator('.archived-row')
      .filter({ hasText: target.title ?? target.id })
      .first();
    await expect(archivedRow).toBeVisible();
    await resetProbe(page);
    await archivedRow.locator('button.settings-row-menu').click();
    await page.getByRole('menuitem', { name: /^取消归档/ }).click();
    await expect(archivedRow).toHaveCount(0);
    await page.waitForTimeout(360);
    const probe = await readProbe(page);
    expect(probe.ghosts).toEqual([]);
    expect(arrivalAdds(probe)).toEqual([]);
    archived = false;
  } finally {
    if (archived) await setArchived(request, target.id, false);
  }
});

/* --------------------------------------------------------------------- */
/* Cleanup and remount                                                   */
/* --------------------------------------------------------------------- */

test('settings opens full screen with a top-left back control', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openApp(page);
  await page.locator('.sidebar [data-nav-id="settings"]').click();
  await expect(page.locator('.settings-view')).toBeVisible();
  await expect(page.locator('.settings-topbar')).toBeVisible();
  await expect(page.locator('.settings-topbar button[aria-label="返回"]')).toBeVisible();
  await expect(page.locator('.sidebar')).toHaveCount(0);

  await page.locator('.settings-topbar button[aria-label="返回"]').click();
  await expect(page.locator('.settings-view')).toHaveCount(0);
  await expect(page.locator('.sidebar')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('sidebar unmount clears closing and ghost work, and remounting keeps one ghost per action', async ({
  page,
  request,
}) => {
  const paths = await projectPaths(request);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openApp(page);
  const group = await ensureProjectOpen(page, paths.hermit);
  await ensurePinnedOpen(page);
  const ids = await visibleIdleIds(group);
  expect(ids.length).toBeGreaterThanOrEqual(2);
  const [first, second] = [ids[0]!, ids[1]!];
  try {
    const before = await page.evaluate(async () => {
      // Start the pinned section closing, then pin a project row (ghost), then
      // leave the chat view so the sidebar unmounts mid-transition.
      const pinned = document.querySelector<HTMLElement>('.sidebar-section[data-block-id="@pinned"]')!;
      pinned.querySelector<HTMLButtonElement>(':scope > .section-head .section-label')!.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const wrap = document.querySelector<HTMLElement>('.project-group .session-row-wrap')!;
      wrap.querySelector<HTMLButtonElement>('button[aria-label^="置顶："]')!.click();
      const ghostCreated = document.querySelectorAll('.sidebar-leave-ghost').length;
      document.querySelector<HTMLButtonElement>('.sidebar [data-nav-id="settings"]')!.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 60));
      return {
        ghostCreated,
        ghostAfterUnmount: document.querySelectorAll('.sidebar-leave-ghost').length,
        closingAfterUnmount: document.querySelectorAll('.collapse.closing').length,
        sidebarMounted: Boolean(document.querySelector('.sidebar')),
      };
    });
    expect(before.ghostCreated).toBe(1);
    expect(before.ghostAfterUnmount).toBe(0);
    expect(before.closingAfterUnmount).toBe(0);
    expect(before.sidebarMounted).toBe(false);
    await page.waitForTimeout(420);
    expect(pageErrors).toEqual([]);

    // Return to chat: the remounted sidebar still works, emits exactly one
    // ghost, and cleans it up.
    await page.locator('.settings-topbar button[aria-label="返回"]').click();
    await expect(page.locator('.sidebar')).toBeVisible();
    await ensureProjectOpen(page, paths.hermit);
    await ensurePinnedOpen(page);
    await resetProbe(page);
    const baseline = (await readProbe(page)).ghosts.length;
    await clickRowAction(page, second, 'pin');
    await waitForProbe(page, (probe) => probe.ghosts.length >= 1);
    await expect(page.locator('.sidebar-leave-ghost')).toHaveCount(0, { timeout: 1000 });
    await waitForArrivalCleanup(page);
    const after = await readProbe(page);
    expect(after.ghosts.length - baseline).toBe(1);
    await expect(
      page.locator(`.sidebar-section[data-block-id="@pinned"] .session-row[data-session-id="${second}"]`),
    ).toHaveCount(1);
    expect(pageErrors).toEqual([]);
  } finally {
    await setPinned(request, first, false);
    await setPinned(request, second, false);
  }
});

test('removing a closed section mid-transition leaves no pending timer or error', async ({ page, request }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const project = await hermitProject(request);
  const sessions = await loadSessions(request);
  const candidate = idleProjectSessions(sessions, project)[0];
  expect(candidate).toBeTruthy();
  if (!candidate) return;
  const sectionId = await createSection(request, `卸载分区-${Date.now()}`);
  try {
    await moveSessionToSection(request, candidate.id, sectionId);
    await openApp(page);
    const section = await ensureSectionOpen(page, sectionId);
    await expect(section.locator('.session-row')).toHaveCount(1);
    await page.evaluate((id) => {
      const target = document.querySelector<HTMLElement>(
        `.sidebar-section.custom-section[data-block-id="${CSS.escape(id)}"]`,
      )!;
      const collapse = target.querySelector<HTMLElement>(':scope > .collapse')!;
      collapse.style.transitionDuration = '1000ms';
      target.querySelector<HTMLButtonElement>(':scope > .section-head .section-label')!.click();
    }, sectionId);
    await expect(section.locator(':scope > .collapse')).toHaveClass(/closing/);
    await deleteSection(request, sectionId);
    await expect(section).toHaveCount(0);
    await page.waitForTimeout(1250);
    expect(pageErrors).toEqual([]);
    expect(await page.locator('.collapse.closing').count()).toBe(0);
    expect(await page.locator('.sidebar-leave-ghost').count()).toBe(0);
  } finally {
    await deleteSection(request, sectionId);
  }
});

/* --------------------------------------------------------------------- */
/* Phone                                                                 */
/* --------------------------------------------------------------------- */

test.describe('phone sheet motion', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('sidebar long-press sheet pin and archive use the shared ghost; archive has no arrival', async ({
    page,
    request,
  }) => {
    const paths = await projectPaths(request);
    await openApp(page);
    const group = page.locator(`.project-group[data-project-path="${paths.hermit}"]`);
    const toggle = group.locator('.project-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(group.locator('.project-sessions .session-row').first()).toBeVisible();
    }
    const ids = (await visibleIdleIds(group)).slice(0, 2);
    expect(ids.length).toBe(2);
    const [pinId, archiveId] = [ids[0]!, ids[1]!];
    try {
      await resetProbe(page);
      const pinRow = group.locator(`.session-row[data-session-id="${pinId}"]`);
      const pinWrap = group.locator(`.session-row-wrap:has(.session-row[data-session-id="${pinId}"])`);
      await pinRow.scrollIntoViewIfNeeded();
      const rect = await pinWrap.evaluate(rowRect);
      await longPress(page, pinRow);
      const sheet = page.locator('.session-sheet');
      await expect(sheet).toBeVisible();
      await sheet.getByRole('menuitem', { name: '置顶', exact: true }).click();
      await waitForProbe(page, (probe) => probe.ghosts.length >= 1);
      const pinProbe = await readProbe(page);
      expect(pinProbe.ghosts).toHaveLength(1);
      expectGhostMatchesRect(pinProbe.ghosts[0], rect);
      expect(arrivalAdds(pinProbe, 'row').some((event) => event.sessionId === pinId)).toBe(true);
      await expect(page.locator('.sidebar-leave-ghost')).toHaveCount(0, { timeout: 1000 });
      await waitForArrivalCleanup(page);

      const archiveRow = group.locator(`.session-row[data-session-id="${archiveId}"]`);
      await archiveRow.scrollIntoViewIfNeeded();
      await resetProbe(page);
      await longPress(page, archiveRow);
      await expect(sheet).toBeVisible();
      await sheet.getByRole('menuitem', { name: '归档', exact: true }).click();
      await waitForProbe(page, (probe) => probe.ghosts.length >= 1);
      await expect(group.locator(`.session-row[data-session-id="${archiveId}"]`)).toHaveCount(0);
      await page.waitForTimeout(360);
      const archiveProbe = await readProbe(page);
      expect(archiveProbe.ghosts).toHaveLength(1);
      expect(arrivalAdds(archiveProbe)).toEqual([]);
      expect(await page.locator('.sidebar-leave-ghost').count()).toBe(0);
    } finally {
      await setPinned(request, pinId, false);
      await setArchived(request, archiveId, false);
    }
  });

  test('phone detail menu is out of scope and stays instant', async ({ page, request }) => {
    const paths = await projectPaths(request);
    await openApp(page);
    const group = page.locator(`.project-group[data-project-path="${paths.hermit}"]`);
    const toggle = group.locator('.project-toggle');
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    }
    const row = group.locator('.session-row:not(.active)').first();
    await expect(row).toBeVisible();
    const id = (await row.getAttribute('data-session-id'))!;
    expect(id).toBeTruthy();
    let changed = false;
    try {
      await row.click();
      await expect(page.locator('.mobile-chat-page')).toBeVisible();
      await resetProbe(page);
      await page.locator('.mobile-chat-page button[aria-label="会话操作"]').click();
      const sheet = page.locator('.session-sheet');
      await expect(sheet).toBeVisible();
      await sheet.getByRole('menuitem', { name: '置顶', exact: true }).click();
      changed = true;
      await page.waitForTimeout(620);
      let probe = await readProbe(page);
      expect(probe.ghosts).toEqual([]);
      expect(arrivalAdds(probe)).toEqual([]);

      await resetProbe(page);
      await page.locator('.mobile-chat-page button[aria-label="会话操作"]').click();
      await expect(sheet).toBeVisible();
      await sheet.getByRole('menuitem', { name: '取消置顶', exact: true }).click();
      changed = false;
      await page.waitForTimeout(620);
      probe = await readProbe(page);
      expect(probe.ghosts).toEqual([]);
      expect(arrivalAdds(probe)).toEqual([]);
    } finally {
      if (changed) await setPinned(request, id, false);
    }
  });
});

/* --------------------------------------------------------------------- */
/* Reduced motion                                                        */
/* --------------------------------------------------------------------- */

test.describe('reduced motion', () => {
  test.use({ reducedMotion: 'reduce' });

  test('collapse opens and closes immediately without a closing phase', async ({ page, request }) => {
    const paths = await projectPaths(request);
    await openApp(page);
    const group = await ensureProjectOpen(page, paths.hermit, false);
    await expect(group.locator('.session-row')).toHaveCount(5);
    const result = await page.evaluate(async (path) => {
      const target = document.querySelector<HTMLElement>(`.project-group[data-project-path="${CSS.escape(path)}"]`)!;
      const toggle = target.querySelector<HTMLButtonElement>('.project-toggle')!;
      const collapse = target.querySelector<HTMLElement>(':scope > .collapse')!;
      const next = target.nextElementSibling as HTMLElement | null;
      toggle.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const closed = {
        className: collapse.className,
        hidden: collapse.hasAttribute('hidden'),
        rows: target.querySelectorAll('.session-row').length,
        inert: collapse.hasAttribute('inert'),
        ariaHidden: collapse.getAttribute('aria-hidden'),
        transitionDuration: getComputedStyle(collapse).transitionDuration,
        nextGap: next ? Number.parseFloat(getComputedStyle(next).marginTop) : null,
      };
      toggle.click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const opened = {
        className: collapse.className,
        hidden: collapse.hasAttribute('hidden'),
        rows: target.querySelectorAll('.session-row').length,
        nextGap: next ? Number.parseFloat(getComputedStyle(next).marginTop) : null,
      };
      return { closed, opened };
    }, paths.hermit);
    expect(result.closed.className).toContain('collapse');
    expect(result.closed.className).not.toContain('closing');
    expect(result.closed.className).not.toContain('open');
    expect(result.closed.hidden).toBe(true);
    expect(result.closed.rows).toBe(0);
    expect(result.closed.inert).toBe(false);
    expect(result.closed.ariaHidden).toBeNull();
    expect(result.closed.transitionDuration).toBe('0s');
    if (result.closed.nextGap !== null) expect(result.closed.nextGap).toBeCloseTo(1, 1);
    expect(result.opened.className).toContain('open');
    expect(result.opened.className).not.toContain('closing');
    expect(result.opened.hidden).toBe(false);
    expect(result.opened.rows).toBe(5);
    if (result.opened.nextGap !== null) expect(result.opened.nextGap).toBeCloseTo(14, 1);
  });

  test('actions and show-all emit no ghost or arrival classes', async ({ page, request }) => {
    const paths = await projectPaths(request);
    await openApp(page);
    const group = await ensureProjectOpen(page, paths.hermit, false);
    const ids = await visibleIdleIds(group);
    expect(ids.length).toBeGreaterThan(0);
    const id = ids[0]!;
    try {
      await resetProbe(page);
      await clickRowAction(page, id, 'pin');
      await expect(
        page.locator(`.sidebar-section[data-block-id="@pinned"] .session-row[data-session-id="${id}"]`),
      ).toHaveCount(1);
      await expect(page.locator('.sidebar-leave-ghost')).toHaveCount(0);
      await page.waitForTimeout(620);
      let probe = await readProbe(page);
      expect(probe.ghosts).toEqual([]);
      expect(arrivalAdds(probe)).toEqual([]);

      await resetProbe(page);
      await clickRowAction(page, id, 'unpin');
      await expect(group.locator(`.session-row[data-session-id="${id}"]`)).toHaveCount(1);
      await page.waitForTimeout(620);
      probe = await readProbe(page);
      expect(probe.ghosts).toEqual([]);
      expect(arrivalAdds(probe)).toEqual([]);

      // Show-all still expands immediately, with no row cue.
      await resetProbe(page);
      const footer = group.locator('.session-show-all');
      await expect(footer).toBeVisible();
      await footer.click();
      await expect(group.locator('.session-show-all')).toHaveCount(0);
      await expect.poll(async () => group.locator('.session-row').count()).toBeGreaterThan(5);
      await page.waitForTimeout(360);
      probe = await readProbe(page);
      expect(probe.ghosts).toEqual([]);
      expect(arrivalAdds(probe)).toEqual([]);
      expect(await page.locator('.sidebar-row-arriving, .sidebar-title-arriving').count()).toBe(0);
    } finally {
      await setPinned(request, id, false);
    }
  });
});
