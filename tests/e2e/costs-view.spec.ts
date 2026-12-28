import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type APIRequestContext, type Page, type Route } from '@playwright/test';
import type { CostCoverage, CostDayPoint, CostSummary } from '@hermit/protocol';
import { E2E_SANDBOX_DIR } from './sandbox';
import { readToken } from './token';

/**
 * The usage page's read lifecycle against the real sandbox server.
 *
 * Query switches, cold skeletons and failures are driven through `page.route`
 * only where timing needs a gate; the summary shape itself comes from the
 * server. A real transcript write covers the end-to-end revision path.
 */

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const repoRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/+$/, '');
const artifacts = repoRoot.includes('/.claude/worktrees/')
  ? path.resolve(repoRoot, '../../..', 'artifacts')
  : path.join(repoRoot, 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

const PERIOD_KEY = 'wqerhj.tyons.p9';
const FILTER_KEY = 'pqmzxn.vrtkl.hwjdqy.f4';
const DEVICE_PREFS_KEY = 'hermit.prefs.v1';

/** Matches the query the desktop/mobile page sends for the default all-period view. */
const ALL_SUMMARY_QUERY = 'period=all&tz=local&limit=100&sort=lastAt&order=desc';

const PROJECT_DIR = path.join(
  E2E_SANDBOX_DIR,
  'claude',
  'projects',
  `-${repoRoot.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'root'}`,
);

const THEME_LIGHT = { themeFamily: 'graphite', themeMode: 'light', uiFontSize: 14, codeFontSize: 14 } as const;
const THEME_DARK = { themeFamily: 'graphite', themeMode: 'dark', uiFontSize: 14, codeFontSize: 14 } as const;

interface DeviceSeed {
  locale: string;
  appearance: typeof THEME_LIGHT | typeof THEME_DARK;
}

interface PeriodSeed {
  period: string;
  start: string;
  end: string;
}

interface FilterSeed {
  projectPath: string;
  source: string;
  sessionSort: string;
  sessionOrder: string;
}

let baseline: CostSummary;

test.beforeEach(async ({ request }) => {
  baseline = await waitForSettledCosts(request);
});

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

function unexpected(errors: string[]): string[] {
  return errors.filter((line) => !/Failed to load resource/.test(line));
}

function money(value: number): string {
  if (!Number.isFinite(value)) return '$0';
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function exact(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(Math.round(value));
}

async function waitForSettledCosts(request: APIRequestContext): Promise<CostSummary> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const response = await request.get(`/api/costs/summary?${ALL_SUMMARY_QUERY}`, { headers });
    if (response.ok()) {
      const summary = (await response.json()) as CostSummary;
      const cov = summary.coverage;
      if (!cov.summaryPending && !cov.summaryError && !cov.indexing && summary.totalSessions > 0) {
        return summary;
      }
    }
    if (Date.now() > deadline) throw new Error('costs summary did not settle in time');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function seedCosts(
  page: Page,
  options: {
    period?: string;
    filter?: Partial<FilterSeed>;
    device?: DeviceSeed;
  } = {},
): Promise<void> {
  const period: PeriodSeed = {
    period: options.period ?? 'all',
    start: '2026-12-26',
    end: '2026-12-26',
  };
  const filter: FilterSeed = {
    projectPath: '',
    source: '',
    sessionSort: 'lastAt',
    sessionOrder: 'desc',
    ...options.filter,
  };
  await page.addInitScript(
    ({ keys, periodSeed, filterSeed, device }) => {
      if (localStorage.getItem(keys.period) === null) {
        localStorage.setItem(keys.period, JSON.stringify(periodSeed));
      }
      if (localStorage.getItem(keys.filter) === null) {
        localStorage.setItem(keys.filter, JSON.stringify(filterSeed));
      }
      if (device && localStorage.getItem(keys.device) === null) {
        localStorage.setItem(
          keys.device,
          JSON.stringify({ version: 1, revision: Date.now(), source: 'e2e', values: device }),
        );
      }
    },
    {
      keys: { period: PERIOD_KEY, filter: FILTER_KEY, device: DEVICE_PREFS_KEY },
      periodSeed: period,
      filterSeed: filter,
      device: options.device,
    },
  );
}

async function applyDevicePrefs(page: Page, locale: string, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate(
    ({ key, device }) => {
      localStorage.setItem(key, JSON.stringify({ version: 1, revision: Date.now(), source: 'e2e', values: device }));
    },
    {
      key: DEVICE_PREFS_KEY,
      device: { locale, appearance: theme === 'dark' ? THEME_DARK : THEME_LIGHT },
    },
  );
}

async function openDesktopCosts(page: Page, railLabel = '用量'): Promise<void> {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.sidebar')).toBeVisible();
  // Let the initial session sync land so its revision bump does not overlap
  // the request sequence under test.
  await page.waitForLoadState('networkidle');
  await page.locator(`.app-rail button[aria-label="${railLabel}"]`).click();
  await expect(page.locator('.costs-title')).toBeVisible();
}

async function openMobileCosts(page: Page): Promise<void> {
  await page.goto(`/${TOKEN_QUERY}`);
  await expect(page.locator('.mobile-tabbar')).toBeVisible();
  await page.waitForLoadState('networkidle');
  await page.locator('.mobile-tab', { hasText: '用量' }).click();
  await expect(page.locator('.mobile-costs-page')).toBeVisible();
  await expect(page.locator('.mobile-costs-page .mobile-root-head h1')).toBeVisible();
}

function isMainSummary(url: URL): boolean {
  return url.pathname === '/api/costs/summary' && url.searchParams.get('limit') !== '1';
}

/** Intercepts only the main summary; the heatmap's own `limit=1` request passes through. */
async function installSummaryRoute(
  page: Page,
  handler: (route: Route, url: URL, index: number) => Promise<void>,
): Promise<{ requests: URL[]; count: () => number }> {
  const requests: URL[] = [];
  await page.route('**/api/costs/summary**', async (route) => {
    const url = new URL(route.request().url());
    if (!isMainSummary(url)) {
      await route.continue().catch(() => undefined);
      return;
    }
    requests.push(url);
    try {
      await handler(route, url, requests.length);
    } catch {
      /* the page aborted or closed the request */
    }
  });
  return { requests, count: () => requests.length };
}

async function fulfillJson(
  route: Route,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Promise<void> {
  try {
    await route.fulfill({ status, headers, json: body });
  } catch {
    /* the page aborted before the gated answer landed */
  }
}

function zeroDay(day: string): CostDayPoint {
  return {
    day,
    costUsd: 0,
    messageCount: 0,
    sessionCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    hourlyCostUsd: Array.from({ length: 24 }, () => 0),
  };
}

/** The server's cold skeleton: zero totals and zero-filled day buckets. */
function coldSkeleton(base: CostSummary, coverage: Partial<CostCoverage> = {}): CostSummary {
  return {
    ...base,
    totalCostUsd: 0,
    totalSessions: 0,
    totalMessages: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    averageCostPerSession: 0,
    days: base.days.map((point) => zeroDay(point.day)),
    projects: [],
    models: [],
    sources: [],
    sessions: [],
    tools: [],
    windows: [],
    unpricedModels: [],
    hasUnknownCost: false,
    indexedFiles: 0,
    coverage: {
      ...base.coverage,
      summaryPending: true,
      summaryError: false,
      indexing: true,
      pendingFiles: 0,
      pendingSessions: 0,
      filesComplete: false,
      ...coverage,
    },
  };
}

function withCoverage(base: CostSummary, coverage: Partial<CostCoverage>): CostSummary {
  return { ...base, coverage: { ...base.coverage, ...coverage } };
}

function withTotals(
  base: CostSummary,
  overrides: Partial<CostSummary> & { period?: CostSummary['period'] },
): CostSummary {
  return { ...base, ...overrides };
}

test('a cold all-zero skeleton stays a skeleton, shows update status and polls to real cards', async ({ page }) => {
  const errors = watchErrors(page);
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  await seedCosts(page, { period: 'all' });
  const route = await installSummaryRoute(page, async (r, _url, index) => {
    if (index === 1) {
      await fulfillJson(r, coldSkeleton(baseline));
      return;
    }
    if (index === 2) {
      await secondGate;
      await fulfillJson(r, baseline);
      return;
    }
    await fulfillJson(r, baseline);
  });
  try {
    await openDesktopCosts(page);
    await expect(page.locator('.costs-skeleton')).toBeVisible();
    await expect(page.locator('.costs-sub')).toHaveText('正在统计…');
    await expect(page.locator('.costs-updated')).toHaveText('正在更新费用摘要…');
    await expect(page.locator('.costs-stat strong')).toHaveCount(0);
    await expect(page.getByText('$0.00', { exact: true })).toHaveCount(0);
    await page.screenshot({ path: path.join(artifacts, 'costs-cold-skeleton-light.png') });

    await expect.poll(() => route.count(), { timeout: 5000 }).toBe(2);
    // Still a skeleton while the polled answer is held.
    await expect(page.locator('.costs-skeleton')).toBeVisible();
    await expect(page.locator('.costs-stat strong')).toHaveCount(0);
    expect(route.requests[1]!.searchParams.get('force')).toBeNull();

    releaseSecond();
    await expect(page.locator('.costs-skeleton')).toHaveCount(0);
    await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
    await expect(page.locator('.costs-updated')).toContainText('更新于');
    expect(unexpected(errors)).toEqual([]);
  } finally {
    releaseSecond();
  }
});

test('switching period clears the old numbers, aborts the old request and paints a cached period at once', async ({
  page,
}) => {
  const errors = watchErrors(page);
  let releaseWeek!: () => void;
  const weekGate = new Promise<void>((resolve) => {
    releaseWeek = resolve;
  });
  await seedCosts(page, { period: 'all' });
  const route = await installSummaryRoute(page, async (r, url) => {
    if (url.searchParams.get('period') === 'week') {
      await weekGate;
      await fulfillJson(
        r,
        withTotals(baseline, {
          totalCostUsd: 999,
          totalSessions: 1234,
          period: { ...baseline.period, kind: 'week' },
        }),
      );
      return;
    }
    await fulfillJson(r, baseline);
  });
  // A route held open by Playwright never reports requestfailed; observe the
  // AbortSignal the page hands to fetch for the gated week request instead.
  await page.addInitScript(() => {
    const w = window as unknown as { __costsSignals?: Record<string, AbortSignal>; fetch: typeof fetch };
    const original = w.fetch.bind(window);
    w.fetch = (input, init) => {
      if (init?.signal) {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(raw, location.href);
        if (url.pathname === '/api/costs/summary' && url.searchParams.get('limit') !== '1') {
          w.__costsSignals = { ...(w.__costsSignals ?? {}), [url.searchParams.get('period') ?? '']: init.signal };
        }
      }
      return original(input, init);
    };
  });
  try {
    await openDesktopCosts(page);
    await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
    expect(route.count()).toBe(1);

    await page.locator('.costs-filters').getByRole('tab', { name: '近 7 天' }).click();
    await expect(page.locator('.costs-skeleton')).toBeVisible();
    await expect(page.locator('.costs-sub')).toHaveText('正在统计…');
    await expect(page.locator('.costs-stat strong')).toHaveCount(0);
    await expect.poll(() => route.requests.some((url) => url.searchParams.get('period') === 'week')).toBe(true);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const signals = (window as unknown as { __costsSignals?: Record<string, AbortSignal> }).__costsSignals;
          return Boolean(signals?.week);
        }),
      )
      .toBe(true);

    // Going back to a settled query hits the client cache: cards paint at once
    // while one background revalidation runs and the gated week fetch aborts.
    const beforeBack = route.count();
    await page.locator('.costs-filters').getByRole('tab', { name: '全部' }).click();
    await expect(page.locator('.costs-skeleton')).toHaveCount(0);
    await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
    await expect
      .poll(() =>
        page.evaluate(() => {
          const signals = (window as unknown as { __costsSignals?: Record<string, AbortSignal> }).__costsSignals;
          return signals?.week?.aborted ?? null;
        }),
      )
      .toBe(true);
    await expect.poll(() => route.count()).toBe(beforeBack + 1);
    const revalidate = route.requests[route.requests.length - 1]!;
    expect(revalidate.searchParams.get('period')).toBe('all');
    expect(revalidate.searchParams.get('force')).toBeNull();

    releaseWeek();
    await page.waitForTimeout(300);
    await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
    await expect(page.getByText('$999.00', { exact: true })).toHaveCount(0);
    await expect(page.getByText(exact(1234), { exact: true })).toHaveCount(0);
    expect(unexpected(errors)).toEqual([]);
  } finally {
    releaseWeek();
  }
});

