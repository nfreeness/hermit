import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { MCP_REDACTED_VALUE } from '@hermit/protocol';
import type { CodexMcpServerInfo, ExtensionModuleView, SkillRef } from '@hermit/protocol';
import { CodexRpcError } from './driver/client.js';

/**
 * The provider's write path and on-demand reads talk to the runtime, so the
 * fake client records the exact RPC. The plugin list and the inventory store
 * are seams here: this file covers what the provider does with their answers,
 * not their own parsing (see plugins.test.ts).
 */

interface Call {
  method: string;
  params: Record<string, unknown>;
}

const calls: Call[] = [];
let layers: unknown[] = [];
let writeError: Error | null = null;
/** The base user layer's `mcp_servers`, returned by every config/read. */
let userMcpServers: Record<string, unknown> = {};

const client = {
  async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    calls.push({ method, params });
    if (method === 'config/read') {
      const withConfig = layers.map((raw) => {
        const layer = raw as { name?: { type?: string; profile?: string | null } };
        const baseUser = layer.name?.type === 'user' && !layer.name.profile;
        return { ...layer, config: baseUser ? { mcp_servers: userMcpServers } : {} };
      });
      return { config: {}, layers: withConfig } as T;
    }
    if (method === 'config/batchWrite') {
      if (writeError) throw writeError;
      return { status: 'ok' } as T;
    }
    if (method === 'config/mcpServer/reload') return {} as T;
    if (method === 'skills/config/write') return { enabled: params.enabled } as T;
    throw new Error(`unexpected RPC ${method}`);
  },
};

mock.module('./driver/thread-ops.js', {
  namedExports: {
    withCodexAppServer: async <T>(_cwd: string, run: (value: typeof client) => Promise<T>): Promise<T> => run(client),
  },
});
mock.module('./binary.js', {
  namedExports: {
    codexCliAvailable: () => true,
    codexBinaryPath: () => '/usr/local/bin/codex',
    codexCommand: () => 'codex',
  },
});

interface PluginEntry {
  id: string;
  name: string;
  marketplaceName: string;
  marketplacePath: string | null;
  enabled: boolean;
}

const pluginIndex = new Map<string, PluginEntry>();
const pluginListCalls: { cwds: readonly string[]; force: boolean }[] = [];
let pluginModule: ExtensionModuleView | null = null;
let pluginInvalidations = 0;
/** Simulates the runtime answering an inventory read for these directories. */
let indexOnRead: ((cwds: readonly string[]) => void) | null = null;

mock.module('./plugins.js', {
  namedExports: {
    codexPluginModuleStub: (generatedAt: string): ExtensionModuleView => ({
      id: 'plugins',
      label: 'plugins',
      kind: 'plugins',
      items: [],
      actions: [],
      source: 'runtime',
      generatedAt,
      groups: [],
      lazy: true,
    }),
    codexPluginsAvailable: () => true,
    readCodexPluginModule: async (context: { cwds: readonly string[]; force: boolean }) => {
      pluginListCalls.push({ cwds: context.cwds, force: context.force });
      indexOnRead?.(context.cwds);
      return pluginModule;
    },
    invalidateCodexPluginModule: () => {
      pluginInvalidations += 1;
    },
    codexPluginEntry: (id: string) => pluginIndex.get(id) ?? null,
    readCodexPluginDetail: async () => {
      throw new Error('plugin detail is not read in this test');
    },
  },
});

let overviewSnapshot: {
  skills: SkillRef[];
  cwds?: string[];
  stale: boolean;
  error?: { code: string; message: string };
  mcpError: string | null;
} | null = null;
let cwdSkills: SkillRef[] | undefined;
const inventoryReads: { backend: string; cwd: string | null; options: unknown }[] = [];
let inventorySnapshot = makeInventory();

function makeInventory(overrides: Record<string, unknown> = {}) {
  return {
    backend: 'codex' as const,
    cwd: null,
    skills: [],
    commands: [],
    skillErrors: [],
    mcpServers: [] as CodexMcpServerInfo[],
    mcpError: null as string | null,
    generatedAt: '2026-12-02T00:00:00.000Z',
    stale: false,
    ...overrides,
  };
}

