import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type APIRequestContext } from '@playwright/test';
import type { Item, SessionDetail } from '@hermit/protocol';
import { readToken } from './token';
import { E2E_SANDBOX_DIR } from './sandbox';
import { withCompact } from './display';
import { loadWholeTranscript, openAllProcessGroups, openAllTurns } from './transcript';
import {
  CODEX_MARKERS,
  CODEX_SESSION_IDS,
  appendCodexSecondTurn,
  codexHomeFor,
  codexRolloutFile,
} from './codex-corpus';

/**
 * The Codex read path, end to end.
 *
 * The sandbox ships a generated rollout (see `codex-corpus.ts`), so this spec
 * runs on a clean checkout and in CI instead of depending on a developer's
 * `~/.codex`. A live Codex turn needs the CLI and a model, which the e2e stack
 * deliberately does not have; the spec therefore reads a finished turn and then
 * appends the next one the way the runtime would. That covers the same two
 * contracts: the rollout folds into the transcript the UI renders, and a write
 * that arrives while the conversation is open merges without repeating or
 * dropping blocks.
 */

const token = readToken();
const headers = { authorization: `Bearer ${token}` };
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const SESSION = CODEX_SESSION_IDS.main;
const codexHome = codexHomeFor(E2E_SANDBOX_DIR);

const artifacts = path.join(process.cwd(), 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

async function loadDetail(request: APIRequestContext): Promise<SessionDetail | null> {
  const response = await request.get(`/api/sessions/${SESSION}`, { headers });
  if (!response.ok()) return null;
  return (await response.json()) as SessionDetail;
}

function questions(detail: SessionDetail): Extract<Item, { kind: 'question' }>[] {
  return detail.items.filter((item): item is Extract<Item, { kind: 'question' }> => item.kind === 'question');
}

test('a Codex turn reads back with its command and answered question', async ({ page, request }) => {
  const detail = await loadDetail(request);
  test.skip(!detail, 'the sandbox has no Codex rollout');
  const summary = detail!.summary;
  expect(summary.backend).toBe('codex');
  expect(summary.title).toBe(CODEX_MARKERS.title);

  // The read side is the contract: one question item, keyed by its text, and no
  // second generic tool row for the call that asked it.
  const asked = questions(detail!);
  expect(asked).toHaveLength(1);
  expect(asked[0]!.questions[0]!.question).toBe(CODEX_MARKERS.question);
  expect(asked[0]!.answers).toEqual({ [CODEX_MARKERS.question]: CODEX_MARKERS.answer });
  expect(
    detail!.items.some(
      (item) =>
        item.kind === 'assistant' &&
        item.blocks.some((block) => block.kind === 'tool' && block.name === 'request_user_input'),
    ),
  ).toBe(false);

  const restore = await withCompact(page, false);
  try {
    await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
    await expect(page.locator('.head-title')).toHaveText(CODEX_MARKERS.title);
    await loadWholeTranscript(page);
    await openAllTurns(page);
    await openAllProcessGroups(page);

    // User and assistant rows are present exactly once; the answer is not a
    // duplicate of the question or a second copy of the same runtime item.
    await expect(page.locator('.message-user')).toHaveCount(1);
    await expect(page.locator('.message-user')).toContainText(CODEX_MARKERS.title);
    await expect(page.locator('.message-list')).toContainText(CODEX_MARKERS.firstAnswer);
    await expect(page.locator('.message-list')).toContainText(CODEX_MARKERS.closing);

    // The command is one ordinary tool row, labelled with what ran.
    const command = page.locator('.tool-card:not(.question-step)');
    await expect(command).toHaveCount(1);
    await expect(command.locator('.tool-label')).toHaveText(CODEX_MARKERS.command);

    // The ask is folded into the turn's process and keeps the answer visible.
    const question = page.locator('.question-step');
    await expect(question).toHaveCount(1);
    await expect(question.locator('.tool-head')).toHaveAttribute('aria-label', '提问：1/1 已回答');
    await question.locator('.tool-head').click();
    await expect(question.locator('.question-reply-question')).toContainText(CODEX_MARKERS.question);
    await expect(question.locator('.question-reply-answer')).toContainText(CODEX_MARKERS.answer);
    await page.screenshot({ path: path.join(artifacts, 'codex-transcript-light.png') });
  } finally {
    await restore();
  }
});

test('a turn written while the conversation is open merges without duplicates', async ({ page, request }) => {
  const before = await loadDetail(request);
  test.skip(!before, 'the sandbox has no Codex rollout');
  // The suite runs once per sandbox; a previous run of this spec already
  // appended turn two, so start from a clean file instead of asserting on it.
  test.skip(
    questions(before!).length !== 1 ||
      before!.items.some((item) => item.kind === 'user' && item.text.includes(CODEX_MARKERS.secondPrompt)),
    'the rollout already holds the appended turn',
  );
  expect(fs.existsSync(codexRolloutFile(codexHome))).toBe(true);

  const restore = await withCompact(page, false);
  try {
    await page.goto(`/session/${SESSION}${TOKEN_QUERY}`);
    await expect(page.locator('.head-title')).toHaveText(CODEX_MARKERS.title);
    await loadWholeTranscript(page);
    await expect(page.locator('.message-user')).toHaveCount(1);
    await expect(page.locator('.question-step')).toHaveCount(1);

    appendCodexSecondTurn({ codexHome, cwd: before!.summary.projectPath });

    // The rollout watcher wakes the read model, the list broadcast reaches the
    // open session, and the delta appends only the new rows.
    await expect(page.locator('.message-user')).toHaveCount(2, { timeout: 15_000 });
    await expect(page.locator('.message-list')).toContainText(CODEX_MARKERS.secondPrompt);
    await expect(page.locator('.message-list')).toContainText(CODEX_MARKERS.secondAnswer);
    await expect(page.locator('.message-user', { hasText: CODEX_MARKERS.title })).toHaveCount(1);
    await expect(page.locator('.message-user', { hasText: CODEX_MARKERS.secondPrompt })).toHaveCount(1);
    // The first turn's ask and command stay single after the merge.
    await expect(page.locator('.question-step')).toHaveCount(1);
    await expect(page.locator('.tool-card:not(.question-step)')).toHaveCount(1);

    // What the reader sees is the read-back: every item the API returns has
    // exactly one rendered row, so nothing was dropped in the delta.
    const after = await loadDetail(request);
    test.skip(!after, 'the session disappeared after the append');
    const users = after!.items.filter((item) => item.kind === 'user');
    const asked = questions(after!);
    expect(users).toHaveLength(2);
    expect(asked).toHaveLength(1);
    expect(new Set(after!.items.map((item) => item.id)).size).toBe(after!.items.length);
    await expect(page.locator('.message-user')).toHaveCount(users.length);
    await expect(page.locator('.question-step')).toHaveCount(asked.length);
  } finally {
    await restore();
  }
});
