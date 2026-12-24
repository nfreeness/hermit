import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';

/**
 * Image attachment motion: enter pop-in only for fresh uploads, stable
 * instance keys, frozen delete ghosts (including the last image), explicit
 * cleanup on send/scope change/unmount, overlapping uploads and restore.
 */

const token = readToken();
const DRAFT_KEY = 'hermit.draft.v1';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+mKKKK/Kz/QA/9k=',
  'base64',
);

test.use({ reducedMotion: 'no-preference' });

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface ChipGhostSnapshot {
  kind: string;
  wrapper: {
    position: string;
    pointerEvents: string;
    zIndex: string;
    ariaHidden: string | null;
    inert: boolean;
    parentTag: string;
  };
  root: {
    className: string;
    rect: Rect;
    position: string;
    pointerEvents: string;
    animationName: string;
    transitionProperty: string;
    transitionDuration: string;
    animations: Array<{ duration: number; fill: string }>;
    imgSrc: string | null;
  };
  allAnimationsNone: boolean;
  allTransitionsDisabled: boolean;
  idsInGhost: number;
  draggableInGhost: number;
  insertedAt: number;
  removedAt: number | null;
}

interface EnterEvent {
  action: 'add' | 'remove';
  animationName: string;
  at: number;
}

interface ProbeData {
  ghosts: ChipGhostSnapshot[];
  enterEvents: EnterEvent[];
}

type ProbeWindow = Window & { __attachmentProbe?: ProbeData };

function probeInit() {
  const probe: ProbeData = { ghosts: [], enterEvents: [] };
  (window as unknown as ProbeWindow).__attachmentProbe = probe;
  const tracked = new Map<Element, ChipGhostSnapshot>();

  const snapshotGhost = (ghost: Element) => {
    const wrap = ghost as HTMLElement;
    const wrapperStyle = window.getComputedStyle(wrap);
    const root = ghost.firstElementChild as HTMLElement | null;
    if (!root) return;
    const rootStyle = window.getComputedStyle(root);
    const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))];
    const animations = root.getAnimations().map((animation) => {
      const timing = animation.effect?.getTiming?.();
      return {
        duration: typeof timing?.duration === 'number' ? timing.duration : 0,
        fill: String(timing?.fill ?? ''),
      };
    });
    const rect = root.getBoundingClientRect();
    const snapshot: ChipGhostSnapshot = {
      kind: wrap.getAttribute('class') ?? '',
      wrapper: {
        position: wrapperStyle.position,
        pointerEvents: wrapperStyle.pointerEvents,
        zIndex: wrapperStyle.zIndex,
        ariaHidden: wrap.getAttribute('aria-hidden'),
        inert: wrap.hasAttribute('inert'),
        parentTag: wrap.parentElement?.tagName ?? '',
      },
      root: {
        className: root.getAttribute('class') ?? '',
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        position: rootStyle.position,
        pointerEvents: rootStyle.pointerEvents,
        animationName: rootStyle.animationName,
        transitionProperty: rootStyle.transitionProperty,
        transitionDuration: rootStyle.transitionDuration,
        animations,
        imgSrc: root.querySelector('img')?.getAttribute('src') ?? null,
      },
      allAnimationsNone: nodes.every((node) => window.getComputedStyle(node).animationName === 'none'),
      allTransitionsDisabled: nodes.every((node) => window.getComputedStyle(node).transitionProperty === 'none'),
      idsInGhost: ghost.querySelectorAll('[id]').length,
      draggableInGhost: ghost.querySelectorAll('[draggable]').length,
      insertedAt: performance.now(),
      removedAt: null,
    };
    tracked.set(ghost, snapshot);
    probe.ghosts.push(snapshot);
  };

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'childList') {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof Element)) continue;
          if (node.matches('.image-chip-ghost')) snapshotGhost(node);
          if (node.matches('.attachment-strip .image-chip') && node.classList.contains('is-entering')) {
            probe.enterEvents.push({
              action: 'add',
              animationName: window.getComputedStyle(node).animationName,
              at: performance.now(),
            });
          }
        }
        for (const node of Array.from(record.removedNodes)) {
          if (!(node instanceof Element)) continue;
          const snapshot = tracked.get(node);
          if (snapshot) snapshot.removedAt = performance.now();
        }
        continue;
      }
      if (record.type !== 'attributes' || record.attributeName !== 'class') continue;
      const target = record.target;
      if (!(target instanceof HTMLElement) || !target.classList.contains('image-chip')) continue;
      if (target.closest('.overlay-ghost')) continue;
      const current = target.getAttribute('class') ?? '';
      const previous = record.oldValue ?? '';
      const hasNow = current.split(/\s+/).includes('is-entering');
      const hadBefore = previous.split(/\s+/).includes('is-entering');
      if (hasNow === hadBefore) continue;
      probe.enterEvents.push({
        action: hasNow ? 'add' : 'remove',
        animationName: window.getComputedStyle(target).animationName,
        at: performance.now(),
      });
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