const realInventory = await import('../agent/inventory.js');

mock.module('../agent/inventory.js', {
  namedExports: {
    ...realInventory,
    readInventory: async (backend: string, cwd: string | null, options: unknown) => {
      inventoryReads.push({ backend, cwd, options });
      return (overviewSnapshot ? makeInventory({ ...overviewSnapshot }) : inventorySnapshot) as never;
    },
    invalidateInventory: () => {},
    peekInventoryOverview: () => (overviewSnapshot ? makeInventory({ ...overviewSnapshot }) : null),
    peekInventorySkills: () => cwdSkills,
    registerInventorySource: () => {},
  },
});

const { codexExtensionProvider } = await import('./extensions.js');

function resetPluginState() {
  pluginIndex.clear();
  pluginListCalls.length = 0;
  pluginModule = null;
  pluginInvalidations = 0;
  indexOnRead = null;
  overviewSnapshot = null;
  calls.length = 0;
  writeError = null;
  userMcpServers = {};
  layers = [
    {
      name: { type: 'user', file: '/home/me/.codex/work.toml', profile: 'work' },
      version: 'sha256:profile',
      disabledReason: null,
    },
    {
      name: { type: 'user', file: '/home/me/.codex/config.toml', profile: null },
      version: 'sha256:base',
      disabledReason: null,
    },
  ];
}

function installPlugin(id = 'github@bundled') {
  pluginIndex.set(id, {
    id,
    name: 'github',
    marketplaceName: 'bundled',
    marketplacePath: '/plugins/bundled/marketplace.json',
    enabled: true,
  });
}

/* ----------------------------- plugin toggle ------------------------------ */

test('a plugin toggle writes plugins.<id>.enabled through one batch', async () => {
  resetPluginState();
  installPlugin();
  const written = await codexExtensionProvider.toggle?.({
    kind: 'plugin',
    id: 'github@bundled',
    enabled: false,
    cwd: null,
  });
  assert.equal(written?.scope, 'user');
  assert.equal(written?.version, 'sha256:base');
  assert.equal(pluginInvalidations, 1);
  const writes = calls.filter((call) => call.method === 'config/batchWrite');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]?.params, {
    edits: [{ keyPath: 'plugins.github@bundled.enabled', value: false, mergeStrategy: 'upsert' }],
    filePath: '/home/me/.codex/config.toml',
    expectedVersion: 'sha256:base',
    reloadUserConfig: true,
  });
  // The profile layer is not the write target even though it comes first.
  const writeParams = writes[0]?.params as { filePath?: string } | undefined;
  assert.equal(writeParams?.filePath, '/home/me/.codex/config.toml');
});

test('a plugin id with a dot and an unknown id are refused before any write', async () => {
  resetPluginState();
  await assert.rejects(
    codexExtensionProvider.toggle?.({ kind: 'plugin', id: 'a.b', enabled: true, cwd: null }) ?? Promise.resolve(),
    (error: { code?: string }) => error.code === 'extension_update_failed',
  );
  await assert.rejects(
    codexExtensionProvider.toggle?.({ kind: 'plugin', id: 'missing@bundled', enabled: true, cwd: null }) ??
      Promise.resolve(),
    (error: { code?: string; message?: string }) =>
      error.code === 'extension_update_failed' && /不在已安装清单/.test(String(error.message)),
  );
  // The index was empty, so one list read was attempted; no write followed it.
  assert.equal(pluginListCalls.length, 1);
  assert.equal(
    calls.some((call) => call.method === 'config/batchWrite'),
    false,
  );
  assert.equal(pluginInvalidations, 0);
});

