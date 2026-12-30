import assert from 'node:assert/strict';
import test from 'node:test';
import type { Field } from '../../web/src/components/settings/claude-code/schema.ts';
import { isSwitchOn, patchValue } from '../../web/src/components/settings/claude-code/values.ts';

function envSwitch(env: 'nonempty' | 'truthy'): Field {
  return { key: 'env.DISABLE_TELEMETRY', label: 'x', type: 'switch', env };
}

test('isSwitchOn keeps boolean switches and reads env values like the CLI', () => {
  assert.equal(isSwitchOn({ key: 'x', label: 'x', type: 'switch' }, true), true);
  assert.equal(isSwitchOn({ key: 'x', label: 'x', type: 'switch' }, false), false);
  assert.equal(isSwitchOn({ key: 'x', label: 'x', type: 'switch' }, '1'), false);

  // DISABLE_TELEMETRY / DISABLE_ERROR_REPORTING / NONESSENTIAL_TRAFFIC use
  // Boolean(value): even "0" disables.
  for (const value of ['1', '0', 'false', ' ']) {
    assert.equal(isSwitchOn(envSwitch('nonempty'), value), true, `${value} is non-empty`);
  }
  assert.equal(isSwitchOn(envSwitch('nonempty'), ''), false);
  assert.equal(isSwitchOn(envSwitch('nonempty'), undefined), false);

  // DISABLE_GROWTHBOOK / DISABLE_AUTOUPDATER only accept 1/true/yes/on.
  for (const value of ['1', 'true', 'TRUE', ' yes ', 'on']) {
    assert.equal(isSwitchOn(envSwitch('truthy'), value), true, `${value} is truthy`);
  }
  for (const value of ['0', 'false', 'off', '']) {
    assert.equal(isSwitchOn(envSwitch('truthy'), value), false, `${value} is not truthy`);
  }
});

test('an env switch patch preserves other entries and removes only its own key', () => {
  const base = { env: { FOO: 'bar', DISABLE_TELEMETRY: '1' } };
  assert.deepEqual(patchValue(base, { 'env.DISABLE_GROWTHBOOK': '1' }), {
    env: { FOO: 'bar', DISABLE_TELEMETRY: '1', DISABLE_GROWTHBOOK: '1' },
  });
  assert.deepEqual(patchValue(base, { 'env.DISABLE_TELEMETRY': null }), {
    env: { FOO: 'bar' },
  });
  assert.deepEqual(patchValue({ env: { DISABLE_TELEMETRY: '1' } }, { 'env.DISABLE_TELEMETRY': null }), {});
});
