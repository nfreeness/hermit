import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * `extensions.ts` resolves HOME and CLAUDE_CONFIG_DIR at import time, so the
 * sandbox has to be installed before the module graph loads. Every write here
 * goes to a temp directory; the developer's real `~/.claude.json` is never
 * touched.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-extensions-test-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
// A dev shell exports HERMIT_CONFIG_FILE; without this the tests would read the
// developer's real project list instead of the sandbox one.
process.env.HERMIT_CONFIG_FILE = path.join(root, 'state', 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });

const { readSkillFile, scanExtensions, scanExtensionsOverview, toggleExtension, uninstallExtension } = await import(
  './extensions.js'
);
const { reloadConfigFromDisk } = await import('../config.js');
const { ensureLayoutReady } = await import('../read-model/model.js');

const HOME = process.env.HOME;
const CONFIG = process.env.CLAUDE_CONFIG_DIR;
const CLAUDE_JSON = path.join(HOME, '.claude.json');
const INSTALLED = path.join(CONFIG, 'plugins', 'installed_plugins.json');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let seq = 0;

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
  if (path.resolve(file) === path.resolve(process.env.HERMIT_CONFIG_FILE ?? '')) reloadConfigFromDisk();
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

function project(files: Record<string, unknown> = {}): string {
  const dir = path.join(root, `project-${++seq}`);
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    writeJson(path.join(dir, name), value);
  }
  return dir;
}

function resetConfig(): void {
  fs.rmSync(CONFIG, { recursive: true, force: true });
  fs.rmSync(CLAUDE_JSON, { force: true });
  fs.mkdirSync(CONFIG, { recursive: true });
}

test('a user-scope MCP toggle is recorded in the project entry', async () => {
  resetConfig();
  const cwd = project();
  writeJson(CLAUDE_JSON, { mcpServers: { search: { command: 'search-mcp' } } });

  // `/mcp` records user/local/plugin toggles per project, not at the root.
  await toggleExtension({ kind: 'mcp', id: 'search', enabled: false, cwd, scope: 'user' });
  const projects = readJson(CLAUDE_JSON).projects as Record<string, Record<string, unknown>>;
  assert.deepEqual(projects[cwd].disabledMcpServers, ['search']);

  const scanned = scanExtensions(cwd).mcp.find((server) => server.name === 'search');
  assert.equal(scanned?.enabled, false);
  assert.equal(scanned?.disabledBy, 'disabledMcpServers');

  await toggleExtension({ kind: 'mcp', id: 'search', enabled: true, cwd, scope: 'user' });
  const after = readJson(CLAUDE_JSON).projects as Record<string, Record<string, unknown>>;
  assert.deepEqual(after[cwd].disabledMcpServers, []);
});

test('an unapproved .mcp.json server is pending, not silently enabled', async () => {
  resetConfig();
  const cwd = project({ '.mcp.json': { mcpServers: { docs: { command: 'docs-mcp' } } } });

  const pending = scanExtensions(cwd).mcp.find((server) => server.name === 'docs');
  assert.equal(pending?.enabled, false);
  assert.equal(pending?.disabledBy, 'approval-pending');

  // The CLI writes approvals to `.claude/settings.local.json`, not the
  // legacy project entry in `~/.claude.json`.
  const localFile = path.join(cwd, '.claude', 'settings.local.json');
  await toggleExtension({ kind: 'mcp', id: 'docs', enabled: true, cwd, scope: 'project' });
  assert.deepEqual(readJson(localFile).enabledMcpjsonServers, ['docs']);
  assert.equal(scanExtensions(cwd).mcp.find((server) => server.name === 'docs')?.enabled, true);

  await toggleExtension({ kind: 'mcp', id: 'docs', enabled: false, cwd, scope: 'project' });
  const rejected = readJson(localFile);
  assert.deepEqual(rejected.disabledMcpjsonServers, ['docs']);
  assert.equal(rejected.enabledMcpjsonServers, undefined);
});

test('enableAllProjectMcpServers approves every .mcp.json server', async () => {
  resetConfig();
  const cwd = project({ '.mcp.json': { mcpServers: { docs: { command: 'docs-mcp' } } } });
  writeJson(CLAUDE_JSON, {
    projects: { [cwd]: { enableAllProjectMcpServers: true } },
  });

  const server = scanExtensions(cwd).mcp.find((item) => item.name === 'docs');
  assert.equal(server?.enabled, true);
  assert.equal(server?.disabledBy, null);
});

