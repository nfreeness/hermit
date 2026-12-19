/**
 * Claude Code extensions, read from the same files the CLI reads.
 *
 * There is no second registry here. A plugin exists because
 * `~/.claude/plugins/installed_plugins.json` says so and `enabledPlugins` names
 * it; a skill exists because a `SKILL.md` is on one of the CLI's scan paths; an
 * MCP server exists because `.mcp.json` or `~/.claude.json` defines it. Toggles
 * write the CLI's own keys, so the next `claude` process sees them too.
 */
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type {
  ClaudeExtensions,
  ClaudeExtensionsOverview,
  ExtensionProjectOverview,
  ExtensionScope,
  ExtensionSettingsFiles,
  ExtensionToggleRequest,
  HookInfo,
  McpServerInfo,
  McpTransport,
  PluginComponents,
  PluginInfo,
  PluginInstall,
  PluginSource,
  SkillContent,
  SkillInfo,
  SkillOverride,
} from '@hermit/protocol';
import { CLAUDE_CONFIG_DIR, HOME, readJson, writeJsonAtomic } from '../config.js';
import { extensionIconUrl } from '../extensions/icons.js';
import { sanitizeEnv } from '../process/claude-spawn.js';
import { readSettingsObject, writeTarget, settingsPath, writeSettingsObject } from './settings.js';
import { SERVER_TIME_ZONE, serverNow } from '../time.js';
import { listProjects } from './store.js';
import { errorMessage } from '../coded-error.js';
import { asArray, asObject, stringValue } from '../json-guards.js';

const USER_SKILLS = path.join(CLAUDE_CONFIG_DIR, 'skills');
const USER_COMMANDS = path.join(CLAUDE_CONFIG_DIR, 'commands');
const PLUGINS_DIR = path.join(CLAUDE_CONFIG_DIR, 'plugins');
const INSTALLED_PLUGINS = path.join(PLUGINS_DIR, 'installed_plugins.json');
const CLAUDE_JSON = path.join(HOME, '.claude.json');

interface ScopeValue {
  scope: ExtensionScope;
  value: Record<string, unknown>;
}

type InstallScope = 'user' | 'project' | 'local';

interface InstallRecord {
  installScope: InstallScope;
  projectPath: string | null;
  installPath: string | null;
  version: string | null;
  /** `defaultEnabled` from the marketplace entry or manifest; defaults to true. */
  defaultEnabled: boolean;
}

interface InstalledPlugin {
  id: string;
  name: string;
  marketplace: string | null;
  source: Exclude<PluginSource, 'builtin'>;
  description: string | null;
  installs: InstallRecord[];
}

interface ExtensionContext {
  path: string | null;
  name: string | null;
  scopes: ScopeValue[];
}

/**
 * `enabledPlugins` values are a boolean, or an array of version constraints
 * (an extended form the schema accepts). Any other value is ignored by the
 * CLI, which falls back to the plugin's `defaultEnabled`.
 */
function pluginEnabledValue(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) return true;
  return null;
}

function readJsonFile(file: string): Record<string, unknown> | null {
  return readJson<Record<string, unknown> | null>(file, null);
}

/**
 * One overview scans the global context and every project, and those contexts
 * share most of their files. The cache lives for one scan only, so an edit on
 * disk is still picked up by the next request.
 */
interface ScanCache {
  json: Map<string, Record<string, unknown> | null>;
  components: Map<string, PluginComponents>;
}

function cachedJson(cache: ScanCache | undefined, file: string): Record<string, unknown> | null {
  if (!cache) return readJsonFile(file);
  if (cache.json.has(file)) return cache.json.get(file) ?? null;
  const value = readJsonFile(file);
  cache.json.set(file, value);
  return value;
}

/**
 * A strict read for files this module is about to rewrite. `readJsonFile`
 * cannot tell "missing" from "unparseable", and writing `{}` over a broken
 * `~/.claude.json` would erase every MCP server and account entry in it.
 */
function readJsonFileStrict(file: string): {
  value: Record<string, unknown>;
  error?: string;
} {
  if (!existsSync(file)) return { value: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { value: {}, error: '文件内容不是 JSON 对象' };
    }
    return { value: parsed as Record<string, unknown> };
  } catch (error) {
    return { value: {}, error: errorMessage(error) };
  }
}

function scopesFor(cwd: string | null): ScopeValue[] {
  const scopes: ScopeValue[] = [];
  const add = (scope: 'user' | 'project' | 'local') => {
    const read = readSettingsObject(scope, cwd);
    // Claude Code ignores a settings file that is not strict JSON. Showing its
    // values as effective would make the panel disagree with the CLI, and
    // rewriting it would silently activate a tier the CLI had dropped.
    if (read.relaxed) return;
    scopes.push({ scope, value: read.value });
  };
  add('user');
  if (cwd) {
    add('project');
    add('local');
  }
  return scopes;
}

/** Highest precedence (local > project > user) value of a top-level key. */
function effective(scopes: ScopeValue[], key: string): { value: unknown; scope: ExtensionScope | null } {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const value = scopes[i].value[key];
    if (value !== undefined) return { value, scope: scopes[i].scope };
  }
  return { value: undefined, scope: null };
}

function effectiveMap(scopes: ScopeValue[], key: string): Map<string, { value: unknown; scope: ExtensionScope }> {
  const out = new Map<string, { value: unknown; scope: ExtensionScope }>();
  for (const { scope, value } of scopes) {
    const map = asObject(value[key]);
    if (!map) continue;
    for (const [entryKey, entryValue] of Object.entries(map)) out.set(entryKey, { value: entryValue, scope });
  }
  return out;
}

function readPluginManifest(installPath: string | null): Record<string, unknown> | null {
  if (!installPath) return null;
  return readJsonFile(path.join(installPath, '.claude-plugin', 'plugin.json'));
}

/**
 * The icon Claude Code shows for a plugin: `icon` in its manifest, else the
 * conventional file beside it. Both are resolved inside the installed package;
 * SVG is skipped because the icon route only serves raster images.
 */
const PLUGIN_ICON_FILES = [
  path.join('.claude-plugin', 'icon.png'),
  path.join('.claude-plugin', 'icon.jpg'),
  path.join('.claude-plugin', 'icon.jpeg'),
  path.join('assets', 'icon.png'),
  path.join('assets', 'icon.jpg'),
  path.join('assets', 'icon.jpeg'),
];