test('an empty index is rebuilt from the overview project set so a repo marketplace plugin stays writable', async () => {
  resetPluginState();
  // The page's overview snapshot remembers its project set; a plugin card
  // itself carries no project path, so the request cwd alone would miss it.
  overviewSnapshot = { skills: [], cwds: ['/repo'], stale: false, mcpError: null };
  indexOnRead = (cwds) => {
    // Only the repo marketplace lists this plugin, so it is found only when the
    // overview directories reach the inventory read.
    if (!cwds.includes('/repo')) return;
    pluginIndex.set('repo-helper@repo-marketplace', {
      id: 'repo-helper@repo-marketplace',
      name: 'repo-helper',
      marketplaceName: 'repo-marketplace',
      marketplacePath: '/repo/.codex/marketplace.json',
      enabled: true,
    });
  };
  const written = await codexExtensionProvider.toggle?.({
    kind: 'plugin',
    id: 'repo-helper@repo-marketplace',
    enabled: false,
    cwd: '/work',
  });
  assert.equal(written?.scope, 'user');
  // Both the persisted overview set and the request cwd feed the rebuild read.
  assert.deepEqual(pluginListCalls, [{ cwds: ['/repo', '/work'], force: false }]);
  assert.equal(calls.filter((call) => call.method === 'config/batchWrite').length, 1);
  assert.equal(pluginInvalidations, 1);
});

test('a moved config version surfaces as the shared conflict code', async () => {
  resetPluginState();
  installPlugin();
  writeError = new CodexRpcError(-32600, 'Configuration was modified since last read.', {
    config_write_error_code: 'configVersionConflict',
  });
  await assert.rejects(
    codexExtensionProvider.toggle?.({ kind: 'plugin', id: 'github@bundled', enabled: false, cwd: null }) ??
      Promise.resolve(),
    (error: { code?: string; status?: number }) => error.code === 'config_version_conflict' && error.status === 409,
  );
  assert.equal(pluginInvalidations, 0);
});

/* ------------------------------- MCP writes ------------------------------- */

const mcpServer = {
  command: 'npx',
  args: ['-y', 'demo'],
  env: { TOKEN: 'sk-secret' },
  env_vars: ['PATH'],
  startup_timeout_sec: 30,
};

test('an MCP toggle replaces the user entry and keeps unknown keys', async () => {
  resetPluginState();
  userMcpServers = { docs: { ...mcpServer } };
  const written = await codexExtensionProvider.toggle?.({
    kind: 'mcp',
    id: 'docs',
    enabled: false,
    cwd: null,
  });
  assert.equal(written?.scope, 'user');
  assert.equal(written?.version, 'sha256:base');
  const write = calls.find((call) => call.method === 'config/batchWrite');
  assert.deepEqual(write?.params.edits, [
    {
      keyPath: 'mcp_servers."docs"',
      value: { ...mcpServer, enabled: false },
      mergeStrategy: 'replace',
    },
  ]);
  assert.equal(write?.params.filePath, '/home/me/.codex/config.toml');
  assert.equal(write?.params.expectedVersion, 'sha256:base');
  // The runtime reloads after the write when no session is using MCP.
  assert.equal(
    calls.some((call) => call.method === 'config/mcpServer/reload'),
    true,
  );
});

test('an MCP toggle refuses a name the user layer does not define', async () => {
  resetPluginState();
  await assert.rejects(
    codexExtensionProvider.toggle?.({ kind: 'mcp', id: 'missing', enabled: false, cwd: null }) ?? Promise.resolve(),
    (error: { code?: string; message?: string }) =>
      error.code === 'extension_update_failed' && /不在用户配置/.test(String(error.message)),
  );
  assert.equal(
    calls.some((call) => call.method === 'config/batchWrite'),
    false,
  );
});

