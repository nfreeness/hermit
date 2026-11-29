import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Query, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';

process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-plan-probe-'));

const { PlanUsageProbeError, probePlanUsage } = await import('./probe.js');

function usage(): SDKControlGetUsageResponse {
  return {
    session: {
      total_cost_usd: 0,
      total_api_duration_ms: 0,
      total_duration_ms: 0,
      total_lines_added: 0,
      total_lines_removed: 0,
      model_usage: {},
    },
    subscription_type: 'pro',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 42, resets_at: '2026-11-12T12:00:00.000Z' },
    },
    behaviors: null,
  } as SDKControlGetUsageResponse;
}

interface FakeQuery {
  query: Query;
  options: unknown;
  usageCalls: unknown[];
  closed: () => boolean;
}

function fakeQuery(
  overrides: {
    account?: Record<string, unknown>;
    usage?: SDKControlGetUsageResponse;
    neverResolveInit?: boolean;
    missingUsageMethod?: boolean;
  } = {},
): FakeQuery {
  let closed = false;
  const usageCalls: unknown[] = [];
  const query = {
    initializationResult: overrides.neverResolveInit
      ? () => new Promise(() => {})
      : async () => ({ account: overrides.account ?? { subscriptionType: 'pro' } }),
    ...(overrides.missingUsageMethod
      ? {}
      : {
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (opts: unknown) => {
            usageCalls.push(opts);
            return overrides.usage ?? usage();
          },
        }),
    close: () => {
      closed = true;
    },
    [Symbol.asyncIterator]: async function* () {
      /* no stream messages */
    },
  } as unknown as Query;
  return {
    query,
    options: null,
    usageCalls,
    closed: () => closed,
  };
}

test('the probe is a non-persistent, hook-free control query', async () => {
  const seen: { options?: Record<string, unknown>; signal?: AbortSignal } = {};
  const fake = fakeQuery();
  const data = await probePlanUsage({
    queryFn: (params) => {
      seen.options = params.options as Record<string, unknown>;
      seen.signal = (params.options?.abortController as AbortController | undefined)?.signal;
      return fake.query;
    },
    timeoutMs: 500,
    now: () => Date.parse('2026-11-12T10:00:00.000Z'),
  });

  assert.ok(seen.options);
  const options = seen.options;
  assert.equal(seen.signal?.aborted, false);
  assert.equal(options.persistSession, false);
  assert.deepEqual(options.settingSources, ['user']);
  assert.deepEqual(options.settings, { disableAllHooks: true });
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.mcpServers, {});
  assert.match(String(options.cwd), /usage-probe$/);
  assert.deepEqual(fake.usageCalls, [{ skipBehaviors: true }]);
  assert.equal(fake.closed(), true);
  assert.equal(data.mode, 'subscription');
  assert.equal(data.rows[0]?.id, 'five_hour');
  assert.equal(data.rows[0]?.percent, 42);
});

test('the probe times out, aborts, closes the query, and reports a typed error', async () => {
  const fake = fakeQuery({ neverResolveInit: true });
  let signal: AbortSignal | undefined;
  await assert.rejects(
    probePlanUsage({
      queryFn: (params) => {
        signal = params.options?.abortController?.signal;
        return fake.query;
      },
      timeoutMs: 10,
    }),
    (error: unknown) => {
      assert.ok(error instanceof PlanUsageProbeError);
      assert.equal(error.code, 'timeout');
      return true;
    },
  );
  assert.equal(signal?.aborted, true);
  assert.equal(fake.closed(), true);
});

test('an old CLI without the experimental method degrades to unsupported', async () => {
  const fake = fakeQuery({ missingUsageMethod: true });
  await assert.rejects(
    probePlanUsage({
      queryFn: () => fake.query,
      timeoutMs: 500,
    }),
    (error: unknown) => {
      assert.ok(error instanceof PlanUsageProbeError);
      assert.equal(error.code, 'unsupported');
      return true;
    },
  );
  assert.equal(fake.closed(), true);
});
