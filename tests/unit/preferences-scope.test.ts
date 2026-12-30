import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APPEARANCE_LIMITS,
  DEFAULT_APPEARANCE,
  DEFAULT_DISPLAY,
  DEFAULT_NOTIFICATIONS,
  applyShortcutPatch,
  splitPreferences,
  type AccountPreferences,
  type DeviceDefaults,
  type Preferences,
  type ShortcutPatch,
} from '@hermit/protocol';
import { PREFERENCE_SCOPES } from '../../web/src/prefs/scope.ts';

/**
 * Runtime key lists stay exhaustive through the `Record` types: adding a field
 * to either side of the split fails typecheck until it is registered here.
 */
const ACCOUNT_KEYS: Record<keyof AccountPreferences, true> = {
  defaultModel: true,
  lastModel: true,
  lastBackend: true,
  lastSelection: true,
  pinnedBackends: true,
  lastEffort: true,
  lastPermissionMode: true,
  defaultSystemPromptIds: true,
  shortcuts: true,
  projectOrder: true,
  pinnedOrder: true,
  sessionSortMode: true,
  projectSessionOrder: true,
  sidebarSections: true,
  sidebarBlockOrder: true,
  sidebarNavOrder: true,
  sidebarNavHidden: true,
  preferencesRevision: true,
  preferencesEpoch: true,
  projectVisibility: true,
  hiddenProjects: true,
  projectMerges: true,
};

const DEVICE_KEYS: Record<keyof DeviceDefaults, true> = {
  appearance: true,
  display: true,
  notifications: true,
  primaryNumberShortcutTarget: true,
};

test('canonical appearance defaults and limits are consistent', () => {
  assert.deepEqual(DEFAULT_APPEARANCE, {
    themeFamily: 'graphite',
    themeMode: 'light',
    uiFontSize: 14,
    codeFontSize: 12,
  });
  assert.deepEqual(APPEARANCE_LIMITS.uiFontSize, { min: 11, max: 16, default: 14 });
  assert.deepEqual(APPEARANCE_LIMITS.codeFontSize, { min: 8, max: 24, default: 12 });
  assert.equal(DEFAULT_DISPLAY.timeline, 'standard');
  assert.equal(DEFAULT_NOTIFICATIONS.sound, true);
});

test('splitPreferences separates account fields from device defaults', () => {
  const next: Preferences = {
    defaultModel: 'sonnet',
    lastModel: 'opus',
    lastBackend: 'codex',
    lastSelection: { codex: { model: 'gpt-5', effort: 'high' } },
    pinnedBackends: ['claude-code', 'codex'],
    lastEffort: 'high',
    lastPermissionMode: 'plan',
    defaultSystemPromptIds: { 'claude-code': 'none' },
    appearance: DEFAULT_APPEARANCE,
    display: DEFAULT_DISPLAY,
    notifications: DEFAULT_NOTIFICATIONS,
    primaryNumberShortcutTarget: 'tabs',
    shortcuts: { 'session.new': null },
    projectOrder: ['/a'],
    pinnedOrder: ['s1'],
    sessionSortMode: 'manual',
    projectSessionOrder: { '/a': ['s1'] },
    sidebarSections: [{ id: 'todo', name: 'Todo', sessionIds: ['s2'] }],
    sidebarBlockOrder: ['@pinned', 'todo', '@projects'],
    sidebarNavOrder: ['extensions', 'costs', 'remote'],
    sidebarNavHidden: ['remote'],
    preferencesRevision: 3,
    preferencesEpoch: 'epoch-1',
    projectVisibility: 'all',
    hiddenProjects: ['/hidden'],
    projectMerges: [{ from: '/worktree', to: '/repo' }],
    configRecovery: {
      detectedAt: '2026-01-01T00:00:00.000Z',
      externalHash: 'abc',
      adoptable: true,
      reason: 'external_change',
    },
  };

  const { account, device } = splitPreferences(next);
  assert.ok(account);
  for (const key of Object.keys(ACCOUNT_KEYS) as (keyof AccountPreferences)[]) {
    assert.ok(key in account, `account keeps ${key}`);
  }
  for (const key of Object.keys(DEVICE_KEYS) as (keyof DeviceDefaults)[]) {
    assert.ok(!(key in account), `account drops ${key}`);
    assert.ok(key in device, `device receives ${key}`);
  }
  assert.equal('configRecovery' in account, false);
  assert.equal('configRecovery' in device, false);
  assert.equal(
    PREFERENCE_SCOPES.some((entry) => entry.key === 'configRecovery'),
    false,
  );
  assert.equal(account.projectVisibility, 'all');
  assert.deepEqual(account.projectMerges, [{ from: '/worktree', to: '/repo' }]);
  assert.equal(account.lastEffort, 'high');
  assert.equal(device.primaryNumberShortcutTarget, 'tabs');
});

