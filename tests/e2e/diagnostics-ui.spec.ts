import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';

const token = readToken();
const headers = { authorization: `Bearer ${token}` };

test.beforeEach(async ({ request }) => {
  // Leave every case at the baseline level so an earlier failure cannot leak
  // its temporary override into the next case.
  await request.post('/api/diagnostics/log-level', { headers, data: { mode: 'base' } });
});

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function openDiagnostics(page: Page) {
  await openApp(page);
  await page.locator('.app-rail button[aria-label="设置"]').click();
  await page.locator('.settings-nav-item').filter({ hasText: '诊断' }).click();
  await expect(page.locator('.diagnostics-section')).toBeVisible();
}

test('owner can toggle diagnostic logging, read logs and export a bundle', async ({ page, request }) => {
  await openDiagnostics(page);

  await expect(page.getByTestId('diagnostics-status')).toContainText('基线：');
  // The panel shows the newest default-limit rows; the boot line can already
  // be older than that after a long full-suite run. The export below still
  // checks that server_started is present in the complete log archive.
  await expect(page.locator('.diagnostics-log-row').first()).toBeVisible();

  await page.getByRole('button', { name: '开启诊断日志' }).click();
  await expect(page.getByTestId('diagnostics-status')).toContainText('临时诊断模式：剩余');
  await expect(page.getByRole('button', { name: '停止诊断日志' })).toBeVisible();
  await expect
    .poll(async () => {
      const response = await request.get('/api/diagnostics/status', { headers });
      expect(response.status()).toBe(200);
      const body = (await response.json()) as {
        logLevel: { override: { modules: Record<string, string>; expiresAt: string } | null };
      };
      return body.logLevel.override?.modules ?? null;
    })
    .toEqual({ ws: 'debug', run: 'debug', client: 'debug' });

  await page.getByRole('button', { name: '停止诊断日志' }).click();
  await expect(page.getByTestId('diagnostics-status')).toContainText('基线：');
  await expect(page.getByRole('button', { name: '开启诊断日志' })).toBeVisible();
  await expect
    .poll(async () => {
      const response = await request.get('/api/diagnostics/status', { headers });
      expect(response.status()).toBe(200);
      const body = (await response.json()) as { logLevel: { override: unknown } };
      return body.logLevel.override;
    })
    .toBeNull();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '导出诊断包' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^hermit-diagnostics-\d{8}-\d{6}\.jsonl\.gz$/);
  const filePath = await download.path();
  if (!filePath) throw new Error('diagnostics export download has no file path');
  const lines = gunzipSync(readFileSync(filePath))
    .toString('utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const manifest = lines[0] as {
    kind?: string;
    formatVersion?: number;
    notes?: string[];
    sources?: Record<string, { available?: boolean }>;
    instance?: { bootId?: string };
  };
  expect(manifest.kind).toBe('manifest');
  expect(manifest.formatVersion).toBe(1);
  expect(manifest.notes).toContain('credentials redacted');
  expect(manifest.instance?.bootId).toBeTruthy();
  expect(manifest.sources?.server?.available).toBe(true);
  expect(lines.some((line) => line.msg === 'server_started')).toBe(true);
});

test('non-owner sees a read-only view with controls hidden', async ({ page, request }) => {
  const status = (await (await request.get('/api/diagnostics/status', { headers })).json()) as Record<string, unknown>;
  await page.route('**/api/diagnostics/status', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...status, canControl: false }),
    }),
  );

  await openDiagnostics(page);
  await expect(page.getByText('仅运行 Hermit 的本机所有者可操作')).toBeVisible();
  await expect(page.getByRole('button', { name: '开启诊断日志' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '停止诊断日志' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '导出诊断包' })).toHaveCount(0);
  await expect(page.getByTestId('diagnostics-status')).toContainText('基线：');
  await expect(page.locator('.diagnostics-log-row').first()).toBeVisible();
});

test.describe('phone layout', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('can open diagnostics from the settings index and read the log list', async ({ page }) => {
    await page.goto(`/?token=${encodeURIComponent(token)}`);
    await expect(page.locator('.mobile-tabbar')).toBeVisible();
    await page.locator('.mobile-tab', { hasText: '设置' }).click();
    await expect(page.locator('.mobile-settings-index')).toBeVisible();
    await page.locator('.mobile-settings-row', { hasText: '诊断' }).click();
    await expect(page.locator('.diagnostics-section')).toBeVisible();
    await expect(page.locator('.diagnostics-log-row').first()).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
