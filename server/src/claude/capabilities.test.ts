import assert from 'node:assert/strict';
import test from 'node:test';
import { mapSdkCapabilities, mapSkillNames } from './capabilities.js';

test('model effort capabilities keep true and false', () => {
  const { models } = mapSdkCapabilities({
    models: [
      { value: 'a', displayName: 'A', supportsEffort: true },
      { value: 'b', displayName: 'B', supportsEffort: false },
    ],
  });
  assert.equal(models[0]?.supportsEffort, true);
  assert.equal(models[1]?.supportsEffort, false);
  // A missing flag stays missing instead of becoming false.
  assert.equal('supportsEffort' in models[0]!, true);
  const unknown = mapSdkCapabilities({ models: [{ value: 'c' }] }).models[0]!;
  assert.equal('supportsEffort' in unknown, false);
});

test('supported effort levels are dual-written: efforts keeps the raw order, the old field stays known-only', () => {
  const [model] = mapSdkCapabilities({
    models: [
      {
        value: 'a',
        supportedEffortLevels: ['high', 'low', 'high', 'bogus', null, 'max'],
      },
    ],
  }).models;
  assert.deepEqual(model?.efforts, [
    { id: 'high', label: 'high' },
    { id: 'low', label: 'low' },
    { id: 'bogus', label: 'bogus' },
    { id: 'max', label: 'max' },
  ]);
  assert.deepEqual(model?.supportedEffortLevels, ['high', 'low', 'max']);
});

test('an empty reported list means no levels in both fields', () => {
  const [model] = mapSdkCapabilities({
    models: [{ value: 'a', supportedEffortLevels: [] }],
  }).models;
  assert.deepEqual(model?.efforts, []);
  assert.deepEqual(model?.supportedEffortLevels, []);
});

test('a non-array level list is dropped instead of guessed', () => {
  const [model] = mapSdkCapabilities({
    models: [{ value: 'a', supportedEffortLevels: 'high' }],
  }).models;
  assert.equal('supportedEffortLevels' in model!, false);
  assert.equal('efforts' in model!, false);
});

test('adaptive thinking is mapped only when the CLI reports a boolean', () => {
  const { models } = mapSdkCapabilities({
    models: [
      { value: 'a', supportsAdaptiveThinking: true },
      { value: 'b', supportsAdaptiveThinking: false },
      { value: 'c', supportsAdaptiveThinking: 'yes' },
    ],
  });
  assert.equal(models[0]?.supportsAdaptiveThinking, true);
  assert.equal(models[1]?.supportsAdaptiveThinking, false);
  assert.equal('supportsAdaptiveThinking' in models[2]!, false);
});

test('command aliases are validated and deduped; an empty list is dropped', () => {
  const { commands } = mapSdkCapabilities({
    commands: [
      { name: 'code-review', aliases: ['review', 'review', '', 3] },
      { name: 'plain' },
      { name: 'empty', aliases: [] },
    ],
  });
  assert.deepEqual(commands[0]?.aliases, ['review']);
  assert.equal('aliases' in commands[1]!, false);
  assert.equal('aliases' in commands[2]!, false);
});

test('init skill names are deduped and projected to the shared shape', () => {
  assert.deepEqual(mapSkillNames(['release', 'release', '', 3, 'verify']), [
    { name: 'release', source: 'runtime', enabled: true, userInvocable: true, modelInvocable: true },
    { name: 'verify', source: 'runtime', enabled: true, userInvocable: true, modelInvocable: true },
  ]);
});
