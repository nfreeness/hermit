import assert from 'node:assert/strict';
import test from 'node:test';
import { isEffortLevel, isKnownEffortLevel, type EffortLevel, type ModelInfo } from '@hermit/protocol';
import {
  effortControl,
  effortControlValues,
  effortOptions,
  modelDefaultEffort,
  resolveEffort,
} from '../../web/src/utils/effort.ts';

const ALL: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const model = (patch: Partial<ModelInfo>): ModelInfo => ({
  value: 'test',
  displayName: 'Test',
  ...patch,
});

test('effort is an open runtime token; Claude Code still accepts only its five', () => {
  assert.equal(isEffortLevel('high'), true);
  assert.equal(isEffortLevel('minimal'), true);
  assert.equal(isEffortLevel('custom-high'), true);
  assert.equal(isEffortLevel(''), false);
  assert.equal(isEffortLevel('not a level'), false);
  assert.equal(isEffortLevel('x'.repeat(64)), false);
  assert.equal(isEffortLevel(null), false);
  assert.equal(isEffortLevel(42), false);
  assert.equal(isKnownEffortLevel('max'), true);
  assert.equal(isKnownEffortLevel('ultra'), false);
});

test('an unknown or default model keeps every level selectable', () => {
  assert.deepEqual(effortOptions(null), ALL);
  assert.deepEqual(effortOptions(undefined), ALL);
  assert.deepEqual(effortOptions(model({})), ALL);
  assert.deepEqual(effortOptions(model({ supportsEffort: true })), ALL);
});

test('a model that reports no effort hides the row', () => {
  assert.deepEqual(effortOptions(model({ supportsEffort: false })), []);
  // Explicit false wins over a stale level list from an older CLI.
  assert.deepEqual(effortOptions(model({ supportsEffort: false, supportedEffortLevels: ['low', 'high'] })), []);
});

test('reported levels are offered in the CLI order', () => {
  assert.deepEqual(effortOptions(model({ supportedEffortLevels: ['low', 'medium', 'high'] })), [
    'low',
    'medium',
    'high',
  ]);
  // supportsEffort may be missing while levels are present.
  assert.deepEqual(effortOptions(model({ supportedEffortLevels: ['high', 'max'] })), ['high', 'max']);
});

test('declared efforts win over the deprecated fields', () => {
  assert.deepEqual(
    effortOptions(
      model({
        efforts: [{ id: 'high' }, { id: 'max', label: 'Max' }],
        supportsEffort: false,
        supportedEffortLevels: ['low'],
      }),
    ),
    ['high', 'max'],
  );
});

test('an empty declared list means no levels; an absent list keeps the fallback', () => {
  // The runtime's catalog is not a declaration about one model: an absent list
  // is never filled by unioning sibling models. The picker renders that case as
  // unreported (current value only) rather than inventing levels.
  assert.deepEqual(effortOptions(model({ efforts: [] })), []);
  assert.deepEqual(effortOptions(model({})), ALL);
});

test('custom ids survive the utility; callers decide which values they can send', () => {
  assert.deepEqual(effortOptions(model({ efforts: [{ id: 'minimal' }, { id: 'auto' }] })), ['minimal', 'auto']);
});

test('preview keeps a supported level and ignores a null preference', () => {
  assert.equal(resolveEffort('high', ALL), 'high');
  assert.equal(resolveEffort(null, ALL), null);
  assert.equal(resolveEffort('high', []), null);
});

test('preview picks the nearest level and ties go to the higher one', () => {
  assert.equal(resolveEffort('xhigh', ['low', 'medium', 'high']), 'high');
  assert.equal(resolveEffort('max', ['low', 'medium', 'high']), 'high');
  assert.equal(resolveEffort('low', ['medium', 'high']), 'medium');
  assert.equal(resolveEffort('medium', ['low', 'high']), 'high');
  assert.equal(resolveEffort('xhigh', ['medium', 'max']), 'max');
  // Non-contiguous lists still use the display order, not list position.
  assert.equal(resolveEffort('medium', ['low', 'max']), 'low');
});

