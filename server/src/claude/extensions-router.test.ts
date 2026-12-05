import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { mock } from 'node:test';
import type { AgentBackend, ExtensionsSnapshot } from '@hermit/protocol';

/**
 * The toggle route is shared by every runtime. A Codex write must not delay a
 * Claude response with Codex inventory work, and only Codex broadcasts after
 * the background refresh lands.
 */

interface ToggleCall {
  kind: string;
  id: string;
}

const calls = {
  claudeList: 0,
  claudeToggle: [] as ToggleCall[],
  codexList: 0,
  codexListContexts: [] as unknown[],
  codexToggle: [] as ToggleCall[],
};

const broadcasts: unknown[] = [];
const inventoryReads: { backend: string; options: unknown }[] = [];
let inventoryRefresh: Promise<unknown> = Promise.resolve(null);

function snapshot(backend: AgentBackend): ExtensionsSnapshot {
  return {
    backend,
    available: true,
    unavailableReason: null,
    readOnly: false,
    notes: [],
    modules: [],
    moduleViews: [],
    actions: { toggle: true, uninstall: false, readSkill: true, reloadMcp: true },
    generatedAt: '2026-12-02T00:00:00.000Z',
    timeZone: 'UTC',
    claude: backend === 'claude-code' ? ({} as never) : null,
    codex: backend === 'codex' ? ({} as never) : null,
  } as unknown as ExtensionsSnapshot;
}

const providers: Record<string, unknown> = {
  'claude-code': {
    id: 'claude-code',
    available: () => true,
    list: async () => {
      calls.claudeList += 1;
      return snapshot('claude-code');
    },
    toggle: async (request: ToggleCall) => {
      calls.claudeToggle.push(request);
      return { scope: 'user', path: '/home/me/.claude/settings.json' };
    },
  },
  codex: {
    id: 'codex',
    available: () => true,
    list: async (context: unknown) => {
      calls.codexList += 1;
      calls.codexListContexts.push(context);
      return snapshot('codex');
    },
    toggle: async (request: ToggleCall) => {
      calls.codexToggle.push(request);
      return { scope: 'user', path: '/home/me/.codex/config.toml', version: 'sha256:new' };
    },
    readPlugin: async () => {
      throw new Error('plugin/read failed');
    },
  },
};

mock.module('../extensions/index.js', {
  namedExports: {
    extensions: {
      get: (backend: string) => providers[backend] ?? null,
      list: () => Object.values(providers),
    },
  },
});

const realInventory = await import('../agent/inventory.js');
mock.module('../agent/inventory.js', {
  namedExports: {
    ...realInventory,
    readInventory: async (_backend: string, _cwd: string | null, options: unknown) => {
      inventoryReads.push({ backend: _backend, options });
      return (await inventoryRefresh) as never;
    },
    invalidateInventory: () => {},
  },
});

const { extensionsRouter } = await import('./extensions-router.js');

const app = express();
app.use(express.json());
app.use(
  '/api',
  extensionsRouter({
    broadcast: (message: unknown) => broadcasts.push(message),
    transcript: { knownProjectPaths: () => ['/a', '/b'] },
  } as never),
);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(() => {
  server.close();
});

function reset() {
  calls.claudeList = 0;
  calls.claudeToggle.length = 0;
  calls.codexList = 0;
  calls.codexListContexts.length = 0;
  calls.codexToggle.length = 0;
  broadcasts.length = 0;
  inventoryReads.length = 0;
  inventoryRefresh = Promise.resolve(null);
}

async function toggle(body: Record<string, unknown>) {
  const response = await fetch(`${base}/extensions/toggle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('a Claude toggle broadcasts at once and never reads the Codex inventory', async () => {
  reset();
  const result = await toggle({ backend: 'claude-code', kind: 'skill', id: 'demo', enabled: true });
  assert.equal(result.status, 200);
  assert.equal(inventoryReads.length, 0);
  assert.equal(calls.codexList, 0);
  assert.equal(calls.claudeList, 1);
  assert.deepEqual(broadcasts, [
    {
      type: 'claude_settings_changed',
      scope: 'user',
      cwd: null,
      path: '/home/me/.claude/settings.json',
      version: null,
    },
  ]);
});

test('a Codex plugin toggle waits for skills and MCP before broadcasting', async () => {
  reset();
  let release: () => void = () => {};
  inventoryRefresh = new Promise((resolve) => {
    release = () => resolve(null);
  });
  const result = await toggle({ backend: 'codex', kind: 'plugin', id: 'github@bundled', enabled: false });
  assert.equal(result.status, 200);
  // The response does not wait for the background refresh.
  assert.deepEqual(broadcasts, []);
  assert.deepEqual(inventoryReads, [
    {
      backend: 'codex',
      options: {
        overview: true,
        cwds: ['/a', '/b'],
        force: true,
        reason: 'manual',
        sections: 'all',
      },
    },
  ]);
  assert.deepEqual(calls.codexListContexts, [
    {
      cwd: null,
      overview: true,
      cwds: ['/a', '/b'],
      force: true,
      modules: ['plugins'],
    },
  ]);

  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(broadcasts, [{ type: 'extensions_changed', backend: 'codex', cwd: null }]);
});

test('skill and MCP toggles refresh only the inventory section they changed', async () => {
  for (const [kind, sections] of [
    ['skill', 'skills'],
    ['mcp', 'mcp'],
  ] as const) {
    reset();
    const result = await toggle({ backend: 'codex', kind, id: 'demo', enabled: true });
    assert.equal(result.status, 200);
    assert.deepEqual(
      inventoryReads.map((read) => (read.options as { sections?: string }).sections),
      [sections],
    );
  }
});

test('the plugin detail endpoint maps provider failures to its own code', async () => {
  reset();
  const failed = await fetch(`${base}/extensions/plugin?backend=codex&id=github@bundled`);
  assert.equal(failed.status, 400);
  assert.equal(((await failed.json()) as { code?: string }).code, 'plugin_read_failed');

  const unsupported = await fetch(`${base}/extensions/plugin?backend=claude-code&id=demo@market`);
  assert.equal(unsupported.status, 400);
  assert.equal(((await unsupported.json()) as { code?: string }).code, 'extension_action_unsupported');
});
