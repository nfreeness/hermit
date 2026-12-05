import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBackendInfo, PermissionMode } from '@hermit/protocol';
import {
  filterPermissionOptions,
  permissionModesFor,
  resolvePermissionMode,
} from '../../web/src/utils/permissionModes.ts';

const info = (backend: 'claude-code' | 'codex', permissionModes: PermissionMode[]): AgentBackendInfo => ({
  backend,
  available: true,
  permissionModes,
  features: [],
  builtinPromptIds: [],
});

const claude = info('claude-code', ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto']);
const codex = info('codex', ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk']);
const backends = [claude, codex];

test('modes come from the declared backend, or stay unknown', () => {
  assert.deepEqual(permissionModesFor(backends, 'codex'), codex.permissionModes);
  assert.equal(permissionModesFor(backends, 'claude-code'), claude.permissionModes);
  assert.deepEqual(permissionModesFor([claude], 'codex'), []);
  assert.equal(permissionModesFor(null, 'codex'), null);
});

test('a mode the runtime cannot run falls back to default', () => {
  assert.equal(resolvePermissionMode(backends, 'codex', 'auto'), 'default');
  assert.equal(resolvePermissionMode(backends, 'codex', 'acceptEdits'), 'acceptEdits');
  assert.equal(resolvePermissionMode(backends, 'claude-code', 'auto'), 'auto');
  // Without the list there is nothing to narrow against. This is the same
  // direction as the capability fallback: an unknown list keeps the default
  // runtime's full menu instead of emptying it after one failed request.
  assert.equal(resolvePermissionMode(null, 'codex', 'auto'), 'auto');
  assert.equal(resolvePermissionMode(null, 'claude-code', 'auto'), 'auto');
  assert.equal(permissionModesFor(null, 'claude-code'), null);
});

test('a backend without default falls back to its first declared mode', () => {
  const odd = info('codex', ['acceptEdits', 'plan']);
  assert.equal(resolvePermissionMode([odd], 'codex', 'auto'), 'acceptEdits');
});

const options = [
  { value: 'auto' as PermissionMode },
  { value: 'default' as PermissionMode },
  { value: 'acceptEdits' as PermissionMode },
  { value: 'dontAsk' as PermissionMode },
  { value: 'bypassPermissions' as PermissionMode },
];

test('the permission menu offers only the declared rows', () => {
  assert.deepEqual(
    filterPermissionOptions(backends, 'codex', options).map((option) => option.value),
    ['default', 'acceptEdits', 'dontAsk', 'bypassPermissions'],
  );
  assert.equal(filterPermissionOptions(backends, 'claude-code', options).length, options.length);
  // An old server that never answered keeps the full list rather than an
  // empty menu.
  assert.equal(filterPermissionOptions(null, 'codex', options).length, options.length);
  // A backend missing from an answered list declares no rows.
  assert.deepEqual(filterPermissionOptions([claude], 'codex', options), []);
});
