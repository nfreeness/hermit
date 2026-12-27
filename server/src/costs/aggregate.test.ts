import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';

// Keep the module under test away from the developer's real state and config:
// `loadConfig` and the pricing cache both read from STATE_DIR.
process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-costs-state-'));
// A dev shell exports HERMIT_CONFIG_FILE; keep the project list sandboxed too.
process.env.HERMIT_CONFIG_FILE = path.join(process.env.HERMIT_STATE_DIR, 'config.json');
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-costs-claude-'));

import type { SessionCostFact, SourceBatch, UsageEvent, UsageTokens } from './types.js';
import { dayKey, SERVER_TIME_ZONE } from '../time.js';

const { reloadConfigFromDisk } = await import('../config.js');
const { buildCostSummary } = await import('./aggregate.js');
const { __resetPricingForTests, __setRemotePricesForTests } = await import('./pricing.js');
const { __setPricingSnapshotForTests } = await import('./tariffs/index.js');
const { foldCostStatesForTests } = await import('./sources/claude-code/scan.js');
const { ensureLayoutReady } = await import('../read-model/model.js');

const MODEL = 'claude-sonnet-4-5';
const AT_10 = '2026-01-01T10:00:00.000Z';
const AT_11 = '2026-01-01T11:00:00.000Z';
const AT_12 = '2026-01-01T12:00:00.000Z';

const PERIOD = {
  kind: 'custom' as const,
  customStart: '2026-01-01',
  customEnd: '2026-01-02',
  timeZone: 'UTC',
};

let seq = 0;

function usage(over: Partial<UsageTokens> = {}): UsageTokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, ...over };
}

/** One transcript row, before `file()` assigns it to a conversation. */
function message(
  id: string,
  timestamp: string,
  model: string | null,
  tokens: UsageTokens,
  options: {
    assistant?: boolean;
    user?: boolean;
    covered?: boolean;
    tools?: string[];
  } = {},
): UsageEvent {
  const assistant = options.assistant ?? Boolean(model);
  const tools = options.tools ?? [];
  return {
    id: `id:${id}`,
    source: 'claude-code',
    conversationId: '',
    occurredAt: timestamp,
    user: options.user ?? false,
    assistant,
    model,
    tokens,
    tools,
    covered: options.covered ?? false,
    subagent: false,
  };
}

/** One authoritative cost bucket, before `file()` names its conversation. */
function state(startTime: number, totalCostUsd: number, model: string, tokens: UsageTokens): SessionCostFact {
  return {
    source: 'claude-code',
    conversationId: '',
    startTime,
    totalUsd: totalCostUsd,
    models: { [model]: { model, tokens: { ...tokens }, reportedUsd: totalCostUsd } },
  };
}

/**
 * One transcript file's batch. `messages` and `costStates` may carry an empty
 * conversation id; this assigns the conversation, and a `parentSessionId` makes
 * the file a subagent transcript of that conversation.
 */
function file(
  over: {
    sessionId?: string;
    /** Runtime id; defaults to Claude Code. */
    source?: string;
    parentSessionId?: string | null;
    cwd?: string;
    projectDir?: string;
    file?: string;
    title?: string;
    firstAt?: string | null;
    lastAt?: string | null;
    messages?: UsageEvent[];
    costStates?: Omit<SessionCostFact, 'source' | 'conversationId'>[];
    hasCostState?: boolean;
    coveredUntil?: string | null;
  } = {},
): SourceBatch {
  const sessionId = over.sessionId ?? `session-${++seq}`;
  const source = over.source ?? 'claude-code';
  const conversationId = over.parentSessionId ?? sessionId;
  const subagent = Boolean(over.parentSessionId);
  const coveredUntil = over.coveredUntil ?? null;
  const lastAt = over.lastAt ?? null;
  const firstAt = over.firstAt ?? null;
  return {
    events: (over.messages ?? []).map((event) => ({
      ...event,
      source,
      conversationId,
      subagent: subagent || event.subagent,
    })),
    sessionCosts: (over.costStates ?? []).map((fact) => ({
      ...fact,
      source,
      conversationId,
    })),
    conversations: [
      {
        source,
        id: conversationId,
        title: over.title ?? '',
        projectPath: over.cwd ?? '/repo/alpha',
        projectDir: over.projectDir ?? '-repo-alpha',
        firstAt,
        lastAt,
        subagent,
        coveredUntil,
        hasCostState: over.hasCostState ?? false,
      },
    ],
  };
}

function summary(files: SourceBatch[]) {
  return buildCostSummary(files, PERIOD);
}

beforeEach(() => {
  __resetPricingForTests();
  // Keep project claims/merges from leaking between tests; the merge test
  // writes its own config after this reset.
  writeFileSync(process.env.HERMIT_CONFIG_FILE!, JSON.stringify({ projects: [] }));
  reloadConfigFromDisk();
});

test('cost-state buckets are summed per process start, not taken from the last record', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [
        message('m1', AT_10, MODEL, tokens, { covered: true }),
        message('m2', AT_11, MODEL, tokens, { covered: true }),
      ],
      costStates: [state(1000, 2, MODEL, tokens), state(2000, 3, MODEL, tokens)],
      hasCostState: true,
      coveredUntil: AT_11,
    }),
  ]);

  assert.ok(Math.abs(result.totalCostUsd - 5) < 1e-9, `total ${result.totalCostUsd}`);
  assert.equal(result.totalSessions, 1);
  assert.equal(result.totalMessages, 2);
  assert.equal(result.models.length, 1);
  assert.ok(Math.abs(result.models[0].costUsd - 5) < 1e-9);
  assert.equal(result.days[0].costUsd, 5);
});

