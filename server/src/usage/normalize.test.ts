import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountInfo, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { detectBillingMode, normalizePlanUsage, severityOf } from './normalize.js';

function usage(over: Partial<SDKControlGetUsageResponse> = {}): SDKControlGetUsageResponse {
  return {
    session: {
      total_cost_usd: 0,
      total_api_duration_ms: 0,
      total_duration_ms: 0,
      total_lines_added: 0,
      total_lines_removed: 0,
      model_usage: {},
    },
    subscription_type: null,
    rate_limits_available: false,
    rate_limits: null,
    behaviors: null,
    ...over,
  } as SDKControlGetUsageResponse;
}

function account(over: Partial<AccountInfo> = {}): AccountInfo {
  return { ...over };
}

const NOW = Date.parse('2026-11-12T10:00:00.000Z');

test('a subscription exposes the 5-hour, weekly and model-scoped meters', () => {
  const result = normalizePlanUsage(
    account({ subscriptionType: 'max' }),
    usage({
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 82, resets_at: '2026-11-12T12:00:00.000Z' },
        seven_day: { utilization: 21, resets_at: '2026-11-18T09:00:00.000Z' },
        seven_day_sonnet: { utilization: 40, resets_at: '2026-11-18T09:00:00.000Z' },
        model_scoped: [{ display_name: 'Fable', utilization: 96, resets_at: '2026-11-18T09:00:00.000Z' }],
        extra_usage: {
          is_enabled: true,
          monthly_limit: 5000,
          used_credits: 1250,
          utilization: 25,
          currency: 'USD',
        },
      },
    }),
    NOW,
  );

  assert.equal(result.mode, 'subscription');
  assert.equal(result.subscriptionType, 'max');
  assert.equal(result.available, true);
  assert.deepEqual(
    result.rows.map((row) => row.id),
    ['five_hour', 'seven_day', 'seven_day_sonnet', 'model_scoped'],
  );
  assert.equal(result.rows[0]?.isActive, true);
  assert.equal(result.rows[0]?.severity, 'warning');
  assert.equal(result.rows[3]?.scopeModel, 'Fable');
  assert.equal(result.rows[3]?.severity, 'critical');
  assert.deepEqual(result.extraUsage, {
    isEnabled: true,
    monthlyLimit: 5000,
    usedCredits: 1250,
    utilization: 25,
    currency: 'USD',
  });
});

test('an explicit API key is positive API evidence', () => {
  assert.equal(detectBillingMode(account({ apiKeySource: 'ANTHROPIC_API_KEY' }), usage()), 'api');
});

test('a Console key stored by /login is positive API evidence', () => {
  assert.equal(detectBillingMode(account({ apiKeySource: '/login managed key' }), usage()), 'api');
});

test('a cloud provider is positive API evidence', () => {
  assert.equal(detectBillingMode(account({ apiProvider: 'bedrock' }), usage()), 'api');
  assert.equal(detectBillingMode(account({ apiProvider: 'vertex' }), usage()), 'api');
  assert.equal(detectBillingMode(account({ apiProvider: 'gateway' }), usage()), 'api');
});

test('a relay token is positive API evidence', () => {
  assert.equal(detectBillingMode(account({ tokenSource: 'ANTHROPIC_AUTH_TOKEN' }), usage()), 'api');
});

test('null/false without positive API evidence stays unknown, never api', () => {
  assert.equal(
    detectBillingMode(
      account({ apiProvider: 'firstParty', tokenSource: 'oauth_token', apiKeySource: undefined }),
      usage(),
    ),
    'unknown',
  );
  assert.equal(detectBillingMode(account(), usage()), 'unknown');
  assert.equal(detectBillingMode(null, usage()), 'unknown');
});

test('a subscription type wins even when limits could not be fetched', () => {
  assert.equal(
    detectBillingMode(account({ subscriptionType: 'pro' }), usage({ subscription_type: 'pro' })),
    'subscription',
  );
});

test('null utilization is rendered as unknown instead of zero', () => {
  const result = normalizePlanUsage(
    account({ subscriptionType: 'pro' }),
    usage({
      subscription_type: 'pro',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: null, resets_at: null },
      },
    }),
    NOW,
  );
  assert.equal(result.rows[0]?.percent, null);
  assert.equal(result.rows[0]?.isActive, false);
  assert.equal(result.rows[0]?.severity, 'normal');
});

test('percent is clamped, empty model labels are skipped, and scoped rows sort', () => {
  const result = normalizePlanUsage(
    account({ subscriptionType: 'max' }),
    usage({
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 140, resets_at: '2026-11-12T12:00:00.000Z' },
        model_scoped: [
          { display_name: 'Zeta', utilization: null, resets_at: null },
          { display_name: '  ', utilization: 10, resets_at: null },
          { display_name: 'Alpha', utilization: 10, resets_at: null },
        ],
      },
    }),
    NOW,
  );

  assert.equal(result.rows.find((row) => row.id === 'five_hour')?.percent, 100);
  assert.deepEqual(
    result.rows.filter((row) => row.id === 'model_scoped').map((row) => row.scopeModel),
    ['Alpha', 'Zeta'],
  );
});

test('severity follows the CLI bands', () => {
  assert.equal(severityOf(75), 'normal');
  assert.equal(severityOf(76), 'warning');
  assert.equal(severityOf(95), 'warning');
  assert.equal(severityOf(96), 'critical');
});