test('an MCP write restores redacted values, rebuilds the bag and preserves unknown keys', async () => {
  resetPluginState();
  userMcpServers = {
    local: {
      command: 'npx',
      args: ['old'],
      env: { TOKEN: 'sk-secret', OLD: 'gone' },
      cwd: '/old',
      startup_timeout_sec: 30,
    },
  };
  const written = await codexExtensionProvider.writeMcp?.({
    backend: 'codex',
    name: 'local',
    cwd: null,
    config: {
      command: 'npx',
      args: ['-y', 'demo'],
      env: [{ key: 'TOKEN', value: MCP_REDACTED_VALUE, redacted: true }],
      envVars: ['PATH'],
      cwd: '/work',
      url: null,
      httpHeaders: [],
      enabled: true,
    },
  });
  assert.equal(written?.scope, 'user');
  const write = calls.find((call) => call.method === 'config/batchWrite');
  assert.deepEqual(write?.params.edits, [
    {
      keyPath: 'mcp_servers."local"',
      value: {
        command: 'npx',
        args: ['-y', 'demo'],
        env: { TOKEN: 'sk-secret' },
        env_vars: ['PATH'],
        cwd: '/work',
        startup_timeout_sec: 30,
        enabled: true,
      },
      mergeStrategy: 'replace',
    },
  ]);
});

test('an MCP write rejects an invalid definition without touching the file', async () => {
  resetPluginState();
  userMcpServers = { local: { ...mcpServer } };
  await assert.rejects(
    codexExtensionProvider.writeMcp?.({
      backend: 'codex',
      name: 'local',
      cwd: null,
      config: {
        command: 'npx',
        args: [],
        env: [{ key: 'A-B', value: '1', redacted: false }],
        envVars: [],
        cwd: null,
        url: null,
        httpHeaders: [],
        enabled: true,
      },
    }) ?? Promise.resolve(),
    (error: { code?: string }) => error.code === 'config_value_invalid',
  );
  assert.equal(
    calls.some((call) => call.method === 'config/batchWrite'),
    false,
  );
});

test('an MCP remove writes replace with null', async () => {
  resetPluginState();
  userMcpServers = { docs: { ...mcpServer } };
  const written = await codexExtensionProvider.removeMcp?.({
    backend: 'codex',
    name: 'docs',
    cwd: null,
  });
  assert.equal(written?.scope, 'user');
  const write = calls.find((call) => call.method === 'config/batchWrite');
  assert.deepEqual(write?.params.edits, [{ keyPath: 'mcp_servers."docs"', value: null, mergeStrategy: 'replace' }]);
});

test('the editor reads one user definition with credentials hidden', async () => {
  resetPluginState();
  userMcpServers = { docs: { ...mcpServer } };
  const config = await codexExtensionProvider.readMcpConfig?.({ name: 'docs', cwd: null });
  assert.deepEqual(config?.env, [{ key: 'TOKEN', value: MCP_REDACTED_VALUE, redacted: true }]);
  await assert.rejects(
    codexExtensionProvider.readMcpConfig?.({ name: 'missing', cwd: null }) ?? Promise.resolve(),
    (error: { message?: string }) => /不在用户配置/.test(String(error.message)),
  );
});

/* -------------------------------- readSkill ------------------------------- */

function tempSkill(content: string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-skill-'));
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, content);
  return { dir, file };
}

function skillRef(file: string): SkillRef {
  return {
    name: 'release',
    path: file,
    scope: 'user',
    enabled: true,
    userInvocable: true,
    modelInvocable: true,
  };
}

