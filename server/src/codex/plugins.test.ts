import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexRpcError, INVALID_REQUEST, METHOD_NOT_FOUND } from './driver/client.js';
import {
  codexPluginEntry,
  codexPluginModuleStub,
  codexPluginsAvailable,
  invalidateCodexPluginModule,
  mapCodexPlugins,
  readCodexPluginDetail,
  readCodexPluginModule,
  resetCodexPluginModuleForTests,
} from './plugins.js';

const NOW = '2026-12-02T00:00:00.000Z';

/** The app-server's shape for a request variant it does not implement. */
function methodUnsupported(method: string) {
  return new CodexRpcError(
    INVALID_REQUEST,
    `Invalid request: unknown variant \`${method}\`, expected one of \`initialize\`, ...`,
  );
}

function pluginInstalledResponse() {
  return {
    marketplaces: [
      {
        name: 'bundled',
        path: '/plugins/bundled/marketplace.json',
        interface: { displayName: 'Bundled' },
        plugins: [
          {
            id: 'github@bundled',
            name: 'github',
            localVersion: '1.2.0',
            installed: true,
            enabled: true,
            interface: { displayName: 'GitHub', shortDescription: 'Issues and PRs' },
          },
          {
            id: 'draft@bundled',
            name: 'draft',
            installed: false,
            enabled: false,
            interface: null,
          },
        ],
      },
      {
        name: 'catalog',
        interface: null,
        plugins: [
          {
            id: 'unused@catalog',
            name: 'unused',
            installed: false,
            enabled: false,
          },
        ],
      },
    ],
    marketplaceLoadErrors: [{ marketplacePath: '/broken/marketplace.json', message: 'bad manifest' }],
  };
}

type Call = { method: string; params: unknown };

test('plugin inventory groups installed rows by marketplace and drops catalog-only ones', () => {
  const view = mapCodexPlugins(pluginInstalledResponse(), NOW);
  assert.equal(view.id, 'plugins');
  assert.equal(view.kind, 'plugins');
  assert.equal(view.lazy, undefined);
  assert.deepEqual(view.actions, [
    { id: 'toggle', target: 'item', writes: true },
    { id: 'read-plugin', target: 'item' },
  ]);
  assert.deepEqual(
    view.groups?.map((group) => [group.id, group.label, group.readOnly]),
    [['marketplace:bundled', 'Bundled', undefined]],
  );
  assert.equal(view.items.length, 1);
  assert.deepEqual(view.items[0], {
    kind: 'plugin',
    id: 'marketplace:bundled\u0000github@bundled',
    groupId: 'marketplace:bundled',
    title: 'GitHub',
    subtitle: 'Issues and PRs',
    enabled: true,
    pluginId: 'github@bundled',
    version: '1.2.0',
  });
  assert.deepEqual(view.issues, [{ path: '/broken/marketplace.json', message: 'bad manifest' }]);
});

test('the stub declares a lazy, read-only module before its rows are read', () => {
  const stub = codexPluginModuleStub(NOW);
  assert.equal(stub.lazy, true);
  assert.deepEqual(stub.items, []);
  assert.deepEqual(stub.actions, []);
});

test('the inventory read prefers plugin/installed', async () => {
  resetCodexPluginModuleForTests();
  const calls: Call[] = [];
  const view = await readCodexPluginModule({
    cwds: ['/repo'],
    force: false,
    request: async (method, params) => {
      calls.push({ method, params });
      return pluginInstalledResponse();
    },
  });
  assert.equal(view?.items.length, 1);
  assert.deepEqual(calls, [{ method: 'plugin/installed', params: { cwds: ['/repo'] } }]);
  assert.equal(codexPluginsAvailable(), true);
  resetCodexPluginModuleForTests();
});

test('a runtime without plugin/installed falls back to filtered plugin/list', async () => {
  resetCodexPluginModuleForTests();
  const calls: Call[] = [];
  const view = await readCodexPluginModule({
    cwds: ['/repo'],
    force: false,
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'plugin/installed') {
        throw methodUnsupported('plugin/installed');
      }
      return pluginInstalledResponse();
    },
  });
  assert.equal(view?.items.length, 1);
  assert.deepEqual(calls, [
    { method: 'plugin/installed', params: { cwds: ['/repo'] } },
    {
      method: 'plugin/list',
      params: {
        cwds: ['/repo'],
        // Only the kinds that existed when `marketplaceKinds` was added: an
        // older runtime rejects values introduced later with -32600.
        marketplaceKinds: ['local', 'workspace-directory', 'shared-with-me'],
      },
    },
  ]);
  assert.equal(codexPluginsAvailable(), true);
  resetCodexPluginModuleForTests();
});

