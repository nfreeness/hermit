import { EXTENSION_MODULE_ORDER } from '@hermit/protocol';
import type {
  ClaudeExtensionsOverview,
  CodexExtensionsView,
  CodexMcpServerInfo,
  CodexSkillInfo,
  ExtensionAction,
  ExtensionItem,
  ExtensionModuleGroup,
  ExtensionModuleView,
  HookInfo,
  McpServerInfo,
  PluginInfo,
  SkillInfo,
  SkillRef,
} from '@hermit/protocol';

/**
 * Project one provider's own payload into the provider-neutral module
 * container. Every runtime writes this mapping once; the page and the settings
 * surface read the container and never branch on a backend.
 *
 * The provider payloads stay alongside for the compatibility window. The
 * container is the only shape a new harness has to fill in.
 */

const GLOBAL_GROUP = 'global';

/**
 * Apply the shared tab order. A provider declares only its own modules, so the
 * order is derived here rather than restated by each provider. Modules the
 * order does not know keep their relative position after the known ones.
 */
export function orderModuleViews(views: ExtensionModuleView[]): ExtensionModuleView[] {
  const rank = (id: string): number => {
    const index = (EXTENSION_MODULE_ORDER as readonly string[]).indexOf(id);
    return index === -1 ? EXTENSION_MODULE_ORDER.length : index;
  };
  return [...views].sort((a, b) => rank(a.id) - rank(b.id));
}

function action(id: string, target: ExtensionAction['target'], writes = false): ExtensionAction {
  return { id, target, ...(writes ? { writes: true } : {}) };
}

function enabledActions(ids: readonly string[]): ExtensionAction[] {
  return ids.map((id) => action(id, 'item', true));
}

function group(id: string, label: string, path: string | null = null): ExtensionModuleGroup {
  return { id, label, path };
}

function itemId(groupId: string, id: string): string {
  return `${groupId}\u0000${id}`;
}

/**
 * A provider row Hermit has no specific shape for. The item keeps the base
 * fields (and the provider's own kind token), so the page renders it instead
 * of dropping it or falling back to `any`.
 */
export function genericItem(
  groupId: string,
  id: string,
  title: string,
  options: { subtitle?: string; enabled?: boolean; providerKind?: string; status?: string } = {},
): ExtensionItem {
  return {
    kind: 'generic',
    id: itemId(groupId, id),
    groupId,
    title,
    ...(options.subtitle ? { subtitle: options.subtitle } : {}),
    ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
    ...(options.providerKind ? { providerKind: options.providerKind } : {}),
    ...(options.status ? { status: options.status } : {}),
  };
}

function pluginItem(plugin: PluginInfo, groupId: string): ExtensionItem {
  const install = plugin.installs[0];
  return {
    kind: 'plugin',
    id: itemId(groupId, plugin.id),
    groupId,
    title: plugin.name,
    ...(plugin.description ? { subtitle: plugin.description } : {}),
    enabled: install?.enabled ?? false,
    pluginId: plugin.id,
    version: install?.version ?? null,
    ...(plugin.iconUrl ? { iconUrl: plugin.iconUrl } : {}),
    detail: plugin,
  };
}

function skillRefOf(skill: SkillInfo): SkillRef {
  return {
    name: skill.name,
    path: skill.path,
    scope: skill.scope,
    enabled: skill.enabled,
    userInvocable: skill.userInvocable,
    modelInvocable: skill.modelInvocable,
    ...(skill.description ? { description: skill.description } : {}),
    source: skill.plugin ?? 'runtime',
  };
}

function skillItem(skill: SkillInfo, groupId: string): ExtensionItem {
  return {
    kind: 'skill',
    id: itemId(groupId, skillKey(skill)),
    groupId,
    title: skill.name,
    ...(skill.description ? { subtitle: skill.description } : {}),
    enabled: skill.enabled,
    skill: skillRefOf(skill),
    detail: skill,
  };
}

function skillKey(skill: SkillInfo): string {
  return `${skill.scope}:${skill.plugin ?? ''}:${skill.key}`;
}