test('the same server name in two scopes is toggled independently', async () => {
  resetConfig();
  const cwd = project({ '.mcp.json': { mcpServers: { shared: { command: 'project-mcp' } } } });
  writeJson(CLAUDE_JSON, { mcpServers: { shared: { command: 'user-mcp' } } });

  const before = scanExtensions(cwd).mcp.filter((server) => server.name === 'shared');
  assert.equal(before.length, 2);

  await toggleExtension({ kind: 'mcp', id: 'shared', enabled: false, cwd, scope: 'user' });
  const afterUser = scanExtensions(cwd).mcp.filter((server) => server.name === 'shared');
  assert.equal(afterUser.find((server) => server.scope === 'user')?.enabled, false);
  // The project entry is still pending; the user toggle did not approve it.
  assert.equal(afterUser.find((server) => server.scope === 'project')?.disabledBy, 'approval-pending');

  await toggleExtension({ kind: 'mcp', id: 'shared', enabled: true, cwd, scope: 'project' });
  const afterProject = scanExtensions(cwd).mcp.filter((server) => server.name === 'shared');
  assert.equal(afterProject.find((server) => server.scope === 'user')?.enabled, false);
  assert.equal(afterProject.find((server) => server.scope === 'project')?.enabled, true);
});

test('a broken ~/.claude.json is never overwritten', async () => {
  resetConfig();
  const broken = '{ "mcpServers": { "search": ';
  fs.writeFileSync(CLAUDE_JSON, broken);

  await assert.rejects(toggleExtension({ kind: 'mcp', id: 'search', enabled: false }), /无法解析/);
  assert.equal(fs.readFileSync(CLAUDE_JSON, 'utf8'), broken);
});

test('a plugin icon inside the installed package becomes an icon URL', () => {
  resetConfig();
  const install = path.join(root, 'plugin-icon');
  writeJson(path.join(install, '.claude-plugin', 'plugin.json'), { name: 'demo' });
  fs.writeFileSync(path.join(install, '.claude-plugin', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeJson(path.join(CONFIG, 'plugins', 'installed_plugins.json'), {
    plugins: { 'demo@market': [{ installPath: install, version: '1.0.0' }] },
  });

  const plugin = scanExtensions(null).plugins.find((item) => item.id === 'demo@market');
  assert.match(plugin?.iconUrl ?? '', /^\/api\/extensions\/icon\?p=/);
});

test('a manifest icon outside the installed package is refused', () => {
  resetConfig();
  const install = path.join(root, 'plugin-icon-outside');
  const outside = path.join(root, 'outside-icon.png');
  fs.writeFileSync(outside, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeJson(path.join(install, '.claude-plugin', 'plugin.json'), { name: 'demo', icon: outside });
  writeJson(path.join(CONFIG, 'plugins', 'installed_plugins.json'), {
    plugins: { 'demo@market': [{ installPath: install, version: '1.0.0' }] },
  });

  const plugin = scanExtensions(null).plugins.find((item) => item.id === 'demo@market');
  assert.equal(plugin?.iconUrl ?? null, null);
});

test('an array-valued enabledPlugins entry counts as enabled', () => {
  resetConfig();
  const install = path.join(root, 'plugin-install');
  fs.mkdirSync(path.join(install, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(path.join(install, 'skills', 'review', 'SKILL.md'), '---\nname: review\n---\n');
  writeJson(path.join(CONFIG, 'plugins', 'installed_plugins.json'), {
    plugins: { 'demo@market': [{ installPath: install, version: '1.0.0' }] },
  });
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'demo@market': ['1.0.0'] },
  });

  const extensions = scanExtensions(null);
  assert.equal(extensions.plugins[0]?.installs[0]?.enabled, true);
  const skill = extensions.skills.find((item) => item.key === 'demo:review');
  assert.equal(skill?.enabled, true);
});

test('a project install stays in its project and out of the global scan', async () => {
  resetConfig();
  const first = project();
  const second = project();
  const install = path.join(root, 'plugin-project-local');
  writeJson(path.join(install, '.claude-plugin', 'plugin.json'), {
    name: 'demo',
    description: 'project plugin',
    version: '1.0.0',
  });
  writeJson(INSTALLED, {
    plugins: {
      'demo@market': [{ scope: 'local', projectPath: first, installPath: install, version: '1.0.0' }],
    },
  });
  writeJson(path.join(first, '.claude', 'settings.local.json'), {
    enabledPlugins: { 'demo@market': true },
  });
  writeJson(path.join(process.env.HERMIT_STATE_DIR!, 'config.json'), {
    projects: [
      { path: first, name: 'First', addedAt: new Date().toISOString() },
      { path: second, name: 'Second', addedAt: new Date().toISOString() },
    ],
  });

  // The scan is the CLI's view from that cwd: another project must not see a
  // local install, and the global scan has no project installs at all.
  assert.equal(
    scanExtensions(null).plugins.some((plugin) => plugin.id === 'demo@market'),
    false,
  );
  assert.equal(
    scanExtensions(second).plugins.some((plugin) => plugin.id === 'demo@market'),
    false,
  );
  const inProject = scanExtensions(first).plugins.find((plugin) => plugin.id === 'demo@market');
  assert.equal(inProject?.installs[0]?.installScope, 'local');
  assert.equal(inProject?.installs[0]?.enabled, true);
  assert.equal(inProject?.description, 'project plugin');

  await ensureLayoutReady();
  const overview = scanExtensionsOverview();
  assert.equal(
    overview.plugins.some((plugin) => plugin.id === 'demo@market'),
    false,
  );
  const firstGroup = overview.projects.find((entry) => entry.path === first);
  const secondGroup = overview.projects.find((entry) => entry.path === second);
  assert.equal(
    firstGroup?.plugins.some((plugin) => plugin.id === 'demo@market'),
    true,
  );
  assert.equal(
    secondGroup?.plugins.some((plugin) => plugin.id === 'demo@market'),
    false,
  );
  assert.equal(firstGroup?.plugins[0]?.installs[0]?.enabled, true);
});

test('the overview keeps global installs global and only project installs in the project view', async () => {
  resetConfig();
  const cwd = project();
  const userInstall = path.join(root, 'plugin-user');
  const projectInstall = path.join(root, 'plugin-project');
  const inheritedInstall = path.join(root, 'plugin-inherited');
  writeJson(path.join(userInstall, '.claude-plugin', 'plugin.json'), {
    name: 'shared',
    description: 'installed everywhere',
  });
  writeJson(path.join(inheritedInstall, '.claude-plugin', 'plugin.json'), {
    name: 'inherited',
    description: 'global only',
  });
  writeJson(INSTALLED, {
    plugins: {
      'shared@market': [
        { scope: 'user', installPath: userInstall, version: '1.0.0' },
        { scope: 'local', projectPath: cwd, installPath: projectInstall, version: '2.0.0' },
      ],
      'inherited@market': [{ scope: 'user', installPath: inheritedInstall, version: '1.0.0' }],
    },
  });
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'shared@market': false },
  });
  writeJson(path.join(cwd, '.claude', 'settings.local.json'), {
    enabledPlugins: { 'shared@market': true },
  });
  writeJson(path.join(process.env.HERMIT_STATE_DIR!, 'config.json'), {
    projects: [{ path: cwd, name: 'Project', addedAt: new Date().toISOString() }],
  });

  await ensureLayoutReady();
  const overview = scanExtensionsOverview();
  const global = overview.plugins.find((plugin) => plugin.id === 'shared@market');
  assert.equal(global?.installs.length, 1);
  assert.equal(global?.installs[0]?.installScope, 'user');
  assert.equal(global?.installs[0]?.enabled, false);
  assert.equal(global?.installs[0]?.enabledScope, 'user');
  assert.equal(
    overview.plugins.some((plugin) => plugin.id === 'inherited@market'),
    true,
  );

  // The local copy makes the plugin a project row; the user-only plugin stays
  // in the global group instead of repeating under every project.
  const group = overview.projects.find((entry) => entry.path === cwd);
  const local = group?.plugins.find((plugin) => plugin.id === 'shared@market');
  assert.equal(local?.installs.length, 2);
  assert.equal(local?.installs[0]?.installScope, 'local');
  assert.equal(local?.installs[0]?.enabled, true);
  assert.equal(local?.installs[0]?.enabledScope, 'local');
  assert.equal(local?.installs[0]?.version, '2.0.0');
  assert.equal(local?.installs[1]?.installScope, 'user');
  assert.equal(
    group?.plugins.some((plugin) => plugin.id === 'inherited@market'),
    false,
  );
});

