import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCodexCapabilities, mapCodexModels } from './capabilities.js';

test('model entries keep their id, display name and effort levels', () => {
  const models = mapCodexModels([
    {
      id: 'gpt-5-codex',
      model: 'gpt-5-codex',
      displayName: 'GPT-5 Codex',
      description: 'long-running coding',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: '' },
        { reasoningEffort: 'high', description: '' },
        { reasoningEffort: 'minimal', description: '' },
      ],
    },
  ]);
  assert.deepEqual(models, [
    {
      value: 'gpt-5-codex',
      displayName: 'GPT-5 Codex',
      description: 'long-running coding',
      efforts: [{ id: 'low' }, { id: 'high' }, { id: 'minimal' }],
      supportsEffort: true,
      supportedEffortLevels: ['low', 'high'],
    },
  ]);
});

test('custom efforts keep their ids and display names; the old field stays known-only', () => {
  const [model] = mapCodexModels([
    {
      id: 'custom-model',
      supportedReasoningEfforts: [
        { reasoningEffort: 'minimal', displayName: 'Minimal' },
        { reasoningEffort: 'auto' },
        { reasoningEffort: 'custom-high', displayName: 'Custom High' },
        { reasoningEffort: 'minimal', displayName: 'Duplicate' },
      ],
      defaultReasoningEffort: 'auto',
    },
  ]);
  assert.deepEqual(model?.efforts, [
    { id: 'minimal', label: 'Minimal' },
    { id: 'auto' },
    { id: 'custom-high', label: 'Custom High' },
  ]);
  assert.equal('supportedEffortLevels' in model!, false);
  assert.equal(model?.defaultEffort, 'auto');
  // The deprecated signal follows the known-only list, so a client that
  // predates `efforts` keeps its current behavior.
  assert.equal(model?.supportsEffort, false);
});

test('an empty effort list means unsupported, while a missing list stays unreported', () => {
  const [empty, missing] = mapCodexModels([{ id: 'empty', supportedReasoningEfforts: [] }, { id: 'missing' }]);
  assert.deepEqual(empty?.efforts, []);
  assert.equal(empty?.supportsEffort, false);
  assert.equal('supportedEffortLevels' in empty!, false);
  assert.equal('efforts' in missing!, false);
  assert.equal('supportsEffort' in missing!, false);
  assert.equal('defaultEffort' in missing!, false);
});

test('hidden entries are left out and a missing id falls back to the model name', () => {
  const models = mapCodexModels([
    { id: 'hidden', model: 'hidden', hidden: true },
    { model: 'visible', displayName: 'Visible' },
  ]);
  assert.deepEqual(models, [{ value: 'visible', displayName: 'Visible' }]);
});

test('the capability load accepts the catalog envelopes the runtime uses', async () => {
  const requested: string[] = [];
  const client = {
    async request<T>(method: string, params?: unknown): Promise<T> {
      requested.push(`${method}:${JSON.stringify(params)}`);
      return { data: [{ id: 'm1', displayName: 'M1' }], nextCursor: null } as T;
    },
  };
  const payload = await loadCodexCapabilities(client);
  assert.deepEqual(payload, {
    models: [{ value: 'm1', displayName: 'M1' }],
    commands: [],
    agents: [],
  });
  assert.deepEqual(requested, ['model/list:{}']);
});

test('a paginated catalog is followed to the end', async () => {
  const seen: unknown[] = [];
  const pages = [
    { data: [{ id: 'a' }], nextCursor: 'next' },
    { data: [{ id: 'b' }], nextCursor: null },
  ];
  const client = {
    async request<T>(_method: string, params?: unknown): Promise<T> {
      seen.push(params);
      return pages[seen.length - 1] as T;
    },
  };
  const payload = await loadCodexCapabilities(client);
  assert.deepEqual(
    payload.models.map((model) => model.value),
    ['a', 'b'],
  );
  assert.deepEqual(seen, [{}, { cursor: 'next' }]);
});
