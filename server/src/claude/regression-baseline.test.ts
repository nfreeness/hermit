/**
 * Claude Code regression baseline: this branch against `main`.
 *
 * Each fixture under `tests/fixtures/claude-main/expected` was generated from
 * a `main` checkout (see that directory's README and `generate.ts`). The tests
 * below run this branch's production functions on the same inputs and require
 * the same observable result. A failure is either a regression or an intended
 * change that has to be listed as a positive improvement and given a new
 * baseline — not something to patch by editing the expected file in place.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  eventSnapshot,
  normalizeSnapshot,
  titleSnapshot,
  transcriptSnapshot,
  type TitleCase,
} from '../../../tests/fixtures/claude-main/collect.js';
import { MAIN_SERVER_MESSAGES } from '../../../tests/fixtures/claude-main/api/server-messages.js';
import { isSubagentFrame, parseActiveGoal, parseInformational, parseSessionInit } from '../agent/events.js';
import { costOf } from '../costs/pricing.js';
import { normalizePlanUsage } from '../usage/normalize.js';
import { parseForIndex, parseSessionFile } from './parser.js';
import { parseSkillInvocation, skillTitleSeed } from './title-seed.js';

const fixtureDir = fileURLToPath(new URL('../../../tests/fixtures/claude-main/', import.meta.url));
const readJson = (relative: string): unknown => JSON.parse(readFileSync(path.join(fixtureDir, relative), 'utf8'));

const parseApi = { parseSessionFile, parseForIndex };
const mapApi = { parseSessionInit, parseInformational, parseActiveGoal, isSubagentFrame };
const titleApi = { parseSkillInvocation, skillTitleSeed };

function transcriptCase(session: 'basic' | 'compact', id: string): void {
  const file = path.join(fixtureDir, 'input/transcript', `${session}.jsonl`);
  const actual = normalizeSnapshot(transcriptSnapshot(parseApi, file, id)) as {
    detail: { pulse?: { lastTurnEnd?: { turnId?: string } } };
    index: { pulse?: { lastTurnEnd?: { turnId?: string } } };
  };
  // Positive improvement: TurnEndPulse now carries the transcript turn id so
  // pending unread terminal targets use the active turn (not the marker row).
  // Check the new field explicitly, then compare every baseline-era field.
  assert.equal(typeof actual.index.pulse?.lastTurnEnd?.turnId, 'string');
  delete actual.detail.pulse?.lastTurnEnd?.turnId;
  delete actual.index.pulse?.lastTurnEnd?.turnId;
  assert.deepStrictEqual(actual, readJson(`expected/transcript/${session}.json`));
}

test('transcript: a plain session parses like main', () => {
  transcriptCase('basic', '11111111-2222-4333-8444-555555555555');
});

test('transcript: compaction, goal and interruption parse like main', () => {
  transcriptCase('compact', '66666666-7777-4888-8999-aaaaaaaaaaaa');
});

test('events: Claude events map to the same ServerMsg sequence as main', () => {
  const inputs = readJson('input/events.json') as Record<string, unknown>[];
  assert.deepStrictEqual(normalizeSnapshot(eventSnapshot(mapApi, inputs)), readJson('expected/events.json'));
});

test('titles: the skill title seed matches main', () => {
  const cases = readJson('input/titles.json') as TitleCase[];
  assert.deepStrictEqual(normalizeSnapshot(titleSnapshot(titleApi, cases)), readJson('expected/titles.json'));
});

test('usage: plan usage normalization matches main', () => {
  const cases = readJson('input/usage.json') as Array<{ account: unknown; usage: unknown; now: number }>;
  const actual = cases.map((testCase) =>
    normalizePlanUsage(
      testCase.account as Parameters<typeof normalizePlanUsage>[0],
      testCase.usage as Parameters<typeof normalizePlanUsage>[1],
      testCase.now,
    ),
  );
  assert.deepStrictEqual(normalizeSnapshot(actual), readJson('expected/usage.json'));
});

test('costs: per-call pricing matches main', () => {
  const cases = readJson('input/costs.json') as Array<{ resolved: unknown; usage: unknown }>;
  const actual = cases.map((testCase) =>
    costOf(testCase.resolved as Parameters<typeof costOf>[0], testCase.usage as Parameters<typeof costOf>[1]),
  );
  assert.deepStrictEqual(normalizeSnapshot(actual), readJson('expected/costs.json'));
});

test('api: main-era ServerMsg payloads survive the wire shape', () => {
  for (const message of MAIN_SERVER_MESSAGES) {
    assert.equal(typeof (message as { type?: unknown }).type, 'string');
    // A payload that gained a non-JSON value (function, Map, BigInt) would no
    // longer round-trip; the protocol is JSON over WebSocket.
    assert.deepStrictEqual(JSON.parse(JSON.stringify(message)), message);
  }
});
