import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Harness } from './registry.js';

/**
 * Model lists belong to a runtime *and* a directory. The hello snapshot must
 * keep them apart: flattening by cwd lets a Codex session read Claude Code's
 * models (the bug this covers) and the other way around.
 *
 * `capabilities.ts` resolves its cache file from the state dir at import time.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-capabilities-cache-'));
process.env.HERMIT_STATE_DIR = stateDir;

const {
  allModelCaches,
  getCapabilities,
  mergeModelCapabilities,
  normalizeCacheFile,
  setCapabilities,
  warmAllCapabilities,
} = await import('./capabilities.js');
const { inventory, registerInventorySource } = await import('./inventory.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

/** The cache stores the resolved directory, and tmpdir is a symlink on macOS. */
const normalized = fs.realpathSync(stateDir);
const model = (value: string) => ({ value, displayName: value });
const cwd = stateDir;

test('the hello snapshot keys model lists by backend and directory', () => {
  setCapabilities(cwd, [model('claude-model')], [], [], 'claude-code');
  setCapabilities(cwd, [model('codex-model')], [], [], 'codex');

  const models = allModelCaches();
  assert.deepEqual(
    models[`claude-code|${normalized}`]?.map((entry) => entry.value),
    ['claude-model'],
  );
  assert.deepEqual(
    models[`codex|${normalized}`]?.map((entry) => entry.value),
    ['codex-model'],
  );
  // The directory alone is not a key any more.
  assert.equal(models[normalized], undefined);
});

test('getCapabilities reads the slot of the requested runtime only', () => {
  assert.equal(getCapabilities(cwd, 'codex').cwd, normalized);
  assert.deepEqual(
    getCapabilities(cwd, 'codex').models.map((entry) => entry.value),
    ['codex-model'],
  );
  assert.deepEqual(
    getCapabilities(cwd, 'claude-code').models.map((entry) => entry.value),
    ['claude-model'],
  );
});

/** Only the fields the warm-up loop reads; the rest of the contract is unused here. */
function fakeHarness(
  backend: 'claude-code' | 'codex',
  warm?: (dir: string) => Promise<unknown>,
  available = true,
): Harness {
  return {
    backend,
    warmCapabilities: warm,
    availability: () => ({ available }),
  } as unknown as Harness;
}

test('re-reported catalogs keep probe-only capability fields unless the report carries its own', () => {
  const merged = mergeModelCapabilities(
    [
      { value: 'a', displayName: 'A', supportsFastMode: true, defaultFastMode: true, supportsUltracode: true },
      { value: 'b', displayName: 'B', supportsUltracode: false },
      { value: 'gone', displayName: 'Gone', supportsUltracode: true },
    ],
    [
      { value: 'a', displayName: 'A', supportsFastMode: true },
      { value: 'b', displayName: 'B', supportsUltracode: true },
      { value: 'new', displayName: 'New' },
    ],
  );
  assert.deepEqual(merged, [
    { value: 'a', displayName: 'A', supportsFastMode: true, defaultFastMode: true, supportsUltracode: true },
    { value: 'b', displayName: 'B', supportsUltracode: true },
    { value: 'new', displayName: 'New' },
  ]);
});

test('warm-up covers every registered runtime and each directory once', async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-capabilities-warm-'));
  const calls: string[] = [];
  const harnesses = [
    fakeHarness('claude-code', async (dir) => {
      calls.push(`claude-code:${dir}`);
    }),
    fakeHarness('codex', async (dir) => {
      calls.push(`codex:${dir}`);
    }),
  ];

  await warmAllCapabilities([cwd, `${cwd}/`, other], harnesses);
  const dirs = [fs.realpathSync(cwd), fs.realpathSync(other)];
  assert.deepEqual(calls, [`claude-code:${dirs[0]}`, `codex:${dirs[0]}`, `claude-code:${dirs[1]}`, `codex:${dirs[1]}`]);
  fs.rmSync(other, { recursive: true, force: true });
});

test('warm-up skips a runtime without a warm path or with its CLI missing', async () => {
  const calls: string[] = [];
  await warmAllCapabilities(
    [cwd],
    [
      fakeHarness('claude-code'),
      fakeHarness(
        'codex',
        async () => {
          calls.push('codex');
        },
        false,
      ),
    ],
  );
  assert.deepEqual(calls, []);
});

test('one runtime failing does not stop another', async () => {
  const calls: string[] = [];
  await warmAllCapabilities(
    [cwd],
    [
      fakeHarness('claude-code', async () => {
        throw new Error('handshake failed');
      }),
      fakeHarness('codex', async () => {
        calls.push('codex');
      }),
    ],
  );
  assert.deepEqual(calls, ['codex']);
});

