import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AppConfig } from './config.js';

// The config module resolves its paths at import time, so point it at a fresh
// state directory before loading it.
const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-config-selection-'));
process.env.HERMIT_STATE_DIR = dir;
process.env.HERMIT_CONFIG_FILE = path.join(dir, 'config.json');
process.env.HERMIT_LOG_FILE = path.join(dir, 'server.log');

const { applyPreferencesPatch, getPreferences, loadConfig, saveConfig } = await import('./config.js');
const CONFIG_FILE = path.join(dir, 'config.json');

function reset(extra: Partial<AppConfig> = {}): void {
  writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [], ...extra }));
}

test('a config written before per-backend memory migrates on read', () => {
  reset({ lastModel: 'claude-opus-5-5', lastEffort: 'high' });
  const preferences = getPreferences();
  assert.equal(preferences.lastBackend, 'claude-code');
  assert.deepEqual(preferences.lastSelection, {
    'claude-code': { model: 'claude-opus-5-5', effort: 'high' },
  });
  assert.deepEqual(preferences.pinnedBackends, []);
});

test('an explicit selection is not overwritten by the legacy fallback', () => {
  reset({
    lastModel: 'legacy-model',
    lastEffort: 'low',
    lastSelection: { codex: { model: 'gpt-5', effort: 'custom-high' } },
  });
  const preferences = getPreferences();
  assert.equal(preferences.lastSelection?.['claude-code'], undefined);
  assert.deepEqual(preferences.lastSelection, { codex: { model: 'gpt-5', effort: 'custom-high' } });
});

test('unknown backends, malformed entries and invalid efforts are dropped', () => {
  reset({
    lastSelection: {
      'some-other-runtime': { model: 'x' },
      codex: { model: 'gpt-5', effort: '' },
      'claude-code': { effort: null },
    },
    pinnedBackends: ['codex', 'codex', 'nope'],
  } as Partial<AppConfig>);
  const preferences = getPreferences();
  assert.deepEqual(preferences.lastSelection, {
    codex: { model: 'gpt-5' },
    'claude-code': { effort: null },
  });
  assert.deepEqual(preferences.pinnedBackends, ['codex']);
});

test('writing a selection keeps the Claude Code compatibility fields in sync', () => {
  reset({ lastModel: 'old', lastEffort: 'low' });
  const config = loadConfig();
  applyPreferencesPatch(config, {
    lastBackend: 'codex',
    lastSelection: { 'claude-code': { model: 'claude-opus-5-5', effort: 'high' } },
  });
  saveConfig(config);
  const preferences = getPreferences();
  assert.equal(preferences.lastBackend, 'codex');
  assert.equal(preferences.lastModel, 'claude-opus-5-5');
  assert.equal(preferences.lastEffort, 'high');
  assert.deepEqual(preferences.lastSelection, {
    'claude-code': { model: 'claude-opus-5-5', effort: 'high' },
  });
});

test('a custom effort cannot be spelled in lastEffort but is kept in the selection', () => {
  reset({});
  const config = loadConfig();
  applyPreferencesPatch(config, {
    lastSelection: { 'claude-code': { model: 'claude-opus-5-5', effort: 'custom-high' } },
  });
  saveConfig(config);
  const preferences = getPreferences();
  assert.equal(preferences.lastSelection?.['claude-code']?.effort, 'custom-high');
  assert.equal(preferences.lastEffort, null);
});

test('writing the legacy fields updates the stored Claude Code selection', () => {
  reset({ lastSelection: { codex: { model: 'gpt-5', effort: 'medium' } } });
  const config = loadConfig();
  applyPreferencesPatch(config, { lastModel: 'claude-sonnet-5-5', lastEffort: 'medium' });
  saveConfig(config);
  const preferences = getPreferences();
  assert.deepEqual(preferences.lastSelection, {
    codex: { model: 'gpt-5', effort: 'medium' },
    'claude-code': { model: 'claude-sonnet-5-5', effort: 'medium' },
  });
});

test('writing another runtime keeps the legacy fields when Claude Code has no entry', () => {
  reset({
    lastModel: 'claude-opus-5-5',
    lastEffort: 'high',
    lastSelection: { codex: { model: 'gpt-5', effort: 'medium' } },
  });
  const config = loadConfig();
  applyPreferencesPatch(config, { lastSelection: { codex: { model: 'gpt-5.1', effort: 'low' } } });
  saveConfig(config);
  const preferences = getPreferences();
  assert.equal(preferences.lastModel, 'claude-opus-5-5');
  assert.equal(preferences.lastEffort, 'high');
  assert.deepEqual(preferences.lastSelection, { codex: { model: 'gpt-5.1', effort: 'low' } });
});

test('migration and writes are idempotent', () => {
  reset({ lastModel: 'claude-opus-5-5', lastEffort: 'high' });
  const first = getPreferences();
  assert.deepEqual(getPreferences(), first);

  const config = loadConfig();
  applyPreferencesPatch(config, { lastSelection: first.lastSelection, lastBackend: first.lastBackend });
  saveConfig(config);
  const afterFirstWrite = getPreferences();
  const again = loadConfig();
  applyPreferencesPatch(again, {
    lastSelection: afterFirstWrite.lastSelection,
    lastBackend: afterFirstWrite.lastBackend,
  });
  saveConfig(again);
  const { preferencesRevision: _firstRevision, ...firstStable } = afterFirstWrite;
  const { preferencesRevision: _secondRevision, ...secondStable } = getPreferences();
  assert.deepEqual(secondStable, firstStable);
});

test('pinned backends are capped at two distinct runtimes', () => {
  reset({});
  const config = loadConfig();
  applyPreferencesPatch(config, { pinnedBackends: ['claude-code', 'codex', 'claude-code'] });
  saveConfig(config);
  assert.deepEqual(getPreferences().pinnedBackends, ['claude-code', 'codex']);
});