test('tool calls are grouped by name and share the tool total', () => {
  const tokens = usage({ input: 1000 });
  const result = summary([
    file({
      messages: [
        message('m1', AT_10, MODEL, tokens, { tools: ['Bash', 'Read'] }),
        message('m2', AT_11, MODEL, tokens, { tools: ['Bash'] }),
      ],
      costStates: [state(1000, 1, MODEL, tokens)],
      hasCostState: true,
      coveredUntil: AT_11,
    }),
  ]);

  assert.deepEqual(result.tools, [
    { name: 'Bash', calls: 2, percentage: (2 / 3) * 100 },
    { name: 'Read', calls: 1, percentage: (1 / 3) * 100 },
  ]);
});

test('rows after the last cost-state are priced from the table, not a blended rate', () => {
  __setRemotePricesForTests({
    'deepseek-v4-flash': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
  });
  const coveredTokens = usage({ input: 1_000_000 });
  const inFlight = usage({ input: 1_000_000, cacheRead: 10_000_000 });
  const result = summary([
    file({
      messages: [
        message('m1', AT_10, 'deepseek-v4-flash', coveredTokens, { covered: true }),
        message('m2', AT_11, 'deepseek-v4-flash', inFlight, { covered: false }),
      ],
      costStates: [
        {
          startTime: 1000,
          totalUsd: 35,
          models: { 'deepseek-v4-flash': { model: 'deepseek-v4-flash', tokens: coveredTokens, reportedUsd: 35 } },
        },
      ],
      hasCostState: true,
      coveredUntil: AT_10,
    }),
  ]);

  // Covered row repriced from its own tokens ($0.30); the in-flight row priced
  // by token kind: 1M input at $0.30 + 10M cache reads at $0.006 = $0.36.
  // A blended $35/M rate taken from the covered row would have charged $385.
  assert.ok(Math.abs(result.totalCostUsd - 0.66) < 1e-9, `total ${result.totalCostUsd}`);
  assert.equal(result.hasUnknownCost, false);
});

test('an in-flight row of a model the table cannot price uses the session rate', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [
        message('m1', AT_10, 'claude-opus-9-9', tokens, { covered: true }),
        message('m2', AT_11, 'claude-opus-9-9', tokens),
      ],
      costStates: [
        {
          startTime: 1000,
          totalUsd: 8,
          models: { 'claude-opus-9-9': { model: 'claude-opus-9-9', tokens: tokens, reportedUsd: 8 } },
        },
      ],
      hasCostState: true,
      coveredUntil: AT_10,
    }),
  ]);

  // Claude Code priced this id itself ($8 for 1M tokens); the in-flight row of
  // the same model borrows that $/token.
  assert.ok(Math.abs(result.totalCostUsd - 16) < 1e-9, `total ${result.totalCostUsd}`);
});

test('an in-flight row of an unpriced model stays unpriced', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [
        message('m1', AT_10, 'acme-unknown-9', tokens, { covered: true }),
        message('m2', AT_11, 'acme-unknown-9', tokens),
      ],
      costStates: [
        {
          startTime: 1000,
          totalUsd: 15,
          models: { 'acme-unknown-9': { model: 'acme-unknown-9', tokens: tokens, reportedUsd: 15 } },
        },
      ],
      hasCostState: true,
      coveredUntil: AT_10,
    }),
  ]);

  assert.equal(result.totalCostUsd, 0);
  assert.deepEqual(result.unpricedModels, ['acme-unknown-9']);
  assert.equal(result.hasUnknownCost, true);
});

test('cost-state of zero means free, not unknown', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [message('m1', AT_10, 'some-free-model', tokens, { covered: true })],
      costStates: [state(1000, 0, 'some-free-model', tokens)],
      hasCostState: true,
    }),
  ]);

  assert.equal(result.totalCostUsd, 0);
  assert.equal(result.hasUnknownCost, false);
  assert.equal(result.unpricedModels.length, 0);
});

test('a non-Anthropic cost-state is repriced from tokens, not the fallback rate', () => {
  __setRemotePricesForTests({
    'deepseek-v4-flash': { input: 0.112, output: 0.224, cacheRead: 0.022, cacheWrite: 0.112 },
  });
  const tokens = usage({ input: 1_000_000, output: 1_000_000, cacheRead: 10_000_000 });
  const result = summary([
    file({
      messages: [message('m1', AT_10, 'deepseek-v4-flash', tokens, { covered: true })],
      costStates: [
        {
          startTime: 1000,
          // Claude Code priced this model with its own fallback rate.
          totalUsd: 35,
          models: { 'deepseek-v4-flash': { model: 'deepseek-v4-flash', tokens: tokens, reportedUsd: 35 } },
        },
      ],
      hasCostState: true,
      coveredUntil: AT_10,
    }),
  ]);

  // 1M in + 1M out + 10M cache reads at the real DeepSeek price.
  assert.ok(Math.abs(result.totalCostUsd - 0.556) < 1e-9, `total ${result.totalCostUsd}`);
});

test('an unpriced non-Anthropic cost-state does not keep the fallback dollars', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [message('m1', AT_10, 'acme-unknown-9', tokens, { covered: true })],
      costStates: [
        {
          startTime: 1000,
          totalUsd: 15,
          models: { 'acme-unknown-9': { model: 'acme-unknown-9', tokens: tokens, reportedUsd: 15 } },
        },
      ],
      hasCostState: true,
      coveredUntil: AT_10,
    }),
  ]);

  assert.equal(result.totalCostUsd, 0);
  assert.deepEqual(result.unpricedModels, ['acme-unknown-9']);
  assert.equal(result.hasUnknownCost, true);
});

test('the same message id in a fork is billed once, globally', () => {
  __setRemotePricesForTests({ [MODEL]: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({ sessionId: 'fork-a', messages: [message('shared-id', AT_10, MODEL, tokens)] }),
    file({ sessionId: 'fork-b', messages: [message('shared-id', AT_11, MODEL, tokens)] }),
  ]);

  assert.equal(result.totalMessages, 1);
  assert.equal(result.totalSessions, 1);
  assert.ok(Math.abs(result.totalCostUsd - 3) < 1e-9, `total ${result.totalCostUsd}`);
});

