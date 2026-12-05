import { test, expect, type Page } from '@playwright/test';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';
import { CODEX_SESSION_IDS } from './codex-corpus';

/**
 * The mark's box, not the label's glyphs, is what sits on the text line. The
 * old chip nudged the mark one pixel down to chase a descender-bearing model
 * name; swapping in the brand logotypes made that nudge wrong for every other
 * label. This pins the stable anchor everywhere the mark shares a line with
 * text: the mark box centred on the line box, whatever the label contains.
 */

const token = readToken();
const query = `?token=${encodeURIComponent(token)}`;

async function measureChip(page: Page) {
  return page.evaluate(() => {
    const chip = document.querySelector('.model-chip');
    const mark = chip?.querySelector('svg.engine-mark, svg.harness-logo');
    const label = chip?.querySelector('.model-label');
    if (!mark || !label) return null;
    const tile = mark.getBoundingClientRect();
    const line = label.getBoundingClientRect();
    return {
      label: label.textContent,
      tileCenter: (tile.top + tile.bottom) / 2,
      lineCenter: (line.top + line.bottom) / 2,
      tileSize: tile.height,
    };
  });
}

async function expectMarkOnLine(page: Page) {
  await expect(page.locator('.model-chip .engine-mark')).toBeVisible();
  const measured = await measureChip(page);
  if (!measured) throw new Error('model chip has no mark or label');
  const { tileCenter, lineCenter, tileSize, label } = measured;
  expect(tileSize, `${label}: the mark box has a size`).toBeGreaterThan(8);
  // The surface centres the mark box on the line box; nothing moves it per label.
  expect(Math.abs(tileCenter - lineCenter), `${label}: mark box on the text line`).toBeLessThanOrEqual(0.5);
}

/** Sidebar rows place the mark in their own flex cell, not beside one label. */
async function expectSidebarMarksOnLine(page: Page) {
  // Projects start collapsed on a fresh browser; a row has to be on screen
  // before its mark can be measured.
  await expect(page.locator('.project-group').first()).toBeVisible();
  const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
  for (let guard = 0; guard < 20 && (await collapsed.count()) > 0; guard += 1) {
    await collapsed.first().click();
  }
  await expect(page.locator('.session-row').first()).toBeVisible();

  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('.session-row')].flatMap((row) => {
      const mark = row.querySelector('svg.engine-mark, svg.harness-logo');
      const line = row.querySelector('.session-title-text');
      if (!mark || !line) return [];
      const markBox = mark.getBoundingClientRect();
      const lineBox = line.getBoundingClientRect();
      return [
        {
          label: line.textContent ?? '',
          markCenter: (markBox.top + markBox.bottom) / 2,
          lineCenter: (lineBox.top + lineBox.bottom) / 2,
        },
      ];
    }),
  );
  expect(rows.length, 'sidebar rows with a runtime mark').toBeGreaterThan(0);
  for (const row of rows) {
    expect(Math.abs(row.markCenter - row.lineCenter), `${row.label}: mark box on the title line`).toBeLessThanOrEqual(
      0.5,
    );
  }
}

test('Claude and Codex marks sit on the text line in the model chip', async ({ page }) => {
  await page.goto(`/session/${SESSION_IDS.short}${query}`);
  await expectMarkOnLine(page);

  await page.goto(`/session/${CODEX_SESSION_IDS.main}${query}`);
  await expectMarkOnLine(page);
});

test('sidebar runtime marks sit on the title line', async ({ page }) => {
  await page.goto(`/session/${SESSION_IDS.short}${query}`);
  await expectSidebarMarksOnLine(page);

  await page.goto(`/session/${CODEX_SESSION_IDS.main}${query}`);
  await expectSidebarMarksOnLine(page);
});