test('a runtime-only level previews within that runtime vocabulary', () => {
  assert.equal(resolveEffort('none', ['low', 'medium', 'high']), 'low');
  assert.equal(resolveEffort('ultra', ['low', 'medium', 'high', 'max']), 'max');
  // A level the display order does not know falls back to the highest offered.
  assert.equal(resolveEffort('turbo', ['low', 'high']), 'high');
  // The highest is by rank, not by position in a descending catalog.
  assert.equal(resolveEffort('turbo', ['high', 'low']), 'high');
  assert.equal(resolveEffort('turbo', ['ultra', 'max', 'xhigh', 'low']), 'ultra');
});

test('the control kind follows how many levels the model declares', () => {
  assert.deepEqual(effortControl(null), { kind: 'unreported', levels: [] });
  assert.deepEqual(effortControl(model({})), { kind: 'unreported', levels: [] });
  assert.deepEqual(effortControl(model({ efforts: [] })), { kind: 'unsupported', levels: [] });
  assert.deepEqual(effortControl(model({ supportsEffort: false })), { kind: 'unsupported', levels: [] });
  assert.deepEqual(effortControl(model({ efforts: [{ id: 'low' }] })), { kind: 'single', levels: ['low'] });
  assert.deepEqual(effortControl(model({ efforts: [{ id: 'low' }, { id: 'high' }] })), {
    kind: 'segments',
    levels: ['low', 'high'],
  });
  assert.equal(effortControl(model({ efforts: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] })).kind, 'slider');
  assert.equal(effortControl(model({ efforts: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id })) })).kind, 'slider');
  assert.equal(
    effortControl(model({ efforts: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => ({ id })) })).kind,
    'select',
  );
});

test('the control keeps the declared order and drops empty or repeated ids', () => {
  assert.deepEqual(effortControl(model({ efforts: [{ id: 'high' }, { id: 'low' }, { id: 'high' }, { id: '' }] })), {
    kind: 'segments',
    levels: ['high', 'low'],
  });
});

test('a declared list wins over the deprecated fields; without it they still answer', () => {
  assert.deepEqual(effortControl(model({ efforts: [{ id: 'minimal' }], supportedEffortLevels: ['low', 'high'] })), {
    kind: 'single',
    levels: ['minimal'],
  });
  assert.deepEqual(effortControl(model({ supportedEffortLevels: ['low', 'high'] })), {
    kind: 'segments',
    levels: ['low', 'high'],
  });
});

test('the declared default is used only when the model still offers it', () => {
  const efforted = model({
    efforts: [{ id: 'low' }, { id: 'high' }],
    defaultEffort: 'high',
  });
  assert.equal(modelDefaultEffort(efforted, ['low', 'high']), 'high');
  assert.equal(modelDefaultEffort(efforted, ['low']), null);
  assert.equal(modelDefaultEffort(model({ defaultEffort: 'high' }), ['low', 'high']), 'high');
  assert.equal(modelDefaultEffort(null, ['low']), null);
});

test('a control starts with 默认, and a single declared level stays selectable', () => {
  // 「默认」 is null (no override); the only level is still a real choice, so
  // selecting it sends exactly what the row shows.
  assert.deepEqual(effortControlValues(['only'], null), [null, 'only']);
  assert.deepEqual(effortControlValues([], null), [null]);
  assert.deepEqual(effortControlValues(['low', 'high'], null), [null, 'low', 'high']);
  assert.equal(effortControlValues(['only'], null)[1], 'only');
});

test('a current level the model no longer declares stays in the control', () => {
  // The next run still sends this value; dropping it would show 默认 while
  // sending the stale level.
  assert.deepEqual(effortControlValues(['low', 'high'], 'max'), [null, 'low', 'high', 'max']);
  assert.deepEqual(effortControlValues([], 'max'), [null, 'max']);
  // A declared value is not duplicated, and 默认 stays leftmost.
  assert.deepEqual(effortControlValues(['low', 'high'], 'high'), [null, 'low', 'high']);
});