test('a user install switched by project settings appears in the project group', async () => {
  resetConfig();
  const cwd = project();
  const install = path.join(root, 'plugin-user-override');
  writeJson(path.join(install, '.claude-plugin', 'plugin.json'), { name: 'shared', version: '1.0.0' });
  fs.mkdirSync(path.join(install, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(
    path.join(install, 'skills', 'review', 'SKILL.md'),
    '---\nname: review\ndescription: review code\n---\nbody\n',
  );
  writeJson(path.join(install, 'hooks', 'hooks.json'), {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
  });
  writeJson(INSTALLED, {
    plugins: { 'shared@market': [{ scope: 'user', installPath: install, version: '1.0.0' }] },
  });
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'shared@market': false },
  });
  writeJson(path.join(cwd, '.claude', 'settings.json'), {
    enabledPlugins: { 'shared@market': true },
  });
  writeJson(path.join(process.env.HERMIT_STATE_DIR!, 'config.json'), {
    projects: [{ path: cwd, name: 'Project', addedAt: new Date().toISOString() }],
  });

  await ensureLayoutReady();
  const overview = scanExtensionsOverview();
  const group = overview.projects.find((entry) => entry.path === cwd);
  const plugin = group?.plugins.find((item) => item.id === 'shared@market');
  assert.equal(plugin?.installs.length, 1);
  assert.equal(plugin?.installs[0]?.installScope, 'user');
  assert.equal(plugin?.installs[0]?.enabled, true);
  assert.equal(plugin?.installs[0]?.enabledScope, 'project');
  // The plugin switch is a project override, but its skill definitions are
  // still global; only the plugin row belongs to the project group.
  assert.equal(
    group?.skills.some((skill) => skill.plugin === 'shared@market'),
    false,
  );
  assert.equal(group?.hooks.length, 0);
  assert.equal(
    overview.skills.some((skill) => skill.plugin === 'shared@market'),
    true,
  );
  assert.equal(
    overview.hooks.some((hook) => hook.source === 'shared@market'),
    true,
  );
});

