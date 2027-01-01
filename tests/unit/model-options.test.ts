import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelInfo } from '@hermit/protocol';
import {
  resolveFastMode,
  resolveUltracode,
  resolveUltracodeAvailability,
  supportsFastMode,
  supportsUltracode,
} from '../../web/src/utils/model-options.ts';

const model = (patch: Partial<ModelInfo>): ModelInfo => ({
  value: 'test',
  displayName: 'Test',
  ...patch,
});

test('fast mode capability comes from the runtime catalog flag', () => {
  assert.equal(supportsFastMode(model({ supportsFastMode: true })), true);
  assert.equal(supportsFastMode(model({ supportsFastMode: false })), false);
  assert.equal(supportsFastMode(model({})), false);
  assert.equal(supportsFastMode(null), false);
});

test('ultracode capability comes from the probed per-model flag', () => {
  assert.equal(supportsUltracode(model({ supportsUltracode: true })), true);
  assert.equal(supportsUltracode(model({ supportsUltracode: false })), false);
  assert.equal(supportsUltracode(model({})), false);
  assert.equal(supportsUltracode(undefined), false);
});

test('a live Ultracode report wins over the cached probe', () => {
  assert.equal(resolveUltracodeAvailability(model({}), true), true);
  assert.equal(resolveUltracodeAvailability(model({ supportsUltracode: true }), false), false);
  assert.equal(resolveUltracodeAvailability(model({ supportsUltracode: true }), undefined), true);
  assert.equal(resolveUltracodeAvailability(model({}), undefined), false);
});

test('a choice wins over the observed value, but only on a capable model', () => {
  const fast = model({ supportsFastMode: true });
  const slow = model({});
  assert.equal(resolveFastMode(fast, true, false), true);
  assert.equal(resolveFastMode(fast, false, true), false);
  assert.equal(resolveFastMode(fast, null, true), true);
  assert.equal(resolveFastMode(fast, null, undefined), false);
  assert.equal(resolveFastMode(slow, true, true), false);
});

test('without a choice or observed value the CLI default decides fast mode', () => {
  const fastByDefault = model({ supportsFastMode: true, defaultFastMode: true });
  const fast = model({ supportsFastMode: true, defaultFastMode: false });
  assert.equal(resolveFastMode(fastByDefault, null, undefined), true);
  assert.equal(resolveFastMode(fastByDefault, false, undefined), false);
  assert.equal(resolveFastMode(fastByDefault, null, false), false);
  assert.equal(resolveFastMode(fast, null, undefined), false);
  assert.equal(resolveFastMode(model({ defaultFastMode: true }), null, undefined), false);
});

test('ultracode resolves the same way and never shows on an unsupported model', () => {
  const capable = model({ supportsUltracode: true });
  const incapable = model({});
  assert.equal(resolveUltracode(capable, true, false), true);
  assert.equal(resolveUltracode(capable, false, true), false);
  assert.equal(resolveUltracode(capable, null, true), true);
  assert.equal(resolveUltracode(capable, null, undefined), false);
  assert.equal(resolveUltracode(incapable, true, true), false);
  assert.equal(resolveUltracode(incapable, true, true, true), true);
});