async function installProbe(page: Page) {
  await page.addInitScript(probeInit);
}

async function openApp(page: Page) {
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function openNewChatInHermit(page: Page) {
  await openApp(page);
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await page.locator('.new-chat-controls .project-pill').click();
  const item = page.locator('.project-popover-item', { hasText: 'Hermit' });
  if ((await item.count()) > 0) await item.first().click();
  else await page.keyboard.press('Escape');
  await expect(page.locator('.composer-input')).toBeVisible();
}

async function readProbe(page: Page): Promise<ProbeData> {
  return page.evaluate(() => {
    const data = (window as unknown as ProbeWindow).__attachmentProbe;
    return data ? (JSON.parse(JSON.stringify(data)) as ProbeData) : { ghosts: [], enterEvents: [] };
  });
}

async function resetProbe(page: Page) {
  await page.evaluate(() => {
    const data = (window as unknown as ProbeWindow).__attachmentProbe;
    if (!data) return;
    data.ghosts.length = 0;
    data.enterEvents.length = 0;
  });
}

async function waitForGhosts(page: Page, count: number, timeout = 2500) {
  await expect.poll(async () => (await readProbe(page)).ghosts.length, { timeout }).toBe(count);
}

async function waitForEnterCleanup(page: Page, expectedAdds = 1) {
  await expect
    .poll(
      async () => {
        const events = (await readProbe(page)).enterEvents;
        const adds = events.filter((event) => event.action === 'add').length;
        const removes = events.filter((event) => event.action === 'remove').length;
        return adds >= expectedAdds && removes >= adds;
      },
      { timeout: 3000 },
    )
    .toBe(true);
  await expect(page.locator('.attachment-strip .image-chip.is-entering')).toHaveCount(0, { timeout: 2000 });
}

function file(name: string, buffer: Buffer = PNG, mimeType = 'image/png') {
  return { name, mimeType, buffer };
}

async function upload(page: Page, files: ReturnType<typeof file>[]) {
  await page.locator('.composer input[type="file"]').setInputFiles(files);
}

async function savedDraft(page: Page): Promise<{ text?: string; images?: unknown[]; imageKeys?: string[] } | null> {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { text?: string; images?: unknown[]; imageKeys?: string[] }) : null;
  }, DRAFT_KEY);
}

function expectClose(actual: Rect, expected: Rect, tolerance = 1.5) {
  expect(Math.abs(actual.left - expected.left)).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.top - expected.top)).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.width - expected.width)).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.height - expected.height)).toBeLessThanOrEqual(tolerance);
}

function boxRect(box: { x: number; y: number; width: number; height: number } | null): Rect | null {
  return box ? { left: box.x, top: box.y, width: box.width, height: box.height } : null;
}

