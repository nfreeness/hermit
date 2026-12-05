import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBackend } from '@hermit/protocol';
import {
  EXTENSIONS_VIEW_PREF_KEY,
  readExtensionsViewPrefs,
  resolvedTab,
  restoredBackend,
  writeExtensionsViewPrefs,
} from '../../web/src/components/extensions/viewPrefs.ts';
import { fakeStorage } from './fakeStorage.ts';

/**
 * The extension page reopens where it was left: last runtime and each
 * runtime's module. The restore rules decide what happens when that stored
 * choice no longer fits the machine.
 */

const backend = (value: string) => value as AgentBackend;

test('a remembered runtime is restored before the available list is known', () => {
  assert.equal(restoredBackend(backend('codex'), backend('claude-code'), null), 'codex');
});

test('a remembered runtime still offered is restored over the session runtime', () => {
  assert.equal(
    restoredBackend(backend('codex'), backend('claude-code'), [backend('claude-code'), backend('codex')]),
    'codex',
  );
});

test('nothing remembered follows the session runtime', () => {
  assert.equal(
    restoredBackend(null, backend('claude-code'), [backend('claude-code'), backend('codex')]),
    'claude-code',
  );
});

test('a runtime no longer offered falls back to the session runtime', () => {
  assert.equal(restoredBackend(backend('codex'), backend('claude-code'), [backend('claude-code')]), 'claude-code');
});

test('a module the runtime declares is restored', () => {
  assert.equal(resolvedTab('mcp', ['skills', 'mcp', 'plugins']), 'mcp');
});

test('a module the runtime lacks falls back to its first module', () => {
  // The remembered tab belongs to another runtime (Codex's MCP) or to a module
  // this runtime dropped; both open the first module instead of an empty page.
  assert.equal(resolvedTab('mcp', ['plugins', 'skills']), 'plugins');
  assert.equal(resolvedTab('plugins', ['skills', 'mcp']), 'skills');
});

test('nothing remembered, or no modules at all, opens the first or nothing', () => {
  assert.equal(resolvedTab(null, ['plugins', 'skills']), 'plugins');
  assert.equal(resolvedTab('mcp', []), null);
});

test('a remembered lazy module is still restored', () => {
  // The user picked this tab before; a stubbed first paint must not override it.
  assert.equal(resolvedTab('plugins', ['plugins', 'skills', 'mcp'], ['skills', 'mcp']), 'plugins');
});

test('nothing remembered opens the first readable module instead of a loading stub', () => {
  // Codex declares plugins first, but its rows arrive lazily; skills paints first.
  assert.equal(resolvedTab(null, ['plugins', 'skills', 'mcp'], ['skills', 'mcp']), 'skills');
  assert.equal(resolvedTab(null, ['plugins'], []), 'plugins');
});

test('the preference round-trips with one module per runtime', () => {
  const storage = fakeStorage();
  writeExtensionsViewPrefs({ backend: backend('codex'), tabs: { 'claude-code': 'skills', codex: 'mcp' } }, storage);
  assert.deepEqual(readExtensionsViewPrefs(storage), {
    backend: 'codex',
    tabs: { 'claude-code': 'skills', codex: 'mcp' },
  });
});

test('a malformed preference degrades to following the session', () => {
  const storage = fakeStorage({
    [EXTENSIONS_VIEW_PREF_KEY]: JSON.stringify({
      backend: '',
      tabs: { codex: 42, 'claude-code': '', skills: 'skills' },
    }),
  });
  assert.deepEqual(readExtensionsViewPrefs(storage), { backend: null, tabs: { skills: 'skills' } });

  storage.setItem(EXTENSIONS_VIEW_PREF_KEY, '[1,2]');
  assert.deepEqual(readExtensionsViewPrefs(storage), { backend: null, tabs: {} });

  storage.setItem(EXTENSIONS_VIEW_PREF_KEY, '{not json');
  assert.deepEqual(readExtensionsViewPrefs(storage), { backend: null, tabs: {} });
});

test('no storage is not an error', () => {
  assert.deepEqual(readExtensionsViewPrefs(null), { backend: null, tabs: {} });
  assert.doesNotThrow(() => writeExtensionsViewPrefs({ backend: null, tabs: {} }, null));
});
