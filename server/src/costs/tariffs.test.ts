import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';

// Keep the developer's pricing.json and config out of the test.
process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-tariffs-'));
process.env.HERMIT_CONFIG_FILE = path.join(process.env.HERMIT_STATE_DIR, 'config.json');
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-tariffs-claude-'));

import type { PriceEntry } from './tariffs/types.js';
import { isMembershipProvider } from './tariffs/makers.js';

const {
  resolveTariff,
  costOf,
  canonicalModelId,
  peakBasisFor,
  holidayYears,
  isCnHoliday,
  pricingFilePath,
  pricingInfo,
  __setPricingSnapshotForTests,
  __resetPricingForTests,
  __reloadPricingForTests,
} = await import('./tariffs/index.js');

/** 2026-01-05 is a Monday; 02:00 UTC is OpenCode Go/DeepSeek peak. */
const MON_OFF_PEAK = Date.UTC(2026, 0, 5, 0, 30);
const MON_PEAK = Date.UTC(2026, 0, 5, 2, 0);
const NEW_YEAR_PEAK = Date.UTC(2026, 0, 1, 2, 0); // a Chinese public holiday

const RESOLD_FLASH = 'vendor-flash';

function price(
  provider: string,
  input: number,
  output: number,
  cacheRead = input,
  cacheWrite = input,
  extra: Partial<PriceEntry> = {},
): PriceEntry {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    peakBasis: peakBasisFor(provider),
    source: 'models.dev',
    ...extra,
  };
}

function snapshot(overrides: Parameters<typeof __setPricingSnapshotForTests>[0] = {}): void {
  __setPricingSnapshotForTests({
    providers: {
      'opencode-go': {
        models: {
          [RESOLD_FLASH]: price('opencode-go', 0.15, 0.6, 0.003),
          'deepseek-v4-pro': price('opencode-go', 0.66, 1.98, 0.022),
        },
      },
      opencode: {
        models: {
          [RESOLD_FLASH]: price('opencode', 0.3, 1.2, 0.006, 0.3, {
            family: 'deepseek-flash',
            name: 'DeepSeek V4.1 Flash 1017',
          }),
          [`${RESOLD_FLASH}-free`]: price('opencode', 0, 0, 0),
          'deepseek-v4-pro': price('opencode', 1.74, 3.48, 0.145, 1.74),
        },
      },
      deepseek: {
        models: {
          'deepseek-flash': price('deepseek', 0.15, 0.6, 0.003, 0.15, {
            family: 'deepseek-flash',
            name: 'DeepSeek V4.1 Flash 1017',
          }),
          'deepseek-v4-pro': price('deepseek', 0.66, 1.98, 0.022, 0.66, {
            family: 'deepseek-thinking',
            name: 'DeepSeek V4 Pro',
          }),
        },
      },
      'alibaba-token-plan': {
        models: { [RESOLD_FLASH]: price('alibaba-token-plan', 0, 0, 0) },
      },
      'alibaba-cn': {
        models: {
          'qwen-tiered': price('alibaba-cn', 0.02962, 0.1185, 0.005924, 0.03703, {
            tiers: [
              { above: 32_000, input: 0.08887, output: 0.35549, cacheRead: 0.017774, cacheWrite: 0.11109 },
              { above: 256_000, input: 0.17774, output: 0.71098, cacheRead: 0.035548, cacheWrite: 0.22218 },
            ],
          }),
        },
      },
      ...(overrides.providers ?? {}),
    },
    meta: {
      'opencode-go': { id: 'opencode-go', name: 'OpenCode Go', kind: 'plan', membership: false },
      opencode: { id: 'opencode', name: 'OpenCode Zen', kind: 'gateway', membership: false },
      deepseek: { id: 'deepseek', name: 'DeepSeek', kind: 'vendor', membership: false },
      ...(overrides.meta ?? {}),
    },
    routes: overrides.routes ?? [{ pattern: 'vendor-flash*', provider: 'opencode-go' }],
    extras: overrides.extras,
    overrides: overrides.overrides,
  });
}

beforeEach(() => {
  __resetPricingForTests();
});