function ghostIsDisposedByRemoval(ghost: ChipGhostSnapshot): boolean {
  return ghost.removedAt !== null;
}

function expectChipGhost(ghost: ChipGhostSnapshot, sourceBox: Rect) {
  expect(ghost.kind).toContain('image-chip-ghost');
  expect(ghost.wrapper.parentTag).toBe('BODY');
  expect(ghost.wrapper.position).toBe('fixed');
  expect(ghost.wrapper.pointerEvents).toBe('none');
  expect(ghost.wrapper.zIndex).not.toBe('auto');
  expect(ghost.wrapper.ariaHidden).toBe('true');
  expect(ghost.wrapper.inert).toBe(true);
  expect(ghost.root.className).toContain('image-chip');
  expect(ghost.root.position).toBe('fixed');
  expect(ghost.root.pointerEvents).toBe('none');
  expectClose(ghost.root.rect, sourceBox);
  expect(ghost.root.animations).toHaveLength(1);
  expect(ghost.root.animations[0]!.duration).toBe(140);
  expect(ghost.allAnimationsNone).toBe(true);
  expect(ghost.allTransitionsDisabled).toBe(true);
  expect(ghost.idsInGhost).toBe(0);
  expect(ghost.draggableInGhost).toBe(0);
}

async function openFirstSession(page: Page) {
  const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  const sessions = page.locator('.session-row');
  await expect(sessions.first()).toBeVisible();
  await sessions.first().click();
  await expect(page).toHaveURL(/\/session\//);
  await expect(page.locator('.composer-input')).toBeVisible();
}

async function delayUploads(page: Page, delays: Record<string, number>) {
  await page.route(
    (url) => url.pathname === '/api/attachments',
    async (route) => {
      const fileName = new URL(route.request().url()).searchParams.get('name') ?? '';
      const response = await route.fetch();
      const delay = delays[fileName] ?? 0;
      if (delay > 0) await page.waitForTimeout(delay);
      await route.fulfill({ response });
    },
  );
}

async function stretchChipGhostAnimation(page: Page) {
  await page.addInitScript(() => {
    const originalAnimate = Element.prototype.animate;
    Element.prototype.animate = function patchedAnimate(
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      if (this.classList.contains('image-chip') && !this.closest('.attachment-strip')) {
        const next = typeof options === 'number' ? { duration: 3000 } : { ...(options ?? {}), duration: 3000 };
        return originalAnimate.call(this, keyframes as Keyframe[], next);
      }
      return originalAnimate.call(this, keyframes, options);
    } as typeof Element.prototype.animate;
    // The ghost's own fallback timer is 140 + 80ms; stretch it too so only an
    // explicit clear can remove the ghost inside this test's window.
    const originalTimeout = window.setTimeout;
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      const delay = timeout === 220 ? 3000 : timeout;
      return originalTimeout(handler, delay, ...args);
    }) as typeof window.setTimeout;
  });
}

async function installSocketGuard(page: Page) {
  const sent: Record<string, unknown>[] = [];
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const raw = typeof message === 'string' ? message : message.toString('utf8');
      try {
        const parsed = JSON.parse(raw) as { type?: unknown };
        if (parsed && (parsed.type === 'run' || parsed.type === 'interject')) {
          sent.push(parsed as Record<string, unknown>);
          return;
        }
      } catch {
        /* forward non-JSON frames untouched */
      }
      server.send(message);
    });
    server.onMessage((message) => ws.send(message));
  });
  return sent;
}

/* --------------------------------------------------------------------- */
/* Enter                                                                 */
/* --------------------------------------------------------------------- */

