/**
 * Frozen end-to-end corpus: the one test that pins "the numbers did not move"
 * across the Phase 2 refactor. Four transcripts in one project —
 *
 *   alpha   main session: user row, two priced rows, a dropped tool_result,
 *           a `<synthetic>` notice, a cost-state, and one in-flight row
 *   beta    a verbatim fork of alpha (same message ids, stale cost-state copy)
 *   alpha/subagents/agent-1.jsonl  a subagent row inside the covered range
 *   gamma   a cost-state bucket for a model with no transcript rows
 *
 * — discovered, parsed through the adapter, and aggregated. Every asserted
 * value below is a contract: changing it means the page's numbers changed.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = mkdtempSync(path.join(tmpdir(), 'hermit-cost-corpus-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(process.env.HERMIT_STATE_DIR, 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const { claudeCodeSource } = await import('./sources/claude-code/index.js');
const { buildCostSummary } = await import('./aggregate.js');
const { getCostSummary, shutdownCosts } = await import('./index.js');

test.after(async () => {
  await shutdownCosts();
  rmSync(root, { recursive: true, force: true });
});

const PROJECT_DIR = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-repo-corpus');
mkdirSync(path.join(PROJECT_DIR, 'alpha', 'subagents'), { recursive: true });

const CWD = '/repo/corpus';
const SONNET = 'claude-sonnet-4-5';
const HAIKU = 'claude-haiku-4-5';
const UNKNOWN = 'unknown-model-x';

function user(uuid: string, at: string, text: string) {
  return {
    type: 'user',
    uuid,
    timestamp: at,
    cwd: CWD,
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

function toolResult(uuid: string, at: string) {
  return {
    type: 'user',
    uuid,
    timestamp: at,
    cwd: CWD,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  };
}

function assistant(
  uuid: string,
  messageId: string | null,
  at: string,
  model: string,
  usage: Record<string, unknown>,
  tools: string[] = [],
) {
  return {
    type: 'assistant',
    uuid,
    timestamp: at,
    cwd: CWD,
    message: {
      ...(messageId ? { id: messageId } : {}),
      model,
      usage,
      content: tools.map((name) => ({ type: 'tool_use', id: `tool-${name}`, name, input: {} })),
    },
  };
}

const ALPHA_ROWS = [
  user('u1', '2026-02-10T10:00:00.000Z', '跑一下语料'),
  assistant(
    'a1',
    'msg_a1',
    '2026-02-10T10:00:00.000Z',
    SONNET,
    {
      input_tokens: 1_000_000,
      output_tokens: 0,
      cache_read_input_tokens: 50_000,
    },
    ['Bash'],
  ),
  toolResult('u2', '2026-02-10T10:01:00.000Z'),
  assistant(
    'a2',
    'msg_a2',
    '2026-02-10T10:02:00.000Z',
    SONNET,
    {
      input_tokens: 0,
      output_tokens: 200_000,
    },
    ['Read'],
  ),
  { type: 'ai-title', aiTitle: '语料会话' },
  assistant('a3', 'msg_syn', '2026-02-10T10:03:00.000Z', '<synthetic>', {}, []),
  {
    type: 'cost-state',
    startTime: 1_770_000_000_000,
    totalCostUSD: 0.5,
    modelUsage: {
      [SONNET]: {
        inputTokens: 1_200_000,
        outputTokens: 250_000,
        cacheReadInputTokens: 60_000,
        cacheCreationInputTokens: 0,
        cacheCreationEphemeral1hInputTokens: 0,
        costUSD: 0.5,
      },
    },
  },
  // Written after the last cost-state: in flight, and the table has no price
  // for this id, so it must contribute tokens but no dollars.
  assistant('a4', 'msg_inflight', '2026-02-10T10:04:00.000Z', UNKNOWN, {
    input_tokens: 1_000,
    output_tokens: 0,
  }),
];

const SUBAGENT_ROWS = [
  assistant('s1', 'msg_sub', '2026-02-10T10:00:30.000Z', SONNET, {
    input_tokens: 10_000,
    output_tokens: 0,
  }),
];

const GAMMA_ROWS = [
  user('g1', '2026-02-10T10:05:00.000Z', '标题调用的会话'),
  {
    type: 'cost-state',
    startTime: 1_770_000_100_000,
    totalCostUSD: 0.25,
    modelUsage: {
      [HAIKU]: {
        inputTokens: 500_000,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheCreationEphemeral1hInputTokens: 0,
        costUSD: 0.25,
      },
    },
  },
];

function write(file: string, rows: unknown[], seconds: number): void {
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  // Discovery order is mtime ascending and decides which copy owns a shared id.
  const at = new Date(Date.UTC(2026, 1, 10, 10, 6, seconds));
  utimesSync(file, at, at);
}

write(path.join(PROJECT_DIR, 'alpha.jsonl'), ALPHA_ROWS, 0);
write(path.join(PROJECT_DIR, 'beta.jsonl'), ALPHA_ROWS, 1);
write(path.join(PROJECT_DIR, 'alpha', 'subagents', 'agent-1.jsonl'), SUBAGENT_ROWS, 2);
write(path.join(PROJECT_DIR, 'gamma.jsonl'), GAMMA_ROWS, 3);

const PERIOD = {
  kind: 'custom' as const,
  customStart: '2026-02-10',
  customEnd: '2026-02-10',
  timeZone: 'UTC',
};

async function scanCorpus() {
  const files = claudeCodeSource.discover().files;
  const batches = [];
  for (const file of files) {
    const batch = await claudeCodeSource.parseFile(file);
    assert.ok(batch, `parses ${path.basename(file.path)}`);
    batches.push(batch);
  }
  return { files, summary: buildCostSummary(batches, PERIOD) };
}

test('the frozen corpus totals, days and models stay put', async () => {
  const { files, summary } = await scanCorpus();

  assert.equal(files.length, 4);
  assert.deepEqual(
    files.map((file) => path.basename(file.path)),
    ['alpha.jsonl', 'beta.jsonl', 'agent-1.jsonl', 'gamma.jsonl'],
  );

  // alpha 0.5 (authoritative) + gamma 0.25 (bucket); the in-flight unknown
  // model adds tokens but no dollars.
  assert.ok(Math.abs(summary.totalCostUsd - 0.75) < 1e-9, `total ${summary.totalCostUsd}`);
  assert.equal(summary.totalSessions, 2);
  assert.equal(summary.totalMessages, 4);
  assert.equal(summary.userMessages, 2);
  assert.equal(summary.assistantMessages, 4);
  assert.equal(summary.toolCalls, 2);
  assert.equal(summary.inputTokens, 1_511_000);
  assert.equal(summary.outputTokens, 200_000);
  assert.equal(summary.cacheReadTokens, 50_000);
  assert.equal(summary.unpricedModels.length, 1);
  assert.equal(summary.unpricedModels[0], UNKNOWN);
  assert.equal(summary.hasUnknownCost, true);
  // One conversation fact per file, including the fork and the subagent.
  assert.equal(summary.indexedFiles, 4);

  assert.equal(summary.days.length, 1);
  const day = summary.days[0];
  assert.equal(day.day, '2026-02-10');
  assert.ok(Math.abs(day.costUsd - 0.75) < 1e-9, `day ${day.costUsd}`);
  // user row, two priced rows, the synthetic notice, the in-flight row and the
  // subagent row — the dropped tool_result is not one.
  assert.equal(day.messageCount, 5);
  assert.equal(day.sessionCount, 2);
  // Token counters do not include a bucket's aggregated tokens (the bucket
  // loop only contributes cost); the session and summary totals do.
  assert.equal(day.inputTokens, 1_011_000);
  assert.equal(day.outputTokens, 200_000);
  assert.equal(day.cacheReadTokens, 50_000);

  assert.equal(summary.models.length, 3);
  const sonnet = summary.models.find((model) => model.model === SONNET);
  assert.ok(sonnet);
  assert.ok(Math.abs(sonnet.costUsd - 0.5) < 1e-9, `sonnet ${sonnet.costUsd}`);
  assert.equal(sonnet.messageCount, 3);
  assert.equal(sonnet.source, 'cost-state');
  assert.equal(sonnet.inputTokens, 1_010_000);
  assert.equal(sonnet.outputTokens, 200_000);

  const haiku = summary.models.find((model) => model.model === HAIKU);
  assert.ok(haiku);
  // A model named only by cost-state is still billed, with no message of its own.
  assert.ok(Math.abs(haiku.costUsd - 0.25) < 1e-9, `haiku ${haiku.costUsd}`);
  assert.equal(haiku.messageCount, 0);
  assert.equal(haiku.source, 'cost-state');

  const unknown = summary.models.find((model) => model.model === UNKNOWN);
  assert.ok(unknown);
  assert.equal(unknown.costUsd, 0);
  assert.equal(unknown.priced, false);
  assert.equal(unknown.source, 'unknown');
});

test('the fork is billed once and does not become its own session', async () => {
  const { summary } = await scanCorpus();

  // beta copies alpha's rows and its cost-state verbatim: the first file wins
  // the shared ids, and equal buckets keep the first owner.
  assert.deepEqual(summary.sessions.map((session) => session.sessionId).sort(), ['alpha', 'gamma']);
  const alpha = summary.sessions.find((session) => session.sessionId === 'alpha');
  assert.ok(alpha);
  assert.equal(alpha.title, '语料会话');
  assert.equal(alpha.projectPath, CWD);
  assert.ok(Math.abs(alpha.costUsd - 0.5) < 1e-9, `alpha ${alpha.costUsd}`);
  assert.equal(alpha.messageCount, 4);
  assert.equal(alpha.userMessages, 1);
  assert.equal(alpha.toolCalls, 2);
  assert.equal(alpha.hasUnknownCost, true);
  assert.deepEqual(alpha.unpricedModels, [UNKNOWN]);

  const gamma = summary.sessions.find((session) => session.sessionId === 'gamma');
  assert.ok(gamma);
  // No title row: the first user message is the fallback.
  assert.equal(gamma.title, '标题调用的会话');
  assert.ok(Math.abs(gamma.costUsd - 0.25) < 1e-9, `gamma ${gamma.costUsd}`);
  assert.equal(gamma.messageCount, 0);
  assert.equal(gamma.firstAt, '2026-02-10T10:05:00.000Z');

  assert.equal(summary.projects.length, 1);
  assert.equal(summary.projects[0].projectPath, CWD);
  assert.equal(summary.projects[0].sessionCount, 2);
  assert.ok(Math.abs(summary.projects[0].costUsd - 0.75) < 1e-9);

  assert.deepEqual(
    summary.tools.map((tool) => [tool.name, tool.calls]),
    [
      ['Bash', 1],
      ['Read', 1],
    ],
  );
});

test('the persistent store reproduces the in-memory reference summary', async () => {
  const reference = (await scanCorpus()).summary;
  const stored = await getCostSummary({ ...PERIOD, force: true });

  for (const key of [
    'totalCostUsd',
    'totalSessions',
    'totalMessages',
    'userMessages',
    'assistantMessages',
    'toolCalls',
    'inputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'averageCostPerSession',
    'unpricedModels',
    'hasUnknownCost',
    'indexedFiles',
  ] as const) {
    assert.deepEqual(stored[key], reference[key], key);
  }
  assert.deepEqual(stored.period, reference.period);
  assert.deepEqual(stored.days, reference.days);
  assert.deepEqual(stored.projects, reference.projects);
  assert.deepEqual(stored.models, reference.models);
  assert.deepEqual(stored.sessions, reference.sessions);
  assert.deepEqual(stored.tools, reference.tools);
  assert.deepEqual(stored.windows, reference.windows);
  assert.equal(stored.coverage.filesComplete, true);
  assert.equal(stored.coverage.indexing, false);
});

test('the 5-hour window starts at the first row and excludes bucket-only cost', async () => {
  const { summary } = await scanCorpus();

  // gamma's bucket has no event time, so it is not a window anchor. The window
  // is filled to the period end, not to the wall clock.
  assert.equal(summary.windows.length, 3);
  assert.equal(summary.windows[0].start, '2026-02-10T10:00:00.000Z');
  assert.equal(summary.windows[0].end, '2026-02-10T15:00:00.000Z');
  assert.ok(Math.abs(summary.windows[0].costUsd - 0.5) < 1e-9, `window ${summary.windows[0].costUsd}`);
  assert.equal(summary.windows[0].isActive, false);
  assert.equal(summary.windows[1].costUsd, 0);
  assert.equal(summary.windows[2].costUsd, 0);
});