test('splitPreferences handles null and missing device fields', () => {
  assert.deepEqual(splitPreferences(null), { account: null, device: {} });
  const { account, device } = splitPreferences({ defaultModel: 'sonnet' });
  assert.deepEqual(account, { defaultModel: 'sonnet' });
  assert.deepEqual(device, {});
});

test('every (key, part) is registered exactly once', () => {
  const seen = new Set<string>();
  for (const entry of PREFERENCE_SCOPES) {
    const id = `${entry.key}.${entry.part}`;
    assert.ok(!seen.has(id), `duplicate scope entry: ${id}`);
    seen.add(id);
    assert.ok(
      entry.scope === 'account' || entry.scope === 'device' || entry.scope === 'window',
      `invalid scope for ${id}`,
    );
  }
});

test('all account and device fields have a scope entry', () => {
  const byKey = new Map<string, (typeof PREFERENCE_SCOPES)[number]>();
  for (const entry of PREFERENCE_SCOPES) {
    if (entry.part === 'default') byKey.set(entry.key, entry);
  }
  for (const key of Object.keys(ACCOUNT_KEYS)) {
    assert.equal(byKey.get(key)?.scope, 'account', `missing account scope for ${key}`);
  }
  for (const key of Object.keys(DEVICE_KEYS)) {
    assert.equal(byKey.get(key)?.scope, 'device', `missing device scope for ${key}`);
  }
});

test('shortcut patch expresses set, remove, replace and clear', () => {
  const patch: ShortcutPatch = {
    set: { 'session.new': null },
    remove: ['panel.toggle'],
    replaceAll: {},
    clearAll: false,
  };
  assert.ok(patch.set);
  assert.deepEqual(patch.remove, ['panel.toggle']);
  assert.deepEqual(patch.replaceAll, {});
  assert.equal(patch.clearAll, false);
});

const combo = (code: string) => ({
  code,
  meta: true,
  ctrl: false,
  alt: false,
  shift: false,
});

test('a set patch leaves other bindings, including explicit unbinds, alone', () => {
  const current = {
    'session.new': null,
    'panel.toggle': combo('KeyB'),
  };
  const next = applyShortcutPatch(current, {
    set: { 'session.close': combo('KeyW') },
  });
  assert.deepEqual(next, {
    'session.new': null,
    'panel.toggle': combo('KeyB'),
    'session.close': combo('KeyW'),
  });
});

test('remove falls back to the default and clearAll drops every override', () => {
  const current = {
    'session.new': combo('KeyN'),
    'panel.toggle': null,
  };
  assert.deepEqual(applyShortcutPatch(current, { remove: ['session.new'] }), {
    'panel.toggle': null,
  });
  assert.deepEqual(applyShortcutPatch(current, { clearAll: true }), {});
});

test('replaceAll is the whole table, including dropping ids', () => {
  const current = {
    'session.new': combo('KeyN'),
    'panel.toggle': null,
  };
  assert.deepEqual(applyShortcutPatch(current, { replaceAll: { 'session.new': null } }), { 'session.new': null });
});
