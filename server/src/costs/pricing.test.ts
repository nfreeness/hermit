import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';

// Pricing reads its cache from STATE_DIR; keep the developer's file out of it.
process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-pricing-'));

const { resolvePrice, __resetPricingForTests, __setRemotePricesForTests } = await import('./pricing.js');

beforeEach(() => {
  __resetPricingForTests();
});

test('provider prefixes and [1m] resolve to the base model', () => {
  __setRemotePricesForTests({
    'deepseek-v4.1-flash': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
  });

  const direct = resolvePrice('deepseek-v4.1-flash');
  const prefixed = resolvePrice('workbuddy-ai/deepseek-v4.1-flash[1m]');
  assert.equal(prefixed?.key, 'deepseek-v4.1-flash');
  assert.deepEqual(
    { input: prefixed?.input, output: prefixed?.output },
    { input: direct?.input, output: direct?.output },
  );
});

test('a free variant does not overwrite the paid model price', () => {
  __setRemotePricesForTests({
    'deepseek-v4': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
    'deepseek-v4:free': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });

  assert.equal(resolvePrice('deepseek-v4')?.input, 0.3);
  assert.equal(resolvePrice('deepseek-v4:free')?.input, 0);
});

test('an unknown model has no price', () => {
  __setRemotePricesForTests({
    'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  });

  assert.equal(resolvePrice('acme-unknown-9'), null);
});

test('only Claude ids may match a dated snapshot by prefix', () => {
  __setRemotePricesForTests({
    'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    'deepseek-v4': { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
  });

  assert.equal(resolvePrice('claude-haiku-4-5-20251001')?.key, 'claude-haiku-4-5');
  assert.equal(resolvePrice('deepseek-v4-turbo'), null);
});