function pluginIconUrl(installPath: string | null): string | null {
  if (!installPath) return null;
  const declared = stringValue(readPluginManifest(installPath)?.icon);
  for (const candidate of declared ? [declared, ...PLUGIN_ICON_FILES] : PLUGIN_ICON_FILES) {
    const file = path.isAbsolute(candidate) ? candidate : path.join(installPath, candidate);
    const url = extensionIconUrl(file, installPath);
    if (url) return url;
  }
  return null;
}

function readInstalledPlugins(): InstalledPlugin[] {
  const out: InstalledPlugin[] = [];
  const seen = new Set<string>();

  const root = readJsonFile(INSTALLED_PLUGINS);
  const plugins = asObject(root?.plugins);
  if (plugins) {
    for (const [id, raw] of Object.entries(plugins)) {
      const at = id.lastIndexOf('@');
      const name = at > 0 ? id.slice(0, at) : id;
      const marketplace = at > 0 ? id.slice(at + 1) : null;
      const entries = asArray(raw)
        .map((item) => asObject(item))
        .filter((item) => item !== null);
      const records: InstallRecord[] = [];
      for (const entry of entries) {
        const installScope: InstallScope =
          entry.scope === 'project' || entry.scope === 'local' || entry.scope === 'user' ? entry.scope : 'user';
        const projectPath = installScope === 'user' ? null : stringValue(entry.projectPath);
        // A legacy record without a scope/path is a user install. A project
        // record always names its project; without one it cannot be placed.
        if (installScope !== 'user' && !projectPath) continue;
        const installPath = stringValue(entry.installPath) ?? marketplaceInstallPath(name, marketplace);
        records.push({
          installScope,
          projectPath,
          installPath,
          version: stringValue(entry.version),
          defaultEnabled: defaultEnabledOf(name, marketplace, installPath),
        });
      }
      // Older files stored the record directly instead of an array.
      if (records.length === 0) {
        const legacy = asObject(raw);
        const installPath = stringValue(legacy?.installPath) ?? marketplaceInstallPath(name, marketplace);
        records.push({
          installScope: 'user',
          projectPath: null,
          installPath,
          version: stringValue(legacy?.version),
          defaultEnabled: defaultEnabledOf(name, marketplace, installPath),
        });
      }
      // The plugin's own description travels with the install; use the first
      // manifest that declares one.
      const description =
        records.map((record) => stringValue(readPluginManifest(record.installPath)?.description)).find(Boolean) ?? null;
      out.push({
        id,
        name,
        marketplace,
        source: 'marketplace',
        description,
        installs: records,
      });
      seen.add(id);
    }
  }

  // A plugin initialized in the skills directory is installed without a
  // marketplace record. The CLI lists it as `<name>@skills-dir` and cannot
  // uninstall it. Project `.claude/skills` plugins are trust-gated by the CLI
  // and are listed as project skills by `scanProjectSkills`, not here.
  for (const dir of childDirs(USER_SKILLS)) {
    const manifest = readJsonFile(path.join(dir, '.claude-plugin', 'plugin.json'));
    if (!manifest) continue;
    const name = stringValue(manifest.name) ?? path.basename(dir);
    const id = `${name}@skills-dir`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      marketplace: 'skills-dir',
      source: 'skills-dir',
      description: stringValue(manifest.description),
      installs: [
        {
          installScope: 'user',
          projectPath: null,
          installPath: dir,
          version: stringValue(manifest.version),
          defaultEnabled: defaultEnabledOf(name, null, dir),
        },
      ],
    });
  }

  return out;
}

/**
 * A plugin with no `enabledPlugins` entry follows its `defaultEnabled`, which
 * defaults to true. The marketplace entry overrides the plugin manifest.
 */
function defaultEnabledOf(name: string, marketplace: string | null, installPath: unknown): boolean {
  if (marketplace) {
    const known = readJsonFile(path.join(PLUGINS_DIR, 'known_marketplaces.json'));
    const root = stringValue(asObject(known?.[marketplace])?.installLocation);
    if (root) {
      const manifest = readJsonFile(path.join(root, '.claude-plugin', 'marketplace.json'));
      const entry = asArray(manifest?.plugins)
        .map((item) => asObject(item))
        .find((item) => item?.name === name);
      if (typeof entry?.defaultEnabled === 'boolean') return entry.defaultEnabled;
    }
  }
  const dir = stringValue(installPath);
  if (dir) {
    const manifest = readJsonFile(path.join(dir, '.claude-plugin', 'plugin.json'));
    if (typeof manifest?.defaultEnabled === 'boolean') return manifest.defaultEnabled;
  }
  return true;
}

function marketplaceInstallPath(name: string, marketplace: string | null): string | null {
  if (!marketplace) return null;
  const known = readJsonFile(path.join(PLUGINS_DIR, 'known_marketplaces.json'));
  const market = asObject(known?.[marketplace]);
  const root = stringValue(market?.installLocation);
  if (!root) return null;
  const candidate = path.join(root, 'plugins', name);
  return existsSync(candidate) ? candidate : null;
}

function readMarkdown(file: string): { name: string | null; description: string | null; model: string | null } {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { name: null, description: null, model: null };
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const front = match?.[1] ?? '';
  const fields: Record<string, string> = {};
  const lines = front.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const field = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!field) continue;
    const key = field[1];
    let value = field[2].trim();
    if (value === '>' || value === '|' || value === '>-' || value === '|-') {
      const collected: string[] = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i += 1;
        collected.push(lines[i].trim());
      }
      value = collected.join(' ');
    }
    fields[key] = value.replace(/^["']|["']$/g, '').trim();
  }
  return {
    name: fields.name ?? null,
    description: fields.description ?? null,
    model: fields.model ?? null,
  };
}

