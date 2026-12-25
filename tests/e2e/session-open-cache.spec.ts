import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SESSION = SESSION_IDS.short;
const CACHE_DB_PREFIX = 'hermit.cache.v1.';

interface FlashProbe {
  loading: boolean;
  welcome: boolean;
}

/** Whether the newest tail segment for `sessionId` is persisted in IndexedDB. */
function hasCachedTail(page: Page, sessionId: string): Promise<boolean> {
  return page.evaluate(
    async ({ prefix, sessionId }) => {
      const list = await indexedDB.databases();
      for (const info of list) {
        if (!info.name || !info.name.startsWith(prefix)) continue;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(info.name!);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          if (!db.objectStoreNames.contains('tail-segments')) continue;
          const record = await new Promise<unknown>((resolve, reject) => {
            const transaction = db.transaction('tail-segments', 'readonly');
            const request = transaction.objectStore('tail-segments').get(sessionId);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          if (record) return true;
        } finally {
          db.close();
        }
      }
      return false;
    },
    { prefix: CACHE_DB_PREFIX, sessionId },
  );
}

/**
 * A warm cache hit must paint the transcript without ever flipping the open
 * state to `waiting`: a hello-triggered refresh that did not await the cache
 * read used to start a tail reload and show the centre loading hint until the
 * cache landed. The cache worker is delayed so that window is deterministic;
 * the tail HTTP route is also slowed so the old path cannot hide it.
 */
test('a delayed warm cache hit never flashes centre loading or the welcome view', async ({ page }) => {
  await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
  await expect(page.getByText('这是一条很短的回答。')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => hasCachedTail(page, SESSION), { timeout: 10_000 }).toBe(true);

  await page.addInitScript(() => {
    const state: FlashProbe = { loading: false, welcome: false };
    (window as unknown as { __openFlashProbe?: FlashProbe }).__openFlashProbe = state;
    const scan = () => {
      const hint = document.querySelector('.center-hint[role="status"]');
      if (hint && /加载会话|Loading session|載入/.test(hint.textContent ?? '')) state.loading = true;
      if (document.querySelector('.welcome')) state.welcome = true;
    };
    const start = () => {
      scan();
      const observer = new MutationObserver(scan);
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
      const tick = () => {
        scan();
        window.requestAnimationFrame(tick);
      };
      window.requestAnimationFrame(tick);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
      scan();
    } else {
      start();
    }
  });
  await page.addInitScript(() => {
    const original = Worker.prototype.postMessage as (...args: unknown[]) => void;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: unknown[]) {
      const op = (message as { op?: unknown } | null)?.op;
      const delay = op === 'readTailSegment' ? 1_000 : op === 'readTranscriptTail' || op === 'readTranscript' ? 200 : 0;
      if (delay <= 0) {
        original.apply(this, [message, ...rest]);
        return;
      }
      setTimeout(() => original.apply(this, [message, ...rest]), delay);
    } as typeof Worker.prototype.postMessage;
  });

  let tailHttpRequests = 0;
  await page.route('**/api/sessions/**', async (route) => {
    const url = new URL(route.request().url());
    if (
      route.request().method() === 'GET' &&
      url.pathname === `/api/sessions/${SESSION}` &&
      url.searchParams.get('tail') === '1'
    ) {
      tailHttpRequests += 1;
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    await route.continue();
  });

  await page.reload();
  await expect(page.getByText('这是一条很短的回答。')).toBeVisible({ timeout: 15_000 });
  const probe = await page.evaluate(
    () => (window as unknown as { __openFlashProbe?: FlashProbe }).__openFlashProbe ?? null,
  );
  expect(probe).not.toBeNull();
  expect(probe!.loading).toBe(false);
  expect(probe!.welcome).toBe(false);
  expect(tailHttpRequests).toBe(0);
});
