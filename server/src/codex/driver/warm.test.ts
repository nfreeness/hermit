import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-warm-'));
process.env.HERMIT_STATE_DIR = path.join(dir, 'state');

const { warmCodexCapabilities } = await import('./warm.js');
const { getCapabilities } = await import('../../agent/capabilities.js');

function project(name: string): string {
  const cwd = path.join(dir, name);
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a successful warm-up writes the codex cache for that project only', async () => {
  const cwd = project('a');
  let calls = 0;
  const models = [{ value: 'gpt-test', displayName: 'GPT Test' }];
  const result = await warmCodexCapabilities(cwd, async (asked) => {
    calls += 1;
    // The warm-up runs in the canonical path (macOS temp dirs are symlinked).
    assert.equal(fs.realpathSync(asked), fs.realpathSync(cwd));
    return { models, commands: [], agents: [] };
  });
  assert.equal(calls, 1);
  assert.deepEqual(result?.models, models);
  assert.deepEqual(getCapabilities(cwd, 'codex').models, models);
  // The cache is per backend: a Codex list never answers for Claude Code.
  assert.deepEqual(getCapabilities(cwd, 'claude-code').models, []);
});

test('a failed process degrades to null instead of failing the caller', async () => {
  const cwd = project('b');
  const result = await warmCodexCapabilities(cwd, async () => {
    throw new Error('codex app-server could not start');
  });
  assert.equal(result, null);
  assert.deepEqual(getCapabilities(cwd, 'codex').models, []);
});

test('concurrent warm-ups for one project share one process', async () => {
  const cwd = project('c');
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const load = async () => {
    calls += 1;
    await gate;
    return { models: [{ value: 'gpt-test', displayName: 'GPT Test' }], commands: [], agents: [] };
  };
  const first = warmCodexCapabilities(cwd, load);
  // The same directory spelled with a redundant segment resolves to one key.
  const second = warmCodexCapabilities(path.join(dir, 'c', '.'), load);
  assert.equal(calls, 1);
  release();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(one, two);
  assert.equal(getCapabilities(cwd, 'codex').models.length, 1);
});

test('a missing project directory never spawns the runtime', async () => {
  let calls = 0;
  const result = await warmCodexCapabilities(path.join(dir, 'missing'), async () => {
    calls += 1;
    return { models: [], commands: [], agents: [] };
  });
  assert.equal(result, null);
  assert.equal(calls, 0);
});