test('a runtime whose availability check throws is skipped', async () => {
  const calls: string[] = [];
  const broken = {
    backend: 'codex',
    availability: () => {
      throw new Error('cannot probe');
    },
    warmCapabilities: async () => {
      calls.push('codex');
    },
  } as unknown as Harness;
  await warmAllCapabilities([cwd], [broken, fakeHarness('claude-code', async () => calls.push('claude-code'))]);
  assert.deepEqual(calls, ['claude-code']);
});

test('the cache is written with its schema marker', () => {
  setCapabilities(cwd, [model('claude-model')], [], [], 'claude-code');
  const file = JSON.parse(fs.readFileSync(path.join(stateDir, 'models.json'), 'utf8')) as {
    schema?: unknown;
    entries?: Record<string, unknown>;
  };
  assert.equal(file.schema, 3);
  assert.ok(file.entries?.[`claude-code|${normalized}`]);
});

test('a pre-schema cache is keyed to Claude Code and carries no unknown slots', () => {
  const { entries, migrated } = normalizeCacheFile({
    '/work/a': {
      models: [
        { value: 'claude-opus', displayName: 'Opus', supportedEffortLevels: ['low', 'high'] },
        { value: 'claude-haiku', displayName: 'Haiku', supportsEffort: false },
        { value: 'claude-sonnet', displayName: 'Sonnet', efforts: [] },
      ],
      commands: [{ name: 'compact' }, { nope: true }],
      agents: [],
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    'other-runtime|/work/a': { models: [model('wrong')], commands: [], agents: [] },
    relative: { models: [], commands: [], agents: [] },
  });
  assert.equal(migrated, true);
  assert.deepEqual(Object.keys(entries), ['claude-code|/work/a']);
  const slot = entries['claude-code|/work/a'];
  assert.deepEqual(slot?.models[0]?.efforts, [
    { id: 'low', label: 'low' },
    { id: 'high', label: 'high' },
  ]);
  assert.deepEqual(slot?.models[1]?.efforts, []);
  assert.deepEqual(slot?.models[2]?.efforts, []);
  assert.deepEqual(
    slot?.commands.map((command) => command.name),
    ['compact'],
  );
});

test('a model that never reported efforts keeps them absent', () => {
  const { entries } = normalizeCacheFile({
    '/work/b': { models: [{ value: 'plain', displayName: 'Plain', supportsEffort: true }], commands: [], agents: [] },
  });
  assert.equal(entries['claude-code|/work/b']?.models[0]?.efforts, undefined);
});

test('explicitly unsupported wins over a stale level list', () => {
  // The old build read `supportsEffort` first; a cache holding both fields
  // must migrate to the same answer instead of flipping to the stale list.
  const { entries } = normalizeCacheFile({
    '/work/e': {
      models: [{ value: 'no-effort', displayName: 'No effort', supportsEffort: false, supportedEffortLevels: ['low'] }],
      commands: [],
      agents: [],
    },
  });
  assert.deepEqual(entries['claude-code|/work/e']?.models[0]?.efforts, []);
});

test('the current schema is a fixed point', () => {
  const value = {
    schema: 3,
    entries: {
      'codex|/work/c': {
        models: [{ value: 'gpt-5', displayName: 'GPT-5', efforts: [{ id: 'low', label: 'Low' }] }],
        commands: [],
        agents: [],
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    },
  };
  const first = normalizeCacheFile(value);
  assert.equal(first.migrated, false);
  assert.deepEqual(normalizeCacheFile({ schema: 3, entries: first.entries }), first);
});

test('a per-backend slot wins over the legacy directory key beside it', () => {
  const { entries } = normalizeCacheFile({
    '/work/d': { models: [model('old')], commands: [], agents: [] },
    'claude-code|/work/d': { models: [model('new')], commands: [], agents: [] },
  });
  assert.deepEqual(
    entries['claude-code|/work/d']?.models.map((entry) => entry.value),
    ['new'],
  );
});

test('a report without skills keeps the previous list', () => {
  const dir = path.join(stateDir, 'skills');
  setCapabilities(dir, [model('m')], [], [], 'claude-code', [{ name: 'kept' }]);
  // `commands_changed` style reports carry models/commands but no skills.
  setCapabilities(dir, [model('m')], [], [], 'claude-code');
  assert.deepEqual(
    getCapabilities(dir, 'claude-code').skills?.map((entry) => entry.name),
    ['kept'],
  );
});

test('a runtime inventory wins over the cached skill list', async () => {
  const dir = path.join(stateDir, 'inventory');
  setCapabilities(dir, [model('m')], [], [], 'codex', [{ name: 'cached' }]);
  registerInventorySource({
    backend: 'codex',
    fingerprint: () => 'test',
    async read() {
      return { skills: [{ name: 'from-inventory', source: 'runtime' }], commands: [] };
    },
  });
  await inventory.read('codex', dir);
  // Both the extension page and `/api/capabilities` project this same snapshot.
  assert.deepEqual(
    getCapabilities(dir, 'codex').skills?.map((entry) => entry.name),
    ['from-inventory'],
  );
});
