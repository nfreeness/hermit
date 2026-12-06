import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  ClaudeExtensionsOverview,
  CodexExtensionsView,
  HookInfo,
  McpServerInfo,
  PluginInfo,
  SkillInfo,
} from '@hermit/protocol';
import { claudeModuleViews, codexModuleViews, genericItem, orderModuleViews } from './views.js';
import { codexPluginModuleStub } from '../codex/plugins.js';

/**
 * The container is the provider-neutral shape the page reads. These cover the
 * shape each provider produces: modules, groups, typed items with their
 * management detail, and per-module freshness.
 */

const plugin: PluginInfo = {
  id: 'demo@market',
  name: 'demo',
  marketplace: 'market',
  source: 'marketplace',
  description: 'demo plugin',
  canUninstall: true,
  installs: [
    {
      installScope: 'user',
      projectPath: null,
      projectName: null,
      installPath: '/plugins/demo',
      version: '1.0.0',
      enabled: true,
      enabledScope: null,
      components: { skills: 1, commands: 0, agents: 0, hooks: 0, mcpServers: 0, lspServers: 0 },
    },
  ],
};

const skill = (name: string, scope: SkillInfo['scope']): SkillInfo => ({
  name,
  key: name,
  description: `${name} skill`,
  kind: 'skill',
  scope,
  path: `/skills/${name}/SKILL.md`,
  plugin: scope === 'plugin' ? 'demo@market' : null,
  pluginDisabled: false,
  override: null,
  overrideScope: null,
  enabled: true,
  modelInvocable: true,
  userInvocable: true,
});

const hook = (id: string, scope: HookInfo['scope']): HookInfo => ({
  id,
  event: 'PreToolUse',
  matcher: null,
  scope,
  source: scope === 'plugin' ? 'demo@market' : '/settings.json',
  projectPath: null,
  projectName: null,
  command: 'echo hi',
  enabled: true,
  canToggle: false,
});

const mcp = (name: string, scope: McpServerInfo['scope']): McpServerInfo => ({
  name,
  scope,
  source: '/config',
  transport: 'stdio',
  command: 'npx',
  args: ['server'],
  url: null,
  enabled: true,
  disabledBy: null,
});

function claudeOverview(): ClaudeExtensionsOverview {
  return {
    generatedAt: '2026-12-02T00:00:00.000Z',
    timeZone: 'UTC',
    plugins: [plugin],
    skills: [skill('review', 'user'), skill('demo:review', 'plugin')],
    hooks: [hook('user:0', 'user'), hook('plugin:0', 'plugin')],
    mcp: [mcp('global', 'user')],
    disableAllHooks: true,
    disableAllHooksScope: 'user',
    projects: [
      {
        path: '/repo',
        name: 'repo',
        plugins: [plugin],
        skills: [skill('project-only', 'project')],
        hooks: [hook('project:0', 'project')],
        mcp: [mcp('project-only', 'project')],
        disableAllHooks: false,
        disableAllHooksScope: 'local',
      },
    ],
    files: [],
  };
}

test('claude modules carry groups, typed items and module actions', () => {
  const views = claudeModuleViews(claudeOverview());
  assert.deepEqual(
    views.map((view) => view.id),
    ['plugins', 'skills', 'mcp', 'hooks'],
  );
  for (const view of views) {
    assert.equal(view.source, 'file');
    assert.equal(view.generatedAt, '2026-12-02T00:00:00.000Z');
    assert.deepEqual(view.error, undefined);
    assert.deepEqual(view.stale, undefined);
  }

  const plugins = views[0];
  assert.deepEqual(
    plugins.groups?.map((group) => [group.id, group.path]),
    [
      ['global', null],
      ['project:/repo', '/repo'],
    ],
  );
  assert.deepEqual(
    plugins.actions.map((action) => action.id),
    ['toggle', 'uninstall'],
  );
  assert.equal(plugins.items.length, 2);
  const projectPlugin = plugins.items.find((item) => item.groupId === 'project:/repo');
  assert.equal(projectPlugin?.kind, 'plugin');
  assert.equal(projectPlugin?.kind === 'plugin' ? projectPlugin.detail?.id : null, 'demo@market');

  const skills = views[1];
  assert.ok(skills.groups?.some((group) => group.id === 'skills:plugin'));
  assert.ok(skills.items.every((item) => item.kind === 'skill' && item.skill.name.length > 0));
  assert.ok(skills.actions.some((action) => action.id === 'read-skill'));

  const hooks = views[3];
  const globalHooks = hooks.groups?.find((group) => group.id === 'hooks:user');
  assert.equal(globalHooks?.switch?.enabled, false);
  assert.equal(globalHooks?.switch?.scope, 'user');
  const projectHooks = hooks.groups?.find((group) => group.id === 'hooks:project:/repo');
  assert.equal(projectHooks?.switch?.enabled, true);
  assert.equal(projectHooks?.switch?.canReset, true);

  const mcp = views[2];
  assert.equal(mcp.groups?.[0]?.readOnly, true);
  assert.equal(mcp.groups?.[1]?.path, '/repo');
  assert.ok(mcp.items.every((item) => item.kind === 'mcp' && item.detail?.name));
});

