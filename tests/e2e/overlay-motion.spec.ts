import { test, expect, type Locator, type Page } from '@playwright/test';
import { readToken } from './token';

/**
 * Exit ghosts for Dialog, PopoverLayer and Sheet: the frozen visual clone,
 * immediate semantic cleanup, quick reopen, anchor drift, Sheet drag dedupe,
 * hidden/zero-size skips and reduced motion.
 */

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const MOD_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

test.use({ reducedMotion: 'no-preference' });

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface GhostAnimation {
  duration: number;
  easing: string;
}

interface GhostNode {
  tag: string;
  className: string;
  rect: Rect;
  position: string;
  animationName: string;
  transitionProperty: string;
  transitionDuration: string;
  scrollTop: number;
  scrollLeft: number;
  animations: GhostAnimation[];
}

interface GhostField {
  tag: string;
  type: string;
  className: string;
  value: string;
  checked: boolean;
  selectedIndex: number;
  scrollTop: number;
  scrollLeft: number;
}

interface GhostSnapshot {
  kind: string;
  wrapper: {
    position: string;
    pointerEvents: string;
    zIndex: string;
    ariaHidden: string | null;
    inert: boolean;
    parentTag: string;
  };
  root: GhostNode;
  nodes: GhostNode[];
  animatedCount: number;
  idsInGhost: number;
  draggableInGhost: number;
  fields: GhostField[];
  insertedAt: number;
  removedAt: number | null;
}

interface ProbeData {
  ghosts: GhostSnapshot[];
}

type ProbeWindow = Window & { __overlayProbe?: ProbeData };

function probeInit() {
  const probe = { ghosts: [] as GhostSnapshot[] };
  (window as unknown as ProbeWindow).__overlayProbe = probe;
  const tracked = new Map<Element, GhostSnapshot>();

  const rectOf = (element: Element): Rect => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  };

  const nodeOf = (element: Element): GhostNode => {
    const computed = window.getComputedStyle(element);
    const animations = element.getAnimations().map((animation) => {
      const timing = animation.effect?.getTiming?.();
      return {
        duration: typeof timing?.duration === 'number' ? timing.duration : 0,
        easing: String(timing?.easing ?? computed.animationTimingFunction ?? ''),
      };
    });
    return {
      tag: element.tagName.toLowerCase(),
      className: element.getAttribute('class') ?? '',
      rect: rectOf(element),
      position: computed.position,
      animationName: computed.animationName,
      transitionProperty: computed.transitionProperty,
      transitionDuration: computed.transitionDuration,
      scrollTop: element.scrollTop,
      scrollLeft: element.scrollLeft,
      animations,
    };
  };

  const snapshotGhost = (ghost: Element) => {
    const wrapper = ghost as HTMLElement;
    const computed = window.getComputedStyle(wrapper);
    const root = rootElement(ghost);
    if (!root) return;
    const nodes = [root, ...Array.from(root.querySelectorAll('*'))].map(nodeOf);
    const fields = [root, ...Array.from(root.querySelectorAll('*'))]
      .filter(
        (element): element is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement =>
          element instanceof HTMLInputElement ||
          element instanceof HTMLTextAreaElement ||
          element instanceof HTMLSelectElement,
      )
      .map((element) => ({
        tag: element.tagName.toLowerCase(),
        type: element instanceof HTMLInputElement ? element.type : '',
        className: element.getAttribute('class') ?? '',
        value: element.value,
        checked: element instanceof HTMLInputElement ? element.checked : false,
        selectedIndex: element instanceof HTMLSelectElement ? element.selectedIndex : -1,
        scrollTop: element.scrollTop,
        scrollLeft: element.scrollLeft,
      }));
    const snapshot: GhostSnapshot = {
      kind: wrapper.getAttribute('class') ?? '',
      wrapper: {
        position: computed.position,
        pointerEvents: computed.pointerEvents,
        zIndex: computed.zIndex,
        ariaHidden: wrapper.getAttribute('aria-hidden'),
        inert: wrapper.hasAttribute('inert'),
        parentTag: wrapper.parentElement?.tagName ?? '',
      },
      root: nodes[0]!,
      nodes,
      animatedCount: nodes.filter((node) => node.animations.length > 0).length,
      idsInGhost: ghost.querySelectorAll('[id]').length,
      draggableInGhost: ghost.querySelectorAll('[draggable]').length,
      fields,
      insertedAt: performance.now(),
      removedAt: null,
    };
    tracked.set(ghost, snapshot);
    probe.ghosts.push(snapshot);
  };

  function rootElement(ghost: Element): HTMLElement | null {
    return ghost.firstElementChild instanceof HTMLElement ? ghost.firstElementChild : null;
  }

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type !== 'childList') continue;
      for (const node of Array.from(record.addedNodes)) {
        if (!(node instanceof Element)) continue;
        if (node.matches('.overlay-ghost')) snapshotGhost(node);
      }
      for (const node of Array.from(record.removedNodes)) {
        if (!(node instanceof Element)) continue;
        const snapshot = tracked.get(node);
        if (snapshot) snapshot.removedAt = performance.now();
      }
    }
  });
  observer.observe(document, { subtree: true, childList: true });
}