test('duplicate ids keep the row with the most tokens', () => {
  __setRemotePricesForTests({ [MODEL]: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
  const result = summary([
    file({
      messages: [
        message('dup', AT_10, MODEL, usage({ input: 1_000_000 })),
        message('dup', AT_11, MODEL, usage({ input: 2_000_000 })),
      ],
    }),
  ]);

  assert.equal(result.totalMessages, 1);
  assert.equal(result.inputTokens, 2_000_000);
  assert.ok(Math.abs(result.totalCostUsd - 6) < 1e-9, `total ${result.totalCostUsd}`);
});

test('provider prefixes and [1m] collapse into one model row', () => {
  __setRemotePricesForTests({
    'deepseek-v4.1-flash': { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
  });
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [
        message('m1', AT_10, 'workbuddy-ai/deepseek-v4.1-flash[1m]', tokens),
        message('m2', AT_11, 'deepseek-v4.1-flash', tokens),
      ],
    }),
  ]);

  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].model, 'deepseek-v4.1-flash');
  assert.equal(result.models[0].messageCount, 2);
  assert.ok(Math.abs(result.totalCostUsd - 2) < 1e-9);
});

test('an unknown model is unpriced, never billed at Sonnet rates', () => {
  const tokens = usage({ input: 1_000_000, output: 1_000_000 });
  const result = summary([file({ messages: [message('m1', AT_10, 'acme-unknown-9', tokens)] })]);

  assert.equal(result.totalCostUsd, 0);
  assert.deepEqual(result.unpricedModels, ['acme-unknown-9']);
  assert.equal(result.hasUnknownCost, true);
  assert.equal(result.models[0].priced, false);
});

test('a cost-state-only bucket keeps its provider and spreads peak over the span', () => {
  __setPricingSnapshotForTests({
    providers: {
      'opencode-go': {
        models: {
          'deepseek-v4-pro': {
            input: 0.1,
            output: 0.2,
            cacheRead: 0.01,
            cacheWrite: 0.1,
            peakBasis: 'off-peak',
            source: 'models.dev',
          },
        },
      },
    },
    meta: { 'opencode-go': { id: 'opencode-go', name: 'OpenCode Go', kind: 'plan', membership: false } },
  });
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [message('u1', '2026-01-01T00:00:00.000Z', null, usage(), { user: true })],
      costStates: [state(Date.UTC(2026, 0, 1, 0, 0), 99, 'opencode-go/deepseek-v4-pro', tokens)],
      hasCostState: true,
      lastAt: '2026-01-01T04:00:00.000Z',
      coveredUntil: null,
    }),
  ]);

  // The bucket has no transcript row to reprice, so the id must keep its
  // provider (0.1, not the maker's 0.66) and the tokens accumulated over
  // 00:00–04:00 Thursday, three of which are peak: 0.1 × 1.75.
  assert.ok(Math.abs(result.totalCostUsd - 0.175) < 1e-9, `total ${result.totalCostUsd}`);
});

test('a covered row without tokens does not replace the cost-state budget', () => {
  __setPricingSnapshotForTests({
    providers: {
      'opencode-go': {
        models: {
          'deepseek-v4-pro': {
            input: 0.1,
            output: 0.2,
            cacheRead: 0.01,
            cacheWrite: 0.1,
            peakBasis: 'off-peak',
            source: 'models.dev',
          },
        },
      },
    },
    meta: { 'opencode-go': { id: 'opencode-go', name: 'OpenCode Go', kind: 'plan', membership: false } },
  });
  const result = summary([
    file({
      messages: [
        // An aborted call: covered, but with no tokens of its own. The provider
        // still billed the tokens cost-state recorded, so this row cannot
        // speak for the model's budget — repricing it would drop the budget to
        // zero and the hour's cost with it.
        message('m0', '2026-01-01T00:00:00.000Z', 'opencode-go/deepseek-v4-pro', usage(), {
          covered: true,
        }),
      ],
      costStates: [state(Date.UTC(2026, 0, 1, 0, 0), 99, 'opencode-go/deepseek-v4-pro', usage({ input: 1_000_000 }))],
      hasCostState: true,
      lastAt: '2026-01-01T04:00:00.000Z',
      coveredUntil: null,
    }),
  ]);

  // The span 00:00–04:00 Thursday is three quarters peak: 0.1 × 1.75.
  assert.ok(Math.abs(result.totalCostUsd - 0.175) < 1e-9, `total ${result.totalCostUsd}`);
});

test('a zero-token row does not hand its model budget to another model', () => {
  __setPricingSnapshotForTests({
    providers: {
      'opencode-go': {
        models: {
          'deepseek-v4-pro': {
            input: 1,
            output: 2,
            cacheRead: 1,
            cacheWrite: 1,
            peakBasis: 'flat',
            source: 'models.dev',
          },
          'kimi-k3': {
            input: 2,
            output: 4,
            cacheRead: 2,
            cacheWrite: 2,
            peakBasis: 'flat',
            source: 'models.dev',
          },
        },
      },
    },
    meta: { 'opencode-go': { id: 'opencode-go', name: 'OpenCode Go', kind: 'plan', membership: false } },
  });
  const result = summary([
    file({
      messages: [
        // deepseek's only row is an aborted call: no weight to split $1 over.
        message('m0', '2026-01-01T00:00:00.000Z', 'opencode-go/deepseek-v4-pro', usage(), {
          covered: true,
        }),
        message('m1', AT_10, 'opencode-go/kimi-k3', usage({ input: 1_000_000 }), { covered: true }),
      ],
      // Two process starts, so both buckets survive the fork-dedup.
      costStates: [
        state(Date.UTC(2026, 0, 1, 0, 0), 99, 'opencode-go/deepseek-v4-pro', usage({ input: 1_000_000 })),
        state(Date.UTC(2026, 0, 1, 0, 1), 99, 'opencode-go/kimi-k3', usage({ input: 1_000_000 })),
      ],
      hasCostState: true,
      lastAt: '2026-01-01T04:00:00.000Z',
      coveredUntil: '2026-01-01T04:00:00.000Z',
    }),
  ]);

  const byModel = new Map(result.models.map((model) => [model.model, model.costUsd]));
  assert.ok(Math.abs(result.totalCostUsd - 3) < 1e-9, `total ${result.totalCostUsd}`);
  // deepseek keeps its own $1 as a bucket. The old remainder path saw no
  // weight for it and gave the dollar to kimi, whose rate is twice as high.
  assert.ok(Math.abs((byModel.get('deepseek-v4-pro') ?? -1) - 1) < 1e-9, `go ${byModel.get('deepseek-v4-pro')}`);
  assert.ok(Math.abs((byModel.get('kimi-k3') ?? -1) - 2) < 1e-9, `kimi ${byModel.get('kimi-k3')}`);
});

