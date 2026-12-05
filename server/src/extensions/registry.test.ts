import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodexExtensionsSnapshot, ExtensionsSnapshot } from '@hermit/protocol';
import { ExtensionProviderRegistry } from './registry.js';
import type { ExtensionProvider } from './provider.js';

/**
 * The registry is the one place that maps a backend to its extension surface.
 * These tests use their own instance so they never depend on which runtimes
 * this machine has installed.
 */

const snapshot = (backend: 'claude-code' | 'codex'): ExtensionsSnapshot =>
  backend === 'codex'
    ? ({
        backend: 'codex',
        available: true,
        unavailableReason: null,
        readOnly: true,
        notes: ['read_only'],
        modules: ['skills', 'mcp'],
        moduleViews: [],
        actions: { toggle: false, uninstall: false, readSkill: false, reloadMcp: true },
        generatedAt: '2026-01-01T00:00:00.000Z',
        timeZone: 'UTC',
        claude: null,
        codex: { cwd: null, skills: [], skillErrors: [], mcpServers: [], config: null, errors: [] },
      } satisfies CodexExtensionsSnapshot)
    : ({
        backend: 'claude-code',
        available: true,
        unavailableReason: null,
        readOnly: false,
        notes: [],
        modules: ['plugins', 'skills', 'hooks', 'mcp'],
        moduleViews: [],
        actions: { toggle: true, uninstall: true, readSkill: true, reloadMcp: false },
        generatedAt: '2026-01-01T00:00:00.000Z',
        timeZone: 'UTC',
        claude: {
          generatedAt: '2026-01-01T00:00:00.000Z',
          timeZone: 'UTC',
          plugins: [],
          skills: [],
          hooks: [],
          mcp: [],
          disableAllHooks: false,
          disableAllHooksScope: null,
          projects: [],
          files: [],
        },
        codex: null,
      } satisfies ExtensionsSnapshot);

function fake(backend: 'claude-code' | 'codex', extra: Partial<ExtensionProvider> = {}): ExtensionProvider {
  return {
    id: backend,
    available: () => true,
    list: async () => snapshot(backend),
    ...extra,
  };
}

test('a provider is resolved by its backend', () => {
  const registry = new ExtensionProviderRegistry();
  const claude = fake('claude-code');
  const codex = fake('codex');
  registry.register(claude);
  registry.register(codex);
  assert.equal(registry.get('codex'), codex);
  assert.equal(registry.get('claude-code'), claude);
  assert.equal(registry.list().length, 2);
});

test('an unregistered backend resolves to null instead of a fake provider', () => {
  const registry = new ExtensionProviderRegistry();
  registry.register(fake('claude-code'));
  assert.equal(registry.get('codex'), null);
});

test('registering the same backend twice is a wiring error', () => {
  const registry = new ExtensionProviderRegistry();
  registry.register(fake('codex'));
  assert.throws(() => registry.register(fake('codex')), /already registered/);
});

test('a read-only provider declares no write actions and implements none', async () => {
  const registry = new ExtensionProviderRegistry();
  const codex = fake('codex');
  registry.register(codex);
  const provider = registry.get('codex');
  assert.ok(provider);
  const listed = await provider.list({ cwd: null });
  assert.equal(listed.readOnly, true);
  assert.deepEqual(listed.actions, { toggle: false, uninstall: false, readSkill: false, reloadMcp: true });
  assert.equal(provider.toggle, undefined);
  assert.equal(provider.uninstall, undefined);
  assert.equal(provider.readSkill, undefined);
});

test('the claude provider keeps every write action', async () => {
  const registry = new ExtensionProviderRegistry();
  const claude = fake('claude-code', {
    toggle: async () => ({ scope: 'user', path: '/tmp/settings.json', version: null }),
  });
  registry.register(claude);
  const listed = await claude.list({ cwd: null });
  assert.equal(listed.readOnly, false);
  assert.equal(listed.actions.toggle, true);
  assert.equal(listed.actions.reloadMcp, false);
});