test('a project group carries the components of project-installed plugins', async () => {
  resetConfig();
  const cwd = project();
  const second = project();
  const install = path.join(root, 'plugin-components');
  writeJson(path.join(install, '.claude-plugin', 'plugin.json'), { name: 'demo', version: '1.0.0' });
  fs.mkdirSync(path.join(install, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(
    path.join(install, 'skills', 'review', 'SKILL.md'),
    '---\nname: review\ndescription: review code\n---\nbody\n',
  );
  fs.mkdirSync(path.join(install, 'commands'), { recursive: true });
  fs.writeFileSync(path.join(install, 'commands', 'ship.md'), '---\ndescription: ship it\n---\nship\n');
  writeJson(path.join(install, 'hooks', 'hooks.json'), {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
  });
  writeJson(INSTALLED, {
    plugins: {
      'demo@market': [{ scope: 'project', projectPath: cwd, installPath: install, version: '1.0.0' }],
    },
  });
  writeJson(path.join(cwd, '.claude', 'settings.json'), {
    enabledPlugins: { 'demo@market': true },
  });
  writeJson(path.join(process.env.HERMIT_STATE_DIR!, 'config.json'), {
    projects: [
      { path: cwd, name: 'Project', addedAt: new Date().toISOString() },
      { path: second, name: 'Second', addedAt: new Date().toISOString() },
    ],
  });

  await ensureLayoutReady();
  const overview = scanExtensionsOverview();
  const group = overview.projects.find((entry) => entry.path === cwd);
  assert.equal(
    group?.skills.some((skill) => skill.key === 'demo:review'),
    true,
  );
  assert.equal(
    group?.skills.some((skill) => skill.key === 'demo:ship'),
    true,
  );
  assert.equal(group?.hooks.length, 1);
  assert.equal(
    overview.skills.some((skill) => skill.key === 'demo:review'),
    false,
  );
  assert.equal(
    overview.hooks.some((hook) => hook.scope === 'plugin'),
    false,
  );

  const other = overview.projects.find((entry) => entry.path === second);
  assert.equal(
    other?.skills.some((skill) => skill.key === 'demo:review'),
    false,
  );
  assert.equal(other?.hooks.length, 0);
});

test('a builtin enabled only by project settings appears only in that project', async () => {
  resetConfig();
  const cwd = project();
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'cc-plugin-inherited@builtin': true },
  });
  writeJson(path.join(cwd, '.claude', 'settings.json'), {
    enabledPlugins: { 'cc-plugin-demo@builtin': true },
  });
  writeJson(path.join(process.env.HERMIT_STATE_DIR!, 'config.json'), {
    projects: [{ path: cwd, name: 'Project', addedAt: new Date().toISOString() }],
  });

  await ensureLayoutReady();
  const overview = scanExtensionsOverview();
  assert.equal(
    overview.plugins.some((plugin) => plugin.id === 'cc-plugin-demo@builtin'),
    false,
  );
  const inherited = overview.plugins.find((plugin) => plugin.id === 'cc-plugin-inherited@builtin');
  assert.equal(inherited?.installs[0]?.enabled, true);
  const group = overview.projects.find((entry) => entry.path === cwd);
  const projectRow = group?.plugins.find((plugin) => plugin.id === 'cc-plugin-demo@builtin');
  assert.equal(projectRow?.installs[0]?.enabled, true);
  assert.equal(projectRow?.installs[0]?.enabledScope, 'project');
  assert.equal(
    group?.plugins.some((plugin) => plugin.id === 'cc-plugin-inherited@builtin'),
    false,
  );
});

test('the overview ignores projects that only appear in install records', async () => {
  resetConfig();
  const registered = project();
  const orphan = project();
  const install = path.join(root, 'plugin-orphan');
  writeJson(path.join(install, '.claude-plugin', 'plugin.json'), { name: 'demo', version: '1.0.0' });
  writeJson(INSTALLED, {
    plugins: {
      'demo@market': [{ scope: 'project', projectPath: orphan, installPath: install, version: '1.0.0' }],
    },
  });
  writeJson(path.join(process.env.HERMIT_STATE_DIR!, 'config.json'), {
    projects: [{ path: registered, name: 'Registered', addedAt: new Date().toISOString() }],
  });

  await ensureLayoutReady();
  const overview = scanExtensionsOverview();
  assert.deepEqual(
    overview.projects.map((entry) => entry.path),
    [registered],
  );
  assert.equal(
    overview.projects[0]?.plugins.some((plugin) => plugin.id === 'demo@market'),
    false,
  );
});