test('a preset period names its days in the requested zone', () => {
  // A plain flat id, so the bundled Anthropic catalog cannot price the row:
  // the assertion is about the period, not about which tariff wins.
  const model = 'zone-test-model';
  __setRemotePricesForTests({ [model]: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });
  const at = new Date();
  const todayIn = (timeZone: string) =>
    buildCostSummary([file({ messages: [message('m1', at.toISOString(), model, usage({ input: 1_000_000 }))] })], {
      kind: 'today',
      timeZone,
    });

  // UTC-11 and UTC+14 are 25 hours apart, so these two zones never share a
  // date. A period that took its day from the server zone would name the same
  // start day for both — and that difference is what `today` got wrong between
  // Shanghai's 08:00 and 24:00.
  const west = todayIn('Pacific/Pago_Pago');
  const east = todayIn('Pacific/Kiritimati');
  const westDay = dayKey(at, 'Pacific/Pago_Pago');
  const eastDay = dayKey(at, 'Pacific/Kiritimati');
  assert.notEqual(westDay, eastDay);
  assert.equal(west.period.startDay, westDay);
  assert.equal(west.period.endDay, westDay);
  assert.equal(east.period.startDay, eastDay);
  assert.equal(west.timeZone, 'Pacific/Pago_Pago');
  assert.equal(east.timeZone, 'Pacific/Kiritimati');
  assert.equal(west.totalCostUsd, 1);
  assert.equal(east.totalCostUsd, 1);

  // An unusable zone falls back to the server's instead of throwing in Intl.
  const fallback = buildCostSummary([], { kind: 'today', timeZone: 'Not/AZone' });
  assert.equal(fallback.timeZone, SERVER_TIME_ZONE);
});

test('an empty covered row takes no share of the session cost', () => {
  __setRemotePricesForTests({ 'flat-model': { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });
  const result = summary([
    file({
      messages: [
        message('m0', '2026-01-01T09:00:00.000Z', 'flat-model', usage(), { covered: true }),
        message('m1', AT_10, 'flat-model', usage({ input: 1_000_000 }), { covered: true }),
        message('m2', '2026-01-02T10:00:00.000Z', 'flat-model', usage({ input: 2_000_000 }), {
          covered: true,
        }),
      ],
      costStates: [state(1000, 3, 'flat-model', usage({ input: 3_000_000 }))],
      hasCostState: true,
      coveredUntil: '2026-01-02T10:00:00.000Z',
    }),
  ]);

  // Weights are dollars, so an empty row must weigh 0, not 1: otherwise it
  // outranks every real row (a fraction of a cent) and moves the day split.
  const day1 = result.days.find((d) => d.day === '2026-01-01');
  const day2 = result.days.find((d) => d.day === '2026-01-02');
  assert.ok(Math.abs(result.totalCostUsd - 3) < 1e-9, `total ${result.totalCostUsd}`);
  assert.ok(Math.abs((day1?.costUsd ?? 0) - 1) < 1e-9, `day1 ${day1?.costUsd}`);
  assert.ok(Math.abs((day2?.costUsd ?? 0) - 2) < 1e-9, `day2 ${day2?.costUsd}`);
});

test('a priced model without cost-state is estimated from the price table', () => {
  __setRemotePricesForTests({ [MODEL]: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
  const result = summary([
    file({
      messages: [message('m1', AT_10, MODEL, usage({ input: 1_000_000, output: 1_000_000 }))],
    }),
  ]);

  assert.ok(Math.abs(result.totalCostUsd - 18) < 1e-9, `total ${result.totalCostUsd}`);
  assert.equal(result.models[0].source, 'pricing');
});

test('subagent rows are covered by the parent cost-state, not double counted', () => {
  const tokens = usage({ input: 2_000_000 });
  const parent = file({
    sessionId: 'parent',
    messages: [message('p1', AT_10, MODEL, tokens, { covered: true })],
    costStates: [state(1000, 7, MODEL, tokens)],
    hasCostState: true,
    coveredUntil: AT_10,
  });
  const sub = file({
    sessionId: 'parent',
    parentSessionId: 'parent',
    file: '/transcripts/parent/subagents/agent-1.jsonl',
    messages: [message('s1', AT_10, MODEL, tokens)],
  });
  const result = summary([parent, sub]);

  assert.ok(Math.abs(result.totalCostUsd - 7) < 1e-9, `total ${result.totalCostUsd}`);
  assert.equal(result.totalSessions, 1);
  assert.equal(result.totalMessages, 2);
});

test('subagent rows written after the last cost-state are estimated', () => {
  const tokens = usage({ input: 2_000_000 });
  const parent = file({
    sessionId: 'parent',
    messages: [message('p1', AT_10, MODEL, tokens, { covered: true })],
    costStates: [state(1000, 7, MODEL, tokens)],
    hasCostState: true,
    coveredUntil: AT_10,
  });
  const sub = file({
    sessionId: 'parent',
    parentSessionId: 'parent',
    file: '/transcripts/parent/subagents/agent-1.jsonl',
    messages: [message('s1', AT_11, MODEL, tokens)],
  });
  const result = summary([parent, sub]);

  // $7 authoritative for the covered 2M tokens; the in-flight 2M tokens are
  // priced from the table (Sonnet $3/M input) = $6.
  assert.ok(Math.abs(result.totalCostUsd - 13) < 1e-9, `total ${result.totalCostUsd}`);
});

test('projects merge by canonical cwd, not by folder name', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({ sessionId: 'a1', cwd: '/repo/alpha', messages: [message('m1', AT_10, MODEL, tokens)] }),
    file({ sessionId: 'a2', cwd: '/repo/alpha/', messages: [message('m2', AT_11, MODEL, tokens)] }),
    file({ sessionId: 'b1', cwd: '/repo/beta', messages: [message('m3', AT_12, MODEL, tokens)] }),
  ]);

  assert.equal(result.projects.length, 2);
  const alpha = result.projects.find((project) => project.projectPath === '/repo/alpha');
  assert.ok(alpha);
  assert.equal(alpha.sessionCount, 2);
  assert.equal(alpha.canMerge, true);
  assert.equal(
    result.projects.reduce((sum, project) => sum + project.sessionCount, 0),
    3,
  );
});