test('readSkill allows a path from the overview snapshot and returns its Markdown', async () => {
  const { dir, file } = tempSkill('---\nname: release\n---\n\n# Release\n');
  overviewSnapshot = { skills: [skillRef(file)], stale: false, mcpError: null };
  cwdSkills = undefined;
  try {
    const content = await codexExtensionProvider.readSkill?.(file, null);
    assert.equal(content?.path, file);
    assert.ok(content?.content.includes('# Release'));
    assert.equal(content?.truncated, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readSkill rejects a path outside the list and a non-Markdown file', async () => {
  const { dir, file } = tempSkill('# Not listed\n');
  const outside = path.join(dir, 'other.md');
  fs.writeFileSync(outside, '# Other\n');
  overviewSnapshot = { skills: [skillRef(file)], stale: false, mcpError: null };
  cwdSkills = undefined;
  try {
    await assert.rejects(Promise.resolve(codexExtensionProvider.readSkill?.(outside, null)), /不在 Codex 的技能清单中/);
    await assert.rejects(
      Promise.resolve(codexExtensionProvider.readSkill?.(path.join(dir, 'notes.txt'), null)),
      /只能预览 Markdown 技能文件/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readSkill truncates at 512 KiB and reads the overview key when none is cached', async () => {
  const limit = 512 * 1024;
  const { dir, file } = tempSkill('a'.repeat(limit + 10));
  overviewSnapshot = null;
  cwdSkills = [skillRef(file)];
  inventorySnapshot = makeInventory({ skills: [skillRef(file)] });
  inventoryReads.length = 0;
  try {
    const content = await codexExtensionProvider.readSkill?.(file, '/repo');
    assert.equal(content?.content.length, limit);
    assert.equal(content?.truncated, true);
    // One overview read, never a per-directory inventory key.
    assert.deepEqual(inventoryReads, [{ backend: 'codex', cwd: null, options: { overview: true } }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* --------------------------- plugins-only listing ------------------------- */

const skill: SkillRef = {
  name: 'release',
  path: '/repo/.agents/skills/release/SKILL.md',
  scope: 'repo',
  enabled: true,
  userInvocable: true,
  modelInvocable: true,
};

const mcp: CodexMcpServerInfo = {
  name: 'docs',
  pluginId: null,
  transport: 'http',
  endpoint: 'https://mcp.example.com',
  runtimeStatus: 'connected',
  authStatus: 'leastPrivilege',
  tools: [],
  toolsError: null,
  enabled: true,
};

test('a plugins-only response reads the plugin list and does not force the inventory', async () => {
  resetPluginState();
  overviewSnapshot = null;
  inventoryReads.length = 0;
  inventorySnapshot = makeInventory({ skills: [skill], mcpServers: [mcp], stale: true });
  pluginModule = {
    id: 'plugins',
    label: 'plugins',
    kind: 'plugins',
    items: [],
    actions: [
      { id: 'toggle', target: 'item', writes: true },
      { id: 'read-plugin', target: 'item' },
    ],
    source: 'runtime',
    generatedAt: '2026-12-02T00:00:00.000Z',
    groups: [],
  };
  const snapshot = await codexExtensionProvider.list({
    cwd: null,
    overview: true,
    cwds: ['/a', '/b'],
    force: true,
    modules: ['plugins'],
  });
  assert.deepEqual(inventoryReads, [
    {
      backend: 'codex',
      cwd: null,
      options: { overview: true, cwds: ['/a', '/b'], force: false },
    },
  ]);
  assert.deepEqual(pluginListCalls, [{ cwds: ['/a', '/b'], force: true }]);
  // The response still carries every module, not only the plugin one.
  assert.deepEqual(snapshot.moduleViews.map((view) => view.id).sort(), ['mcp', 'plugins', 'skills']);
  // "Stale" here only means "not refreshed yet"; the page must not claim the
  // last read failed.
  assert.equal(snapshot.stale, undefined);
  assert.equal(snapshot.moduleViews.find((view) => view.id === 'skills')?.stale, undefined);
});

test('a plugins-only response keeps stale when the inventory read really failed', async () => {
  resetPluginState();
  overviewSnapshot = null;
  inventoryReads.length = 0;
  inventorySnapshot = makeInventory({
    skills: [skill],
    mcpServers: [],
    stale: true,
    error: { code: 'inventory_read_failed', message: 'runtime unavailable' },
    mcpError: null,
  });
  pluginModule = {
    id: 'plugins',
    label: 'plugins',
    kind: 'plugins',
    items: [],
    actions: [],
    source: 'runtime',
    generatedAt: '2026-12-02T00:00:00.000Z',
    groups: [],
  };
  const snapshot = await codexExtensionProvider.list({
    cwd: null,
    overview: true,
    cwds: [],
    force: true,
    modules: ['plugins'],
  });
  assert.equal(snapshot.stale, true);
  const skills = snapshot.moduleViews.find((view) => view.id === 'skills');
  assert.equal(skills?.stale, true);
  assert.equal(skills?.error?.message, 'runtime unavailable');
  // The supplied plugin module is used as-is; no second empty stub is appended.
  assert.equal(snapshot.moduleViews.filter((view) => view.id === 'plugins').length, 1);
});