test('a failed fallback keeps the last answer and marks it stale', async () => {
  resetCodexPluginModuleForTests();
  const ok = await readCodexPluginModule({
    cwds: ['/repo'],
    force: false,
    request: async () => pluginInstalledResponse(),
  });
  assert.equal(ok?.stale, undefined);

  const failed = await readCodexPluginModule({
    cwds: ['/repo'],
    force: true,
    request: async (method) => {
      if (method === 'plugin/installed') {
        throw methodUnsupported('plugin/installed');
      }
      throw new Error('codex plugin/list timed out after 10000ms');
    },
  });
  assert.equal(failed?.stale, true);
  assert.equal(failed?.error?.code, 'plugin_list_timeout');
  assert.equal(failed?.items.length, 1);
  resetCodexPluginModuleForTests();
});

test('a failed fallback without a previous answer returns an error-only module', async () => {
  resetCodexPluginModuleForTests();
  const view = await readCodexPluginModule({
    cwds: [],
    force: false,
    request: async (method) => {
      if (method === 'plugin/installed') {
        throw methodUnsupported('plugin/installed');
      }
      throw new Error('codex plugin/list failed');
    },
  });
  assert.equal(view?.items.length, 0);
  assert.equal(view?.error?.code, 'plugin_list_failed');
  assert.equal(codexPluginsAvailable(), true);
  resetCodexPluginModuleForTests();
});

test('a runtime without either inventory method removes the module', async () => {
  resetCodexPluginModuleForTests();
  const view = await readCodexPluginModule({
    cwds: [],
    force: false,
    request: async (method) => {
      throw methodUnsupported(method);
    },
  });
  assert.equal(view, null);
  assert.equal(codexPluginsAvailable(), false);
  // Once absent, it stays absent instead of drawing an empty shell on every visit.
  assert.equal(await readCodexPluginModule({ cwds: [], force: false }), null);
  resetCodexPluginModuleForTests();
});

test('JSON-RPC method-not-found also counts as an unsupported method', async () => {
  resetCodexPluginModuleForTests();
  const view = await readCodexPluginModule({
    cwds: [],
    force: false,
    request: async (method) => {
      if (method === 'plugin/installed') {
        throw new CodexRpcError(METHOD_NOT_FOUND, 'Method not found: plugin/installed');
      }
      return pluginInstalledResponse();
    },
  });
  assert.equal(view?.items.length, 1);
  resetCodexPluginModuleForTests();
});

test('a rejected parameter is not mistaken for a missing method', async () => {
  resetCodexPluginModuleForTests();
  const view = await readCodexPluginModule({
    cwds: [],
    force: false,
    request: async (method) => {
      if (method === 'plugin/installed') throw methodUnsupported('plugin/installed');
      // Same code, but the unknown variant is a marketplace kind, not a method.
      throw new CodexRpcError(INVALID_REQUEST, 'Invalid request: unknown variant `vertical`, expected one of ...');
    },
  });
  assert.equal(view?.error?.code, 'plugin_list_failed');
  assert.equal(codexPluginsAvailable(), true);
  resetCodexPluginModuleForTests();
});

test('a non-METHOD_NOT_FOUND failure keeps the module available', async () => {
  resetCodexPluginModuleForTests();
  const failed = await readCodexPluginModule({
    cwds: ['/repo'],
    force: false,
    request: async () => {
      throw new Error('codex plugin/installed failed');
    },
  });
  assert.equal(failed?.error?.code, 'plugin_list_failed');
  assert.equal(codexPluginsAvailable(), true);
  resetCodexPluginModuleForTests();
});

/* ------------------------------ plugin detail ----------------------------- */

function bundledDetail(summaryEnabled: boolean) {
  return {
    plugin: {
      summary: {
        id: 'github@bundled',
        name: 'github',
        enabled: summaryEnabled,
        localVersion: '1.2.0',
        version: '2.0.0',
        interface: { displayName: 'GitHub', shortDescription: 'Issues and PRs' },
      },
      description: 'Issues and pull requests',
      marketplaceName: 'bundled',
      marketplacePath: '/plugins/bundled/marketplace.json',
      skills: [
        {
          name: 'triage',
          description: 'Sort issues',
          path: '/plugins/github/skills/triage/SKILL.md',
          enabled: true,
        },
        { name: 'chat', description: 'Ask about PRs', path: null, enabled: false },
      ],
      hooks: [{ eventName: 'preToolUse', key: 'guard-writes' }],
      mcpServers: ['github'],
      apps: [{ id: 'pull-requests', name: 'Pull requests', description: 'Review PRs' }],
    },
  };
}

test('a successful inventory read indexes the marketplace identity and switch', async () => {
  resetCodexPluginModuleForTests();
  await readCodexPluginModule({
    cwds: ['/repo'],
    force: false,
    request: async () => pluginInstalledResponse(),
  });
  assert.deepEqual(codexPluginEntry('github@bundled'), {
    id: 'github@bundled',
    name: 'github',
    marketplaceName: 'bundled',
    marketplacePath: '/plugins/bundled/marketplace.json',
    enabled: true,
  });
  // Catalog-only rows are not installed and cannot be opened or toggled.
  assert.equal(codexPluginEntry('draft@bundled'), null);
  resetCodexPluginModuleForTests();
});