test('a failed first load shows the error, respects Retry-After without polling, and retries with force', async ({
  page,
}) => {
  const errors = watchErrors(page);
  await seedCosts(page, { period: 'all' });
  const route = await installSummaryRoute(page, async (r, _url, index) => {
    if (index === 1) {
      await fulfillJson(r, { error: '费用摘要暂时不可用，请稍后重试', code: 'costs_summary_unavailable' }, 503, {
        'retry-after': '2',
      });
      return;
    }
    await fulfillJson(r, baseline);
  });
  await openDesktopCosts(page);
  const alert = page.locator('.costs-error[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('加载失败');
  await expect(alert).toContainText('费用摘要暂时不可用，请稍后重试');
  await expect(page.locator('.costs-skeleton')).toHaveCount(0);
  await expect(page.locator('.costs-stat strong')).toHaveCount(0);

  const retry = alert.getByRole('button', { name: '重试' });
  await expect(retry).toBeDisabled();
  await page.waitForTimeout(1000);
  expect(route.count()).toBe(1);
  await expect(retry).toBeEnabled({ timeout: 3000 });
  expect(route.count()).toBe(1);

  await retry.click();
  await expect.poll(() => route.count()).toBe(2);
  expect(route.requests[1]!.searchParams.get('force')).toBe('1');
  await expect(alert).toHaveCount(0);
  await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
  expect(unexpected(errors)).toEqual([]);
});

test('a failed background poll keeps the numbers, stops polling and recovers only through retry', async ({ page }) => {
  const errors = watchErrors(page);
  await seedCosts(page, { period: 'all' });
  const route = await installSummaryRoute(page, async (r, url, index) => {
    if (index === 1) {
      await fulfillJson(
        r,
        withCoverage(baseline, {
          summaryPending: true,
          summaryError: false,
          indexing: true,
          pendingFiles: 0,
          pendingSessions: 0,
          filesComplete: false,
        }),
      );
      return;
    }
    if (url.searchParams.get('force') === '1') {
      await fulfillJson(r, baseline);
      return;
    }
    await fulfillJson(r, { error: '费用摘要暂时不可用，请稍后重试', code: 'costs_summary_unavailable' }, 503);
  });
  await openDesktopCosts(page);
  await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
  await expect(page.locator('.costs-updated')).toHaveText('正在更新费用摘要…');

  const stale = page.locator('.costs-plan-stale');
  await expect(stale).toBeVisible({ timeout: 5000 });
  await expect(stale).toContainText('费用摘要更新失败，显示的是上次结果');
  await expect(page.locator('.costs-error')).toHaveCount(0);
  await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
  await expect(page.locator('.costs-updated')).toContainText('更新于');

  // A late revision check may still land once; after it fails too, polling stays off.
  await page.waitForTimeout(2000);
  const stopped = route.count();
  await page.waitForTimeout(3200);
  expect(route.count()).toBe(stopped);
  await expect(stale).toBeVisible();

  const retry = stale.getByRole('button', { name: '重试' });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect.poll(() => route.count()).toBe(stopped + 1);
  expect(route.requests.at(-1)!.searchParams.get('force')).toBe('1');
  await expect(stale).toHaveCount(0);
  await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
  expect(unexpected(errors)).toEqual([]);
});

test('a real transcript write refreshes through the debounced revision path with bounded requests', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  const id = randomUUID();
  const file = path.join(PROJECT_DIR, `${id}.jsonl`);
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  await seedCosts(page, { period: 'all' });
  const requests: number[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (isMainSummary(url)) requests.push(Date.now());
  });
  try {
    await openDesktopCosts(page);
    await expect(page.locator('.costs-updated')).toContainText('更新于');
    await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
    await expect(page.locator('.costs-stat strong').nth(2)).toHaveText(exact(baseline.totalSessions));
    const initialRequests = requests.length;

    const now = Date.now();
    const rows = [
      {
        sessionId: id,
        cwd: repoRoot,
        isSidechain: false,
        isMeta: false,
        type: 'user',
        uuid: `${id}-u1`,
        promptId: `${id}-u1`,
        parentUuid: null,
        permissionMode: 'default',
        timestamp: new Date(now).toISOString(),
        message: { role: 'user', content: '费用刷新样本' },
      },
      {
        sessionId: id,
        cwd: repoRoot,
        isSidechain: false,
        isMeta: false,
        type: 'assistant',
        uuid: `${id}-a1`,
        parentUuid: `${id}-u1`,
        timestamp: new Date(now + 1000).toISOString(),
        message: {
          id: `${id}-msg-1`,
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 120_000,
            output_tokens: 5_000,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          content: [{ type: 'text', text: '费用刷新回答' }],
        },
      },
    ];
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

    // The file watcher + revision debounce must not fire an immediate request.
    await page.waitForTimeout(1500);
    expect(requests.length).toBe(initialRequests);

    await expect(page.locator('.costs-stat strong').nth(2)).toHaveText(exact(baseline.totalSessions + 1), {
      timeout: 15_000,
    });
    await expect(page.locator('.costs-stat strong').first()).not.toHaveText(money(baseline.totalCostUsd));
    expect(requests.length - initialRequests).toBeLessThanOrEqual(5);
    expect(unexpected(errors)).toEqual([]);
  } finally {
    fs.rmSync(file, { force: true });
    await expect
      .poll(
        async () => {
          const response = await request.get('/api/sessions?compact=1', { headers });
          if (!response.ok()) return -1;
          const list = (await response.json()) as Array<{ id: string }>;
          return list.filter((item) => item.id === id).length;
        },
        { timeout: 20_000 },
      )
      .toBe(0);
    await expect
      .poll(
        async () => {
          const response = await request.get(`/api/costs/summary?${ALL_SUMMARY_QUERY}`, { headers });
          if (!response.ok()) return -1;
          const summary = (await response.json()) as CostSummary;
          if (summary.coverage.summaryPending || summary.coverage.indexing || summary.coverage.summaryError) return -1;
          return summary.totalSessions;
        },
        { timeout: 30_000 },
      )
      .toBe(baseline.totalSessions);
  }
});