function codexView(): CodexExtensionsView {
  return {
    cwd: null,
    skills: [
      {
        name: 'release',
        displayName: 'Release',
        description: 'release skill',
        shortDescription: null,
        path: '/repo/.agents/skills/release/SKILL.md',
        scope: 'repo',
        enabled: true,
        pluginId: null,
      },
    ],
    skillErrors: [{ path: '/repo/.agents/skills/broken/SKILL.md', message: 'invalid frontmatter' }],
    mcpServers: [
      {
        name: 'docs',
        pluginId: null,
        transport: 'http',
        endpoint: 'https://docs.test',
        runtimeStatus: 'connected',
        authStatus: 'oAuth',
        tools: ['search'],
        toolsError: null,
        enabled: true,
      },
    ],
    config: null,
    errors: [{ section: 'mcp', message: 'MCP status timed out' }],
  };
}

test('codex modules declare the skill toggle and report freshness per section', () => {
  const views = codexModuleViews(codexView(), '2026-12-02T00:00:00.000Z', true);
  assert.deepEqual(
    views.map((view) => view.id),
    ['skills', 'mcp'],
  );

  const skills = views[0];
  assert.equal(skills.stale, true);
  assert.equal(skills.source, 'runtime');
  assert.deepEqual(
    skills.groups?.map((group) => group.label),
    ['scope:repo'],
  );
  assert.equal(skills.items[0]?.kind, 'skill');
  assert.equal(skills.items[0]?.kind === 'skill' ? skills.items[0].detail?.name : null, 'release');
  assert.deepEqual(
    skills.actions.map((action) => [action.id, action.target, action.writes]),
    [
      ['toggle', 'item', true],
      ['read-skill', 'item', undefined],
    ],
  );
  assert.equal(skills.error, undefined);
  assert.deepEqual(skills.issues, [{ path: '/repo/.agents/skills/broken/SKILL.md', message: 'invalid frontmatter' }]);

  const mcp = views[1];
  assert.equal(mcp.stale, undefined);
  assert.equal(mcp.error?.code, 'inventory_read_failed');
  assert.deepEqual(
    mcp.actions.map((action) => [action.id, action.target]),
    [['reload-mcp', 'module']],
  );
  const item = mcp.items[0];
  assert.equal(item?.kind, 'mcp');
  if (item?.kind === 'mcp') {
    assert.equal(item.endpoint, 'https://docs.test');
    assert.deepEqual(item.tools, ['search']);
    assert.equal(item.runtimeStatus, 'connected');
  }
});

test('module views follow the shared tab order, plugins first and hooks last', () => {
  const claude = claudeModuleViews(claudeOverview());
  assert.deepEqual(
    orderModuleViews([...claude].reverse()).map((view) => view.id),
    ['plugins', 'skills', 'mcp', 'hooks'],
  );

  const codex = codexModuleViews(codexView(), '2026-12-02T00:00:00.000Z', false);
  const plugins = codexPluginModuleStub('2026-12-02T00:00:00.000Z');
  assert.deepEqual(
    orderModuleViews([...codex, plugins]).map((view) => view.id),
    ['plugins', 'skills', 'mcp'],
  );

  // A module the shared order does not know keeps its place after the known ones.
  assert.deepEqual(
    orderModuleViews([{ ...plugins, id: 'lsp' }, ...codex]).map((view) => view.id),
    ['skills', 'mcp', 'lsp'],
  );
});

test('an unknown provider row degrades to a shaped generic item', () => {
  const item = genericItem('lsp', 'typescript', 'TypeScript', {
    subtitle: 'language server',
    enabled: true,
    providerKind: 'lsp',
    status: 'running',
  });
  assert.equal(item.kind, 'generic');
  assert.equal(item.id, 'lsp\u0000typescript');
  assert.equal(item.groupId, 'lsp');
  assert.equal(item.kind === 'generic' ? item.providerKind : null, 'lsp');
});