test('a local copy of a project install is the one the scan reads', async () => {
  resetConfig();
  const cwd = project();
  const projectInstall = path.join(root, 'plugin-project');
  const localInstall = path.join(root, 'plugin-local');
  writeJson(path.join(projectInstall, '.claude-plugin', 'plugin.json'), { name: 'shared', version: '1.0.0' });
  writeJson(path.join(localInstall, '.claude-plugin', 'plugin.json'), { name: 'shared', version: '2.0.0' });
  writeJson(INSTALLED, {
    plugins: {
      'shared@market': [
        { scope: 'project', projectPath: cwd, installPath: projectInstall, version: '1.0.0' },
        { scope: 'local', projectPath: cwd, installPath: localInstall, version: '2.0.0' },
      ],
    },
  });
  writeJson(path.join(cwd, '.claude', 'settings.json'), { enabledPlugins: { 'shared@market': true } });
  writeJson(path.join(process.env.HERMIT_STATE_DIR!, 'config.json'), {
    projects: [{ path: cwd, name: 'Project', addedAt: new Date().toISOString() }],
  });

  // Local settings outrank project settings, so the local copy is the install
  // Claude Code loads here; both records stay visible in the scan.
  const plugin = scanExtensions(cwd).plugins.find((item) => item.id === 'shared@market');
  assert.equal(plugin?.installs.length, 2);
  assert.equal(plugin?.installs[0]?.installScope, 'local');
  assert.equal(plugin?.installs[0]?.version, '2.0.0');
  assert.equal(plugin?.installs[1]?.installScope, 'project');

  await ensureLayoutReady();
  const group = scanExtensionsOverview().projects.find((entry) => entry.path === cwd);
  assert.equal(group?.plugins[0]?.installs[0]?.installScope, 'local');
  assert.equal(group?.plugins[0]?.installs[0]?.enabled, true);
});

test('resetting a project plugin override follows the default layer again', async () => {
  resetConfig();
  const install = path.join(root, 'plugin-reset');
  writeJson(path.join(CONFIG, 'plugins', 'installed_plugins.json'), {
    plugins: { 'demo@market': [{ installPath: install, version: '1.0.0' }] },
  });
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'demo@market': true },
  });
  const cwd = project();
  writeJson(path.join(cwd, '.claude', 'settings.local.json'), {
    enabledPlugins: { 'demo@market': false },
  });

  const overridden = scanExtensions(cwd).plugins[0];
  assert.equal(overridden?.installs[0]?.enabled, false);
  assert.equal(overridden?.installs[0]?.enabledScope, 'local');

  await toggleExtension({
    kind: 'plugin',
    id: 'demo@market',
    enabled: false,
    resetOverride: true,
    scope: 'local',
    cwd,
  });

  const local = readJson(path.join(cwd, '.claude', 'settings.local.json'));
  assert.equal(local.enabledPlugins, undefined);
  const restored = scanExtensions(cwd).plugins[0];
  assert.equal(restored?.installs[0]?.enabled, true);
  assert.equal(restored?.installs[0]?.enabledScope, 'user');
});

test('a plugin with no enabledPlugins entry follows defaultEnabled', () => {
  resetConfig();
  const install = path.join(root, 'plugin-default-off');
  fs.mkdirSync(path.join(install, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(
    path.join(install, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'demo', defaultEnabled: false }),
  );
  writeJson(path.join(CONFIG, 'plugins', 'installed_plugins.json'), {
    plugins: { 'demo@market': [{ installPath: install, version: '1.0.0' }] },
  });

  assert.equal(scanExtensions(null).plugins[0]?.installs[0]?.enabled, false);
});

test('a skills-dir plugin gates its root skill', () => {
  resetConfig();
  const dir = path.join(CONFIG, 'skills', 'demo');
  fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  writeJson(path.join(dir, '.claude-plugin', 'plugin.json'), {
    name: 'demo',
    version: '2.0.0',
    description: 'demo plugin',
  });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\n');

  const extensions = scanExtensions(null);
  const plugin = extensions.plugins.find((item) => item.id === 'demo@skills-dir');
  assert.equal(plugin?.source, 'skills-dir');
  assert.equal(plugin?.installs[0]?.installScope, 'user');
  assert.equal(plugin?.canUninstall, false);
  assert.equal(plugin?.installs[0]?.enabled, true);
  assert.equal(plugin?.installs[0]?.components.skills, 1);
  const skill = extensions.skills.find((item) => item.key === 'demo');
  assert.equal(skill?.plugin, 'demo@skills-dir');
  assert.equal(skill?.pluginDisabled, false);
  assert.equal(skill?.enabled, true);

  // The plugin switch gates the skill; the skill itself still follows
  // skillOverrides, unlike skills shipped inside a marketplace plugin.
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'demo@skills-dir': false },
  });
  const off = scanExtensions(null).skills.find((item) => item.key === 'demo');
  assert.equal(off?.enabled, false);
  assert.equal(off?.pluginDisabled, true);

  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'demo@skills-dir': true },
    skillOverrides: { demo: 'off' },
  });
  const overridden = scanExtensions(null).skills.find((item) => item.key === 'demo');
  assert.equal(overridden?.enabled, false);
  assert.equal(overridden?.override, 'off');
  assert.equal(overridden?.pluginDisabled, false);
});