test('source filter memory survives a reload, and an invalid remembered source clears without an error', async ({
  page,
}) => {
  const errors = watchErrors(page);
  await seedCosts(page, { period: 'all' });
  const requests: URL[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (isMainSummary(url)) requests.push(url);
  });
  await openDesktopCosts(page);
  await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
  expect(baseline.availableSources.length).toBeGreaterThan(1);
  const sourceSelect = page.locator('.costs-source .select-trigger');
  await expect(sourceSelect).toBeVisible();
  await expect(sourceSelect.locator('.select-value-text')).toHaveText('所有来源');

  await sourceSelect.click();
  await page.locator('.select-popover').getByRole('option', { name: /Codex/ }).click();
  await expect.poll(() => requests.some((url) => url.searchParams.get('source') === 'codex')).toBe(true);
  await expect(page.locator('.costs-skeleton')).toHaveCount(0);
  await expect(sourceSelect.locator('.select-value-text')).toHaveText('Codex');
  await expect
    .poll(async () => {
      const raw = await page.evaluate((key) => localStorage.getItem(key), FILTER_KEY);
      return raw ? (JSON.parse(raw) as { source?: string }).source : null;
    })
    .toBe('codex');

  await page.reload();
  await expect(page.locator('.costs-title')).toBeVisible();
  await expect(page.locator('.costs-skeleton')).toHaveCount(0);
  const reloadCount = requests.length;
  await expect(page.locator('.costs-source .select-trigger .select-value-text')).toHaveText('Codex');
  expect(requests[reloadCount - 1]?.searchParams.get('source')).toBe('codex');

  // A remembered runtime that no longer exists answers 400; the filter clears
  // and the unfiltered query reloads without leaving an error block behind.
  await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    const current = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    localStorage.setItem(key, JSON.stringify({ ...current, source: 'gone' }));
  }, FILTER_KEY);
  const beforeInvalid = requests.length;
  await page.reload();
  await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
  await expect(page.locator('.costs-skeleton')).toHaveCount(0);
  await expect(page.locator('.costs-error')).toHaveCount(0);
  await expect(page.locator('.costs-plan-stale')).toHaveCount(0);
  await expect(page.locator('.costs-source .select-trigger .select-value-text')).toHaveText('所有来源');
  const afterInvalid = requests.slice(beforeInvalid);
  expect(afterInvalid[0]?.searchParams.get('source')).toBe('gone');
  expect(afterInvalid.some((url) => url.searchParams.get('source') === null)).toBe(true);
  await expect
    .poll(async () => {
      const raw = await page.evaluate((key) => localStorage.getItem(key), FILTER_KEY);
      return raw ? (JSON.parse(raw) as { source?: string }).source : null;
    })
    .toBe('');
  expect(unexpected(errors)).toEqual([]);
});