test('a resold "-lite" variant does not borrow the family base price', () => {
  snapshot({
    providers: {
      'some-reseller': {
        models: {
          'vendor-flash-lite': price('some-reseller', 0.02, 0.08, 0.002, 0.02, {
            family: 'deepseek-flash',
            name: 'DeepSeek V4.1 Flash Lite',
          }),
        },
      },
    },
  });

  // The maker lists only the base flash row; its price says nothing about the
  // lite SKU, and the reseller's own row carries the id but no usable tariff.
  assert.equal(resolveTariff('workbuddy-ai/vendor-flash-lite', MON_OFF_PEAK), null);
  // The base id still finds its family price.
  assert.equal(resolveTariff('workbuddy-ai/vendor-flash', MON_OFF_PEAK)?.provider, 'opencode-go');
});

test('a dashed version id also tries the dotted spelling', () => {
  snapshot({
    providers: {
      google: { models: { 'gemini-2.5-pro': price('google', 1.11, 4.44, 0.27, 1.11) } },
    },
    meta: { google: { id: 'google', name: 'Google', kind: 'vendor', membership: false } },
  });

  const hit = resolveTariff('google/gemini-2-5-pro', MON_OFF_PEAK);
  assert.equal(hit?.provider, 'google');
  assert.equal(hit?.key, 'gemini-2.5-pro');
  assert.equal(hit?.entry.input, 1.11);
});

test('the same id is priced by its provider, never by a flattened key', () => {
  snapshot();

  const go = resolveTariff(RESOLD_FLASH, MON_OFF_PEAK);
  const zen = resolveTariff(`opencode/${RESOLD_FLASH}`, MON_OFF_PEAK);
  assert.equal(go?.provider, 'opencode-go');
  assert.equal(go?.entry.input, 0.15);
  assert.equal(zen?.provider, 'opencode');
  assert.equal(zen?.entry.input, 0.3);
});

test('an off-peak entry doubles in the peak hours, a peak/flat entry does not', () => {
  snapshot();

  const goOff = resolveTariff('opencode-go/deepseek-v4-pro', MON_OFF_PEAK);
  const goPeak = resolveTariff('opencode-go/deepseek-v4-pro', MON_PEAK);
  const zenPeak = resolveTariff('opencode/deepseek-v4-pro', MON_PEAK);

  assert.equal(goOff?.factor, 1);
  assert.equal(goPeak?.factor, 2);
  // Zen lists a flat rate; doubling it again would be a 4× error.
  assert.equal(zenPeak?.factor, 1);
  assert.equal(zenPeak?.entry.input, 1.74);
});

test('a route supplies the provider when the transcript only has the model', () => {
  snapshot();
  const resolved = resolveTariff(`workbuddy-ai/${RESOLD_FLASH}-sg`, MON_PEAK);
  assert.equal(resolved?.provider, 'opencode-go');
  assert.equal(resolved?.entry.input, 0.15);
});

test('without a route, a resold id falls back to the maker by family and name', () => {
  snapshot({ routes: [] });
  const resolved = resolveTariff(`workbuddy-ai/${RESOLD_FLASH}-sg`, MON_OFF_PEAK);
  assert.equal(resolved?.provider, 'deepseek');
  assert.equal(resolved?.key, 'deepseek-flash');
  assert.equal(resolved?.entry.input, 0.15);
});

test('a membership catalog’s $0 is not a free model', () => {
  snapshot({ routes: [{ pattern: 'vendor-flash*', provider: 'alibaba-token-plan' }] });
  const resolved = resolveTariff(RESOLD_FLASH, MON_OFF_PEAK);
  // The token plan includes the model; the resolver estimates the call at the
  // maker's list price instead of reporting the subscription as $0.
  assert.equal(resolved?.provider, 'deepseek');
  assert.equal(resolved?.entry.input, 0.15);
});

test('DeepSeek’s own peak skips a Chinese public holiday; OpenCode Go does not', () => {
  snapshot();
  assert.equal(isCnHoliday(NEW_YEAR_PEAK), true);
  assert.equal(resolveTariff('deepseek/deepseek-v4-pro', NEW_YEAR_PEAK)?.factor, 1);
  assert.equal(resolveTariff('opencode-go/deepseek-v4-pro', NEW_YEAR_PEAK)?.factor, 2);
});