test('same image twice gets two instance keys; deleting one keeps the other chip mounted and still', async ({
  page,
}) => {
  await installProbe(page);
  await openNewChatInHermit(page);

  await upload(page, [file('a.png')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await waitForEnterCleanup(page);
  await upload(page, [file('a.png')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(2);
  await waitForEnterCleanup(page, 2);
  const enterAdds = (await readProbe(page)).enterEvents.filter((event) => event.action === 'add');
  expect(enterAdds.every((event) => event.animationName === 'image-chip-in')).toBe(true);

  await expect
    .poll(async () => {
      const draft = await savedDraft(page);
      return draft?.imageKeys?.length === 2 && new Set(draft.imageKeys).size === 2;
    })
    .toBe(true);
  const before = await savedDraft(page);
  const keysBefore = before!.imageKeys!;
  const imgsBefore = before!.images as Array<{ id: string }>;
  expect(imgsBefore[0]!.id).toBe(imgsBefore[1]!.id);

  // Mark the second chip so a remount would be visible after deleting the first.
  await page
    .locator('.attachment-strip .image-chip')
    .nth(1)
    .evaluate((element) => {
      element.setAttribute('data-probe-keep', 'yes');
    });
  await resetProbe(page);
  await page.locator('.attachment-strip .image-chip .image-remove').first().click();
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await expect(page.locator('.attachment-strip .image-chip[data-probe-keep="yes"]')).toHaveCount(1);
  const remaining = page.locator('.attachment-strip .image-chip').first();
  await expect(remaining).not.toHaveClass(/is-entering/);
  expect(await remaining.evaluate((element) => getComputedStyle(element).animationName)).toBe('none');
  const afterEvents = (await readProbe(page)).enterEvents;
  expect(afterEvents.filter((event) => event.action === 'add')).toEqual([]);
  await waitForGhosts(page, 1);
  expect((await readProbe(page)).ghosts[0]!.kind).toContain('image-chip-ghost');

  await expect
    .poll(async () => {
      const draft = await savedDraft(page);
      return draft?.imageKeys?.length === 1 && draft.imageKeys[0] === keysBefore[1];
    })
    .toBe(true);
});

test('restoring a saved draft shows its images without replaying the enter animation', async ({ page }) => {
  await installProbe(page);
  await openNewChatInHermit(page);
  await upload(page, [file('persist.png')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await waitForEnterCleanup(page);
  await expect
    .poll(async () => {
      const draft = await savedDraft(page);
      return draft?.images?.length === 1 && draft.imageKeys?.length === 1;
    })
    .toBe(true);
  const saved = await savedDraft(page);

  await resetProbe(page);
  await page.reload();
  await expect(page.locator('.sidebar')).toBeVisible();
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await page.waitForTimeout(260);
  const chip = page.locator('.attachment-strip .image-chip').first();
  await expect(chip).not.toHaveClass(/is-entering/);
  expect(await chip.evaluate((element) => getComputedStyle(element).animationName)).toBe('none');
  const probe = await readProbe(page);
  expect(probe.enterEvents.filter((event) => event.action === 'add')).toEqual([]);
  const restored = await savedDraft(page);
  expect(restored?.imageKeys).toEqual(saved?.imageKeys);
});

test('switching away and back restores a session draft image without replaying the enter animation', async ({
  page,
}) => {
  await installProbe(page);
  await openApp(page);
  await openFirstSession(page);
  const rows = page.locator('.session-row');
  test.skip((await rows.count()) < 2, 'need two sessions to switch between');
  const firstId = await rows.first().getAttribute('data-session-id');
  const secondId = await rows.nth(1).getAttribute('data-session-id');
  expect(firstId && secondId && firstId !== secondId).toBe(true);
  if (!firstId || !secondId) throw new Error('session ids missing');

  await upload(page, [file('session-draft.png')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await waitForEnterCleanup(page);
  await resetProbe(page);

  await page.locator(`.session-row[data-session-id="${secondId}"]`).click();
  await expect(page.locator(`.session-row.active[data-session-id="${secondId}"]`)).toHaveCount(1);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(0);

  await page.locator(`.session-row[data-session-id="${firstId}"]`).click();
  await expect(page.locator(`.session-row.active[data-session-id="${firstId}"]`)).toHaveCount(1);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await page.waitForTimeout(260);
  const chip = page.locator('.attachment-strip .image-chip').first();
  await expect(chip).not.toHaveClass(/is-entering/);
  expect(await chip.evaluate((element) => getComputedStyle(element).animationName)).toBe('none');
  const probe = await readProbe(page);
  expect(probe.enterEvents.filter((event) => event.action === 'add')).toEqual([]);
});

/* --------------------------------------------------------------------- */
/* Delete ghost                                                          */
/* --------------------------------------------------------------------- */

test('deleting the only image reclaims the chip immediately and still fades its ghost', async ({ page }) => {
  await installProbe(page);
  await openNewChatInHermit(page);
  await upload(page, [file('one.png')]);
  const chip = page.locator('.attachment-strip .image-chip');
  await expect(chip).toHaveCount(1);
  await waitForEnterCleanup(page);
  const box = boxRect(await chip.boundingBox());
  expect(box).toBeTruthy();
  if (!box) throw new Error('chip geometry missing');

  await resetProbe(page);
  await page.locator('.attachment-strip .image-chip .image-remove').click();
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(0);
  await waitForGhosts(page, 1);
  const ghost = (await readProbe(page)).ghosts[0]!;
  expectChipGhost(ghost, box);
  await expect(page.locator('.overlay-ghost.image-chip-ghost')).toHaveCount(1);
  await expect(page.locator('.overlay-ghost.image-chip-ghost')).toHaveCount(0, { timeout: 1200 });
  const read = (await readProbe(page)).ghosts[0]!;
  expect(read.removedAt).not.toBeNull();
  if (read.removedAt !== null) {
    expect(read.removedAt - read.insertedAt).toBeGreaterThanOrEqual(80);
    expect(read.removedAt - read.insertedAt).toBeLessThan(900);
  }
});

test('consecutive deletes keep one live delete ghost and the first timer cannot remove the second', async ({
  page,
}) => {
  await installProbe(page);
  await openNewChatInHermit(page);
  await upload(page, [file('a.png'), file('b.jpg', JPEG, 'image/jpeg'), file('c.png')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(3);
  await waitForEnterCleanup(page, 3);
  await resetProbe(page);

  await page.evaluate(() => {
    const buttons = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.attachment-strip .image-chip .image-remove'),
    );
    buttons[0]?.click();
    buttons[1]?.click();
  });
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await expect(page.locator('.overlay-ghost.image-chip-ghost')).toHaveCount(1);
  await waitForGhosts(page, 2);
  const ghosts = (await readProbe(page)).ghosts;
  expect(ghostIsDisposedByRemoval(ghosts[0]!)).toBe(true);
  expect(ghosts[1]!.insertedAt - ghosts[0]!.insertedAt).toBeLessThan(140);
  await expect(page.locator('.overlay-ghost')).toHaveCount(0, { timeout: 1200 });
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
});

test('send clear, scope change and unmount cancel a stretched delete ghost immediately', async ({ page }) => {
  await stretchChipGhostAnimation(page);
  await installProbe(page);
  const sentFrames = await installSocketGuard(page);
  await openNewChatInHermit(page);

  // Send clear: stretch the ghost so only the explicit clear can remove it fast.
  await page.locator('.composer-input').click();
  await page.keyboard.type('clear attachments');
  await upload(page, [file('first.png'), file('second.jpg', JPEG, 'image/jpeg')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(2);
  await waitForEnterCleanup(page, 2);
  await resetProbe(page);
  await page.locator('.attachment-strip .image-chip .image-remove').first().click();
  await expect(page.locator('.overlay-ghost.image-chip-ghost')).toHaveCount(1);
  const sendButton = page.locator('.composer-right .send-btn:not(.stop)');
  await expect(sendButton).toBeVisible();
  await sendButton.click();
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(0);
  await expect(page.locator('.overlay-ghost.image-chip-ghost')).toHaveCount(0, { timeout: 800 });
  await expect.poll(() => sentFrames.length).toBeGreaterThan(0);
  expect(sentFrames.some((frame) => frame.type === 'run')).toBe(true);

  // Scope change: switching conversations clears the old delete ghost.
  await page.reload();
  await expect(page.locator('.sidebar')).toBeVisible();
  await openFirstSession(page);
  await upload(page, [file('scope.png')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await waitForEnterCleanup(page);
  await resetProbe(page);
  await page.locator('.attachment-strip .image-chip .image-remove').click();
  await expect(page.locator('.overlay-ghost.image-chip-ghost')).toHaveCount(1);
  const sessions = page.locator('.session-row');
  test.skip((await sessions.count()) < 2, 'need a second session to switch to');
  await sessions.nth(1).click();
  await expect(page.locator('.overlay-ghost.image-chip-ghost')).toHaveCount(0, { timeout: 800 });

  // Unmount: leaving the chat for settings clears the ghost as well.
  await page.locator('.new-chat-btn').click();
  await expect(page.locator('.new-chat-view')).toBeVisible();
  await page.locator('.new-chat-controls .project-pill').click();
  const project = page.locator('.project-popover-item', { hasText: 'Hermit' });
  if ((await project.count()) > 0) await project.first().click();
  else await page.keyboard.press('Escape');
  await upload(page, [file('unmount.png')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await waitForEnterCleanup(page);
  await resetProbe(page);
  await page.locator('.attachment-strip .image-chip .image-remove').click();
  await expect(page.locator('.overlay-ghost.image-chip-ghost')).toHaveCount(1);
  await page.locator('.app-rail button[aria-label="设置"]').click();
  await expect(page.locator('.settings-view')).toBeVisible();
  await expect(page.locator('.overlay-ghost.image-chip-ghost')).toHaveCount(0, { timeout: 800 });
});

/* --------------------------------------------------------------------- */
/* Concurrency                                                           */
/* --------------------------------------------------------------------- */

test('overlapping uploads add both batches against the latest count and cap at six with unique keys', async ({
  page,
}) => {
  await installProbe(page);
  await delayUploads(page, {
    'slow-1.png': 320,
    'slow-2.png': 320,
    'slow-3.png': 320,
    'fast-1.png': 20,
    'fast-2.png': 20,
    'fast-3.png': 20,
    'fast-4.png': 20,
  });
  await openNewChatInHermit(page);
  await upload(page, [file('slow-1.png'), file('slow-2.png'), file('slow-3.png')]);
  await expect(page.locator('.image-chip.uploading')).toHaveCount(1);
  await upload(page, [file('fast-1.png'), file('fast-2.png'), file('fast-3.png'), file('fast-4.png')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(6, { timeout: 6000 });
  await expect(page.locator('.hm-toast')).toContainText('最多同时附带 6 张图片');
  await expect
    .poll(async () => {
      const draft = await savedDraft(page);
      return draft?.imageKeys?.length === 6 && new Set(draft.imageKeys).size === 6;
    })
    .toBe(true);
  const draft = await savedDraft(page);
  expect(draft?.images?.length).toBe(6);
  expect(draft?.imageKeys?.length).toBe(6);
  expect(new Set(draft!.imageKeys).size).toBe(6);
});

test('deleting an existing image while an upload is pending does not revive it', async ({ page }) => {
  await installProbe(page);
  let markIntercepted!: () => void;
  const intercepted = new Promise<void>((resolve) => {
    markIntercepted = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => url.pathname === '/api/attachments',
    async (route) => {
      const name = new URL(route.request().url()).searchParams.get('name') ?? '';
      if (name === 'slow.png') {
        markIntercepted();
        await gate;
      }
      const response = await route.fetch();
      await route.fulfill({ response });
    },
  );
  await openNewChatInHermit(page);

  await upload(page, [file('existing.jpg', JPEG, 'image/jpeg')]);
  await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(1);
  await waitForEnterCleanup(page);
  const existingSrc = await page.locator('.attachment-strip .image-chip img').getAttribute('src');
  expect(existingSrc).toBeTruthy();

  await upload(page, [file('slow.png')]);
  await intercepted;
  await page.locator('.attachment-strip .image-chip .image-remove').click();
  await expect(page.locator('.attachment-strip .image-chip:not(.uploading)')).toHaveCount(0);
  release();
  await expect(page.locator('.attachment-strip .image-chip:not(.uploading)')).toHaveCount(1, { timeout: 4000 });
  const currentSrc = await page.locator('.attachment-strip .image-chip img').getAttribute('src');
  expect(currentSrc).toBeTruthy();
  expect(currentSrc).not.toBe(existingSrc);
  await expect
    .poll(async () => {
      const draft = await savedDraft(page);
      return draft?.images?.length === 1 && draft.imageKeys?.length === 1;
    })
    .toBe(true);
  const draft = await savedDraft(page);
  expect(draft?.imageKeys?.length).toBe(1);
});

test('switching conversations during an upload discards the result from the old scope', async ({ page }) => {
  await installProbe(page);
  let markIntercepted!: () => void;
  const intercepted = new Promise<void>((resolve) => {
    markIntercepted = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => url.pathname === '/api/attachments',
    async (route) => {
      const name = new URL(route.request().url()).searchParams.get('name') ?? '';
      if (name === 'slow.png') {
        markIntercepted();
        await gate;
      }
      const response = await route.fetch();
      await route.fulfill({ response });
    },
  );
  await openApp(page);
  await openFirstSession(page);
  const sessions = page.locator('.session-row');
  test.skip((await sessions.count()) < 2, 'need two sessions to switch between');
  const firstId = await sessions.first().getAttribute('data-session-id');

  await upload(page, [file('slow.png')]);
  await intercepted;
  const second = sessions.nth(1);
  const secondId = await second.getAttribute('data-session-id');
  expect(secondId).not.toBe(firstId);
  await second.click();
  await expect(page.locator(`.session-row.active[data-session-id="${secondId}"]`)).toHaveCount(1);
  const beforeRelease = await page.locator('.attachment-strip .image-chip:not(.uploading)').count();
  release();
  await page.waitForTimeout(500);
  await expect(page.locator('.attachment-strip .image-chip:not(.uploading)')).toHaveCount(beforeRelease);
  expect(await page.locator('.attachment-strip .image-chip:not(.uploading)').count()).toBe(0);
});

/* --------------------------------------------------------------------- */
/* Reduced motion                                                        */
/* --------------------------------------------------------------------- */

test.describe('reduced motion', () => {
  test.use({ reducedMotion: 'reduce' });

  test('chips mount without the enter animation and delete without a ghost', async ({ page }) => {
    await installProbe(page);
    await openNewChatInHermit(page);
    await upload(page, [file('still.png')]);
    const chip = page.locator('.attachment-strip .image-chip');
    await expect(chip).toHaveCount(1);
    await page.waitForTimeout(260);
    await expect(chip).not.toHaveClass(/is-entering/);
    expect(await chip.evaluate((element) => getComputedStyle(element).animationName)).toBe('none');
    expect((await readProbe(page)).enterEvents.filter((event) => event.action === 'add')).toEqual([]);

    await resetProbe(page);
    await page.locator('.attachment-strip .image-chip .image-remove').click();
    await expect(page.locator('.attachment-strip .image-chip')).toHaveCount(0);
    await page.waitForTimeout(320);
    expect((await readProbe(page)).ghosts).toEqual([]);
    await expect(page.locator('.overlay-ghost')).toHaveCount(0);
  });
});