function markdownFiles(dir: string): string[] {
  try {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function childDirs(dir: string): string[] {
  try {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => {
        if (entry.isDirectory()) return true;
        if (!entry.isSymbolicLink()) return false;
        try {
          return statSync(path.join(dir, entry.name)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

function skillDirs(dir: string): string[] {
  return childDirs(dir).filter((full) => existsSync(path.join(full, 'SKILL.md')));
}

function pluginHooks(
  installPath: string | null,
  cache?: ScanCache,
): { count: number; hooks: Record<string, unknown> | null } {
  if (!installPath) return { count: 0, hooks: null };
  const file = path.join(installPath, 'hooks', 'hooks.json');
  const root = cachedJson(cache, file);
  if (!root) return { count: 0, hooks: null };
  const hooks = asObject(root.hooks) ?? root;
  let count = 0;
  for (const entries of Object.values(hooks)) {
    for (const matcher of asArray(entries)) {
      const item = asObject(matcher);
      count += asArray(item?.hooks).length || 1;
    }
  }
  return { count, hooks };
}

function pluginMcpCount(installPath: string | null, cache?: ScanCache): number {
  if (!installPath) return 0;
  const root = cachedJson(cache, path.join(installPath, '.mcp.json'));
  return Object.keys(asObject(root?.mcpServers) ?? {}).length;
}

function pluginSkillCount(plugin: InstalledPlugin, installPath: string | null): number {
  if (!installPath) return 0;
  // A skills-dir plugin can be a single skill at its root (`skills: ["./"]`).
  const rootSkill = plugin.source === 'skills-dir' && existsSync(path.join(installPath, 'SKILL.md')) ? 1 : 0;
  return rootSkill + skillDirs(path.join(installPath, 'skills')).length;
}

function pluginLspCount(installPath: string | null, cache?: ScanCache): number {
  if (!installPath) return 0;
  const root = cachedJson(cache, path.join(installPath, '.lsp.json'));
  if (!root) return 0;
  return Object.keys(asObject(root.lspServers) ?? root).length;
}

const EMPTY_COMPONENTS: PluginComponents = {
  skills: 0,
  commands: 0,
  agents: 0,
  hooks: 0,
  mcpServers: 0,
  lspServers: 0,
};

function pluginComponents(plugin: InstalledPlugin, installPath: string | null, cache?: ScanCache): PluginComponents {
  if (!installPath) return EMPTY_COMPONENTS;
  if (cache) {
    const key = `${plugin.id}\u0000${installPath}`;
    const known = cache.components.get(key);
    if (known) return known;
    const next = {
      skills: pluginSkillCount(plugin, installPath),
      commands: markdownFiles(path.join(installPath, 'commands')).length,
      agents: markdownFiles(path.join(installPath, 'agents')).length,
      hooks: pluginHooks(installPath, cache).count,
      mcpServers: pluginMcpCount(installPath, cache),
      lspServers: pluginLspCount(installPath, cache),
    };
    cache.components.set(key, next);
    return next;
  }
  return {
    skills: pluginSkillCount(plugin, installPath),
    commands: markdownFiles(path.join(installPath, 'commands')).length,
    agents: markdownFiles(path.join(installPath, 'agents')).length,
    hooks: pluginHooks(installPath).count,
    mcpServers: pluginMcpCount(installPath),
    lspServers: pluginLspCount(installPath),
  };
}

function installInContext(record: InstallRecord, context: ExtensionContext): boolean {
  if (record.installScope === 'user') return true;
  return context.path !== null && record.projectPath === context.path;
}

/**
 * Build one plugin row for a single context. The same marketplace plugin can
 * have a user install and a local install in this project; both are kept, with
 * the copy that wins the settings merge first (local > project > user) so
 * component counts and skill scans read the version Claude Code loads here.
 */
function scanPluginsContext(
  installed: InstalledPlugin[],
  context: ExtensionContext,
  builtinIds: ReadonlySet<string>,
  cache?: ScanCache,
): PluginInfo[] {
  const rank: Record<InstallRecord['installScope'], number> = { local: 0, project: 1, user: 2 };
  const enabledMap = effectiveMap(context.scopes, 'enabledPlugins');
  const plugins: PluginInfo[] = installed.flatMap((plugin) => {
    const records = plugin.installs
      .filter((record) => installInContext(record, context))
      .sort((a, b) => rank[a.installScope] - rank[b.installScope]);
    if (records.length === 0) return [];
    const installs: PluginInstall[] = records.map((record) => {
      const entry = enabledMap.get(plugin.id);
      return {
        installScope: record.installScope,
        projectPath: record.projectPath,
        projectName: record.projectPath === context.path ? context.name : null,
        installPath: record.installPath,
        version: record.version,
        enabled: entry ? (pluginEnabledValue(entry.value) ?? record.defaultEnabled) : record.defaultEnabled,
        enabledScope: entry?.scope ?? null,
        components: pluginComponents(plugin, record.installPath, cache),
      };
    });
    return [
      {
        id: plugin.id,
        name: plugin.name,
        marketplace: plugin.marketplace,
        source: plugin.source,
        description: plugin.description,
        canUninstall: plugin.source === 'marketplace' && installs.some((install) => install.installPath !== null),
        iconUrl: pluginIconUrl(installs[0]?.installPath ?? null),
        installs,
      },
    ];
  });

  // Built-ins are registered by the CLI, not installed on disk. The only
  // durable record of one being toggled is an `enabledPlugins` key ending in
  // `@builtin`; the `/plugin` Installed tab lists exactly those. Restrict the
  // keys to Claude Code's bundled-plugin prefix so an unrelated key cannot
  // become a phantom row.
  for (const id of builtinIds) {
    if (plugins.some((plugin) => plugin.id === id)) continue;
    const entry = enabledMap.get(id);
    plugins.push({
      id,
      name: id.slice(0, -'@builtin'.length),
      marketplace: 'builtin',
      source: 'builtin',
      description: null,
      canUninstall: false,
      installs: [
        {
          installScope: 'user',
          projectPath: null,
          projectName: null,
          installPath: null,
          version: null,
          // Built-ins do not use the marketplace's array form; the CLI reads a
          // boolean and treats anything else as disabled.
          enabled: entry?.value === true,
          enabledScope: entry?.scope ?? null,
          components: EMPTY_COMPONENTS,
        },
      ],
    });
  }

  return plugins.sort((a, b) => a.name.localeCompare(b.name));
}

function builtinPluginIds(contexts: ExtensionContext[]): Set<string> {
  const ids = new Set<string>();
  for (const context of contexts) {
    for (const id of effectiveMap(context.scopes, 'enabledPlugins').keys()) {
      if (id.startsWith('cc-plugin-') && id.endsWith('@builtin')) ids.add(id);
    }
  }
  return ids;
}

function activeInstall(plugin: PluginInfo): PluginInstall | undefined {
  return plugin.installs[0];
}

function pluginEnabledMap(plugins: PluginInfo[]): Map<string, boolean> {
  return new Map(plugins.map((plugin) => [plugin.id, activeInstall(plugin)?.enabled ?? false]));
}

function applySkillOverride(
  override: SkillOverride | null,
): Pick<SkillInfo, 'enabled' | 'modelInvocable' | 'userInvocable'> {
  if (override === 'off') return { enabled: false, modelInvocable: false, userInvocable: false };
  if (override === 'user-invocable-only') {
    return { enabled: true, modelInvocable: false, userInvocable: true };
  }
  // `name-only` only collapses the description; the skill still runs.
  return { enabled: true, modelInvocable: true, userInvocable: true };
}

function scanSkills(scopes: ScopeValue[], plugins: PluginInfo[]): SkillInfo[] {
  const overrides = effectiveMap(scopes, 'skillOverrides');
  const out: SkillInfo[] = [];
  const add = (
    name: string,
    key: string,
    description: string | null,
    kind: 'skill' | 'command',
    scope: ExtensionScope,
    file: string,
    plugin: string | null,
    // A skills-dir plugin owns the skill but the CLI still lists it as a user
    // skill. Its switch gates the skill; `skillOverrides` still applies.
    skillsDirOwner: PluginInfo | null = null,
  ) => {
    // Claude Code ignores `skillOverrides` for marketplace plugin skills; they
    // follow the plugin's own switch. A disabled plugin's components are not
    // loaded at all, so they must not be offered as if they were available.
    const owner = skillsDirOwner ?? (plugin ? (plugins.find((item) => item.id === plugin) ?? null) : null);
    const ignoresOverrides = owner !== null && owner.source !== 'skills-dir';
    const entry = ignoresOverrides ? undefined : (overrides.get(key) ?? overrides.get(name));
    const raw = entry?.value;
    const override = raw === 'off' || raw === 'user-invocable-only' || raw === 'name-only' ? raw : null;
    const active = !owner || (activeInstall(owner)?.enabled ?? false);
    out.push({
      name,
      key,
      description,
      kind,
      scope,
      path: file,
      plugin,
      pluginDisabled: owner !== null && !active,
      override,
      overrideScope: entry?.scope ?? null,
      ...(active
        ? ignoresOverrides
          ? { enabled: true, modelInvocable: true, userInvocable: true }
          : applySkillOverride(override)
        : { enabled: false, modelInvocable: false, userInvocable: false }),
    });
  };

  for (const dir of skillDirs(USER_SKILLS)) {
    const file = path.join(dir, 'SKILL.md');
    const owner =
      plugins.find((plugin) => plugin.source === 'skills-dir' && activeInstall(plugin)?.installPath === dir) ?? null;
    const meta = readMarkdown(file);
    const name = meta.name ?? path.basename(dir);
    add(name, name, meta.description, 'skill', 'user', file, owner?.id ?? null, owner);
  }
  for (const file of markdownFiles(USER_COMMANDS)) {
    const meta = readMarkdown(file);
    const name = meta.name ?? path.basename(file, '.md');
    add(name, name, meta.description, 'command', 'user', file, null);
  }

  for (const plugin of plugins) {
    const installPath = activeInstall(plugin)?.installPath ?? null;
    if (!installPath) continue;
    for (const dir of skillDirs(path.join(installPath, 'skills'))) {
      const file = path.join(dir, 'SKILL.md');
      const meta = readMarkdown(file);
      const name = meta.name ?? path.basename(dir);
      add(`${plugin.name}:${name}`, `${plugin.name}:${name}`, meta.description, 'skill', 'plugin', file, plugin.id);
    }
    for (const file of markdownFiles(path.join(installPath, 'commands'))) {
      const meta = readMarkdown(file);
      const name = meta.name ?? path.basename(file, '.md');
      add(`${plugin.name}:${name}`, `${plugin.name}:${name}`, meta.description, 'command', 'plugin', file, plugin.id);
    }
  }

  // Project skills live next to the settings file. They are appended by the
  // caller (which knows cwd) through `scanProjectSkills`.
  return out;
}

function scanProjectSkills(cwd: string | null, scopes: ScopeValue[]): SkillInfo[] {
  if (!cwd) return [];
  const overrides = effectiveMap(scopes, 'skillOverrides');
  const out: SkillInfo[] = [];
  const add = (
    name: string,
    description: string | null,
    kind: 'skill' | 'command',
    scope: ExtensionScope,
    file: string,
    plugin: string | null,
  ) => {
    const entry = overrides.get(name);
    const raw = entry?.value;
    const override = raw === 'off' || raw === 'user-invocable-only' || raw === 'name-only' ? raw : null;
    out.push({
      name,
      key: name,
      description,
      kind,
      scope,
      path: file,
      plugin,
      pluginDisabled: false,
      override,
      overrideScope: entry?.scope ?? null,
      ...applySkillOverride(override),
    });
  };
  for (const dir of skillDirs(path.join(cwd, '.claude', 'skills'))) {
    const file = path.join(dir, 'SKILL.md');
    const meta = readMarkdown(file);
    add(meta.name ?? path.basename(dir), meta.description, 'skill', 'project', file, null);
  }
  for (const file of markdownFiles(path.join(cwd, '.claude', 'commands'))) {
    const meta = readMarkdown(file);
    add(meta.name ?? path.basename(file, '.md'), meta.description, 'command', 'project', file, null);
  }
  return out;
}

interface HookProject {
  path: string;
  name: string;
}

function hookRows(
  hooks: Record<string, unknown> | null,
  scope: ExtensionScope,
  source: string,
  project: HookProject | null,
  disabled: boolean,
): HookInfo[] {
  if (!hooks) return [];
  const out: HookInfo[] = [];
  for (const [event, entries] of Object.entries(hooks)) {
    asArray(entries).forEach((matcher, index) => {
      const item = asObject(matcher);
      if (!item) return;
      const command =
        asArray(item.hooks)
          .map((hook) => stringValue(asObject(hook)?.command))
          .find((value): value is string => Boolean(value)) ?? null;
      out.push({
        id: `${scope}:${project?.path ?? source}:${event}:${index}`,
        event,
        matcher: stringValue(item.matcher),
        scope,
        source,
        projectPath: project?.path ?? null,
        projectName: project?.name ?? null,
        command,
        enabled: !disabled,
        canToggle: false,
      });
    });
  }
  return out;
}

function scanUserHooks(scopes: ScopeValue[], disabled: boolean): HookInfo[] {
  const out: HookInfo[] = [];
  for (const { scope, value } of scopes) {
    if (scope !== 'user') continue;
    out.push(...hookRows(asObject(value.hooks), 'user', settingsPath('user', null) ?? 'user', null, disabled));
  }
  return out;
}

function scanPluginHooks(plugins: PluginInfo[], disabled: boolean, cache?: ScanCache): HookInfo[] {
  const out: HookInfo[] = [];
  for (const plugin of plugins) {
    const install = activeInstall(plugin);
    if (!install?.installPath) continue;
    const hooks = pluginHooks(install.installPath, cache).hooks;
    out.push(...hookRows(hooks, 'plugin', plugin.id, null, disabled || !install.enabled));
  }
  return out;
}

function scanProjectHooks(
  project: HookProject,
  scopes: ScopeValue[],
): {
  hooks: HookInfo[];
  disabled: boolean;
  disabledScope: ExtensionScope | null;
} {
  const state = effective(scopes, 'disableAllHooks');
  const disabled = state.value === true;
  const hooks: HookInfo[] = [];
  for (const { scope, value } of scopes) {
    if (scope !== 'project' && scope !== 'local') continue;
    const source = settingsPath(scope, project.path) ?? scope;
    hooks.push(...hookRows(asObject(value.hooks), scope, source, project, disabled));
  }
  return { hooks, disabled, disabledScope: state.scope };
}

/**
 * Legacy single-context scan: user and plugin hooks apply everywhere, while
 * project hooks are grouped under the project whose settings define them.
 * The overview builds the same groups without rescanning every project for
 * each row.
 */
function scanHooks(
  cwd: string | null,
  scopes: ScopeValue[],
  plugins: PluginInfo[],
  disableAllHooks: boolean,
  projects: HookProject[],
): HookInfo[] {
  const out = [...scanUserHooks(scopes, disableAllHooks), ...scanPluginHooks(plugins, disableAllHooks)];
  for (const project of projects) {
    const projectScopes = project.path === cwd ? scopes : scopesFor(project.path);
    out.push(...scanProjectHooks(project, projectScopes).hooks);
  }
  return out;
}

function transportOf(config: Record<string, unknown>): McpTransport {
  const type = stringValue(config.type)?.toLowerCase();
  if (type === 'stdio' || type === 'sse' || type === 'http' || type === 'ws') return type;
  if (stringValue(config.command)) return 'stdio';
  if (stringValue(config.url)) return 'http';
  return 'unknown';
}

function stringSet(value: unknown): Set<string> {
  return new Set(asArray(value).filter((item): item is string => typeof item === 'string'));
}

function scanMcp(
  cwd: string | null,
  scopes: ScopeValue[],
  plugins: PluginInfo[],
  pluginEnabled: Map<string, boolean>,
  cache?: ScanCache,
): McpServerInfo[] {
  const root = cachedJson(cache, CLAUDE_JSON) ?? {};
  const projectEntry = cwd ? asObject(asObject(root.projects)?.[cwd]) : null;
  // Claude Code records `/mcp` toggles per project in `~/.claude.json`, in
  // `disabledMcpServers` (opt-out) or `enabledMcpServers` (opt-in built-ins).
  // Both cover user, local, plugin and managed servers — not `.mcp.json`.
  const disabledProject = stringSet(projectEntry?.disabledMcpServers);
  // `.mcp.json` approvals are settings keys; the interactive CLI also records
  // them in the project entry, so merge both places.
  const disabledJson = stringSet(projectEntry?.disabledMcpjsonServers);
  const enabledJson = stringSet(projectEntry?.enabledMcpjsonServers);
  let enableAllJson = projectEntry?.enableAllProjectMcpServers === true;
  for (const { value } of scopes) {
    for (const name of stringSet(value.disabledMcpjsonServers)) disabledJson.add(name);
    for (const name of stringSet(value.enabledMcpjsonServers)) enabledJson.add(name);
    if (value.enableAllProjectMcpServers === true) enableAllJson = true;
  }

  const out: McpServerInfo[] = [];
  const add = (
    name: string,
    scope: ExtensionScope,
    source: string,
    config: Record<string, unknown>,
    disabledBy: McpServerInfo['disabledBy'],
  ) => {
    const transport = transportOf(config);
    out.push({
      name,
      scope,
      source,
      transport,
      command: stringValue(config.command),
      args: asArray(config.args).filter((value): value is string => typeof value === 'string'),
      url: stringValue(config.url),
      enabled: disabledBy === null,
      disabledBy,
    });
  };

  for (const [name, raw] of Object.entries(asObject(root.mcpServers) ?? {})) {
    const config = asObject(raw);
    if (!config) continue;
    add(name, 'user', CLAUDE_JSON, config, disabledProject.has(name) ? 'disabledMcpServers' : null);
  }
  for (const [name, raw] of Object.entries(asObject(projectEntry?.mcpServers) ?? {})) {
    const config = asObject(raw);
    if (!config) continue;
    add(name, 'local', CLAUDE_JSON, config, disabledProject.has(name) ? 'disabledMcpServers' : null);
  }
  if (cwd) {
    const projectFile = path.join(cwd, '.mcp.json');
    const projectConfig = cachedJson(cache, projectFile);
    for (const [name, raw] of Object.entries(asObject(projectConfig?.mcpServers) ?? {})) {
      const config = asObject(raw);
      if (!config) continue;
      // `.mcp.json` servers need approval on first use. Claude Code asks in
      // the terminal; until then they are pending, not enabled. A Hermit
      // toggle writes the same approval lists the CLI uses.
      const disabledBy: McpServerInfo['disabledBy'] = disabledJson.has(name)
        ? 'disabledMcpjsonServers'
        : enableAllJson || enabledJson.has(name)
          ? null
          : 'approval-pending';
      add(name, 'project', projectFile, config, disabledBy);
    }
  }
  for (const plugin of plugins) {
    const installPath = activeInstall(plugin)?.installPath ?? null;
    if (!installPath) continue;
    const file = path.join(installPath, '.mcp.json');
    const config = cachedJson(cache, file);
    for (const [name, raw] of Object.entries(asObject(config?.mcpServers) ?? {})) {
      const server = asObject(raw);
      if (!server) continue;
      add(
        name,
        'plugin',
        plugin.id,
        server,
        !pluginEnabled.get(plugin.id) ? 'project-disabled' : disabledProject.has(name) ? 'disabledMcpServers' : null,
      );
    }
  }
  return out;
}

function extensionFiles(scopes: ScopeValue[], cwd: string | null): ExtensionSettingsFiles[] {
  return scopes.map(({ scope }) => {
    const file = settingsPath(scope as 'user' | 'project' | 'local', cwd);
    const read = readSettingsObject(scope as 'user' | 'project' | 'local', cwd);
    return {
      scope,
      path: file ?? '',
      exists: Boolean(file && existsSync(file)),
      ...(read.error ? { error: read.error } : {}),
    };
  });
}

export function scanExtensions(cwd: string | null): ClaudeExtensions {
  const scopes = scopesFor(cwd);
  const context: ExtensionContext = { path: cwd, name: cwd ? path.basename(cwd) : null, scopes };
  const plugins = scanPluginsContext(readInstalledPlugins(), context, builtinPluginIds([context]));
  const pluginEnabled = pluginEnabledMap(plugins);
  const skills = [...scanSkills(scopes, plugins), ...scanProjectSkills(cwd, scopes)];
  const hooksState = effective(scopes, 'disableAllHooks');
  const disabledHooks = hooksState.value === true;
  const projects: HookProject[] = listProjects().map((project) => ({
    path: project.path,
    name: project.name,
  }));
  if (cwd && !projects.some((project) => project.path === cwd)) {
    projects.push({ path: cwd, name: path.basename(cwd) });
  }
  const hooks = scanHooks(cwd, scopes, plugins, disabledHooks, projects);
  const mcp = scanMcp(cwd, scopes, plugins, pluginEnabled);
  return {
    cwd,
    generatedAt: serverNow(),
    timeZone: SERVER_TIME_ZONE,
    plugins,
    skills,
    hooks,
    mcp,
    disableAllHooks: disabledHooks,
    disableAllHooksScope: hooksState.scope,
    files: extensionFiles(scopes, cwd),
  };
}

/** The active install lives in this project, not in the user's global scope. */
function pluginInstalledByProject(plugin: PluginInfo): boolean {
  const install = activeInstall(plugin);
  return install?.installScope === 'project' || install?.installScope === 'local';
}

function pluginIsProjectSpecific(plugin: PluginInfo): boolean {
  const install = activeInstall(plugin);
  if (!install) return false;
  return pluginInstalledByProject(plugin) || install.enabledScope === 'project' || install.enabledScope === 'local';
}

/**
 * A skill belongs to the project's own view when the project defines it, when
 * its plugin is installed by this project, or when its override comes from the
 * project/local layer. A user-installed plugin merely switched on by this
 * project does not make all of its skills project entries: those definitions
 * are still global and the plugin row already shows the switch.
 */
function skillIsProjectSpecific(skill: SkillInfo, plugins: PluginInfo[]): boolean {
  if (skill.scope === 'project' || skill.scope === 'local') return true;
  if (skill.overrideScope === 'project' || skill.overrideScope === 'local') return true;
  if (!skill.plugin) return false;
  const owner = plugins.find((plugin) => plugin.id === skill.plugin);
  return owner ? pluginInstalledByProject(owner) : false;
}

function hookIsProjectSpecific(hook: HookInfo, plugins: PluginInfo[]): boolean {
  if (hook.scope === 'project' || hook.scope === 'local') return true;
  if (hook.scope !== 'plugin') return false;
  const owner = plugins.find((plugin) => plugin.id === hook.source);
  return owner ? pluginInstalledByProject(owner) : false;
}

interface EffectiveContext {
  plugins: PluginInfo[];
  skills: SkillInfo[];
  hooks: HookInfo[];
  mcp: McpServerInfo[];
  disableAllHooks: boolean;
  disableAllHooksScope: ExtensionScope | null;
}

/**
 * The CLI's effective view from one context: user settings always apply, and a
 * project adds its settings, its installs and only its own hooks. The global
 * group uses this as is; a project group keeps only the delta so global rows
 * are not repeated under every project. MCP stays effective because its switch
 * is per project.
 */
function scanEffectiveContext(
  installed: InstalledPlugin[],
  context: ExtensionContext,
  builtinIds: ReadonlySet<string>,
  cache: ScanCache,
): EffectiveContext {
  const plugins = scanPluginsContext(installed, context, builtinIds, cache);
  const hooksState = effective(context.scopes, 'disableAllHooks');
  const projectHooks = context.path
    ? scanProjectHooks({ path: context.path, name: context.name ?? path.basename(context.path) }, context.scopes)
    : null;
  const disabled = projectHooks ? projectHooks.disabled : hooksState.value === true;
  return {
    plugins,
    skills: [...scanSkills(context.scopes, plugins), ...scanProjectSkills(context.path, context.scopes)],
    hooks: [
      ...scanUserHooks(context.scopes, disabled),
      ...scanPluginHooks(plugins, disabled, cache),
      ...(projectHooks?.hooks ?? []),
    ],
    mcp: scanMcp(context.path, context.scopes, plugins, pluginEnabledMap(plugins), cache),
    disableAllHooks: disabled,
    disableAllHooksScope: projectHooks ? projectHooks.disabledScope : hooksState.scope,
  };
}

export function scanExtensionsOverview(): ClaudeExtensionsOverview {
  const userScopes = scopesFor(null);
  const globalContext: ExtensionContext = { path: null, name: null, scopes: userScopes };
  const installed = readInstalledPlugins();
  // Only projects Hermit knows about: every write and skill preview resolves
  // its cwd through `registeredProjectPath`, so a group built from an install
  // record alone would render controls that can only return 400.
  const contexts = listProjects().map(
    (project): ExtensionContext => ({
      path: project.path,
      name: project.name,
      scopes: scopesFor(project.path),
    }),
  );
  const builtinIds = builtinPluginIds([globalContext]);
  const cache: ScanCache = { json: new Map(), components: new Map() };
  const global = scanEffectiveContext(installed, globalContext, builtinIds, cache);

  const projects: ExtensionProjectOverview[] = contexts.map((context) => {
    const scan = scanEffectiveContext(installed, context, builtinPluginIds([context]), cache);
    return {
      path: context.path ?? '',
      name: context.name ?? '',
      plugins: scan.plugins.filter(pluginIsProjectSpecific),
      skills: scan.skills.filter((skill) => skillIsProjectSpecific(skill, scan.plugins)),
      hooks: scan.hooks.filter((hook) => hookIsProjectSpecific(hook, scan.plugins)),
      mcp: scan.mcp,
      disableAllHooks: scan.disableAllHooks,
      disableAllHooksScope: scan.disableAllHooksScope,
    };
  });

  return {
    generatedAt: serverNow(),
    timeZone: SERVER_TIME_ZONE,
    plugins: global.plugins,
    skills: global.skills,
    hooks: global.hooks,
    mcp: global.mcp,
    disableAllHooks: global.disableAllHooks,
    disableAllHooksScope: global.disableAllHooksScope,
    projects,
    files: extensionFiles(userScopes, null),
  };
}

const SKILL_PREVIEW_LIMIT = 512 * 1024;

function insideRoot(root: string, file: string): boolean {
  // Compare the paths as written, not their realpaths: a skill is often a
  // symlink into another checkout, and the scan reports the link path. The
  // lexical check still keeps arbitrary paths out of this endpoint.
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Read a skill's Markdown for the preview dialog. Only files under the roots
 * the scanner reads are allowed, so this endpoint cannot be used to read
 * arbitrary paths.
 */
export function readSkillFile(file: string, cwd: string | null): SkillContent {
  if (!file || path.extname(file) !== '.md') throw new Error('只能预览 Markdown 技能文件');
  const roots = [USER_SKILLS, USER_COMMANDS];
  if (cwd) {
    roots.push(path.join(cwd, '.claude', 'skills'), path.join(cwd, '.claude', 'commands'));
  }
  for (const plugin of readInstalledPlugins()) {
    for (const install of plugin.installs) {
      if (!install.installPath) continue;
      roots.push(path.join(install.installPath, 'skills'), path.join(install.installPath, 'commands'));
    }
  }
  if (!roots.some((root) => insideRoot(root, file))) {
    throw new Error('文件不在 Claude Code 的技能目录中');
  }
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    throw new Error('无法读取技能文件');
  }
  return {
    path: file,
    content: content.slice(0, SKILL_PREVIEW_LIMIT),
    truncated: content.length > SKILL_PREVIEW_LIMIT,
  };
}

function writeScope(
  scope: 'user' | 'project' | 'local',
  cwd: string | null,
  mutate: (value: Record<string, unknown>) => void,
): Promise<{ path: string; version: string | null }> {
  const { value, error, relaxed } = readSettingsObject(scope, cwd);
  if (error) throw new Error(`设置文件无法解析：${error}`);
  if (relaxed) {
    throw new Error('设置文件包含注释或尾逗号，Claude Code 会忽略整个文件。请先在设置页改成严格 JSON');
  }
  const next = structuredClone(value);
  mutate(next);
  return writeSettingsObject(scope, cwd, next).then((written) => ({
    path: written.path,
    version: written.version,
  }));
}

function defaultScope(
  scope: ExtensionScope | null,
  fallback: 'user' | 'project' | 'local',
): 'user' | 'project' | 'local' {
  return scope === 'project' || scope === 'local' || scope === 'user' ? scope : fallback;
}

export function claudeBinary(): string {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const arch = process.arch;
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  const prefersMusl = process.platform === 'linux' && report?.header?.glibcVersionRuntime === undefined;
  const packages =
    process.platform === 'linux'
      ? prefersMusl
        ? [`@anthropic-ai/claude-agent-sdk-linux-${arch}-musl`, `@anthropic-ai/claude-agent-sdk-linux-${arch}`]
        : [`@anthropic-ai/claude-agent-sdk-linux-${arch}`, `@anthropic-ai/claude-agent-sdk-linux-${arch}-musl`]
      : [`@anthropic-ai/claude-agent-sdk-${process.platform}-${arch}`];
  try {
    // The SDK spawns its bundled native binary. Resolve the same copy instead
    // of relying on PATH, which is minimal in the desktop app.
    const require = createRequire(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
    for (const name of packages) {
      try {
        return require.resolve(`${name}/claude${suffix}`);
      } catch {
        /* try the next platform variant */
      }
    }
  } catch {
    /* older SDK layout */
  }
  return 'claude';
}

function lastJsonObject(text: string): Record<string, unknown> | null {
  const lines = text.trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* not the JSON line */
    }
  }
  return null;
}

function uninstallFailure(
  result: Record<string, unknown> | null,
  error?: { code?: string | number | null; killed?: boolean },
): string {
  const code = stringValue(result?.failureCode);
  if (code === 'directory_loaded') return '这个插件来自技能目录，不能卸载';
  if (code === 'not_installed' || code === 'not_installed_at_scope') {
    return '找不到已安装的插件，可能已在其他窗口卸载';
  }
  if (error?.killed) return '卸载超时，请重试';
  if (error?.code === 'ENOENT') return '找不到 Claude Code，无法卸载插件';
  return '卸载失败，请重试';
}

function runPluginCommand(args: string[], cwd: string | null): Promise<Record<string, unknown> | null> {
  return new Promise((resolve, reject) => {
    execFile(
      claudeBinary(),
      args,
      {
        cwd: cwd ?? undefined,
        env: sanitizeEnv(process.env),
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        const result = lastJsonObject(String(stdout ?? ''));
        if (error) {
          reject(new Error(uninstallFailure(result, error)));
          return;
        }
        if (result && result.outcome !== 'ok') {
          reject(new Error(uninstallFailure(result)));
          return;
        }
        resolve(result);
      },
    );
  });
}

/**
 * Uninstall a marketplace plugin with the CLI's own command, so install
 * records, settings and plugin data follow the same rules as `/plugin`.
 * Skills-dir and built-in plugins cannot be uninstalled and are rejected
 * before spawning anything.
 */
export async function uninstallExtension(request: {
  id: string;
  installScope?: InstallScope;
  cwd?: string | null;
}): Promise<{ scope: InstallScope; path: string }> {
  const cwd = request.cwd ?? null;
  const plugin = scanExtensions(cwd).plugins.find((item) => item.id === request.id);
  if (!plugin) throw new Error('找不到插件');
  const install = request.installScope
    ? plugin.installs.find((item) => item.installScope === request.installScope)
    : plugin.installs[0];
  if (!install || plugin.source !== 'marketplace' || !install.installPath) {
    throw new Error('这个插件不能卸载');
  }
  // The CLI resolves project/local installs from the project's cwd.
  const installCwd = install.installScope === 'user' ? cwd : (install.projectPath ?? cwd);
  const args = ['plugin', 'uninstall', '--scope', install.installScope, '--json', '--', plugin.id];
  await runPluginCommand(args, installCwd);
  return { scope: install.installScope, path: INSTALLED_PLUGINS };
}

export async function toggleExtension(
  request: ExtensionToggleRequest,
): Promise<{ path: string; scope: 'user' | 'project' | 'local'; version: string | null }> {
  const cwd = request.cwd ?? null;
  if (request.kind === 'plugin') {
    const extensions = scanExtensions(cwd);
    const plugin = extensions.plugins.find((item) => item.id === request.id);
    const scope = defaultScope(
      request.scope ?? (plugin ? (activeInstall(plugin)?.enabledScope ?? null) : null),
      'user',
    );
    const written = await writeScope(scope, cwd, (value) => {
      const map = asObject(value.enabledPlugins) ?? {};
      // Removing the entry is how a project stops overriding the default
      // layer; writing `true` would keep an explicit override.
      if (request.resetOverride) delete map[request.id];
      else map[request.id] = request.enabled;
      if (Object.keys(map).length > 0) value.enabledPlugins = map;
      else delete value.enabledPlugins;
    });
    return { ...written, scope };
  }

  if (request.kind === 'skill') {
    const extensions = scanExtensions(cwd);
    const skill = extensions.skills.find((item) => item.key === request.id || item.name === request.id);
    if (!skill) throw new Error(`找不到技能 ${request.id}`);
    if (skill.scope === 'plugin') {
      throw new Error('插件技能由插件整体启停，Claude Code 不支持单独覆盖');
    }
    // The client picks the layer it edits: user for the default view, local
    // for the project view. Fall back to the effective scope for older callers
    // that do not send one.
    const scope = defaultScope(request.scope ?? skill.overrideScope ?? skill.scope, 'user');
    if (request.resetOverride) {
      const written = await writeScope(scope, cwd, (value) => {
        const map = asObject(value.skillOverrides) ?? {};
        delete map[skill.key];
        if (Object.keys(map).length > 0) value.skillOverrides = map;
        else delete value.skillOverrides;
      });
      return { ...written, scope };
    }
    // "on" has no stored value of its own. Deleting the entry normally
    // restores the default, but a lower tier's override would still apply.
    // In that case write the CLI's explicit "on" so this scope really wins.
    const scopes = scopesFor(cwd);
    const scopeIndex = scopes.findIndex((item) => item.scope === scope);
    const lowerRestricts = scopes.slice(0, Math.max(0, scopeIndex)).some(({ value }) => {
      const entry = asObject(value.skillOverrides)?.[skill.key];
      return entry === 'off' || entry === 'user-invocable-only' || entry === 'name-only';
    });
    const written = await writeScope(scope, cwd, (value) => {
      const map = asObject(value.skillOverrides) ?? {};
      const mode = request.skillOverride ?? (request.enabled ? 'on' : 'off');
      if (mode === 'on') {
        if (lowerRestricts) map[skill.key] = 'on';
        else delete map[skill.key];
      } else {
        map[skill.key] = mode;
      }
      if (Object.keys(map).length > 0) value.skillOverrides = map;
      else delete value.skillOverrides;
    });
    return { ...written, scope };
  }

  if (request.kind === 'hooks') {
    const scopes = scopesFor(cwd);
    const current = effective(scopes, 'disableAllHooks');
    const scope = defaultScope(request.scope ?? current.scope, 'user');
    if (request.resetOverride) {
      const written = await writeScope(scope, cwd, (value) => {
        delete value.disableAllHooks;
      });
      return { ...written, scope };
    }
    // `disableAllHooks` merges like any other key. Deleting a `true` at the
    // effective scope can expose a lower tier that also says `true`, so when
    // that is the case write an explicit `false` instead.
    const lowerSaysDisabled = scopes
      .slice(
        0,
        Math.max(
          0,
          scopes.findIndex((item) => item.scope === scope),
        ),
      )
      .some((item) => item.value.disableAllHooks === true);
    const written = await writeScope(scope, cwd, (value) => {
      if (request.enabled && !lowerSaysDisabled) delete value.disableAllHooks;
      else value.disableAllHooks = !request.enabled;
    });
    return { ...written, scope };
  }

  // MCP: `.mcp.json` approvals are ordinary settings keys, written to
  // `.claude/settings.local.json` (the CLI's own choice). User, local and
  // plugin server toggles are recorded per project in `~/.claude.json`
  // under `disabledMcpServers`. The configuration itself is never removed.
  const strict = readJsonFileStrict(CLAUDE_JSON);
  if (strict.error) throw new Error(`~/.claude.json 无法解析，未写入：${strict.error}`);
  const extensions = scanExtensions(cwd);
  const candidates = extensions.mcp.filter((item) => item.name === request.id);
  // The same server name can exist in more than one scope; the client sends
  // the scope it rendered so the right entry is changed.
  const server =
    (request.scope ? candidates.find((item) => item.scope === request.scope) : undefined) ??
    candidates.find((item) => item.scope !== 'plugin') ??
    candidates[0];
  if (!server) throw new Error(`找不到 MCP 服务器 ${request.id}`);
  // Judge by where the toggle lands, not by where the server was declared.
  // A project `.mcp.json` approval is written to `.claude/settings.local.json`
  // inside the project; every other scope — user, local and plugin — records
  // its enabled/disabled state in `~/.claude.json`, which is user state.
  if (!cwd) throw new Error('请先选择一个项目，MCP 的启停按项目记录');
  if (server.disabledBy === 'project-disabled') {
    throw new Error('插件已停用。先启用插件，再单独控制它的 MCP 服务器');
  }

  if (server.scope === 'project') {
    // Approving one server must not implicitly approve every other entry in
    // `.mcp.json`, so write the explicit enabled list rather than flipping
    // `enableAllProjectMcpServers`. A rejected entry wins over an approved one.
    const written = await writeScope('local', cwd, (value) => {
      const disabled = stringSet(value.disabledMcpjsonServers);
      const enabled = stringSet(value.enabledMcpjsonServers);
      if (request.enabled) {
        disabled.delete(request.id);
        enabled.add(request.id);
      } else {
        disabled.add(request.id);
        enabled.delete(request.id);
      }
      if (disabled.size > 0) value.disabledMcpjsonServers = [...disabled];
      else delete value.disabledMcpjsonServers;
      if (enabled.size > 0) value.enabledMcpjsonServers = [...enabled];
      else delete value.enabledMcpjsonServers;
    });
    return { ...written, scope: 'local' };
  }

  const root = strict.value;
  const projects = asObject(root.projects) ?? {};
  const project = asObject(projects[cwd]) ?? {};
  const disabled = stringSet(project.disabledMcpServers);
  if (request.enabled) disabled.delete(request.id);
  else disabled.add(request.id);
  project.disabledMcpServers = [...disabled];
  projects[cwd] = project;
  root.projects = projects;
  writeJsonAtomic(writeTarget(CLAUDE_JSON), root);
  return { path: CLAUDE_JSON, scope: server.scope === 'user' ? 'user' : 'local', version: null };
}