test('the holiday table covers the current year and is maintained by the test', () => {
  const year = new Date().getUTCFullYear();
  assert.ok(
    holidayYears().includes(year),
    `CN_HOLIDAYS needs ${year}: the State Council notice is published each November`,
  );
});

test('a free variant stays separate from the paid model', () => {
  snapshot();
  assert.equal(resolveTariff(`opencode/${RESOLD_FLASH}-free`, MON_PEAK)?.entry.input, 0);
  assert.equal(resolveTariff(`opencode/${RESOLD_FLASH}`, MON_PEAK)?.entry.input, 0.3);
});

test('LiteLLM/OpenRouter snapshots never become a provider or apply a peak rule', () => {
  __setPricingSnapshotForTests({
    providers: {},
    extras: {
      litellm: {
        'acme-litellm-only': {
          input: 1,
          output: 2,
          cacheRead: 1,
          cacheWrite: 1,
          peakBasis: 'peak',
          source: 'litellm',
        },
      },
    },
  });

  const resolved = resolveTariff('acme-litellm-only', MON_PEAK);
  assert.equal(resolved?.provider, null);
  assert.equal(resolved?.factor, 1);
  assert.equal(resolved?.entry.input, 1);
});

test('a scoped override beats the provider catalog, a generic one applies elsewhere', () => {
  snapshot({
    overrides: [
      {
        provider: 'opencode-go',
        model: RESOLD_FLASH,
        inputPerMillion: 9,
        outputPerMillion: 9,
        cacheReadPerMillion: 9,
        cacheWritePerMillion: 9,
      },
    ],
  });

  assert.equal(resolveTariff(RESOLD_FLASH, MON_PEAK)?.entry.input, 9);
  // Different provider -> the scoped override must not leak.
  assert.equal(resolveTariff(`opencode/${RESOLD_FLASH}`, MON_PEAK)?.entry.input, 0.3);
});

