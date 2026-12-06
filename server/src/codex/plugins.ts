import type {
  ExtensionAction,
  ExtensionItem,
  ExtensionModuleGroup,
  ExtensionModuleView,
  PluginDetailHook,
  PluginDetailSkill,
  PluginDetailView,
} from '@hermit/protocol';
import path from 'node:path';
import { serverNow } from '../time.js';
import { HOME } from '../config.js';
import { extensionIconUrl } from '../extensions/icons.js';
import { codexHome } from './rollout/io.js';
import { codexOpsConnection } from './connection.js';
import { CodexRpcError, INVALID_REQUEST, METHOD_NOT_FOUND } from './driver/client.js';
import { asArray, asObject, stringValue } from '../json-guards.js';

/**
 * Codex's plugin inventory as one lazy extension module.
 *
 * `plugin/installed` is the read: it returns every marketplace with an
 * installed plugin plus each plugin's enabled state. The module shows the
 * installed (or enabled) rows, grouped by marketplace. Nothing here writes;
 * plugin installation stays in the runtime.
 *
 * `plugin/list` is only a fallback for runtimes older than `plugin/installed`.
 * Its default response also carries the remote curated marketplace, which can
 * be tens of megabytes and exceeds the app-server client's single-line limit,
 * so the fallback restricts `marketplaceKinds` instead.
 *
 * The read is deliberately outside the extension list: a cold plugin catalog
 * can take seconds or time out, and the page must paint skills first. The
 * module is declared with `lazy: true` and read when its tab is shown. A failed
 * or timed-out read keeps the last successful module and marks it `stale`; a
 * method the runtime does not implement removes the module instead of drawing
 * an empty shell.
 */

const PLUGIN_TIMEOUT_MS = 10_000;
const PLUGIN_CACHE_TTL_MS = 60_000;
const PLUGIN_DETAIL_TTL_MS = 60_000;

/**
 * The kinds `plugin/list` accepted when `marketplaceKinds` was introduced.
 * Later versions added `vertical` and `created-by-me-remote`, but a runtime old
 * enough to need the fallback rejects values it does not know with -32600.
 */
const FALLBACK_MARKETPLACE_KINDS = ['local', 'workspace-directory', 'shared-with-me'] as const;

const MODULE_ID = 'plugins';

/** The two entry-points the plugin module offers: switch and detail. */
const PLUGIN_ACTIONS: ExtensionAction[] = [
  { id: 'toggle', target: 'item', writes: true },
  { id: 'read-plugin', target: 'item' },
];

/** One installed plugin, as the list read knows it. */
interface CodexPluginIndexEntry {
  /** `plugin@marketplace`, the same key the row carries. */
  id: string;
  /** Short name `plugin/read` expects. */
  name: string;
  marketplaceName: string;
  /** Local marketplace file; null for a remote-only marketplace. */
  marketplacePath: string | null;
  /** The installed list's value, the switch's source of truth. */
  enabled: boolean;
}

interface PluginInventoryCacheEntry {
  key: string;
  view: ExtensionModuleView;
  at: number;
}