test('cold-skeleton and stale copy follow English and Traditional Chinese', async ({ page }) => {
  const errors = watchErrors(page);
  let mode: 'cold' | 'settled' | 'stale' = 'cold';
  await seedCosts(page, {
    period: 'all',
    device: { locale: 'en', appearance: THEME_LIGHT },
  });
  await installSummaryRoute(page, async (r) => {
    if (mode === 'cold') {
      mode = 'settled';
      await fulfillJson(r, coldSkeleton(baseline));
      return;
    }
    if (mode === 'stale') {
      await fulfillJson(r, withCoverage(baseline, { summaryError: true, summaryPending: false, indexing: false }));
      return;
    }
    await fulfillJson(r, baseline);
  });
  const locales = [
    {
      locale: 'en',
      lang: 'en',
      title: 'Usage',
      total: 'Total cost',
      calculating: 'Calculating…',
      updating: 'Updating the usage summary…',
      stale: 'Failed to update the usage summary. Showing the last result.',
      retry: 'Retry',
    },
    {
      locale: 'zh-TW',
      lang: 'zh-TW',
      title: '使用量',
      total: '總費用',
      calculating: '正在統計…',
      updating: '正在更新費用摘要…',
      stale: '費用摘要更新失敗，顯示的是上次結果',
      retry: '重試',
    },
  ] as const;

  await openDesktopCosts(page, 'Usage');
  for (const [index, item] of locales.entries()) {
    if (index > 0) {
      await applyDevicePrefs(page, item.locale, 'light');
      mode = 'cold';
      await page.reload();
      await expect(page.locator('.costs-title')).toBeVisible();
    }
    await expect(page.locator('html')).toHaveAttribute('lang', item.lang);
    await expect(page.locator('.costs-title')).toHaveText(item.title);
    await expect(page.locator('.costs-sub')).toHaveText(item.calculating);
    await expect(page.locator('.costs-updated')).toHaveText(item.updating);

    await expect(page.locator('.costs-stat strong').first()).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.costs-stat-top span').first()).toHaveText(item.total);

    mode = 'stale';
    await page.locator('.costs-meta-actions button').click();
    const stale = page.locator('.costs-plan-stale');
    await expect(stale).toBeVisible();
    await expect(stale).toContainText(item.stale);
    await expect(stale.getByRole('button', { name: item.retry })).toBeVisible();
  }
  expect(unexpected(errors)).toEqual([]);
});