test('a manual merge groups the project summary and keeps each session cwd', async () => {
  writeFileSync(
    process.env.HERMIT_CONFIG_FILE!,
    JSON.stringify({
      projects: [{ path: '/repo/alpha', name: 'Alpha', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectMerges: [{ from: '/repo/alpha-wt', to: '/repo/alpha' }],
    }),
  );
  reloadConfigFromDisk();
  await ensureLayoutReady();
  const tokens = usage({ input: 1_000_000 });
  const files = [
    file({ sessionId: 'a1', cwd: '/repo/alpha', messages: [message('m1', AT_10, MODEL, tokens)] }),
    file({ sessionId: 'w1', cwd: '/repo/alpha-wt', messages: [message('m2', AT_11, MODEL, tokens)] }),
  ];
  const result = summary(files);

  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0]?.projectPath, '/repo/alpha');
  assert.equal(result.projects[0]?.projectName, 'Alpha');
  assert.equal(result.projects[0]?.sessionCount, 2);
  assert.equal(result.projects[0]?.configured, true);
  // A target already receives merges; offering it as another source would be
  // rejected by the one-hop rule.
  assert.equal(result.projects[0]?.canMerge, false);

  // The detail row still names the directory the transcript actually ran in.
  const source = result.sessions.find((session) => session.sessionId === 'w1');
  assert.equal(source?.projectPath, '/repo/alpha-wt');
  assert.equal(source?.projectName, 'alpha-wt');

  // Filtering by either member returns the whole merged group, like the UI
  // filter whose options are roots.
  const filtered = buildCostSummary(files, { ...PERIOD, projectPath: '/repo/alpha-wt' });
  assert.equal(filtered.projects.length, 1);
  assert.equal(filtered.sessions.length, 2);

  // A period can scan the target but not the source (older transcript files
  // fall outside the window). The filter still resolves through the merge
  // config, not through whichever conversations happened to be scanned.
  const targetOnly = [files[0]!];
  const partial = buildCostSummary(targetOnly, { ...PERIOD, projectPath: '/repo/alpha-wt' });
  assert.equal(partial.projects.length, 1);
  assert.equal(partial.sessions.length, 1);
  assert.equal(partial.projects[0]?.projectPath, '/repo/alpha');
});