test('toggled builtin plugins are listed without an install record', () => {
  resetConfig();
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: {
      'cc-plugin-privacy@builtin': false,
      'cc-plugin-telemetry@builtin': ['1.0.0'],
      'nope@builtin': false,
    },
  });

  const plugins = scanExtensions(null).plugins;
  const privacy = plugins.find((item) => item.id === 'cc-plugin-privacy@builtin');
  assert.equal(privacy?.source, 'builtin');
  assert.equal(privacy?.installs[0]?.enabled, false);
  assert.equal(privacy?.installs[0]?.installPath, null);
  assert.equal(privacy?.canUninstall, false);
  // The CLI's extended array form does not enable a builtin.
  assert.equal(plugins.find((item) => item.id === 'cc-plugin-telemetry@builtin')?.installs[0]?.enabled, false);
  // Keys outside Claude Code's bundled-plugin namespace are not plugins.
  assert.equal(
    plugins.some((item) => item.id === 'nope@builtin'),
    false,
  );
});

test('skills-dir and builtin plugins cannot be uninstalled', async () => {
  resetConfig();
  const dir = path.join(CONFIG, 'skills', 'demo');
  fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  writeJson(path.join(dir, '.claude-plugin', 'plugin.json'), { name: 'demo' });
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'cc-plugin-privacy@builtin': false },
  });

  await assert.rejects(uninstallExtension({ id: 'demo@skills-dir' }), /不能卸载/);
  await assert.rejects(uninstallExtension({ id: 'cc-plugin-privacy@builtin' }), /不能卸载/);
});

test('uninstall runs the CLI at the recorded install scope', { skip: process.platform === 'win32' }, async () => {
  resetConfig();
  const install = path.join(root, 'plugin-uninstall');
  fs.mkdirSync(install, { recursive: true });
  writeJson(INSTALLED, {
    version: 2,
    plugins: {
      'demo@market': [{ scope: 'user', installPath: install, version: '1.0.0' }],
    },
  });
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'demo@market': true },
  });

  const argsFile = path.join(root, 'uninstall-args.txt');
  const bin = path.join(root, 'fake-claude');
  fs.writeFileSync(
    bin,
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$FAKE_ARGS"\necho \'{"command":"uninstall","outcome":"ok"}\'\n',
  );
  fs.chmodSync(bin, 0o755);

  const previousBin = process.env.CLAUDE_BIN;
  const previousArgs = process.env.FAKE_ARGS;
  process.env.CLAUDE_BIN = bin;
  process.env.FAKE_ARGS = argsFile;
  try {
    const written = await uninstallExtension({ id: 'demo@market' });
    assert.equal(written.scope, 'user');
    assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trim().split('\n'), [
      'plugin',
      'uninstall',
      '--scope',
      'user',
      '--json',
      '--',
      'demo@market',
    ]);
  } finally {
    if (previousBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = previousBin;
    if (previousArgs === undefined) delete process.env.FAKE_ARGS;
    else process.env.FAKE_ARGS = previousArgs;
  }
});

test('uninstall selects the requested copy when a plugin has several', {
  skip: process.platform === 'win32',
}, async () => {
  resetConfig();
  const cwd = project();
  const userInstall = path.join(root, 'plugin-copy-user');
  const localInstall = path.join(root, 'plugin-copy-local');
  fs.mkdirSync(userInstall, { recursive: true });
  fs.mkdirSync(localInstall, { recursive: true });
  writeJson(INSTALLED, {
    plugins: {
      'demo@market': [
        { scope: 'user', installPath: userInstall, version: '1.0.0' },
        { scope: 'local', projectPath: cwd, installPath: localInstall, version: '2.0.0' },
      ],
    },
  });
  writeJson(path.join(cwd, '.claude', 'settings.local.json'), {
    enabledPlugins: { 'demo@market': true },
  });
  writeJson(path.join(process.env.HERMIT_STATE_DIR!, 'config.json'), {
    projects: [{ path: cwd, name: 'Project', addedAt: new Date().toISOString() }],
  });

  const argsFile = path.join(root, 'uninstall-copy-args.txt');
  const bin = path.join(root, 'fake-claude-copies');
  fs.writeFileSync(
    bin,
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$FAKE_ARGS"\necho \'{"command":"uninstall","outcome":"ok"}\'\n',
  );
  fs.chmodSync(bin, 0o755);

  const previousBin = process.env.CLAUDE_BIN;
  const previousArgs = process.env.FAKE_ARGS;
  process.env.CLAUDE_BIN = bin;
  process.env.FAKE_ARGS = argsFile;
  try {
    await uninstallExtension({ id: 'demo@market', installScope: 'local', cwd });
    assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trim().split('\n'), [
      'plugin',
      'uninstall',
      '--scope',
      'local',
      '--json',
      '--',
      'demo@market',
    ]);

    await uninstallExtension({ id: 'demo@market', installScope: 'user', cwd });
    assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trim().split('\n'), [
      'plugin',
      'uninstall',
      '--scope',
      'user',
      '--json',
      '--',
      'demo@market',
    ]);
  } finally {
    if (previousBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = previousBin;
    if (previousArgs === undefined) delete process.env.FAKE_ARGS;
    else process.env.FAKE_ARGS = previousArgs;
  }
});

