import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';

const token = readToken();

interface SocketRecord {
  url: string;
  hello: boolean;
  closed: boolean;
}

interface ResumeProbe {
  sockets: SocketRecord[];
  instances: WebSocket[];
  /** Drop frames before the app's own onmessage sees them. */
  drop: boolean;
  /** The fallback socket that is allowed to deliver its hello. */
  allowedFrom: number;
  /** Whether a connection row was ever rendered during the observed window. */
  statusSeen: boolean;
  /** Toast text rendered during the observed window. */
  toasts: string[];
}

declare global {
  interface Window {
    __resumeProbe?: ResumeProbe;
  }
}

/** Record every socket the app creates, before the app's own code runs. */
async function installProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Original = window.WebSocket;
    const probe: ResumeProbe = {
      sockets: [],
      instances: [],
      drop: false,
      allowedFrom: Number.POSITIVE_INFINITY,
      statusSeen: false,
      toasts: [],
    };
    window.__resumeProbe = probe;
    const observe = () => {
      const scan = () => {
        if (document.querySelector('.connection-status')) probe.statusSeen = true;
        for (const toast of document.querySelectorAll('.hm-toast')) {
          const text = toast.textContent ?? '';
          if (text && !probe.toasts.includes(text)) probe.toasts.push(text);
        }
      };
      scan();
      new MutationObserver(scan).observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    };
    if (document.documentElement) observe();
    else document.addEventListener('DOMContentLoaded', observe, { once: true });
    window.WebSocket = class extends Original {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        const url = String(args[0]);
        const index = probe.sockets.length;
        const record: SocketRecord = { url, hello: false, closed: false };
        probe.sockets.push(record);
        probe.instances.push(this);
        // Let the replacement socket's hello through even while the old one's
        // frames are still being dropped.
        if (url.includes('/ws') && index >= probe.allowedFrom) probe.drop = false;
        this.addEventListener('message', (event) => {
          if (typeof event.data === 'string' && event.data.includes('"type":"hello"')) {
            record.hello = true;
          }
        });
        this.addEventListener('close', () => {
          record.closed = true;
        });
      }

      set onmessage(fn) {
        if (!fn) {
          super.onmessage = null;
          return;
        }
        super.onmessage = (event) => {
          if (probe.drop) return;
          fn.call(this, event);
        };
      }

      get onmessage() {
        return super.onmessage;
      }
    };
  });
}

function chatSockets(page: Page): Promise<SocketRecord[]> {
  return page.evaluate(() => window.__resumeProbe?.sockets.filter((socket) => socket.url.includes('/ws')) ?? []);
}

test('a locked-page socket is replaced as soon as the page resumes', async ({ page }) => {
  await installProbe(page);
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();

  await expect
    .poll(async () => (await chatSockets(page)).filter((socket) => socket.hello).length, {
      timeout: 10_000,
    })
    .toBeGreaterThan(0);
  // A slow cold start may have shown the delayed connecting notice; wait for
  // the online transition to clear it before sampling the resume window.
  await expect(page.locator('.connection-status')).toHaveCount(0);

  // Keep the socket OPEN from the browser's point of view, but stop delivering
  // its frames to the app — the state a phone wakes up in when the TCP
  // connection died while the page was frozen.
  const before = (await chatSockets(page)).length;
  await page.evaluate(() => {
    const probe = window.__resumeProbe!;
    probe.drop = true;
    probe.allowedFrom = probe.sockets.length;
    probe.statusSeen = false;
    probe.toasts = [];
  });
  // Longer than RESUME_STALE_MS, so the resume path treats it as stale.
  await page.waitForTimeout(6_000);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));

  // Without the resume probe this would sit on the dead socket until the 50s
  // dead timeout; the replacement must arrive within the 2.5s probe window.
  await expect.poll(async () => (await chatSockets(page)).length, { timeout: 6_000 }).toBeGreaterThan(before);
  await expect
    .poll(
      async () => {
        const sockets = await chatSockets(page);
        return sockets[sockets.length - 1]?.hello ?? false;
      },
      { timeout: 5_000 },
    )
    .toBe(true);
  // The brief foreground recovery replaces the socket without ever showing
  // the disconnect row or a disconnect toast.
  const observed = await page.evaluate(() => ({
    statusSeen: window.__resumeProbe!.statusSeen,
    toasts: window.__resumeProbe!.toasts,
  }));
  expect(observed.statusSeen).toBe(false);
  expect(observed.toasts).toEqual([]);
});