test('desktop layout verifies every theme and locale', async ({ page }) => {
  const errors = watchErrors(page);
  await seedCosts(page, {
    period: 'all',
    device: { locale: 'zh-CN', appearance: THEME_LIGHT },
  });
  const combos = [
    { locale: 'zh-CN', lang: 'zh-CN', title: '用量', total: '总费用', theme: 'light' },
    { locale: 'zh-CN', lang: 'zh-CN', title: '用量', total: '总费用', theme: 'dark' },
    { locale: 'en', lang: 'en', title: 'Usage', total: 'Total cost', theme: 'light' },
    { locale: 'en', lang: 'en', title: 'Usage', total: 'Total cost', theme: 'dark' },
    { locale: 'zh-TW', lang: 'zh-TW', title: '使用量', total: '總費用', theme: 'light' },
    { locale: 'zh-TW', lang: 'zh-TW', title: '使用量', total: '總費用', theme: 'dark' },
  ] as const;

  await openDesktopCosts(page);
  for (const [index, item] of combos.entries()) {
    if (index > 0) {
      await applyDevicePrefs(page, item.locale, item.theme);
      await page.reload();
      await expect(page.locator('.costs-title')).toBeVisible();
    }
    await expect(page.locator('html')).toHaveAttribute('lang', item.lang);
    await expect(page.locator('html')).toHaveAttribute('data-theme', item.theme);
    await expect(page.locator('.costs-title')).toHaveText(item.title);
    await expect(page.locator('.costs-stat strong').first()).toHaveText(money(baseline.totalCostUsd));
    await expect(page.locator('.costs-stat-top span').first()).toHaveText(item.total);
    await page.screenshot({ path: path.join(artifacts, `costs-desktop-${item.locale}-${item.theme}.png`) });
  }
  expect(unexpected(errors)).toEqual([]);
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('phone cold skeleton, summaryError notice, stopped polling and retry', async ({ page }) => {
    const errors = watchErrors(page);
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    await seedCosts(page, {
      period: 'all',
      device: { locale: 'zh-CN', appearance: THEME_LIGHT },
    });
    const staleResponse = withCoverage(baseline, {
      summaryError: true,
      summaryPending: false,
      indexing: true,
      pendingFiles: 0,
      filesComplete: false,
    });
    const route = await installSummaryRoute(page, async (r, url, index) => {
      if (index === 1) {
        await fulfillJson(r, coldSkeleton(baseline));
        return;
      }
      if (url.searchParams.get('force') === '1') {
        await fulfillJson(r, baseline);
        return;
      }
      if (index === 2) await secondGate;
      await fulfillJson(r, staleResponse);
    });
    try {
      await openMobileCosts(page);
      await expect(page.locator('.mobile-costs-skeleton')).toBeVisible();
      await expect(page.locator('.mobile-costs-status')).toHaveText('正在更新费用摘要…');
      await expect(page.locator('.mobile-costs-hero-value')).toHaveCount(0);
      await expect(page.getByText('$0.00', { exact: true })).toHaveCount(0);

      await expect.poll(() => route.count(), { timeout: 5000 }).toBe(2);
      await expect(page.locator('.mobile-costs-skeleton')).toBeVisible();
      releaseSecond();

      await expect(page.locator('.mobile-costs-hero-value')).toHaveText(money(baseline.totalCostUsd));
      const stale = page.locator('.mobile-costs-stale');
      await expect(stale).toBeVisible();
      await expect(stale).toContainText('费用摘要更新失败，显示的是上次结果');
      await expect(page.locator('.mobile-costs-error')).toHaveCount(0);
      // The stale state stops polling, so no busy "updating…" line remains.
      await expect(page.locator('.mobile-costs-status')).toHaveCount(0);

      // A late revision check may still land once; after it fails too, polling stays off.
      await page.waitForTimeout(2000);
      const stopped = route.count();
      await page.waitForTimeout(3200);
      expect(route.count()).toBe(stopped);
      await expect(stale).toBeVisible();
      await expect(page.locator('.mobile-costs-status')).toHaveCount(0);

      await stale.getByRole('button', { name: '重试' }).click();
      await expect.poll(() => route.count()).toBe(stopped + 1);
      expect(route.requests.at(-1)!.searchParams.get('force')).toBe('1');
      await expect(stale).toHaveCount(0);
      await expect(page.locator('.mobile-costs-hero-value')).toHaveText(money(baseline.totalCostUsd));
      await page.screenshot({ path: path.join(artifacts, 'costs-mobile-data-light.png') });
      expect(unexpected(errors)).toEqual([]);
    } finally {
      releaseSecond();
    }
  });

  test('phone layout verifies every theme and locale', async ({ page }) => {
    const errors = watchErrors(page);
    await seedCosts(page, {
      period: 'all',
      device: { locale: 'zh-CN', appearance: THEME_LIGHT },
    });
    const combos = [
      { locale: 'zh-CN', lang: 'zh-CN', title: '用量', total: '总费用', theme: 'light' },
      { locale: 'zh-CN', lang: 'zh-CN', title: '用量', total: '总费用', theme: 'dark' },
      { locale: 'en', lang: 'en', title: 'Usage', total: 'Total cost', theme: 'light' },
      { locale: 'en', lang: 'en', title: 'Usage', total: 'Total cost', theme: 'dark' },
      { locale: 'zh-TW', lang: 'zh-TW', title: '使用量', total: '總費用', theme: 'light' },
      { locale: 'zh-TW', lang: 'zh-TW', title: '使用量', total: '總費用', theme: 'dark' },
    ] as const;

    await openMobileCosts(page);
    for (const [index, item] of combos.entries()) {
      if (index > 0) {
        await applyDevicePrefs(page, item.locale, item.theme);
        await page.reload();
        await expect(page.locator('.mobile-costs-page')).toBeVisible();
      }
      await expect(page.locator('html')).toHaveAttribute('lang', item.lang);
      await expect(page.locator('html')).toHaveAttribute('data-theme', item.theme);
      await expect(page.locator('.mobile-costs-page .mobile-root-head h1')).toHaveText(item.title);
      await expect(page.locator('.mobile-costs-hero-value')).toHaveText(money(baseline.totalCostUsd));
      await expect(page.locator('.mobile-costs-hero-label')).toHaveText(item.total);
      await page.screenshot({ path: path.join(artifacts, `costs-mobile-${item.locale}-${item.theme}.png`) });
    }
    expect(unexpected(errors)).toEqual([]);
  });
});