test('a disabled plugin marks its components as unavailable', () => {
  resetConfig();
  const install = path.join(root, 'plugin-off');
  fs.mkdirSync(path.join(install, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(path.join(install, 'skills', 'review', 'SKILL.md'), '---\nname: review\n---\n');
  writeJson(path.join(CONFIG, 'plugins', 'installed_plugins.json'), {
    plugins: { 'demo@market': [{ installPath: install, version: '1.0.0' }] },
  });
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'demo@market': false },
  });

  const extensions = scanExtensions(null);
  assert.equal(extensions.plugins[0]?.installs[0]?.enabled, false);
  const skill = extensions.skills.find((item) => item.key === 'demo:review');
  assert.equal(skill?.enabled, false);
  assert.equal(skill?.modelInvocable, false);
});

test('plugin skills follow the plugin, not skillOverrides', async () => {
  resetConfig();
  const install = path.join(root, 'plugin-skill-override');
  fs.mkdirSync(path.join(install, 'skills', 'review'), { recursive: true });
  fs.writeFileSync(path.join(install, 'skills', 'review', 'SKILL.md'), '---\nname: review\n---\n');
  writeJson(path.join(CONFIG, 'plugins', 'installed_plugins.json'), {
    plugins: { 'demo@market': [{ installPath: install, version: '1.0.0' }] },
  });
  writeJson(path.join(CONFIG, 'settings.json'), {
    enabledPlugins: { 'demo@market': true },
    // The CLI ignores overrides for plugin skills.
    skillOverrides: { 'demo:review': 'off', review: 'off' },
  });

  const skill = scanExtensions(null).skills.find((item) => item.key === 'demo:review');
  assert.equal(skill?.override, null);
  assert.equal(skill?.enabled, true);
  await assert.rejects(toggleExtension({ kind: 'skill', id: 'demo:review', enabled: false }), /插件整体启停/);
});

