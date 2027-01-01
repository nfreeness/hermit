import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mapSdkCapabilities, mapSkillNames, warmCapabilities } from './capabilities.js';

const fakeCli = path.resolve(import.meta.dirname, '../../../tests/fixtures/fake-claude-cli.mjs');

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

test('fast mode and Ultracode capabilities keep boolean reports and leave unknown absent', () => {
  const { models } = mapSdkCapabilities({
    models: [
      { value: 'a', supportsFastMode: true, supportsUltracode: true },
      { value: 'b', supportsFastMode: false, supportsUltracode: false },
      { value: 'c', supportsFastMode: 'yes' },
    ],
  });
  assert.equal(models[0]?.supportsFastMode, true);
  assert.equal(models[0]?.supportsUltracode, true);
  assert.equal('supportsUltracode' in models[1]!, true);
  assert.equal(models[1]?.supportsUltracode, false);
  // Fast mode follows the catalog's true-only contract; Ultracode stays
  // unknown until the settings probe answers.
  assert.equal('supportsFastMode' in models[1]!, false);
  assert.equal('supportsFastMode' in models[2]!, false);
  assert.equal('supportsUltracode' in models[2]!, false);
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

test('warm probe keeps the control channel open to read each model Ultracode availability', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-capabilities-warm-'));
  const project = path.join(root, 'project');
  const configDir = path.join(root, 'claude');
  mkdirSync(project);
  mkdirSync(configDir);
  writeFileSync(
    path.join(configDir, 'fake-claude.json'),
    JSON.stringify({
      models: [
        { value: 'a', displayName: 'A' },
        { value: 'b', displayName: 'B' },
      ],
      ultracodeAvailable: { a: true, b: false },
      fastMode: true,
    }),
  );
  const previousBin = process.env.CLAUDE_BIN;
  const previousConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_BIN = fakeCli;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    const result = await warmCapabilities(project, 10_000);
    assert.ok(result);
    const byValue = new Map(result.models.map((model) => [model.value, model]));
    assert.equal(byValue.get('a')?.supportsUltracode, true);
    assert.equal(byValue.get('b')?.supportsUltracode, false);
    assert.equal(byValue.get('a')?.defaultFastMode, true);
    assert.equal(byValue.get('b')?.defaultFastMode, true);
  } finally {
    if (previousBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = previousBin;
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousConfig;
    rmSync(root, { recursive: true, force: true });
  }
});
