import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { AgentBackend, ExtensionsSnapshot, ServerMsg } from '@hermit/protocol';
import type { ExtensionProvider } from '../extensions/provider.js';

/**
 * A settings write changes hooks, enabled plugins and MCP servers, which is
 * exactly what the extension snapshot reads. These cover the three write
 * paths: each one has to empty the cached claude-code answer before it
 * broadcasts, or a page opened again inside the TTL shows the old snapshot.
 *
 * The router writes through the real tier files, so both directories are
 * redirected to a temp root before the module graph loads.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-claude-settings-route-'));
const configDir = path.join(root, 'claude');
const userSettingsFile = path.join(configDir, 'settings.json');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = configDir;
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });

const { claudeSettingsRouter } = await import('./claude-settings-router.js');
const { cachedExtensionList, invalidateExtensionCache } = await import('../extensions/cache.js');
const { listSnapshots } = await import('../claude/backups.js');

const broadcasts: ServerMsg[] = [];
const app = express();
app.use(express.json());
app.use(
  claudeSettingsRouter({
    broadcast: (message) => broadcasts.push(message),
    knownProjects: () => new Set(),
  }),
);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

test.after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test.beforeEach(() => {
  invalidateExtensionCache();
  broadcasts.length = 0;
  fs.rmSync(userSettingsFile, { force: true });
});

interface RequestOptions {
  headers?: Record<string, string>;
}

async function call(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  url: string,
  body?: unknown,
  options: RequestOptions = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${url}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { 'content-type': 'application/json', ...options.headers },
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function snapshot(backend: AgentBackend): ExtensionsSnapshot {
  return {
    backend,
    available: true,
    unavailableReason: null,
    readOnly: true,
    notes: [],
    modules: [],
    actions: { toggle: false, uninstall: false, readSkill: false, reloadMcp: false },
    generatedAt: new Date(0).toISOString(),
    timeZone: 'UTC',
    claude: null,
    codex: null,
  } as unknown as ExtensionsSnapshot;
}

/** Counts provider reads so a cache hit and a cache miss are distinguishable. */
function fakeProvider(counts: { list: number }): ExtensionProvider {
  return {
    id: 'claude-code',
    available: () => true,
    list: async () => {
      counts.list += 1;
      return snapshot('claude-code');
    },
  };
}

/** Fills the cached view, then checks the next read goes to the provider. */
async function assertCacheWasDropped(counts: { list: number }): Promise<void> {
  const provider = fakeProvider(counts);
  await cachedExtensionList('claude-code', { cwd: null }, () => provider.list({ cwd: null }));
  assert.equal(counts.list, 2);
}

test('a settings patch drops the cached claude-code views', async () => {
  const counts = { list: 0 };
  const provider = fakeProvider(counts);
  await cachedExtensionList('claude-code', { cwd: null }, () => provider.list({ cwd: null }));

  const response = await call(
    'PATCH',
    '/claude-settings',
    { scope: 'user', patch: { disableAllHooks: true } },
    { headers: { 'x-hermit-client': 'tab-1' } },
  );
  assert.equal(response.status, 200);
  await assertCacheWasDropped(counts);

  const changed = broadcasts.at(-1);
  assert.equal(changed?.type, 'claude_settings_changed');
  assert.equal(changed && 'origin' in changed ? changed.origin : undefined, 'tab-1');
});

test('a raw file save drops the cached claude-code views', async () => {
  const counts = { list: 0 };
  const provider = fakeProvider(counts);
  await cachedExtensionList('claude-code', { cwd: null }, () => provider.list({ cwd: null }));

  const response = await call('PUT', '/claude-settings/file', {
    scope: 'user',
    text: JSON.stringify({ model: 'x' }),
  });
  assert.equal(response.status, 200);
  await assertCacheWasDropped(counts);
  assert.equal(broadcasts.at(-1)?.type, 'claude_settings_changed');
});

test('restoring a snapshot drops the cached claude-code views', async () => {
  // The first write has no previous content to snapshot, the second one does.
  assert.equal((await call('PATCH', '/claude-settings', { scope: 'user', patch: { model: 'a' } })).status, 200);
  assert.equal((await call('PATCH', '/claude-settings', { scope: 'user', patch: { model: 'b' } })).status, 200);
  const history = await call('GET', '/claude-settings/history?scope=user');
  const snapshots = listSnapshots(userSettingsFile);
  assert.equal(snapshots.length, 1);
  assert.equal(history.status, 200);
  const snapshotId = snapshots[0]?.id;
  assert.ok(snapshotId);

  const counts = { list: 0 };
  const provider = fakeProvider(counts);
  await cachedExtensionList('claude-code', { cwd: null }, () => provider.list({ cwd: null }));

  const restored = await call('POST', '/claude-settings/restore', { scope: 'user', id: snapshotId });
  assert.equal(restored.status, 200);
  await assertCacheWasDropped(counts);
});
