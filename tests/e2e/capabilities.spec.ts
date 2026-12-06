import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import type { AgentBackendInfo } from '@hermit/protocol';
import { readToken } from './token';
import { SESSION_IDS } from './corpus';
import { CODEX_MARKERS, CODEX_SESSION_IDS } from './codex-corpus';

/**
 * The narrowing side of the capability contract.
 *
 * Declarations are the server's, not the UI's: `/api/backends` is the fact the
 * client reads, and the same fact is enforced again at the HTTP boundary. The
 * Claude Code session proves the negative end to end (no entry, stable error
 * code); the Codex session proves the positive one (the card is offered only
 * where the runtime declared the handoff).
 *
 * `compact` and `fork` are declared by both shipped runtimes, so their
 * "undeclared backend" path cannot be reached through this server; the stable
 * codes are locked at the server boundary instead (run-manager and
 * session-actions tests).
 */

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const CLAUDE_SESSION = SESSION_IDS.short;
const CODEX_SESSION = CODEX_SESSION_IDS.main;

async function backends(request: APIRequestContext): Promise<AgentBackendInfo[]> {
  const response = await request.get('/api/backends', { headers });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { backends: AgentBackendInfo[] }).backends;
}

async function enterPlanMode(page: Page, sessionId: string): Promise<void> {
  await page.goto(`/session/${sessionId}${TOKEN_QUERY}`);
  await expect(page.locator('.message-list')).toBeVisible();
  await page.locator('.composer-plus').click();
  await page.getByRole('menuitemcheckbox', { name: '计划模式' }).click();
  await expect(page.locator('.plan-chip')).toBeVisible();
}

test('each runtime declares its own capabilities', async ({ request }) => {
  const list = await backends(request);
  const claude = list.find((info) => info.backend === 'claude-code');
  const codex = list.find((info) => info.backend === 'codex');
  test.skip(!claude || !codex, 'both runtimes are not registered');

  // Plan approval is the one entry Claude answers with its own card.
  expect(claude!.features).not.toContain('planHandoff');
  expect(codex!.features).toContain('planHandoff');
  // Compact and fork are real on both; narrowing is per feature, not per
  // runtime, so a backend keeps entries it actually implements.
  for (const feature of ['compact', 'fork'] as const) {
    expect(claude!.features).toContain(feature);
    expect(codex!.features).toContain(feature);
  }
});

test('a Claude session shows no plan handoff and its endpoint refuses the handoff', async ({ page, request }) => {
  await enterPlanMode(page, CLAUDE_SESSION);
  // Claude approves through its own ExitPlanMode card; the client-owned card
  // must not appear on this runtime even while planning.
  await expect(page.locator('.approval-plan')).toHaveCount(0);

  const response = await request.post(`/api/sessions/${CLAUDE_SESSION}/plan-approval`, {
    headers,
    data: { markdown: '1. 改代码' },
  });
  expect(response.status()).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'session_backend_unsupported' });
});

test('a Codex plan offers the client handoff card', async ({ page }) => {
  await enterPlanMode(page, CODEX_SESSION);
  const card = page.locator('.approval-plan');
  await expect(card).toBeVisible();
  await expect(card).toContainText('计划待实施');
  // The card offers the runtime's structured plan, not the turn's prose.
  await expect(card).toContainText(`计划共 ${CODEX_MARKERS.planSteps.length} 步`);
  await expect(card.getByRole('button', { name: '实施计划' })).toBeVisible();
  // Leaving the card is a client-side dismissal; it must not call the runtime.
  await card.getByRole('button', { name: '继续规划' }).click();
  await expect(page.locator('.approval-plan')).toHaveCount(0);
});
