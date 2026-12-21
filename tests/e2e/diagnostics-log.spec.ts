import { test, expect, type Page, type Request } from '@playwright/test';
import { readToken } from './token';

const token = readToken();

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

test('renderer console errors reach client.jsonl with the page client id', async ({ page, request }) => {
  await openApp(page);

  const clientId = await page.evaluate(() => sessionStorage.getItem('hermit.client-id'));
  expect(clientId).toBeTruthy();

  const uploads: Request[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/diagnostics/client-log')) uploads.push(req);
  });

  const probe = `e2e-client-log-${Date.now()}`;
  await page.evaluate((label) => console.error(label), probe);

  await expect.poll(async () => uploads.length, { timeout: 10_000 }).toBeGreaterThan(0);
  const upload = uploads[uploads.length - 1]!;
  expect(upload.headers()['x-hermit-client']).toBe(clientId);
  const body = upload.postDataJSON() as {
    client?: { clientId?: string };
    events?: Array<{ msg?: string; data?: { label?: string } }>;
  };
  expect(body.client?.clientId).toBe(clientId);
  expect(body.events?.some((event) => event.msg === 'console_error' && event.data?.label === probe)).toBe(true);

  const headers = { authorization: `Bearer ${token}` };
  await expect
    .poll(
      async () => {
        const response = await request.get(
          `/api/diagnostics/logs?source=client&level=warn&msg=console_error&clientId=${encodeURIComponent(clientId!)}&limit=50`,
          { headers },
        );
        expect(response.status()).toBe(200);
        const payload = (await response.json()) as {
          source: string;
          entries: Array<{
            source?: string;
            level: string;
            msg: string;
            bindings: Record<string, unknown>;
            data?: Record<string, unknown>;
          }>;
        };
        expect(payload.source).toBe('client');
        return payload.entries.find((entry) => entry.data?.label === probe) ?? null;
      },
      { timeout: 10_000 },
    )
    .toMatchObject({
      source: 'client',
      level: 'warn',
      msg: 'console_error',
      bindings: { clientId, app: 'web' },
    });
});