function hookItem(hook: HookInfo, groupId: string): ExtensionItem {
  return {
    kind: 'hook',
    id: itemId(groupId, hook.id),
    groupId,
    title: hook.event,
    ...(hook.matcher ? { subtitle: hook.matcher } : {}),
    enabled: hook.enabled,
    event: hook.event,
    matcher: hook.matcher,
    detail: hook,
  };
}

function mcpItem(server: McpServerInfo, groupId: string): ExtensionItem {
  return {
    kind: 'mcp',
    id: itemId(groupId, `${server.scope}:${server.name}:${server.source}`),
    groupId,
    title: server.name,
    enabled: server.enabled,
    transport: server.transport,
    scope: server.scope,
    detail: server,
  };
}

function moduleView(
  id: string,
  kind: string,
  source: ExtensionModuleView['source'],
  generatedAt: string,
  items: ExtensionItem[],
  actions: ExtensionAction[],
  groups: ExtensionModuleGroup[],
  extra: Pick<ExtensionModuleView, 'stale' | 'error'> = {},
): ExtensionModuleView {
  return {
    id,
    label: id,
    kind,
    items,
    actions,
    source,
    generatedAt,
    groups,
    ...extra,
  };
}

/* --------------------------------- Claude -------------------------------- */

/** Claude's fixed entry: one machine-wide overview with a group per project. */
export function claudeModuleViews(overview: ClaudeExtensionsOverview): ExtensionModuleView[] {
  const projectGroups = overview.projects.map((project) =>
    group(`project:${project.path}`, project.name, project.path),
  );

  const plugins: ExtensionModuleView = moduleView(
    'plugins',
    'plugins',
    'file',
    overview.generatedAt,
    [
      ...overview.plugins.map((plugin) => pluginItem(plugin, GLOBAL_GROUP)),
      ...overview.projects.flatMap((project) =>
        project.plugins.map((plugin) => pluginItem(plugin, `project:${project.path}`)),
      ),
    ],
    [...enabledActions(['toggle']), action('uninstall', 'item', true)],
    [group(GLOBAL_GROUP, 'global'), ...projectGroups],
  );

  const skillGroups: ExtensionModuleGroup[] = [
    { ...group('skills:user', 'scope:user'), readOnly: false },
    group('skills:plugin', 'plugin'),
    group('skills:managed', 'managed'),
    ...projectGroups.map((entry) => ({ ...entry, id: `skills:${entry.id}` })),
  ];
  const skills: ExtensionModuleView = moduleView(
    'skills',
    'skills',
    'file',
    overview.generatedAt,
    [
      ...overview.skills.map((skill) =>
        skillItem(
          skill,
          skill.scope === 'plugin' ? 'skills:plugin' : skill.scope === 'managed' ? 'skills:managed' : 'skills:user',
        ),
      ),
      ...overview.projects.flatMap((project) =>
        project.skills.map((skill) => skillItem(skill, `skills:project:${project.path}`)),
      ),
    ],
    [action('toggle', 'item', true), action('read-skill', 'item')],
    skillGroups,
  );

  const hookGroups: ExtensionModuleGroup[] = [
    {
      id: 'hooks:user',
      label: 'global',
      path: null,
      switch: { enabled: !overview.disableAllHooks, scope: overview.disableAllHooksScope },
    },
    group('hooks:plugin', 'plugin'),
    ...overview.projects.map((project) => ({
      id: `hooks:project:${project.path}`,
      label: project.name,
      path: project.path,
      switch: {
        enabled: !project.disableAllHooks,
        scope: project.disableAllHooksScope,
        canReset: project.disableAllHooksScope === 'local',
      },
    })),
  ];
  const hooks: ExtensionModuleView = moduleView(
    'hooks',
    'hooks',
    'file',
    overview.generatedAt,
    [
      ...overview.hooks.map((hook) => hookItem(hook, hook.scope === 'plugin' ? 'hooks:plugin' : 'hooks:user')),
      ...overview.projects.flatMap((project) =>
        project.hooks.map((hook) => hookItem(hook, `hooks:project:${project.path}`)),
      ),
    ],
    [action('toggle', 'module', true)],
    hookGroups,
  );

  const mcp: ExtensionModuleView = moduleView(
    'mcp',
    'mcp',
    'file',
    overview.generatedAt,
    [
      ...overview.mcp.map((server) => mcpItem(server, GLOBAL_GROUP)),
      ...overview.projects.flatMap((project) =>
        project.mcp.map((server) => mcpItem(server, `project:${project.path}`)),
      ),
    ],
    [action('toggle', 'item', true)],
    [{ ...group(GLOBAL_GROUP, 'global'), readOnly: true }, ...projectGroups],
  );

  return orderModuleViews([plugins, skills, hooks, mcp]);
}

