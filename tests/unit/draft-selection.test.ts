import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelInfo, Preferences } from '@hermit/protocol';
import { resolveDraftBackend, resolveDraftSelection } from '../../web/src/utils/draft-selection.ts';

const backends = [
  { backend: 'claude-code' as const, available: true },
  { backend: 'codex' as const, available: true },
];

const models: ModelInfo[] = [
  {
    value: 'default',
    displayName: 'Default (recommended)',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'].map((id) => ({ id })),
  },
  { value: 'claude-opus-5-5', displayName: 'Opus 5.5' },
  {
    value: 'gpt-5',
    displayName: 'GPT-5',
    efforts: [{ id: 'low' }, { id: 'custom-high' }],
    defaultEffort: 'custom-high',
  },
  {
    value: 'gpt-5-mini',
    displayName: 'GPT-5 mini',
    efforts: [{ id: 'low' }],
  },
];

test('a new draft keeps the last runtime when this machine can run it', () => {
  assert.equal(resolveDraftBackend({ lastBackend: 'codex' }, backends), 'codex');
  assert.equal(
    resolveDraftBackend({ lastBackend: 'codex' }, [
      { backend: 'claude-code', available: true },
      { backend: 'codex', available: false },
    ]),
    'claude-code',
  );
  assert.equal(resolveDraftBackend(null, backends), 'claude-code');
});

test('an unavailable last runtime falls back to the first available one', () => {
  assert.equal(resolveDraftBackend({ lastBackend: 'claude-code' }, [{ backend: 'codex', available: true }]), 'codex');
});

test('the remembered model is kept when the runtime still offers it', () => {
  const preferences: Preferences = {
    lastBackend: 'codex',
    lastSelection: { codex: { model: 'gpt-5', effort: 'custom-high' } },
  };
  assert.deepEqual(resolveDraftSelection(preferences, 'codex', models), {
    model: 'gpt-5',
    effort: 'custom-high',
  });
});

test('a disappeared model falls back to the account default', () => {
  const preferences: Preferences = {
    defaultModel: 'gpt-5-mini',
    lastSelection: { codex: { model: 'gpt-retired', effort: 'low' } },
  };
  assert.deepEqual(resolveDraftSelection(preferences, 'codex', models), {
    model: 'gpt-5-mini',
    effort: 'low',
  });
});

test('an effort the model no longer declares falls back to its default', () => {
  const preferences: Preferences = {
    lastSelection: { codex: { model: 'gpt-5-mini', effort: 'custom-high' } },
  };
  assert.deepEqual(resolveDraftSelection(preferences, 'codex', models), {
    model: 'gpt-5-mini',
    effort: null,
  });
});

test('the model default applies when no effort was remembered', () => {
  const preferences: Preferences = { lastSelection: { codex: { model: 'gpt-5' } } };
  assert.deepEqual(resolveDraftSelection(preferences, 'codex', models), {
    model: 'gpt-5',
    effort: 'custom-high',
  });
});

test('the legacy Claude Code fields are read only for Claude Code', () => {
  const preferences: Preferences = { lastModel: 'claude-opus-5-5', lastEffort: 'high' };
  // The model is still remembered; a level on a model that reports no effort
  // list is dropped, because unreported means "the runtime decides".
  assert.deepEqual(resolveDraftSelection(preferences, 'claude-code', models), {
    model: 'claude-opus-5-5',
    effort: null,
  });
  // A Claude id must not leak into another runtime; with no memory it gets no
  // explicit model or effort and the runtime's own default applies.
  assert.deepEqual(resolveDraftSelection(preferences, 'codex', models), { model: null, effort: null });
});

test('an unsupported model never restores a remembered level', () => {
  const unsupported: ModelInfo[] = [{ value: 'plain', displayName: 'Plain', efforts: [] }];
  const preferences: Preferences = { lastSelection: { codex: { model: 'plain', effort: 'high' } } };
  assert.deepEqual(resolveDraftSelection(preferences, 'codex', unsupported), { model: 'plain', effort: null });
});

test('the default model restores the effort its catalog row declares', () => {
  // The picker validates levels against the runtime's own default row when no
  // explicit model is chosen; restore must read the same row.
  const preferences: Preferences = {
    lastBackend: 'claude-code',
    lastSelection: { 'claude-code': { model: null, effort: 'high' } },
  };
  assert.deepEqual(resolveDraftSelection(preferences, 'claude-code', models), { model: null, effort: 'high' });
});

test('a default-model effort outside the default row falls back like any model', () => {
  const defaulted: ModelInfo[] = [
    {
      value: 'default',
      displayName: 'Default',
      efforts: [{ id: 'low' }, { id: 'high' }],
      defaultEffort: 'high',
    },
  ];
  const preferences: Preferences = {
    lastSelection: { 'claude-code': { model: null, effort: 'max' } },
  };
  assert.deepEqual(resolveDraftSelection(preferences, 'claude-code', defaulted), {
    model: null,
    effort: 'high',
  });
});

test('without a default row the remembered level stays unvalidated', () => {
  const explicitOnly: ModelInfo[] = [{ value: 'gpt-5', displayName: 'GPT-5', efforts: [{ id: 'low' }] }];
  const preferences: Preferences = { lastSelection: { codex: { model: null, effort: 'low' } } };
  assert.deepEqual(resolveDraftSelection(preferences, 'codex', explicitOnly), { model: null, effort: null });
});

test('a remembered bare model id keeps the offered window variant', () => {
  const windowed: ModelInfo[] = [
    { value: 'default', displayName: 'Default' },
    { value: 'vendor/model[1m]', displayName: 'model', efforts: [{ id: 'high' }] },
  ];
  const preferences: Preferences = {
    lastSelection: { 'claude-code': { model: 'vendor/model', effort: 'high' } },
  };
  assert.deepEqual(resolveDraftSelection(preferences, 'claude-code', windowed), {
    model: 'vendor/model[1m]',
    effort: 'high',
  });
});

test('fast mode and Ultracode choices survive only on models that declare them', () => {
  const capable: ModelInfo[] = [
    { value: 'both', displayName: 'Both', supportsFastMode: true, supportsUltracode: true },
    { value: 'fast', displayName: 'Fast', supportsFastMode: true },
    { value: 'plain', displayName: 'Plain' },
  ];
  const preferences: Preferences = {
    lastSelection: { 'claude-code': { model: 'both', effort: null, fastMode: true, ultracode: false } },
  };
  assert.deepEqual(resolveDraftSelection(preferences, 'claude-code', capable), {
    model: 'both',
    effort: null,
    fastMode: true,
    ultracode: false,
  });
  const fastOnly: Preferences = {
    lastSelection: { 'claude-code': { model: 'fast', effort: null, fastMode: true, ultracode: true } },
  };
  assert.deepEqual(resolveDraftSelection(fastOnly, 'claude-code', capable), {
    model: 'fast',
    effort: null,
    fastMode: true,
  });
  const plain: Preferences = {
    lastSelection: { 'claude-code': { model: 'plain', effort: null, fastMode: true, ultracode: true } },
  };
  assert.deepEqual(resolveDraftSelection(plain, 'claude-code', capable), {
    model: 'plain',
    effort: null,
  });
});
