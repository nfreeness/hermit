import type { Page } from '@playwright/test';

/**
 * Detail level is a device preference now: it lives in this browser's
 * localStorage and is never written to `/api/preferences`. Specs seed the
 * device store before the app boots, which is exactly the state a reader who
 * picked a level would have on their next visit.
 */

const DEVICE_PREFS_KEY = 'hermit.prefs.v1';

interface DisplayPreferences {
  timeline: 'concise' | 'standard' | 'detailed';
  foldedReplies: 'all' | 'final';
  showInternalEvents: boolean;
  sidebarRuntimeIcons: boolean;
}

/** Merges the display field into whatever this page already holds. */
async function seedDisplay(page: Page, compact: boolean): Promise<void> {
  const display: DisplayPreferences = {
    timeline: compact ? 'standard' : 'detailed',
    foldedReplies: 'final',
    showInternalEvents: false,
    sidebarRuntimeIcons: true,
  };
  await page.addInitScript(
    ({ key, display }) => {
      let values: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as {
          version?: unknown;
          values?: Record<string, unknown>;
        } | null;
        if (parsed?.version === 1 && parsed.values) values = parsed.values;
      } catch {
        values = {};
      }
      localStorage.setItem(key, JSON.stringify({ version: 1, values: { ...values, display } }));
    },
    { key: DEVICE_PREFS_KEY, display },
  );
}

/**
 * Seeds the detail level for pages this spec opens later. The Playwright page
 * is fresh per test, so the restore is a no-op kept for the existing
 * `try/finally` shape.
 */
export async function withCompact(page: Page, compact: boolean): Promise<() => Promise<void>> {
  await seedDisplay(page, compact);
  return async () => {
    /* the page and its storage are discarded with the test */
  };
}

/**
 * Changes the level while the page is open. The device store listens on a
 * BroadcastChannel, so this is the same path a second window uses: the
 * transcript re-renders in place, keeping its mounted page and expanded rows.
 */
export async function setCompact(page: Page, compact: boolean): Promise<void> {
  const display: DisplayPreferences = {
    timeline: compact ? 'standard' : 'detailed',
    foldedReplies: 'final',
    showInternalEvents: false,
    sidebarRuntimeIcons: true,
  };
  await page.evaluate(
    ({ key, display }) => {
      let values: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as {
          version?: unknown;
          values?: Record<string, unknown>;
        } | null;
        if (parsed?.version === 1 && parsed.values) values = parsed.values;
      } catch {
        values = {};
      }
      const next = { ...values, display };
      localStorage.setItem(key, JSON.stringify({ version: 1, revision: Date.now(), values: next }));
      const channel = new BroadcastChannel(key);
      channel.postMessage({ source: 'e2e', revision: Date.now(), values: next });
      channel.close();
    },
    { key: DEVICE_PREFS_KEY, display },
  );
}