/* --------------------------------- Codex --------------------------------- */

function codexSkillItem(skill: CodexSkillInfo): ExtensionItem {
  const groupId = `scope:${skill.scope}`;
  return {
    kind: 'skill',
    id: itemId(groupId, skill.path || skill.name),
    groupId,
    title: skill.displayName ?? skill.name,
    ...(skill.description ? { subtitle: skill.description } : {}),
    enabled: skill.enabled,
    skill: {
      name: skill.name,
      ...(skill.displayName ? { displayName: skill.displayName } : {}),
      path: skill.path,
      scope: skill.scope,
      enabled: skill.enabled,
      ...(skill.description ? { description: skill.description } : {}),
      source: skill.pluginId ?? 'runtime',
    },
    detail: skill,
  };
}

function codexMcpItem(server: CodexMcpServerInfo): ExtensionItem {
  const groupId = server.pluginId ? 'plugin' : 'servers';
  return {
    kind: 'mcp',
    id: itemId(groupId, server.name),
    groupId,
    title: server.name,
    ...(server.endpoint ? { subtitle: server.endpoint } : {}),
    enabled: server.enabled,
    transport: server.transport,
    runtimeStatus: server.runtimeStatus,
    endpoint: server.endpoint,
    tools: server.tools,
    detail: server,
  };
}

/** Codex's runtime view has two read-only modules and an MCP reload action. */
export function codexModuleViews(
  view: CodexExtensionsView,
  generatedAt: string,
  stale: boolean,
): ExtensionModuleView[] {
  const skillError = view.errors.find((error) => error.section === 'skills');
  const mcpError = view.errors.find((error) => error.section === 'mcp');

  const scopes = ['user', 'repo', 'system', 'admin'] as const;
  const skillGroups: ExtensionModuleGroup[] = scopes
    .filter((scope) => view.skills.some((skill) => skill.scope === scope))
    .map((scope) => ({ id: `scope:${scope}`, label: `scope:${scope}`, path: null }));

  const skills: ExtensionModuleView = moduleView(
    'skills',
    'skills',
    'runtime',
    generatedAt,
    view.skills.map(codexSkillItem),
    [action('toggle', 'item', true), action('read-skill', 'item')],
    skillGroups.length > 0 ? skillGroups : [{ id: 'scope:user', label: 'scope:user', path: null }],
    {
      ...(stale ? { stale: true } : {}),
      ...(skillError ? { error: { code: 'inventory_read_failed', message: skillError.message } } : {}),
      ...(view.skillErrors.length > 0
        ? { issues: view.skillErrors.map((error) => ({ path: error.path, message: error.message })) }
        : {}),
    },
  );

  const mcpGroups: ExtensionModuleGroup[] = [];
  if (view.mcpServers.some((server) => !server.pluginId)) {
    mcpGroups.push({ id: 'servers', label: 'servers', path: null });
  }
  if (view.mcpServers.some((server) => server.pluginId)) {
    mcpGroups.push({ id: 'plugin', label: 'plugin', path: null });
  }
  // Only a server defined in the writable user layer gets controls; a
  // plugin-provided or lower-layer row stays read-only.
  const writableMcp = view.mcpServers.some((server) => server.userConfig);
  const mcp: ExtensionModuleView = moduleView(
    'mcp',
    'mcp',
    'runtime',
    generatedAt,
    view.mcpServers.map(codexMcpItem),
    [
      ...(writableMcp
        ? [action('toggle', 'item', true), action('edit-mcp', 'item', true), action('remove-mcp', 'item', true)]
        : []),
      action('reload-mcp', 'module'),
    ],
    mcpGroups.length > 0 ? mcpGroups : [{ id: 'servers', label: 'servers', path: null }],
    mcpError ? { error: { code: 'inventory_read_failed', message: mcpError.message } } : {},
  );

  return [skills, mcp];
}
