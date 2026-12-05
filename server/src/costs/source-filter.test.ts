import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

/**
 * The source filter is a read-side concern: one ledger, two runtimes, and a
 * query that narrows the totals without splitting them into two ledgers.
 *
 * The sandbox is installed before the module graph loads; the indexer worker
 * inherits these variables. `fetch` is stubbed so the price refresh cannot
 * reach the network and the bundled table stays the only price source.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-source-'));
const claudeHome = path.join(root, 'home', '.claude');
const codexHome = path.join(root, 'codex');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = claudeHome;
process.env.CODEX_HOME = codexHome;

const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  // The page's own requests go to the local test server; the price refresh is
  // the only thing that would reach the internet, and it must not.
  if (url.startsWith('https://')) return Promise.reject(new Error('offline test'));
  return realFetch(input, init);
}) as typeof fetch;

const { getCostSummary, shutdownCosts } = await import('./index.js');
const { costsRouter } = await import('./router.js');

const CLAUDE_DIR = path.join(claudeHome, 'projects', '-tmp-cost-source');
const CODEX_DIR = path.join(codexHome, 'sessions', '2026', '01', '05');
const AT = '2026-01-05T10:00:00.000Z';
const CODEX_MODEL = 'gpt-5-codex';
const CODEX_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf201';

function writeClaudeTranscript(): string {
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
  const rows = [
    { type: 'user', uuid: 'claude-u', timestamp: AT, cwd: '/repo/cost-source', message: { content: 'hi' } },
    {
      type: 'assistant',
      uuid: 'claude-a',
      timestamp: AT,
      cwd: '/repo/cost-source',
      message: {
        id: 'msg_claude',
        model: 'claude-haiku-4-5',
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  const file = path.join(CLAUDE_DIR, 'claude.jsonl');
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function writeCodexRollout(): string {
  fs.mkdirSync(CODEX_DIR, { recursive: true });
  const rows = [
    { timestamp: AT, type: 'session_meta', payload: { id: CODEX_ID, cwd: '/repo/cost-source' } },
    {
      timestamp: AT,
      type: 'turn_context',
      payload: { turn_id: 't1', model: CODEX_MODEL, cwd: '/repo/cost-source' },
    },
    {
      timestamp: AT,
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'msg-codex',
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
      },
    },
    {
      timestamp: AT,
      type: 'token_usage_record',
      payload: { turn_id: 't1', response_id: 'resp-codex', usage: { input_tokens: 5_000, output_tokens: 100 } },
    },
  ];
  const file = path.join(CODEX_DIR, `rollout-2026-01-05T10-00-00-${CODEX_ID}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

writeClaudeTranscript();
writeCodexRollout();

const app = express();
app.use('/api', costsRouter());
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(async () => {
  await shutdownCosts();
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the source filter narrows totals while the source list stays whole', async () => {
  const all = await getCostSummary({ kind: 'all', force: true });
  assert.equal(all.totalSessions, 2);
  assert.deepEqual(all.availableSources, ['claude-code', 'codex']);
  assert.deepEqual(all.sources.map((row) => row.source).sort(), ['claude-code', 'codex']);
  // Claude Code's 1M haiku input tokens are $1; the unpriced Codex model adds
  // tokens but no dollars.
  assert.ok(Math.abs(all.totalCostUsd - 1) < 1e-9, `total ${all.totalCostUsd}`);
  assert.equal(all.hasUnknownCost, true);
  assert.deepEqual(all.unpricedModels, [CODEX_MODEL]);

  const codex = await getCostSummary({ kind: 'all', source: 'codex', force: true });
  assert.equal(codex.totalSessions, 1);
  assert.equal(codex.totalCostUsd, 0);
  assert.equal(codex.sessions.length, 1);
  assert.equal(codex.sessions[0].source, 'codex');
  assert.equal(codex.sessions[0].sessionId, CODEX_ID);
  assert.deepEqual(
    codex.sources.map((row) => row.source),
    ['codex'],
  );
  assert.equal(codex.sources[0].sessionCount, 1);
  assert.equal(codex.sources[0].costUsd, 0);
  // The unknown price is not turned into a priced zero by the filter.
  assert.equal(codex.sessions[0].hasUnknownCost, true);
  assert.deepEqual(codex.sessions[0].unpricedModels, [CODEX_MODEL]);
  assert.equal(codex.hasUnknownCost, true);
  assert.deepEqual(codex.unpricedModels, [CODEX_MODEL]);
  // The filter's options still name every runtime the ledger holds.
  assert.deepEqual(codex.availableSources, ['claude-code', 'codex']);
  // Aggregates fold to the filtered totals.
  const sum = (rows: { costUsd: number }[]) => rows.reduce((total, row) => total + row.costUsd, 0);
  assert.ok(Math.abs(sum(codex.projects) - codex.totalCostUsd) < 1e-9);
  assert.ok(Math.abs(sum(codex.models) - codex.totalCostUsd) < 1e-9);
  assert.ok(Math.abs(sum(codex.sessions) - codex.totalCostUsd) < 1e-9);

  const claude = await getCostSummary({ kind: 'all', source: 'claude-code', force: true });
  assert.equal(claude.totalSessions, 1);
  assert.ok(Math.abs(claude.totalCostUsd - 1) < 1e-9);
  assert.equal(claude.sessions[0].source, 'claude-code');
  assert.equal(claude.hasUnknownCost, false);
  assert.deepEqual(claude.unpricedModels, []);
});

test('an unknown or repeated source is a bad request, not an empty answer', async () => {
  const unknown = await fetch(`${base}/costs/summary?period=all&source=nope`);
  assert.equal(unknown.status, 400);
  assert.equal(((await unknown.json()) as { code?: string }).code, 'costs_source_invalid');

  const repeated = await fetch(`${base}/costs/summary?period=all&source=codex&source=claude-code`);
  assert.equal(repeated.status, 400);
  assert.equal(((await repeated.json()) as { code?: string }).code, 'costs_source_invalid');

  // An empty value means "every source", matching an omitted parameter.
  const empty = await fetch(`${base}/costs/summary?period=all&source=`);
  assert.equal(empty.status, 200);
  const body = (await empty.json()) as { totalSessions: number };
  assert.equal(body.totalSessions, 2);

  const codex = await fetch(`${base}/costs/summary?period=all&source=codex`);
  assert.equal(codex.status, 200);
  const filtered = (await codex.json()) as {
    totalSessions: number;
    sessions: { source: string }[];
    availableSources: string[];
  };
  assert.equal(filtered.totalSessions, 1);
  assert.equal(filtered.sessions[0]?.source, 'codex');
  assert.deepEqual(filtered.availableSources, ['claude-code', 'codex']);
});