/** The runtime answered the inventory read; null until the first attempt. */
let pluginInventorySupported: boolean | null = null;
let cached: PluginInventoryCacheEntry | null = null;
let pluginIndex = new Map<string, CodexPluginIndexEntry>();
const pluginDetails = new Map<string, { view: PluginDetailView; at: number }>();

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A catalog logo is used as-is, but only over HTTPS. */
function remoteIconUrl(value: unknown): string | null {
  const raw = stringValue(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function groupIdOf(marketplace: string): string {
  return `marketplace:${marketplace}`;
}

function pluginItem(plugin: Record<string, unknown>, groupId: string): ExtensionItem | null {
  const id = stringValue(plugin.id);
  const name = stringValue(plugin.name);
  if (!id || !name) return null;
  const installed = plugin.installed === true;
  const enabled = plugin.enabled === true;
  // The catalog lists every available plugin; this module is a plugin
  // inventory, so uninstalled catalog rows stay out.
  if (!installed && !enabled) return null;
  const surface = asObject(plugin.interface);
  const shortDescription = stringValue(surface?.shortDescription);
  const version = stringValue(plugin.localVersion) ?? stringValue(plugin.version);
  // The app-server resolves `logo` against the installed package, so the path
  // is local. A remote catalog entry has no local file and only a `logoUrl`,
  // which the desktop app loads directly; both are accepted, but local files
  // must sit under Codex's own state or runtime cache.
  const iconRoots = [codexHome(), path.join(HOME, '.cache', 'codex-runtimes')];
  const iconUrl = extensionIconUrl(stringValue(surface?.logo), iconRoots) ?? remoteIconUrl(surface?.logoUrl);
  const iconUrlDark =
    extensionIconUrl(stringValue(surface?.logoDark), iconRoots) ?? remoteIconUrl(surface?.logoUrlDark);
  return {
    kind: 'plugin',
    id: `${groupId}\u0000${id}`,
    groupId,
    title: stringValue(surface?.displayName) ?? name,
    ...(shortDescription ? { subtitle: shortDescription } : {}),
    enabled,
    pluginId: id,
    version,
    ...(iconUrl ? { iconUrl } : {}),
    ...(iconUrlDark ? { iconUrlDark } : {}),
  };
}

/** Map one plugin inventory response into the provider-neutral module. */
export function mapCodexPlugins(response: unknown, generatedAt: string): ExtensionModuleView {
  const root = asObject(response) ?? {};
  const groups: ExtensionModuleGroup[] = [];
  const items: ExtensionItem[] = [];
  for (const raw of asArray(root.marketplaces)) {
    const marketplace = asObject(raw);
    const name = stringValue(marketplace?.name);
    if (!marketplace || !name) continue;
    const groupId = groupIdOf(name);
    const surface = asObject(marketplace.interface);
    const rows = asArray(marketplace.plugins)
      .flatMap((entry) => {
        const plugin = asObject(entry);
        return plugin ? [plugin] : [];
      })
      .flatMap((plugin) => {
        const item = pluginItem(plugin, groupId);
        return item ? [item] : [];
      })
      .sort((a, b) => a.title.localeCompare(b.title));
    if (rows.length === 0) continue;
    groups.push({
      id: groupId,
      label: stringValue(surface?.displayName) ?? name,
      path: null,
    });
    items.push(...rows);
  }
  groups.sort((a, b) => a.label.localeCompare(b.label));

  const loadErrors = asArray(root.marketplaceLoadErrors).flatMap((entry) => {
    const error = asObject(entry);
    const message = stringValue(error?.message);
    return message ? [{ path: stringValue(error?.marketplacePath) ?? undefined, message }] : [];
  });

  return {
    id: MODULE_ID,
    label: MODULE_ID,
    kind: 'plugins',
    items,
    actions: [...PLUGIN_ACTIONS],
    source: 'runtime',
    generatedAt,
    groups,
    ...(loadErrors.length > 0 ? { issues: loadErrors } : {}),
  };
}

/** The empty declaration the page gets before the lazy read happens. */
export function codexPluginModuleStub(generatedAt: string): ExtensionModuleView {
  return {
    id: MODULE_ID,
    label: MODULE_ID,
    kind: 'plugins',
    items: [],
    actions: [],
    source: 'runtime',
    generatedAt,
    groups: [],
    lazy: true,
  };
}

/** Whether the runtime is known to implement the plugin inventory read. */
export function codexPluginsAvailable(): boolean {
  return pluginInventorySupported !== false;
}

function cacheKey(cwds: readonly string[]): string {
  return [...cwds].sort().join('\u0001');
}

type PluginRequest = (method: string, params: unknown, timeoutMs: number) => Promise<unknown>;

/** The app-server request the plugin reads use when no test seam is injected. */
const appServerRequest: PluginRequest = async (method, params, timeoutMs) => {
  const connection = codexOpsConnection();
  await connection.ensure();
  return connection.request<unknown>(method, params, timeoutMs);
};

/**
 * Rebuild the installed-plugin index from a successful inventory read. It keeps
 * the marketplace identity `plugin/read` needs and the list's enabled value,
 * which is the switch's source of truth even when the remote summary disagrees.
 */
function rebuildPluginIndex(response: unknown): void {
  const index = new Map<string, CodexPluginIndexEntry>();
  for (const raw of asArray(asObject(response)?.marketplaces)) {
    const marketplace = asObject(raw);
    const marketplaceName = stringValue(marketplace?.name);
    if (!marketplace || !marketplaceName) continue;
    const marketplacePath = stringValue(marketplace.path);
    for (const entry of asArray(marketplace.plugins)) {
      const plugin = asObject(entry);
      const id = stringValue(plugin?.id);
      const name = stringValue(plugin?.name);
      if (!plugin || !id || !name) continue;
      // Same predicate as the module rows: catalog-only entries are not part of
      // the installed inventory and cannot be toggled or opened.
      if (plugin.installed !== true && plugin.enabled !== true) continue;
      index.set(id, {
        id,
        name,
        marketplaceName,
        marketplacePath,
        enabled: plugin.enabled === true,
      });
    }
  }
  pluginIndex = index;
}

/** One installed plugin's marketplace identity, or null when it is not listed. */
export function codexPluginEntry(id: string): CodexPluginIndexEntry | null {
  return pluginIndex.get(id) ?? null;
}

/**
 * Drop everything derived from the installation list. Called after a write
 * invalidates it; the capability bit stays, because it describes the runtime
 * rather than the rows.
 */
export function invalidateCodexPluginModule(): void {
  cached = null;
  pluginIndex = new Map();
  pluginDetails.clear();
}

/**
 * Whether the runtime does not implement a method. The app-server rejects an
 * unknown request variant with -32600 and `unknown variant \`method\``, not
 * with JSON-RPC -32601, so both shapes count. The message must name the
 * method: a rejected parameter (such as an unknown marketplace kind) is also
 * -32600 and must not be mistaken for a missing method.
 */
function isMethodUnsupported(error: unknown, method: string): boolean {
  if (!(error instanceof CodexRpcError)) return false;
  if (error.code === METHOD_NOT_FOUND) return true;
  return error.code === INVALID_REQUEST && error.message.includes(`unknown variant \`${method}\``);
}

/**
 * Read installed plugins, falling back to `plugin/list` on runtimes that
 * predate `plugin/installed`. The fallback asks only for the marketplace kinds
 * that existed when `marketplaceKinds` was added; see the constant above.
 */
async function requestPluginInventory(request: PluginRequest, params: Record<string, unknown>): Promise<unknown> {
  try {
    return await request('plugin/installed', params, PLUGIN_TIMEOUT_MS);
  } catch (error) {
    if (!isMethodUnsupported(error, 'plugin/installed')) throw error;
    return request('plugin/list', { ...params, marketplaceKinds: FALLBACK_MARKETPLACE_KINDS }, PLUGIN_TIMEOUT_MS);
  }
}

/**
 * Read the plugin module. Returns null when the runtime has neither inventory
 * method (the caller then drops the module); failures keep the last answer and
 * mark it stale, or return an error-only module when there is nothing to keep.
 */
export async function readCodexPluginModule(context: {
  cwds: readonly string[];
  force: boolean;
  /** Test seam: replace the app-server request. */
  request?: PluginRequest;
}): Promise<ExtensionModuleView | null> {
  if (pluginInventorySupported === false) return null;
  const key = cacheKey(context.cwds);
  const now = Date.now();
  if (!context.force && cached && cached.key === key && now - cached.at < PLUGIN_CACHE_TTL_MS) {
    return cached.view;
  }

  const params = { ...(context.cwds.length > 0 ? { cwds: context.cwds } : {}) };
  const request = context.request ?? appServerRequest;
  try {
    const response = await requestPluginInventory(request, params);
    pluginInventorySupported = true;
    rebuildPluginIndex(response);
    const view = mapCodexPlugins(response, serverNow());
    cached = { key, view, at: Date.now() };
    return view;
  } catch (error) {
    if (isMethodUnsupported(error, 'plugin/installed') || isMethodUnsupported(error, 'plugin/list')) {
      pluginInventorySupported = false;
      pluginIndex = new Map();
      pluginDetails.clear();
      return null;
    }
    const message = messageOf(error);
    const timedOut = /timed out/i.test(message);
    if (cached && cached.key === key) {
      return {
        ...cached.view,
        stale: true,
        error: {
          code: timedOut ? 'plugin_list_timeout' : 'plugin_list_failed',
          message,
        },
      };
    }
    return {
      id: MODULE_ID,
      label: MODULE_ID,
      kind: 'plugins',
      items: [],
      actions: [],
      source: 'runtime',
      generatedAt: serverNow(),
      groups: [],
      error: {
        code: timedOut ? 'plugin_list_timeout' : 'plugin_list_failed',
        message,
      },
    };
  }
}

/** Map `plugin/read`'s answer into the provider-neutral detail view. */
function mapCodexPluginDetail(response: unknown, entry: CodexPluginIndexEntry): PluginDetailView {
  const root = asObject(response) ?? {};
  const detail = asObject(root.plugin) ?? asObject(root) ?? {};
  const summary = asObject(detail.summary) ?? {};
  const surface = asObject(summary.interface);
  const name = stringValue(summary.name) ?? entry.name;
  const skills: PluginDetailSkill[] = asArray(detail.skills).flatMap((raw) => {
    const skill = asObject(raw);
    const skillName = stringValue(skill?.name);
    if (!skill || !skillName) return [];
    return [
      {
        name: skillName,
        description: stringValue(skill.description) ?? '',
        path: stringValue(skill.path),
        enabled: skill.enabled !== false,
      },
    ];
  });
  const hooks: PluginDetailHook[] = asArray(detail.hooks).flatMap((raw) => {
    const hook = asObject(raw);
    const event = stringValue(hook?.eventName);
    const key = stringValue(hook?.key);
    return event && key ? [{ event, key }] : [];
  });
  const mcpServers = asArray(detail.mcpServers).flatMap((raw) => {
    const server = stringValue(raw);
    return server ? [server] : [];
  });
  const apps = asArray(detail.apps).flatMap((raw) => {
    const app = asObject(raw);
    const id = stringValue(app?.id);
    const appName = stringValue(app?.name);
    return id && appName ? [{ id, name: appName, description: stringValue(app?.description) }] : [];
  });
  return {
    id: entry.id,
    name,
    displayName: stringValue(surface?.displayName) ?? name,
    description: stringValue(detail.description) ?? stringValue(surface?.shortDescription),
    marketplace: stringValue(detail.marketplaceName) ?? entry.marketplaceName,
    version: stringValue(summary.localVersion) ?? stringValue(summary.version),
    // The list is the switch's source of truth: a remote summary can report
    // `enabled: false` for a plugin the runtime is actually running.
    enabled: entry.enabled,
    path: stringValue(detail.marketplacePath) ?? entry.marketplacePath,
    skills,
    hooks,
    mcpServers,
    apps,
  };
}

/**
 * Read one installed plugin's detail. The list read is the entry point: it
 * carries the marketplace identity and the effective switch, so a detail
 * request never invents either. A short per-id cache keeps reopening the card
 * off the wire; a write invalidates it through `invalidateCodexPluginModule`.
 */
export async function readCodexPluginDetail(context: {
  id: string;
  cwds: readonly string[];
  /** Test seam: replace the app-server request. */
  request?: PluginRequest;
}): Promise<PluginDetailView> {
  const id = context.id.trim();
  if (!id) throw new Error('缺少插件 id');
  const cachedDetail = pluginDetails.get(id);
  if (cachedDetail && Date.now() - cachedDetail.at < PLUGIN_DETAIL_TTL_MS) {
    // The switch always comes from the current list; only the content fields
    // are cached.
    const current = pluginIndex.get(id);
    return current ? { ...cachedDetail.view, enabled: current.enabled } : cachedDetail.view;
  }

  let entry = pluginIndex.get(id) ?? null;
  if (!entry) {
    await readCodexPluginModule({
      cwds: context.cwds,
      force: false,
      ...(context.request ? { request: context.request } : {}),
    });
    entry = pluginIndex.get(id) ?? null;
  }
  if (!entry) throw new Error('这个插件不在已安装清单中');

  const request = context.request ?? appServerRequest;
  const params = entry.marketplacePath
    ? { pluginName: entry.name, marketplacePath: entry.marketplacePath }
    : { pluginName: entry.name, remoteMarketplaceName: entry.marketplaceName };
  const response = await request('plugin/read', params, PLUGIN_TIMEOUT_MS);
  const view = mapCodexPluginDetail(response, entry);
  pluginDetails.set(id, { view, at: Date.now() });
  return view;
}

/** Test seam: forget the capability/cache state between cases. */
export function resetCodexPluginModuleForTests(): void {
  pluginInventorySupported = null;
  cached = null;
  pluginIndex = new Map();
  pluginDetails.clear();
}