async function openApp(page: Page) {
  await page.addInitScript(probeInit);
  await page.goto(`/?token=${encodeURIComponent(token)}`);
  await expect(page.locator('.sidebar')).toBeVisible();
}

async function readProbe(page: Page): Promise<ProbeData> {
  return page.evaluate(() => {
    const data = (window as unknown as ProbeWindow).__overlayProbe;
    return data ? (JSON.parse(JSON.stringify(data)) as ProbeData) : { ghosts: [] };
  });
}

async function resetProbe(page: Page) {
  await page.evaluate(() => {
    const data = (window as unknown as ProbeWindow).__overlayProbe;
    if (data) data.ghosts.length = 0;
  });
}

async function waitForGhostCount(page: Page, count: number, timeout = 2000) {
  await expect.poll(async () => (await readProbe(page)).ghosts.length, { timeout }).toBe(count);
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

function expectFrozenGhost(ghost: GhostSnapshot, options: { kind: string; animated: number; duration?: number }) {
  expect(ghost.kind).toContain('overlay-ghost');
  expect(ghost.kind).toContain(options.kind);
  expect(ghost.wrapper.parentTag).toBe('BODY');
  expect(ghost.wrapper.position).toBe('fixed');
  expect(ghost.wrapper.pointerEvents).toBe('none');
  expect(ghost.wrapper.zIndex).not.toBe('auto');
  expect(ghost.wrapper.ariaHidden).toBe('true');
  expect(ghost.wrapper.inert).toBe(true);
  expect(ghost.idsInGhost).toBe(0);
  expect(ghost.draggableInGhost).toBe(0);
  expect(ghost.animatedCount).toBe(options.animated);
  for (const node of ghost.nodes) {
    expect(node.animationName).toBe('none');
    expect(node.transitionProperty).toBe('none');
    expect(node.transitionDuration).toBe('0s');
    for (const animation of node.animations) {
      expect(animation.duration).toBe(options.duration ?? 140);
    }
  }
}

function nodeByClass(ghost: GhostSnapshot, className: string): GhostNode | undefined {
  return ghost.nodes.find((node) => node.className.split(/\s+/).includes(className));
}

async function expectGhostRemoved(page: Page, className: string) {
  await expect(page.locator(`.${className}`)).toHaveCount(0, { timeout: 1200 });
}

async function waitForEntrySettled(locator: Locator) {
  await expect
    .poll(() =>
      locator.evaluate((element) => element.getAnimations().every((animation) => animation.playState !== 'running')),
    )
    .toBe(true);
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

async function openSearchDialog(page: Page) {
  await page.keyboard.press(`${MOD_KEY}+KeyK`);
  const dialog = page.locator('body > .modal-scrim .hm-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

/* --------------------------------------------------------------------- */
/* Dialog                                                                */
/* --------------------------------------------------------------------- */

test('dialog exit clones the scrim and panel with live state, then leaves the a11y tree immediately', async ({
  page,
}) => {
  await openApp(page);
  const dialog = await openSearchDialog(page);
  const scrim = page.locator('body > .modal-scrim');
  const input = dialog.locator('.search-input');
  await input.fill('zzzz-no-hit');
  await dialog.evaluate((element) => {
    const panel = element as HTMLElement;
    panel.style.maxHeight = '120px';
    panel.style.overflowY = 'auto';
    const extra = document.createElement('div');
    extra.innerHTML =
      '<input type="text" class="probe-text" value=""><input type="checkbox" class="probe-check" checked><textarea class="probe-area"></textarea><select class="probe-select"><option>a</option><option>b</option></select>';
    panel.append(extra);
    const text = extra.querySelector<HTMLInputElement>('.probe-text')!;
    text.value = 'current text';
    const area = extra.querySelector<HTMLTextAreaElement>('.probe-area')!;
    area.value = 'area text';
    const select = extra.querySelector<HTMLSelectElement>('.probe-select')!;
    select.selectedIndex = 1;
    const spacer = document.createElement('div');
    spacer.style.height = '400px';
    panel.append(spacer);
    panel.scrollTop = 37;
  });

  const liveScrollTop = await dialog.evaluate((element) => (element as HTMLElement).scrollTop);
  expect(liveScrollTop).toBeGreaterThan(0);
  const panelBox = boxRect(await dialog.boundingBox());
  const scrimBox = boxRect(await scrim.boundingBox());
  expect(panelBox).toBeTruthy();
  expect(scrimBox).toBeTruthy();
  if (!panelBox || !scrimBox) throw new Error('dialog geometry missing');
  await resetProbe(page);
  await page.keyboard.press('Escape');

  await waitForGhostCount(page, 1);
  const ghost = (await readProbe(page)).ghosts[0]!;
  expectFrozenGhost(ghost, { kind: 'overlay-ghost-dialog', animated: 2 });
  expect(ghost.root.className).toContain('modal-scrim');
  expectClose(ghost.root.rect, scrimBox);
  expect(ghost.root.position).toBe('fixed');
  const panelNode = nodeByClass(ghost, 'hm-dialog');
  expect(panelNode, 'the dialog panel should be frozen inside the scrim clone').toBeTruthy();
  if (!panelNode) throw new Error('frozen dialog panel missing');
  expectClose(panelNode.rect, panelBox);
  expect(panelNode!.position).toBe('fixed');

  // Live DOM and the accessibility tree drop the dialog before the ghost goes.
  await expect(page.locator('body > .modal-scrim')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: '搜索会话' })).toHaveCount(0);
  expect(ghost.fields.find((field) => field.className.includes('search-input'))?.value).toBe('zzzz-no-hit');
  expect(ghost.fields.find((field) => field.className.includes('probe-text'))?.value).toBe('current text');
  expect(ghost.fields.find((field) => field.className.includes('probe-check'))?.checked).toBe(true);
  expect(ghost.fields.find((field) => field.className.includes('probe-area'))?.value).toBe('area text');
  expect(ghost.fields.find((field) => field.className.includes('probe-select'))?.selectedIndex).toBe(1);
  const frozenPanel = ghost.nodes.find((node) => node.className.includes('hm-dialog'));
  expect(frozenPanel, 'panel scroll position is copied').toBeTruthy();
  expect(frozenPanel!.scrollTop).toBe(liveScrollTop);

  // Escape and Tab during the exit cannot hit the old dialog or focus its ghost.
  await page.keyboard.press('Tab');
  const activeInGhost = await page.evaluate(
    () => document.activeElement?.closest('.overlay-ghost') !== null && document.activeElement !== document.body,
  );
  expect(activeInGhost).toBe(false);
  await expect(page.locator('body > .modal-scrim')).toHaveCount(0);

  // Wait for the natural 140ms fade, then confirm it is gone.
  await expectGhostRemoved(page, 'overlay-ghost-dialog');
  const final = (await readProbe(page)).ghosts[0]!;
  expect(final.removedAt).not.toBeNull();
  if (final.removedAt !== null) {
    expect(final.removedAt - final.insertedAt).toBeGreaterThanOrEqual(80);
    expect(final.removedAt - final.insertedAt).toBeLessThan(900);
  }
});

test('quick reopen replaces the old dialog ghost and the new dialog stays interactive', async ({ page }) => {
  await openApp(page);
  await openSearchDialog(page);
  await resetProbe(page);
  await page.keyboard.press('Escape');
  await waitForGhostCount(page, 1);
  // Reopen immediately while the old ghost is still fading.
  await page.keyboard.press(`${MOD_KEY}+KeyK`);
  const dialog = page.locator('body > .modal-scrim .hm-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('.overlay-ghost')).toHaveCount(0, { timeout: 1500 });
  await expect(dialog.locator('.search-input')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('body > .modal-scrim')).toHaveCount(0);
});

test('dialog exit is skipped for a zero-size or hidden source', async ({ page }) => {
  await openApp(page);
  await openSearchDialog(page);
  const dialog = page.locator('body > .modal-scrim .hm-dialog');
  await dialog.evaluate((element) => {
    (element as HTMLElement).style.display = 'none';
  });
  await resetProbe(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('body > .modal-scrim')).toHaveCount(0);
  await page.waitForTimeout(320);
  expect((await readProbe(page)).ghosts).toEqual([]);
});

/* --------------------------------------------------------------------- */
/* Popover                                                               */
/* --------------------------------------------------------------------- */

test('popover exit freezes the menu rect; opening another clears it; offscreen source is skipped', async ({ page }) => {
  await openNewChatInHermit(page);
  await page.locator('.composer-plus').click();
  const menu = page.locator('body > .composer-popover.plus-menu');
  await expect(menu).toBeVisible();
  await waitForEntrySettled(menu);
  const menuBox = boxRect(await menu.boundingBox());
  expect(menuBox).toBeTruthy();
  if (!menuBox) throw new Error('menu geometry missing');
  await resetProbe(page);
  await page.keyboard.press('Escape');

  await waitForGhostCount(page, 1);
  const ghost = (await readProbe(page)).ghosts[0]!;
  expectFrozenGhost(ghost, { kind: 'overlay-ghost-popover', animated: 1 });
  expect(ghost.root.className).toContain('composer-popover');
  expect(ghost.root.className).toContain('plus-menu');
  expectClose(ghost.root.rect, menuBox);
  expect(ghost.root.position).toBe('fixed');
  await expect(page.locator('body > .composer-popover')).toHaveCount(0);
  await expect(page.getByRole('menu')).toHaveCount(0);

  // Opening again clears any old popover ghost and keeps the live menu usable.
  await page.locator('.composer-plus').click();
  await expect(menu).toBeVisible();
  await waitForEntrySettled(menu);
  await expect(page.locator('.overlay-ghost-popover')).toHaveCount(0, { timeout: 1500 });
  await page.keyboard.press('Escape');
  await expectGhostRemoved(page, 'overlay-ghost-popover');

  // An off-screen panel has nothing to freeze: closing leaves no ghost.
  await page.locator('.composer-plus').click();
  await expect(menu).toBeVisible();
  await waitForEntrySettled(menu);
  await menu.evaluate((element) => {
    (element as HTMLElement).style.left = '2000px';
  });
  await resetProbe(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('body > .composer-popover')).toHaveCount(0);
  await page.waitForTimeout(320);
  expect((await readProbe(page)).ghosts).toEqual([]);
});

test('menu ghost keeps its frozen rect when the action removes its anchor row', async ({ page, request }) => {
  await openApp(page);
  const group = page.locator('.project-group').first();
  const toggle = group.locator('.project-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  const row = group.locator('.session-row:not(.active)').first();
  await expect(row).toBeVisible();
  const id = await row.getAttribute('data-session-id');
  expect(id).toBeTruthy();
  if (!id) return;
  try {
    await row.click({ button: 'right' });
    const menu = page.getByRole('menu').filter({ has: page.getByRole('menuitem', { name: /^归档/ }) });
    await expect(menu).toBeVisible();
    await waitForEntrySettled(menu);
    const menuBox = boxRect(await menu.boundingBox());
    expect(menuBox).toBeTruthy();
    if (!menuBox) throw new Error('context menu geometry missing');
    await resetProbe(page);
    await menu.getByRole('menuitem', { name: /^归档/ }).click();
    await waitForGhostCount(page, 1);
    const ghost = (await readProbe(page)).ghosts[0]!;
    expect(ghost.kind).toContain('overlay-ghost-popover');
    expectFrozenGhost(ghost, { kind: 'overlay-ghost-popover', animated: 1 });
    expectClose(ghost.root.rect, menuBox);
    await expect(group.locator(`.session-row[data-session-id="${id}"]`)).toHaveCount(0);
    await expectGhostRemoved(page, 'overlay-ghost-popover');
  } finally {
    await request.post(`/api/sessions/${encodeURIComponent(id)}/archive`, { headers, data: { archived: false } });
  }
});

/* --------------------------------------------------------------------- */
/* Phone Sheet                                                           */
/* --------------------------------------------------------------------- */

async function openPhoneSessionSheet(page: Page) {
  await openApp(page);
  // The phone sidebar is an accordion: at most one project is open, so clicking
  // every collapsed toggle would never finish. Open projects in order until a
  // session row is visible.
  const session = page.locator('.session-row').first();
  await expect(page.locator('.project-row').first()).toBeVisible();
  const toggles = page.locator('.project-toggle');
  const count = await toggles.count();
  for (let index = 0; index < count && (await session.count()) === 0; index += 1) {
    const toggle = toggles.nth(index);
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  }
  test.skip((await session.count()) === 0, 'no conversation to open');
  await session.click();
  await expect(page.locator('.mobile-chat-page')).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator('.mobile-chat-page')
        .evaluate((element) => element.getAnimations().every((animation) => animation.playState !== 'running')),
    )
    .toBe(true);
  await page.locator('.mobile-chat-page button[aria-label="会话操作"]').click();
  await expect(page.locator('body > .session-sheet-layer .session-sheet')).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator('body > .session-sheet-layer .session-sheet')
        .evaluate((element) => element.getAnimations().every((animation) => animation.playState !== 'running')),
    )
    .toBe(true);
}

async function dragSheetHandle(page: Page, distance: number) {
  const handle = page.locator('.session-sheet-handle');
  const box = await handle.boundingBox();
  if (!box) throw new Error('sheet handle has no box');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + distance, { steps: 4 });
  await page.mouse.up();
}

test.describe('phone sheet motion', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('Escape, cancel, scrim and back each close once and leave a frozen sheet ghost', async ({ page }) => {
    await openPhoneSessionSheet(page);
    const layer = page.locator('body > .session-sheet-layer');
    const sheet = page.locator('body > .session-sheet-layer .session-sheet');
    const scrim = page.locator('body > .session-sheet-layer .session-sheet-scrim');
    const layerBox = boxRect(await layer.boundingBox());
    const sheetBox = boxRect(await sheet.boundingBox());
    const scrimBox = boxRect(await scrim.boundingBox());
    expect(layerBox && sheetBox && scrimBox).toBeTruthy();
    if (!layerBox || !sheetBox || !scrimBox) throw new Error('sheet geometry missing');

    const verifyGhost = async () => {
      await waitForGhostCount(page, 1);
      const ghost = (await readProbe(page)).ghosts[0]!;
      expectFrozenGhost(ghost, { kind: 'overlay-ghost-sheet', animated: 3 });
      expect(ghost.root.className).toContain('session-sheet-layer');
      expectClose(ghost.root.rect, layerBox);
      const sheetNode = nodeByClass(ghost, 'session-sheet');
      expect(sheetNode).toBeTruthy();
      if (!sheetNode) throw new Error('frozen sheet missing');
      expectClose(sheetNode.rect, sheetBox);
      expect(sheetNode.position).toBe('fixed');
      expect(ghost.root.position).toBe('fixed');
      const scrimNode = nodeByClass(ghost, 'session-sheet-scrim');
      expect(scrimNode).toBeTruthy();
      if (!scrimNode) throw new Error('frozen sheet scrim missing');
      expectClose(scrimNode.rect, scrimBox);
      expect(scrimNode.position).toBe('fixed');
      await expect(layer).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: '会话操作' })).toHaveCount(0);
      await expectGhostRemoved(page, 'overlay-ghost-sheet');
      const removed = (await readProbe(page)).ghosts[0]!;
      expect(removed.removedAt).not.toBeNull();
      return ghost;
    };

    try {
      // Escape
      await resetProbe(page);
      await page.keyboard.press('Escape');
      await verifyGhost();

      // Cancel button
      await page.locator('.mobile-chat-page button[aria-label="会话操作"]').click();
      await expect(sheet).toBeVisible();
      await expect
        .poll(() =>
          sheet.evaluate((element) => element.getAnimations().every((animation) => animation.playState !== 'running')),
        )
        .toBe(true);
      await resetProbe(page);
      await page.locator('body > .session-sheet-layer .session-sheet-cancel').click();
      await verifyGhost();

      // Scrim
      await page.locator('.mobile-chat-page button[aria-label="会话操作"]').click();
      await expect(sheet).toBeVisible();
      await expect
        .poll(() =>
          sheet.evaluate((element) => element.getAnimations().every((animation) => animation.playState !== 'running')),
        )
        .toBe(true);
      await resetProbe(page);
      const scrimPoint = await page.evaluate(() => {
        const target = document.elementFromPoint(20, 80);
        return target?.classList.contains('session-sheet-scrim') ? { x: 20, y: 80 } : null;
      });
      expect(scrimPoint).toBeTruthy();
      await page.mouse.click(scrimPoint!.x, scrimPoint!.y);
      await verifyGhost();

      // System back
      await page.locator('.mobile-chat-page button[aria-label="会话操作"]').click();
      await expect(sheet).toBeVisible();
      await expect
        .poll(() =>
          sheet.evaluate((element) => element.getAnimations().every((animation) => animation.playState !== 'running')),
        )
        .toBe(true);
      await resetProbe(page);
      await page.goBack();
      await verifyGhost();
      await expect(page.locator('.mobile-chat-page')).toBeVisible();
    } finally {
      if ((await page.locator('body > .session-sheet-layer').count()) > 0) {
        await page.keyboard.press('Escape').catch(() => {});
      }
    }
  });

  test('drag under the threshold resets; drag past it closes after 200ms with no ghost', async ({ page }) => {
    await openPhoneSessionSheet(page);
    const sheet = page.locator('body > .session-sheet-layer .session-sheet');
    await resetProbe(page);
    await dragSheetHandle(page, 40);
    await page.waitForTimeout(360);
    await expect(sheet).toBeVisible();
    expect((await readProbe(page)).ghosts).toEqual([]);

    // Past the threshold: the slide-out owns the exit, so no ghost is captured.
    await dragSheetHandle(page, 130);
    await expect(page.locator('body > .session-sheet-layer')).toHaveCount(0, { timeout: 1200 });
    await page.waitForTimeout(320);
    expect((await readProbe(page)).ghosts).toEqual([]);
    await expect(page.locator('.overlay-ghost')).toHaveCount(0);
  });

  test('Escape during the drag close timer cancels it and takes the normal ghost path once', async ({ page }) => {
    await openPhoneSessionSheet(page);
    await resetProbe(page);
    await dragSheetHandle(page, 110);
    await page.waitForTimeout(20);
    await page.keyboard.press('Escape');
    await expect(page.locator('body > .session-sheet-layer')).toHaveCount(0, { timeout: 1000 });
    await page.waitForTimeout(320);
    const ghosts = (await readProbe(page)).ghosts;
    expect(ghosts).toHaveLength(1);
    expect(ghosts[0]!.kind).toContain('overlay-ghost-sheet');
    await expectGhostRemoved(page, 'overlay-ghost-sheet');
  });

  test.describe('reduced motion', () => {
    test.use({ reducedMotion: 'reduce' });

    test('sheet closes without any ghost', async ({ page }) => {
      await openPhoneSessionSheet(page);
      await resetProbe(page);
      await page.keyboard.press('Escape');
      await expect(page.locator('body > .session-sheet-layer')).toHaveCount(0);
      await page.waitForTimeout(320);
      expect((await readProbe(page)).ghosts).toEqual([]);
    });
  });
});

/* --------------------------------------------------------------------- */
/* Reduced motion                                                        */
/* --------------------------------------------------------------------- */

test.describe('reduced motion', () => {
  test.use({ reducedMotion: 'reduce' });

  test('dialog and popover close without ghosts', async ({ page }) => {
    await openApp(page);
    await openSearchDialog(page);
    await resetProbe(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('body > .modal-scrim')).toHaveCount(0);
    await page.waitForTimeout(320);
    expect((await readProbe(page)).ghosts).toEqual([]);

    await page.locator('.new-chat-btn').click();
    await expect(page.locator('.new-chat-view')).toBeVisible();
    await page.locator('.new-chat-controls .project-pill').click();
    const item = page.locator('.project-popover-item', { hasText: 'Hermit' });
    if ((await item.count()) > 0) await item.first().click();
    else await page.keyboard.press('Escape');
    await expect(page.locator('.composer-input')).toBeVisible();
    await resetProbe(page);
    await page.locator('.composer-plus').click();
    await expect(page.locator('body > .composer-popover.plus-menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('body > .composer-popover')).toHaveCount(0);
    await page.waitForTimeout(320);
    expect((await readProbe(page)).ghosts).toEqual([]);
  });
});