test('tiered prices use the row whose threshold the context exceeds', () => {
  snapshot();
  const resolved = resolveTariff('alibaba-cn/qwen-tiered', MON_OFF_PEAK);
  assert.ok(resolved);
  const small = costOf(resolved, { input: 1_000, output: 0, cacheRead: 0, cacheWrite: 0 });
  const large = costOf(resolved, { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.ok(Math.abs(small - 0.00002962) < 1e-12, `small ${small}`);
  assert.ok(Math.abs(large - 0.008887) < 1e-12, `large ${large}`);
});

test('a 1-hour cache write uses twice the input rate when the catalog omits it', () => {
  __setPricingSnapshotForTests({
    providers: {
      anthropic: {
        models: { 'claude-sonnet-4-5': price('anthropic', 3, 15, 0.3, 3.75) },
      },
    },
    meta: { anthropic: { id: 'anthropic', name: 'Anthropic', kind: 'vendor', membership: false } },
  });
  const resolved = resolveTariff('claude-sonnet-4-5', MON_OFF_PEAK);
  assert.ok(resolved);
  const cost = costOf(resolved, {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 1_000_000,
  });
  assert.equal(cost, 6);
});

test('routing markers and deployment regions collapse, variants do not', () => {
  assert.equal(canonicalModelId('workbuddy-ai/vendor-flash-sg[1m]'), 'vendor-flash');
  assert.equal(canonicalModelId('claude-haiku-4-5@20250929'), 'claude-haiku-4-5');
  assert.equal(canonicalModelId('vendor-flash-1017'), 'vendor-flash');
  assert.equal(canonicalModelId('deepseek-v4:free'), 'deepseek-v4:free');
  assert.equal(canonicalModelId('vendor-flash:thinking'), 'vendor-flash:thinking');
});

test('a free variant is never priced as the maker’s paid model', () => {
  snapshot({
    providers: {
      unorouter: {
        models: {
          'deepseek-v4-pro:free': price('unorouter', 0, 0, 0, 0, {
            free: true,
            family: 'deepseek-thinking',
            name: 'DeepSeek V4 Pro (free)',
          }),
        },
      },
    },
  });
  // The maker has `deepseek-v4-pro`; without the free check the family/name
  // fallback would charge the paid rate for a free call.
  assert.equal(resolveTariff('deepseek-v4-pro:free', MON_PEAK), null);
});

test('a code-plan membership is recognised; its non-zero rows still price', () => {
  snapshot({
    providers: {
      'kimi-code-plan-global': {
        models: { 'kimi-k2': price('kimi-code-plan-global', 0, 0, 0, 0) },
      },
      'tencent-token-plan': {
        models: { 'qwen-paid': price('tencent-token-plan', 1, 2) },
      },
    },
  });
  assert.equal(isMembershipProvider('kimi-code-plan-global'), true);
  // A $0 row means "included in the plan", not "free": leave it unpriced
  // rather than report the subscription spend as zero.
  assert.equal(resolveTariff('kimi-code-plan-global/kimi-k2', MON_OFF_PEAK), null);
  // A non-zero row in the same catalog is a real pay-per-use price.
  const paid = resolveTariff('tencent-token-plan/qwen-paid', MON_OFF_PEAK);
  assert.equal(paid?.provider, 'tencent-token-plan');
  assert.equal(paid?.entry.input, 1);
});

test('a bundled exact id is reachable after an inconsistent maker family', () => {
  snapshot({
    providers: {
      deepseek: {
        models: {
          'deepseek-flash': price('deepseek', 0.15, 0.6, 0.003, 0.15, {
            family: 'deepseek-flash',
            name: 'DeepSeek V4.1 Flash 1017',
          }),
          'deepseek-chat': price('deepseek', 0.29, 0.43, 0.03, 0.29, { family: 'deepseek-flash' }),
        },
      },
    },
  });
  // The maker rows disagree (0.15 vs 0.29), so family-consensus cannot price
  // it; the bundled exact id must still be tried.
  const resolved = resolveTariff('deepseek-v3-2', MON_OFF_PEAK);
  assert.equal(resolved?.provider, 'deepseek');
  assert.equal(resolved?.entry.input, 0.28);
});

test('a bundled old DeepSeek id keeps its standard rate in peak hours', () => {
  snapshot({
    providers: {
      deepseek: {
        models: {
          'deepseek-flash': price('deepseek', 0.15, 0.6, 0.003, 0.15, {
            family: 'deepseek-flash',
            name: 'DeepSeek V4.1 Flash 1017',
          }),
          'deepseek-chat': price('deepseek', 0.29, 0.43, 0.03, 0.29, { family: 'deepseek-flash' }),
        },
      },
    },
  });
  // 0.28/0.42 is the old standard rate, not an off-peak half: no ×2.
  const chat = resolveTariff('deepseek/deepseek-v3-2', MON_PEAK);
  assert.equal(chat?.entry.input, 0.28);
  assert.equal(chat?.factor, 1);
  assert.equal(resolveTariff('deepseek/deepseek-flash', MON_PEAK)?.factor, 2);
});

test('a v1 store keeps its overrides and demotes the flat snapshot to a last resort', () => {
  writeFileSync(
    pricingFilePath(),
    JSON.stringify({
      version: 1,
      fetchedAt: '2026-11-01T00:00:00.000Z',
      remote: {
        'vendor-flash': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
      },
      overrides: {
        'acme-custom': {
          model: 'acme-custom',
          inputPerMillion: 4,
          outputPerMillion: 8,
          cacheReadPerMillion: 4,
          cacheWritePerMillion: 4,
        },
      },
    }),
  );
  __reloadPricingForTests();

  const legacy = resolveTariff(RESOLD_FLASH, MON_PEAK);
  assert.equal(legacy?.basis, 'legacy');
  assert.equal(legacy?.provider, null);
  assert.equal(legacy?.factor, 1);
  assert.equal(resolveTariff('acme-custom', MON_PEAK)?.entry.input, 4);
  assert.match(pricingInfo().warning ?? '', /升级/);
});