test('a skill override reports the scope that supplied it', async () => {
  resetConfig();
  fs.mkdirSync(path.join(CONFIG, 'skills', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(CONFIG, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n');
  writeJson(path.join(CONFIG, 'settings.json'), { skillOverrides: { deploy: 'off' } });

  const skill = scanExtensions(null).skills.find((item) => item.key === 'deploy');
  assert.equal(skill?.override, 'off');
  assert.equal(skill?.overrideScope, 'user');

  await toggleExtension({ kind: 'skill', id: 'deploy', enabled: true, skillOverride: 'on' });
  assert.equal(scanExtensions(null).skills.find((item) => item.key === 'deploy')?.enabled, true);
});

test('enabling a project skill over a restricting default writes explicit on', async () => {
  resetConfig();
  fs.mkdirSync(path.join(CONFIG, 'skills', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(CONFIG, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n');
  writeJson(path.join(CONFIG, 'settings.json'), { skillOverrides: { deploy: 'off' } });
  const cwd = project();
  const localFile = path.join(cwd, '.claude', 'settings.local.json');

  // Deleting a local entry would expose the user-level "off" again, so the
  // project layer has to store the CLI's explicit "on".
  await toggleExtension({
    kind: 'skill',
    id: 'deploy',
    enabled: true,
    skillOverride: 'on',
    scope: 'local',
    cwd,
  });
  assert.equal((readJson(localFile).skillOverrides as Record<string, string>).deploy, 'on');
  const enabled = scanExtensions(cwd).skills.find((skill) => skill.key === 'deploy');
  assert.equal(enabled?.enabled, true);
  assert.equal(enabled?.modelInvocable, true);
  // The effective mode is "on" (no override), but the explicit entry still
  // records which layer supplied it so the UI can show the project override.
  assert.equal(enabled?.override, null);
  assert.equal(enabled?.overrideScope, 'local');

  await toggleExtension({
    kind: 'skill',
    id: 'deploy',
    enabled: false,
    skillOverride: 'off',
    scope: 'local',
    cwd,
  });
  const disabled = scanExtensions(cwd).skills.find((skill) => skill.key === 'deploy');
  assert.equal(disabled?.enabled, false);
});

test('hooks are listed under the project whose settings define them', async () => {
  resetConfig();
  const first = project();
  const second = project();
  writeJson(path.join(first, '.claude', 'settings.json'), {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ command: 'first-hook' }] }] },
  });
  writeJson(path.join(second, '.claude', 'settings.json'), {
    hooks: { PostToolUse: [{ hooks: [{ command: 'second-hook' }] }] },
  });
  writeJson(path.join(CONFIG, 'settings.json'), {
    hooks: { SessionStart: [{ hooks: [{ command: 'user-hook' }] }] },
  });
  writeJson(path.join(process.env.HERMIT_STATE_DIR!, 'config.json'), {
    projects: [
      { path: first, name: 'First', addedAt: new Date().toISOString() },
      { path: second, name: 'Second', addedAt: new Date().toISOString() },
    ],
  });

  await ensureLayoutReady();
  const hooks = scanExtensions(first).hooks;
  // User hooks are global; project hooks carry the project they belong to.
  assert.equal(hooks.find((hook) => hook.command === 'user-hook')?.projectPath, null);
  assert.equal(hooks.find((hook) => hook.command === 'first-hook')?.projectName, 'First');
  assert.equal(hooks.find((hook) => hook.command === 'second-hook')?.projectPath, second);
  assert.equal(hooks.find((hook) => hook.command === 'second-hook')?.projectName, 'Second');
});

test('resetting a local skill override follows the default layer again', async () => {
  resetConfig();
  fs.mkdirSync(path.join(CONFIG, 'skills', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(CONFIG, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n');
  writeJson(path.join(CONFIG, 'settings.json'), { skillOverrides: { deploy: 'off' } });
  const cwd = project();
  const localFile = path.join(cwd, '.claude', 'settings.local.json');

  await toggleExtension({
    kind: 'skill',
    id: 'deploy',
    enabled: true,
    skillOverride: 'on',
    scope: 'local',
    cwd,
  });
  assert.equal((readJson(localFile).skillOverrides as Record<string, string>).deploy, 'on');

  // Removing the project entry must not write an explicit value: the default
  // layer's "off" applies again.
  await toggleExtension({
    kind: 'skill',
    id: 'deploy',
    enabled: true,
    resetOverride: true,
    scope: 'local',
    cwd,
  });
  assert.equal(readJson(localFile).skillOverrides, undefined);
  const skill = scanExtensions(cwd).skills.find((item) => item.key === 'deploy');
  assert.equal(skill?.enabled, false);
  assert.equal(skill?.override, 'off');
  assert.equal(skill?.overrideScope, 'user');
});

test('the hook switch reports and resets the layer that set it', async () => {
  resetConfig();
  const cwd = project();
  const localFile = path.join(cwd, '.claude', 'settings.local.json');
  writeJson(localFile, { disableAllHooks: true });

  const disabled = scanExtensions(cwd);
  assert.equal(disabled.disableAllHooks, true);
  assert.equal(disabled.disableAllHooksScope, 'local');

  await toggleExtension({
    kind: 'hooks',
    id: 'hooks',
    enabled: true,
    resetOverride: true,
    scope: 'local',
    cwd,
  });
  assert.equal(readJson(localFile).disableAllHooks, undefined);
  const enabled = scanExtensions(cwd);
  assert.equal(enabled.disableAllHooks, false);
  assert.equal(enabled.disableAllHooksScope, null);

  // A global restriction is the default layer's, not the project's.
  writeJson(path.join(CONFIG, 'settings.json'), { disableAllHooks: true });
  assert.equal(scanExtensions(cwd).disableAllHooksScope, 'user');
});

test('a symlinked skill directory is listed like the CLI lists it', () => {
  resetConfig();
  const target = path.join(root, 'linked-skill');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'SKILL.md'), '---\nname: linked\ndescription: linked in\n---\n');
  fs.mkdirSync(path.join(CONFIG, 'skills'), { recursive: true });
  fs.symlinkSync(target, path.join(CONFIG, 'skills', 'linked'), 'dir');

  const skill = scanExtensions(null).skills.find((item) => item.key === 'linked');
  assert.equal(skill?.scope, 'user');
  assert.equal(skill?.description, 'linked in');
});

test('skill preview reads through a symlink but not outside the skill roots', () => {
  resetConfig();
  const target = path.join(root, 'preview-skill');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'SKILL.md'), '# Preview\n');
  fs.mkdirSync(path.join(CONFIG, 'skills'), { recursive: true });
  fs.symlinkSync(target, path.join(CONFIG, 'skills', 'preview'), 'dir');

  const content = readSkillFile(path.join(CONFIG, 'skills', 'preview', 'SKILL.md'), null);
  assert.match(content.content, /Preview/);

  const outside = path.join(root, 'outside.md');
  fs.writeFileSync(outside, '# Outside\n');
  assert.throws(() => readSkillFile(outside, null), /技能目录/);
});

test('a JSONC settings file is ignored by the CLI and by the panel', async () => {
  resetConfig();
  fs.mkdirSync(path.join(CONFIG, 'skills', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(CONFIG, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n');
  const relaxed = '// comment\n{\n  "skillOverrides": { "deploy": "off" },\n}\n';
  fs.writeFileSync(path.join(CONFIG, 'settings.json'), relaxed);

  const skill = scanExtensions(null).skills.find((item) => item.key === 'deploy');
  assert.equal(skill?.override, null);

  await assert.rejects(toggleExtension({ kind: 'skill', id: 'deploy', enabled: false }), /严格 JSON/);
  assert.equal(fs.readFileSync(path.join(CONFIG, 'settings.json'), 'utf8'), relaxed);
});