test('a linked worktree groups under the main checkout without a manual merge', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'hermit-costs-repo-'));
  const git = path.join(repo, '.git');
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  mkdirSync(path.join(git, 'worktrees', 'feature'), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(git, 'worktrees', 'feature')}\n`);
  writeFileSync(
    process.env.HERMIT_CONFIG_FILE!,
    JSON.stringify({
      projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }],
    }),
  );
  reloadConfigFromDisk();
  const tokens = usage({ input: 1_000_000 });
  const files = [
    file({ sessionId: 'm1', cwd: repo, messages: [message('m1', AT_10, MODEL, tokens)] }),
    file({ sessionId: 'w1', cwd: worktree, messages: [message('m2', AT_11, MODEL, tokens)] }),
  ];
  const result = summary(files);

  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0]?.projectPath, realpathSync(repo));
  assert.equal(result.projects[0]?.projectName, 'Repo');
  assert.equal(result.projects[0]?.sessionCount, 2);
  // Automatic grouping is not a manual merge, so the merge action stays open.
  assert.equal(result.projects[0]?.canMerge, true);

  // The detail row still names the directory the transcript actually ran in.
  const detail = result.sessions.find((session) => session.sessionId === 'w1');
  assert.equal(detail?.projectPath, realpathSync(worktree));

  const filtered = buildCostSummary(files, { ...PERIOD, projectPath: worktree });
  assert.equal(filtered.projects.length, 1);
  assert.equal(filtered.sessions.length, 2);
});

test('a tombstoned project is not offered as a merge source in costs', () => {
  writeFileSync(
    process.env.HERMIT_CONFIG_FILE!,
    JSON.stringify({
      projects: [{ path: '/repo/alpha', name: 'Alpha', addedAt: '2026-01-01T00:00:00.000Z' }],
      hiddenProjects: ['/repo/gone'],
    }),
  );
  reloadConfigFromDisk();
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({ sessionId: 'a1', cwd: '/repo/alpha', messages: [message('m1', AT_10, MODEL, tokens)] }),
    file({ sessionId: 'g1', cwd: '/repo/gone', messages: [message('m2', AT_11, MODEL, tokens)] }),
  ]);

  // The row still shows the spend, but the merge endpoint rejects a hidden
  // source, so the action must not be offered.
  const gone = result.projects.find((project) => project.projectPath === '/repo/gone');
  assert.ok(gone);
  assert.equal(gone.canMerge, false);
  assert.equal(result.projects.find((project) => project.projectPath === '/repo/alpha')?.canMerge, true);
});

test('cost-state models with no transcript rows are still billed', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [message('u1', AT_10, null, usage(), { user: true })],
      costStates: [state(1000, 5, 'claude-sonnet-4-5', tokens)],
      hasCostState: true,
      coveredUntil: AT_10,
    }),
  ]);

  assert.ok(Math.abs(result.totalCostUsd - 5) < 1e-9, `total ${result.totalCostUsd}`);
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].messageCount, 0);
  assert.equal(result.models[0].costUsd, 5);
  assert.equal(result.models[0].source, 'cost-state');
});

test('a cost-state budget for a model with no rows is not also spread as remainder', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [
        message('a1', AT_10, MODEL, tokens, { covered: true }),
        message('a2', AT_11, MODEL, tokens, { covered: true }),
      ],
      costStates: [
        {
          startTime: 1000,
          totalUsd: 8,
          models: {
            [MODEL]: { model: MODEL, tokens: tokens, reportedUsd: 5 },
            'claude-haiku-4-5': { model: 'claude-haiku-4-5', tokens: tokens, reportedUsd: 3 },
          },
        },
      ],
      hasCostState: true,
      coveredUntil: AT_11,
    }),
  ]);

  assert.ok(Math.abs(result.totalCostUsd - 8) < 1e-9, `total ${result.totalCostUsd}`);
  const modelTotal = result.models.reduce((sum, model) => sum + model.costUsd, 0);
  assert.ok(Math.abs(modelTotal - 8) < 1e-9, `model total ${modelTotal}`);
  const rows = result.models.find((model) => model.model === MODEL);
  const bucket = result.models.find((model) => model.model === 'claude-haiku-4-5');
  assert.ok(Math.abs((rows?.costUsd ?? 0) - 5) < 1e-9);
  assert.ok(Math.abs((bucket?.costUsd ?? 0) - 3) < 1e-9);
});

test('a covered model missing from cost-state does not keep its table estimate', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [message('m1', AT_10, MODEL, tokens, { covered: true })],
      costStates: [
        {
          startTime: 1000,
          totalUsd: 2,
          models: {
            'claude-sonnet-4-5-20250929': { model: 'claude-sonnet-4-5-20250929', tokens: tokens, reportedUsd: 2 },
          },
        },
      ],
      hasCostState: true,
      coveredUntil: AT_10,
    }),
  ]);

  assert.ok(Math.abs(result.totalCostUsd - 2) < 1e-9, `total ${result.totalCostUsd}`);
  const modelTotal = result.models.reduce((sum, model) => sum + model.costUsd, 0);
  assert.ok(Math.abs(modelTotal - 2) < 1e-9, `model total ${modelTotal}`);
});

test('a bucket without rows uses the conversation span, not the first subagent file', () => {
  const tokens = usage({ input: 1_000_000 });
  // The subagent transcript is the first file in batch order (its mtime is
  // earlier) but it has no cost-state. The bucket must land at the main
  // transcript's last moment, not at the subagent's own last row.
  const result = summary([
    file({
      sessionId: 'parent',
      parentSessionId: 'parent',
      firstAt: AT_10,
      lastAt: AT_10,
    }),
    file({
      sessionId: 'parent',
      messages: [message('u1', AT_12, null, usage(), { user: true })],
      costStates: [state(1000, 5, MODEL, tokens)],
      hasCostState: true,
      coveredUntil: AT_12,
      firstAt: AT_10,
      lastAt: AT_12,
    }),
  ]);

  assert.ok(Math.abs(result.totalCostUsd - 5) < 1e-9, `total ${result.totalCostUsd}`);
  assert.equal(result.days[0].day, '2026-01-01');
  assert.equal(result.days[0].hourlyCostUsd[12], 5);
  assert.equal(result.days[0].hourlyCostUsd[10], 0);
});

test('a stale fork copy of a cost-state process is counted once', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      sessionId: 'fork-copy',
      messages: [message('f1', AT_10, MODEL, tokens, { covered: true })],
      costStates: [state(1000, 5, MODEL, tokens)],
      hasCostState: true,
      coveredUntil: AT_10,
    }),
    file({
      sessionId: 'original',
      messages: [message('o1', AT_11, MODEL, tokens, { covered: true })],
      costStates: [state(1000, 8, MODEL, tokens)],
      hasCostState: true,
      coveredUntil: AT_11,
    }),
  ]);

  assert.ok(Math.abs(result.totalCostUsd - 8) < 1e-9, `total ${result.totalCostUsd}`);
  const modelTotal = result.models.reduce((sum, model) => sum + model.costUsd, 0);
  assert.ok(Math.abs(modelTotal - 8) < 1e-9, `model total ${modelTotal}`);
  // The fork keeps its conversation, but its only bucket now belongs to the
  // original: it must show at $0 rather than be re-estimated from the price
  // table, which would bill the same call twice.
  const fork = result.sessions.find((session) => session.sessionId === 'fork-copy');
  assert.ok(fork);
  assert.equal(fork.costUsd, 0);
});

test('a subagent row is covered only up to the first main file cost-state', () => {
  __setRemotePricesForTests({ [MODEL]: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    // Two main transcripts of the same session (a copy in another project
    // directory). The first one owns the covered range.
    file({
      sessionId: 'copied',
      messages: [message('a1', AT_10, MODEL, tokens, { covered: true })],
      costStates: [state(1000, 7, MODEL, tokens)],
      hasCostState: true,
      coveredUntil: AT_10,
    }),
    file({
      sessionId: 'copied',
      costStates: [state(2000, 1, MODEL, tokens)],
      hasCostState: true,
      coveredUntil: AT_12,
    }),
    // The subagent row sits between the two covered moments: the second main
    // file must not extend coverage over it.
    file({
      sessionId: 'copied',
      parentSessionId: 'copied',
      messages: [message('s1', AT_11, MODEL, tokens)],
    }),
  ]);

  // 7 + 1 authoritative, plus the subagent row estimated at $3.
  assert.ok(Math.abs(result.totalCostUsd - 11) < 1e-9, `total ${result.totalCostUsd}`);
  const session = result.sessions.find((entry) => entry.sessionId === 'copied');
  assert.ok(session);
  assert.equal(session.costUsd, 11);
});

test('the first main file decides the project of a copied session', () => {
  const result = summary([
    file({
      sessionId: 'moved',
      cwd: '/repo/original',
      messages: [message('u1', AT_10, null, usage(), { user: true })],
    }),
    file({
      sessionId: 'moved',
      cwd: '/repo/other',
      messages: [message('u2', AT_11, null, usage(), { user: true })],
    }),
  ]);

  assert.equal(result.totalSessions, 1);
  assert.equal(result.sessions[0]?.projectPath, '/repo/original');
  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0].projectPath, '/repo/original');
});

test('two sources may reuse a conversation id without merging', () => {
  __setRemotePricesForTests({ [MODEL]: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
  const tokens = usage({ input: 1_000_000 });
  const other = file({ sessionId: 'same', messages: [message('o1', AT_10, MODEL, tokens)] });
  other.events[0].source = 'other-harness';
  other.conversations[0].source = 'other-harness';
  const result = summary([file({ sessionId: 'same', messages: [message('c1', AT_10, MODEL, tokens)] }), other]);

  assert.equal(result.totalSessions, 2);
  assert.ok(Math.abs(result.totalCostUsd - 6) < 1e-9, `total ${result.totalCostUsd}`);
  // Both sessions contribute to the model's session count.
  assert.equal(result.models[0].sessionCount, 2);
});

test('a cost-state bucket joining a priced row is reported as mixed', () => {
  __setRemotePricesForTests({ [MODEL]: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      sessionId: 'priced',
      messages: [message('m1', AT_10, MODEL, tokens)],
    }),
    file({
      sessionId: 'stateful',
      messages: [message('u1', AT_11, null, usage(), { user: true })],
      costStates: [state(2000, 5, MODEL, tokens)],
      hasCostState: true,
      coveredUntil: AT_11,
    }),
  ]);

  assert.ok(Math.abs(result.totalCostUsd - 8) < 1e-9, `total ${result.totalCostUsd}`);
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].messageCount, 1);
  assert.equal(result.models[0].source, 'mixed');
});

test('the period filters messages and days by the server zone', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = buildCostSummary(
    [
      file({
        messages: [
          message('in', '2025-12-31T16:30:00.000Z', MODEL, tokens), // 2026-01-01 00:30 in Shanghai
          message('out', '2025-12-31T15:30:00.000Z', MODEL, tokens), // 2025-12-31 23:30
        ],
      }),
    ],
    { ...PERIOD, timeZone: 'Asia/Shanghai' },
  );

  assert.equal(result.period.startAt, '2025-12-31T16:00:00.000Z');
  assert.equal(result.period.endAt, '2026-01-02T16:00:00.000Z');
  assert.equal(result.totalMessages, 1);
  assert.equal(result.days[0].messageCount, 1);
});

test('5-hour windows start at their first message, not on the hour', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = summary([
    file({
      messages: [
        message('a', '2026-01-01T10:00:00.000Z', MODEL, tokens),
        // 14:59 is still inside the window opened at 10:00…
        message('b', '2026-01-01T14:59:00.000Z', MODEL, tokens),
        // …while 15:01 starts a new one.
        message('c', '2026-01-01T15:01:00.000Z', MODEL, tokens),
      ],
    }),
  ]);

  const billed = result.windows.filter((window) => window.costUsd > 0);
  assert.equal(billed.length, 2);
  assert.equal(billed[0].start, '2026-01-01T10:00:00.000Z');
  assert.equal(billed[0].end, '2026-01-01T15:00:00.000Z');
  assert.ok(Math.abs(billed[0].costUsd - 6) < 1e-9);
  assert.equal(billed[1].start, '2026-01-01T15:01:00.000Z');
  assert.ok(Math.abs(billed[1].costUsd - 3) < 1e-9);
});

test('a window that opens before the period still spans into it', () => {
  const tokens = usage({ input: 1_000_000 });
  const result = buildCostSummary(
    [
      file({
        messages: [
          // 22:30 the evening before, then 01:00 — the same five-hour session.
          message('a', '2025-12-31T22:30:00.000Z', MODEL, tokens),
          message('b', '2026-01-01T01:00:00.000Z', MODEL, tokens),
        ],
      }),
    ],
    { ...PERIOD, customEnd: '2026-01-01' },
  );

  const window = result.windows.find((item) => item.start === '2025-12-31T22:30:00.000Z');
  assert.ok(window, 'the straddling window is listed');
  assert.equal(window.end, '2026-01-01T03:30:00.000Z');
  // The window carries both messages; the day total still only counts the 1st.
  assert.ok(Math.abs(window.costUsd - 6) < 1e-9);
  assert.ok(Math.abs(result.totalCostUsd - 3) < 1e-9);
});

test('foldCostStates keeps the largest total per startTime', () => {
  const raw = (startTime: number, totalCostUsd: number) => ({ startTime, totalCostUsd, models: {} });
  const folded = foldCostStatesForTests([raw(1000, 1), raw(1000, 4), raw(1000, 2), raw(2000, 3)]);

  assert.equal(folded.length, 2);
  assert.equal(folded[0].startTime, 1000);
  assert.equal(folded[0].totalCostUsd, 4);
  assert.equal(folded[1].startTime, 2000);
  assert.equal(folded[1].totalCostUsd, 3);
});

test('an empty project does not fabricate a day range', () => {
  const result = summary([]);
  assert.equal(result.totalCostUsd, 0);
  assert.equal(result.totalSessions, 0);
  assert.equal(result.days.length, 2);
  assert.equal(result.days[0].day, '2026-01-01');
  assert.equal(result.days[0].costUsd, 0);
  assert.equal(result.projects.length, 0);
});

test('session rows with the same lastAt sort by session id', () => {
  const result = summary([
    file({
      sessionId: 'tie-b',
      messages: [message('tie-b-1', AT_10, MODEL, usage({ input: 1 }))],
      firstAt: AT_10,
      lastAt: AT_10,
    }),
    file({
      sessionId: 'tie-a',
      messages: [message('tie-a-1', AT_10, MODEL, usage({ input: 1 }))],
      firstAt: AT_10,
      lastAt: AT_10,
    }),
  ]);
  assert.deepEqual(
    result.sessions.map((session) => session.sessionId),
    ['tie-a', 'tie-b'],
  );
});

test('a model tie picks the alphabetically first id in either insertion order', async () => {
  const { pickSessionModel } = await import('./aggregate.js');
  assert.equal(
    pickSessionModel([
      ['claude-sonnet-4-5', 100],
      ['claude-haiku-4-5', 100],
    ]),
    'claude-haiku-4-5',
  );
  assert.equal(
    pickSessionModel([
      ['claude-haiku-4-5', 100],
      ['claude-sonnet-4-5', 100],
    ]),
    'claude-haiku-4-5',
  );
  assert.equal(
    pickSessionModel([
      ['alpha', 1],
      ['beta', 2],
    ]),
    'beta',
  );
  assert.equal(pickSessionModel([]), null);
});

test('a single-source period reports that source in its totals and rows', () => {
  const result = summary([
    file({ sessionId: 'only', messages: [message('only-1', AT_10, MODEL, usage({ input: 1_000_000 }))] }),
  ]);

  assert.equal(result.sources.length, 1);
  const source = result.sources[0];
  assert.equal(source.source, 'claude-code');
  assert.equal(source.sessionCount, 1);
  assert.equal(source.messageCount, 1);
  assert.equal(source.inputTokens, 1_000_000);
  assert.ok(Math.abs(source.costUsd - result.totalCostUsd) < 1e-9);
  assert.equal(result.sessions[0].source, 'claude-code');
  assert.deepEqual(result.availableSources, ['claude-code']);
});

test('two runtimes add up to the same totals, priced or not', () => {
  const files = [
    file({ sessionId: 'cc', messages: [message('cc-1', AT_10, MODEL, usage({ input: 1_000_000 }))] }),
    file({
      sessionId: 'cx',
      source: 'codex',
      messages: [message('cx-1', AT_11, 'gpt-5-codex', usage({ input: 2_000_000 }))],
    }),
  ];
  const result = summary(files);

  assert.deepEqual(
    result.sources.map((row) => row.source),
    ['claude-code', 'codex'],
  );
  const [claude, codex] = result.sources;
  assert.ok(Math.abs(claude.costUsd - 3) < 1e-9, `claude ${claude.costUsd}`);
  // No bundled OpenAI price: tokens count, dollars stay zero, the model stays
  // in `unpricedModels` instead of being silently priced as free.
  assert.equal(codex.costUsd, 0);
  assert.equal(codex.inputTokens, 2_000_000);
  assert.deepEqual(result.unpricedModels, ['gpt-5-codex']);
  assert.equal(result.hasUnknownCost, true);

  const sourceCost = result.sources.reduce((sum, row) => sum + row.costUsd, 0);
  assert.ok(Math.abs(sourceCost - result.totalCostUsd) < 1e-9);
  assert.equal(
    result.sources.reduce((sum, row) => sum + row.sessionCount, 0),
    result.totalSessions,
  );
  assert.equal(
    result.sources.reduce((sum, row) => sum + row.inputTokens, 0),
    result.inputTokens,
  );
  assert.deepEqual(result.availableSources, ['claude-code', 'codex']);
  assert.deepEqual(result.sessions.map((session) => session.source).sort(), ['claude-code', 'codex']);

  const onlyCodex = buildCostSummary(files, { ...PERIOD, source: 'codex' });
  assert.equal(onlyCodex.totalSessions, 1);
  assert.equal(onlyCodex.totalCostUsd, 0);
  assert.equal(onlyCodex.sessions[0].source, 'codex');
  assert.deepEqual(
    onlyCodex.sources.map((row) => row.source),
    ['codex'],
  );
  // The filter's own options still name every runtime in the ledger.
  assert.deepEqual(onlyCodex.availableSources, ['claude-code', 'codex']);
  // Unpriced is a property of the model, not of the filter: it must survive.
  assert.deepEqual(onlyCodex.unpricedModels, ['gpt-5-codex']);
  assert.equal(onlyCodex.hasUnknownCost, true);
  // Project, model and session rows still fold to the filtered total.
  assert.ok(Math.abs(onlyCodex.projects.reduce((sum, row) => sum + row.costUsd, 0) - onlyCodex.totalCostUsd) < 1e-9);
  assert.ok(Math.abs(onlyCodex.models.reduce((sum, row) => sum + row.costUsd, 0) - onlyCodex.totalCostUsd) < 1e-9);
  assert.ok(Math.abs(onlyCodex.sessions.reduce((sum, row) => sum + row.costUsd, 0) - onlyCodex.totalCostUsd) < 1e-9);
});