test('plugin detail reads the local marketplace by path and maps its fields', async () => {
  resetCodexPluginModuleForTests();
  const calls: Call[] = [];
  const request = async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === 'plugin/installed') return pluginInstalledResponse();
    if (method === 'plugin/read') return bundledDetail(false);
    throw new Error(`unexpected RPC ${method}`);
  };
  const view = await readCodexPluginDetail({ id: 'github@bundled', cwds: ['/repo'], request });
  assert.deepEqual(calls, [
    { method: 'plugin/installed', params: { cwds: ['/repo'] } },
    {
      method: 'plugin/read',
      params: { pluginName: 'github', marketplacePath: '/plugins/bundled/marketplace.json' },
    },
  ]);
  assert.deepEqual(view, {
    id: 'github@bundled',
    name: 'github',
    displayName: 'GitHub',
    description: 'Issues and pull requests',
    marketplace: 'bundled',
    version: '1.2.0',
    // The list says enabled; the remote summary's `false` is not authoritative.
    enabled: true,
    path: '/plugins/bundled/marketplace.json',
    skills: [
      {
        name: 'triage',
        description: 'Sort issues',
        path: '/plugins/github/skills/triage/SKILL.md',
        enabled: true,
      },
      { name: 'chat', description: 'Ask about PRs', path: null, enabled: false },
    ],
    hooks: [{ event: 'preToolUse', key: 'guard-writes' }],
    mcpServers: ['github'],
    apps: [{ id: 'pull-requests', name: 'Pull requests', description: 'Review PRs' }],
  });
  resetCodexPluginModuleForTests();
});

test('plugin detail uses the remote marketplace name when there is no local path', async () => {
  resetCodexPluginModuleForTests();
  const remoteInventory = {
    marketplaces: [
      {
        name: 'remote',
        path: null,
        plugins: [{ id: 'remote@remote', name: 'remote', installed: true, enabled: false }],
      },
    ],
  };
  const calls: Call[] = [];
  const view = await readCodexPluginDetail({
    id: 'remote@remote',
    cwds: [],
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === 'plugin/installed') return remoteInventory;
      if (method === 'plugin/read') {
        return {
          plugin: {
            summary: { name: 'remote', enabled: false },
            marketplaceName: 'remote',
            marketplacePath: null,
            skills: [],
            hooks: [],
            mcpServers: [],
            apps: [],
          },
        };
      }
      throw new Error(`unexpected RPC ${method}`);
    },
  });
  assert.deepEqual(calls.at(-1), {
    method: 'plugin/read',
    params: { pluginName: 'remote', remoteMarketplaceName: 'remote' },
  });
  assert.equal(view.enabled, false);
  assert.equal(view.path, null);
  assert.equal(view.displayName, 'remote');
  assert.equal(view.description, null);
  resetCodexPluginModuleForTests();
});

test('plugin detail is cached until the module is invalidated', async () => {
  resetCodexPluginModuleForTests();
  let reads = 0;
  const request = async (method: string) => {
    if (method === 'plugin/installed') return pluginInstalledResponse();
    if (method === 'plugin/read') {
      reads += 1;
      return bundledDetail(true);
    }
    throw new Error(`unexpected RPC ${method}`);
  };
  await readCodexPluginDetail({ id: 'github@bundled', cwds: ['/repo'], request });
  await readCodexPluginDetail({ id: 'github@bundled', cwds: ['/repo'], request });
  assert.equal(reads, 1);

  invalidateCodexPluginModule();
  assert.equal(codexPluginEntry('github@bundled'), null);
  await readCodexPluginDetail({ id: 'github@bundled', cwds: ['/repo'], request });
  assert.equal(reads, 2);
  resetCodexPluginModuleForTests();
});

test('a plugin outside the installed list is refused', async () => {
  resetCodexPluginModuleForTests();
  await assert.rejects(
    readCodexPluginDetail({
      id: 'missing@bundled',
      cwds: [],
      request: async (method) => {
        if (method === 'plugin/installed') return pluginInstalledResponse();
        throw new Error('plugin/read should not be called');
      },
    }),
    /不在已安装清单中/,
  );
  resetCodexPluginModuleForTests();
});

test('a plugin logo under the Codex plugin home becomes an icon URL', () => {
  const previous = process.env.CODEX_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-icons-'));
  process.env.CODEX_HOME = home;
  try {
    const assets = path.join(home, 'plugins', 'pkg', 'assets');
    fs.mkdirSync(assets, { recursive: true });
    const light = path.join(assets, 'logo.png');
    const dark = path.join(assets, 'logo-dark.png');
    fs.writeFileSync(light, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(dark, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
    const view = mapCodexPlugins(
      {
        marketplaces: [
          {
            name: 'local',
            plugins: [
              {
                id: 'figma@local',
                name: 'figma',
                installed: true,
                enabled: true,
                interface: { displayName: 'Figma', logo: light, logoDark: dark },
              },
            ],
          },
        ],
      },
      NOW,
    );
    const item = view.items[0];
    assert.equal(item?.kind, 'plugin');
    assert.match(item?.iconUrl ?? '', /^\/api\/extensions\/icon\?p=/);
    assert.match(item?.iconUrlDark ?? '', /^\/api\/extensions\/icon\?p=/);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
