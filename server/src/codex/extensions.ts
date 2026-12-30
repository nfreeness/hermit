import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  CodexConfigEntry,
  CodexConfigField,
  CodexConfigLayer,
  CodexConfigView,
  CodexExtensionsSnapshot,
  CodexExtensionsView,
  ExtensionActions,
  ExtensionConfigEdit,
  ExtensionConfigSnapshot,
  ExtensionConfigWriteRequest,
  ExtensionConfigWriteResult,
  ExtensionModule,
  ExtensionModuleView,
  ExtensionToggleRequest,
  McpServerConfig,
  McpServerRemoveRequest,
  McpServerWriteRequest,
  PluginDetailView,
  SkillContent,
} from '@hermit/protocol';
import {
  invalidateInventory,
  peekInventoryOverview,
  peekInventorySkills,
  readInventory,
  type InventoryInvalidation,
  type InventorySnapshot,
} from '../agent/inventory.js';
import { HOME } from '../config.js';
import { errorMessage } from '../coded-error.js';
import { redactText } from '../logging/redact.js';
import { SERVER_TIME_ZONE, serverNow } from '../time.js';
import { codexModuleViews, orderModuleViews } from '../extensions/views.js';
import { ExtensionWriteError, type ExtensionProvider, type ExtensionWriteOutcome } from '../extensions/provider.js';
import { codexCliAvailable } from './binary.js';
import { activeExecutionConnections, type CodexConnection } from './connection.js';
import { withCodexAppServer } from './driver/thread-ops.js';
import { CodexRpcError } from './driver/client.js';
// Side effect: registers the Codex inventory source and its notification
// listeners. The provider reads the store, never the runtime directly.
import './inventory.js';
import {
  codexPluginEntry,
  codexPluginModuleStub,
  codexPluginsAvailable,
  invalidateCodexPluginModule,
  readCodexPluginDetail,
  readCodexPluginModule,
} from './plugins.js';
import { toCodexSkillInfo } from './skills.js';
import {
  McpConfigError,
  buildMcpServerValue,
  mcpConfigOf,
  mergeMcpServers,
  mcpServerKeyPath,
  normalizeMcpServerName,
  summarizeUserMcpConfig,
  userConfigLayer,
  type McpServerSummary,
} from './mcp.js';
import { codexHome } from './rollout/io.js';
import { asArray, asObject, stringValue } from '../json-guards.js';

/**
 * Codex's extension surface, read from its own app-server.
 *
 * Reads come from the runtime. Writes go through the runtime's own methods:
 * skills are switched with `skills/config/write`, and the settings page writes
 * the scalar keys it already shows with one `config/batchWrite` per save. A
 * write never edits `config.toml` directly, so the runtime's merge, locking
 * and version checks stay authoritative.
 *
 * The one reload-ish action is `config/mcpServer/reload`, which makes the
 * runtime re-read its MCP configuration and leaves the file alone.
 *
 * Skills and MCP status come from the shared inventory store
 * (`agent/inventory.ts`), which owns the only runtime reads. Plugins are a
 * separate lazy module: the inventory read can be slow, so it is read when the
 * tab is shown, not with the first paint.
 */

const MODULES: ExtensionModule[] = ['skills', 'mcp'];

const ACTIONS: ExtensionActions = {
  toggle: true,
  uninstall: false,
  readSkill: true,
  readPlugin: true,
  reloadMcp: true,
};

const MAX_VALUE_LENGTH = 4000;
/** Skill previews are capped like Claude's; the dialog says the file is longer. */
const SKILL_PREVIEW_LIMIT = 512 * 1024;

/* ------------------------------- config ---------------------------------- */

/**
 * Whether a configuration key names a credential. Key-shaped matching beats
 * "anything with token": `model_auto_compact_token_limit` is a number, not a
 * secret.
 *
 * HTTP headers are a credential container of their own: Codex spells MCP and
 * provider auth as `http_headers = { Authorization = "Bearer …" }`, where the
 * header name carries the secret and none of the key shapes below would match
 * a hyphenated `X-Api-Key` without normalization.
 */
export function isSecretConfigKey(key: string): boolean {
  const lower = key.toLowerCase().replace(/-/g, '_');
  if (lower.includes('secret') || lower.includes('password') || lower.includes('passwd')) return true;
  if (lower.includes('credential') || lower.includes('bearer')) return true;
  if (lower === 'authorization' || lower === 'headers' || lower.endsWith('_headers')) return true;
  if (lower === 'env' || lower.endsWith('_env') || lower === 'environment' || lower.endsWith('_environment')) {
    return true;
  }
  if (lower.includes('api_key') || lower.includes('apikey') || lower.endsWith('_key')) return true;
  return lower.endsWith('_token') || lower.endsWith('token');
}

/** Redact every string leaf below a credential container (headers, env bags). */
function redactStringsDeep(value: unknown): unknown {
  if (typeof value === 'string') return value ? '[redacted]' : value;
  if (Array.isArray(value)) return value.map(redactStringsDeep);
  const object = asObject(value);
  if (!object) return value;
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(object)) next[key] = redactStringsDeep(item);
  return next;
}

/** Replace credential values below this key; report whether anything changed. */
export function redactConfigValue(value: unknown): { value: unknown; redacted: boolean } {
  if (typeof value === 'string') {
    // A string can carry a credential without a credential-shaped key: a URL
    // with userinfo or an access token in its query, a `notify` command with a
    // Bearer header. The logger's text rules already cover those shapes.
    const scrubbed = redactText(value);
    return { value: scrubbed, redacted: scrubbed !== value };
  }
  if (Array.isArray(value)) {
    let redacted = false;
    const next = value.map((item) => {
      const result = redactConfigValue(item);
      redacted ||= result.redacted;
      return result.value;
    });
    return { value: next, redacted };
  }
  const object = asObject(value);
  if (!object) return { value, redacted: false };
  let redacted = false;
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(object)) {
    // A credential container (HTTP headers, an env bag) hides every string
    // below it: the secret is often the value of a header whose name like
    // `Authorization` says nothing about the rest of the bag.
    if (isSecretConfigKey(key) && (typeof item === 'string' || asObject(item) || Array.isArray(item))) {
      next[key] = redactStringsDeep(item);
      redacted = true;
      continue;
    }
    const result = redactConfigValue(item);
    next[key] = result.value;
    redacted ||= result.redacted;
  }
  return { value: next, redacted };
}

function renderConfigValue(value: unknown): string {
  if (typeof value === 'string') return value.slice(0, MAX_VALUE_LENGTH);
  const rendered = JSON.stringify(value, null, 2) ?? '';
  return rendered.slice(0, MAX_VALUE_LENGTH);
}

/**
 * The scalar settings the Codex settings page may write. This is the page's
 * existing surface, not a TOML editor: only values Hermit already shows, and
 * only kinds a plain control can express. A dotted key reaches one nested
 * table (`analytics.enabled`); everything else stays in the read-only entry
 * list.
 */
const EDITABLE_CONFIG_KEYS = [
  'model',
  'model_provider',
  'review_model',
  'approval_policy',
  'sandbox_mode',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
  'service_tier',
  'web_search',
  'oss_provider',
  'model_context_window',
  'model_auto_compact_token_limit',
  'tool_output_token_limit',
  'analytics.enabled',
  'check_for_update_on_startup',
  'include_environment_context',
] as const;

const EDITABLE_CONFIG_KEY_SET = new Set<string>(EDITABLE_CONFIG_KEYS);

/**
 * Values the runtime leaves out of `config/read` when the key is unset, but
 * that the page still shows as a switch. `analytics` is disabled by default
 * for app-server unless the runtime is started with `--analytics-default-enabled`.
 */
const CONFIG_FIELD_DEFAULTS: Record<string, string | number | boolean> = {
  'analytics.enabled': false,
};

/** Closed vocabularies the runtime documents; other keys are free strings. */
const CONFIG_FIELD_OPTIONS: Record<string, string[]> = {
  approval_policy: ['untrusted', 'on-failure', 'on-request', 'never'],
  sandbox_mode: ['read-only', 'workspace-write', 'danger-full-access'],
  model_verbosity: ['low', 'medium', 'high'],
  model_reasoning_summary: ['auto', 'concise', 'detailed', 'none'],
};

function configValueAt(config: Record<string, unknown>, key: string): unknown {
  let value: unknown = config;
  for (const part of key.split('.')) {
    const object = asObject(value);
    if (!object) return undefined;
    value = object[part];
  }
  return value;
}

function configFieldsOf(config: Record<string, unknown>): CodexConfigField[] {
  const fields: CodexConfigField[] = [];
  for (const key of EDITABLE_CONFIG_KEYS) {
    const raw = configValueAt(config, key);
    const value = raw === null || raw === undefined ? CONFIG_FIELD_DEFAULTS[key] : raw;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    if (isSecretConfigKey(key)) continue;
    const type = typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : 'boolean';
    const options = CONFIG_FIELD_OPTIONS[key];
    fields.push({ key, value, type, ...(options ? { options } : {}) });
  }
  return fields;
}

function userLayerVersion(layers: CodexConfigLayer[]): string | null {
  // The base user layer is the file `config/batchWrite` writes when no
  // `filePath` is supplied; a profile overlay has its own version and is not
  // the target of these edits.
  const user = layers.find((layer) => layer.type === 'user' && !layer.profile);
  return user?.version ?? layers.find((layer) => layer.type === 'user')?.version ?? null;
}

export function mapCodexConfig(response: unknown): CodexConfigView {
  const root = asObject(response) ?? {};
  const layers: CodexConfigLayer[] = asArray(root.layers).flatMap((raw) => {
    const layer = asObject(raw);
    const name = asObject(layer?.name);
    const type = stringValue(name?.type);
    if (!layer || !type) return [];
    return [
      {
        type,
        file: stringValue(name?.file) ?? stringValue(name?.dotCodexFolder),
        profile: stringValue(name?.profile),
        version: stringValue(layer.version) ?? '',
        disabledReason: stringValue(layer.disabledReason),
      },
    ];
  });
  const rawConfig = asObject(root.config) ?? {};
  const entries: CodexConfigEntry[] = Object.entries(rawConfig)
    .flatMap(([key, value]) => {
      if (value === null || value === undefined) return [];
      const redacted = redactConfigValue(value);
      return [{ key, value: renderConfigValue(redacted.value), redacted: redacted.redacted }];
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  return {
    layers,
    entries,
    fields: configFieldsOf(rawConfig),
    version: userLayerVersion(layers),
  };
}

/* ----------------------------- config writes ------------------------------ */

/** Serialises Hermit's config writes so a later write reads the earlier one. */
let configWriteQueue: Promise<unknown> = Promise.resolve();

function enqueueConfigWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = configWriteQueue.then(task, task);
  configWriteQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Validate one save before the runtime sees it. */
export function normalizeConfigEdits(edits: readonly ExtensionConfigEdit[]): ExtensionConfigEdit[] {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new ExtensionWriteError('config_value_invalid', '没有可写入的配置项');
  }
  const seen = new Set<string>();
  return edits.map((edit) => {
    const key = typeof edit?.key === 'string' ? edit.key.trim() : '';
    if (!key || !EDITABLE_CONFIG_KEY_SET.has(key) || isSecretConfigKey(key)) {
      throw new ExtensionWriteError('config_value_invalid', '这个配置项不能在这里写入');
    }
    if (seen.has(key)) throw new ExtensionWriteError('config_value_invalid', '同一个配置项只能写一次');
    seen.add(key);
    const value = edit.value;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new ExtensionWriteError('config_value_invalid', '配置值类型无效');
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new ExtensionWriteError('config_value_invalid', '配置值类型无效');
    }
    if (typeof value === 'string' && value.length > MAX_VALUE_LENGTH) {
      throw new ExtensionWriteError('config_value_invalid', '配置值过长');
    }
    return { key, value };
  });
}

interface CodexConfigWriteResponse {
  status?: unknown;
  version?: unknown;
}

export function mapConfigWriteError(error: unknown): never {
  if (error instanceof ExtensionWriteError) throw error;
  if (error instanceof CodexRpcError) {
    const detail = asObject(error.data);
    const code = stringValue(detail?.config_write_error_code);
    if (code === 'configVersionConflict') {
      throw new ExtensionWriteError(
        'config_version_conflict',
        '配置文件已被外部修改，刷新后再试；这次写入没有覆盖它',
        409,
      );
    }
    if (code === 'configValidationError') {
      throw new ExtensionWriteError('config_value_invalid', '运行时拒绝了这个配置值');
    }
  }
  throw new ExtensionWriteError('config_write_failed', `写入 Codex 配置失败：${errorMessage(error)}`);
}

async function readConfigView(client: CodexConnection, cwd: string | null): Promise<CodexConfigView> {
  const response = await client.request('config/read', { cwd, includeLayers: true });
  return mapCodexConfig(response);
}

/** One save: read the current version, then write every edit in one batch. */
async function writeConfig(
  cwd: string | null,
  request: ExtensionConfigWriteRequest,
): Promise<ExtensionConfigWriteResult> {
  const edits = normalizeConfigEdits(request.edits);
  return enqueueConfigWrite(async () =>
    withCodexAppServer(spawnCwd(cwd), async (client) => {
      try {
        // Read inside the lock so the expected version is the one this save
        // actually builds on; the client's version only guards the window
        // between its read and this queued save.
        const current = await client.request<unknown>('config/read', { cwd, includeLayers: true });
        const view = mapCodexConfig(current);
        const version = view.version;
        if (typeof request.expectedVersion === 'string' && version && request.expectedVersion !== version) {
          throw new ExtensionWriteError(
            'config_version_conflict',
            '配置文件已被外部修改，刷新后再试；这次写入没有覆盖它',
            409,
          );
        }
        const response = await client.request<CodexConfigWriteResponse>('config/batchWrite', {
          edits: edits.map((edit) => ({ keyPath: edit.key, value: edit.value, mergeStrategy: 'replace' })),
          ...(version ? { expectedVersion: version } : {}),
          reloadUserConfig: true,
        });
        const fresh = await readConfigView(client, cwd);
        return {
          ok: true,
          status: response.status === 'okOverridden' ? 'okOverridden' : 'ok',
          config: configSnapshot(fresh),
        };
      } catch (error) {
        mapConfigWriteError(error);
      }
    }),
  );
}

/**
 * Enable or disable one installed plugin. The switch lives in the user config
 * as `[plugins."<id>"] enabled`; the write goes through the runtime's own batch
 * write so its merge, locking and version check stay authoritative.
 */
async function togglePlugin(request: ExtensionToggleRequest): Promise<ExtensionWriteOutcome> {
  const id = request.id.trim();
  // `plugins.${id}.enabled` is parsed as a dotted path, so a dot inside the id
  // would address a different key. No current plugin id contains one.
  if (id.includes('.')) {
    throw new ExtensionWriteError('extension_update_failed', '这个插件 id 含有无法安全写入的字符');
  }
  const cwd = request.cwd ?? null;
  let entry = codexPluginEntry(id);
  if (!entry) {
    // The index is built by the lazy plugin module. A toggle from a page that
    // has not read it yet (or after a restart) rebuilds it once instead of
    // refusing a plugin the user can see. Plugin groups carry no project path,
    // so the request cwd alone would miss repo marketplaces: reuse the page's
    // persisted overview project set and add the request cwd on top.
    const cwds = new Set(peekInventoryOverview('codex')?.cwds ?? []);
    if (cwd) cwds.add(cwd);
    await readCodexPluginModule({ cwds: [...cwds], force: false });
    entry = codexPluginEntry(id);
  }
  if (!entry) {
    throw new ExtensionWriteError('extension_update_failed', '这个插件不在已安装清单中');
  }
  try {
    const written = await enqueueConfigWrite(async () =>
      withCodexAppServer(spawnCwd(cwd), async (client) => {
        // Read inside the lock so the expected version is the one this write
        // actually builds on; a concurrent settings save cannot interleave.
        const current = await client.request<unknown>('config/read', { cwd, includeLayers: true });
        const view = mapCodexConfig(current);
        // The base user layer is the target file. A profile overlay has its
        // own version and must not be mistaken for the user config.
        const userLayer = view.layers.find((layer) => layer.type === 'user' && !layer.profile);
        const version = userLayer?.version || null;
        const filePath = userLayer?.file ?? null;
        await client.request('config/batchWrite', {
          edits: [{ keyPath: `plugins.${id}.enabled`, value: request.enabled, mergeStrategy: 'upsert' }],
          ...(filePath ? { filePath } : {}),
          ...(version ? { expectedVersion: version } : {}),
          reloadUserConfig: true,
        });
        return { version, filePath };
      }),
    );
    // Both the list module and the detail rows describe the old switch.
    invalidateCodexPluginModule();
    invalidateInventory('codex');
    return {
      scope: 'user',
      path: written.filePath ?? path.join(codexHome(), 'config.toml'),
      version: written.version,
    };
  } catch (error) {
    mapConfigWriteError(error);
  }
}

/**
 * Read one skill's Markdown. Only files the extension page's own overview
 * listed are allowed, so this endpoint cannot read arbitrary paths. The
 * overview is the snapshot the page renders; a per-directory snapshot only
 * adds rows that overview lacks, never becomes a second inventory key.
 */
/* --------------------------------- MCP ----------------------------------- */

/**
 * Reload the runtime's MCP set after a write, unless a session is using it.
 * The config is already saved; a skipped reload only means the live status
 * catches up on the next explicit reload or restart.
 */
async function reloadMcpWhenIdle(client: CodexConnection): Promise<void> {
  const busy = activeExecutionConnections().some(
    (connection) => connection.hasActiveTurn() || connection.hasRunningTasks(),
  );
  if (busy) return;
  try {
    await client.request('config/mcpServer/reload', null);
  } catch {
    // The config file is authoritative and already written; the page's reload
    // action can retry once the runtime is free.
  }
}

/**
 * One MCP edit, serialized with every other config write. The user layer is
 * read inside the lock and is the only layer this may change: a project,
 * system or profile definition would be copied into the user's global config
 * by a blind read-modify-write. `null` removes the entry.
 */
async function writeUserMcpServer(
  name: string,
  cwd: string | null,
  build: (base: Record<string, unknown>) => Record<string, unknown> | null,
): Promise<ExtensionWriteOutcome> {
  return enqueueConfigWrite(() =>
    withCodexAppServer(spawnCwd(cwd), async (client) => {
      try {
        const current = await client.request<unknown>('config/read', { cwd: null, includeLayers: true });
        const layer = userConfigLayer(current);
        const servers = asObject(layer.config.mcp_servers) ?? {};
        const base = asObject(servers[name]);
        if (!base) {
          throw new ExtensionWriteError('extension_update_failed', '这个 MCP 服务器不在用户配置中');
        }
        const value = build(base);
        await client.request('config/batchWrite', {
          edits: [{ keyPath: mcpServerKeyPath(name), value, mergeStrategy: 'replace' }],
          ...(layer.file ? { filePath: layer.file } : {}),
          ...(layer.version ? { expectedVersion: layer.version } : {}),
          reloadUserConfig: true,
        });
        await reloadMcpWhenIdle(client);
        return {
          scope: 'user' as const,
          path: layer.file ?? path.join(codexHome(), 'config.toml'),
          version: layer.version,
        };
      } catch (error) {
        if (error instanceof McpConfigError) {
          throw new ExtensionWriteError('config_value_invalid', error.message);
        }
        mapConfigWriteError(error);
      }
    }),
  );
}

function mcpWriteError(error: unknown): never {
  if (error instanceof McpConfigError) {
    throw new ExtensionWriteError('config_value_invalid', error.message);
  }
  throw error;
}

async function toggleMcpServer(request: ExtensionToggleRequest): Promise<ExtensionWriteOutcome> {
  const name = normalizeMcpServerName(request.id);
  const written = await writeUserMcpServer(name, request.cwd ?? null, (base) => ({
    ...base,
    enabled: request.enabled,
  }));
  invalidateInventory('codex', 'mcp');
  return written;
}

/**
 * One server's editable definition, read when the dialog opens. Values in
 * `env` and `http_headers` are replaced with `MCP_REDACTED_VALUE`; the write
 * path turns the placeholder back into the stored value. This response is
 * never persisted or broadcast, unlike the list rows.
 */
async function readUserMcpServerConfig(name: string, cwd: string | null): Promise<McpServerConfig> {
  const normalized = normalizeMcpServerName(name);
  if (!codexCliAvailable()) {
    throw new ExtensionWriteError('extension_unavailable', '找不到 Codex CLI，无法读取它的 MCP 配置');
  }
  try {
    const response = await withCodexAppServer(spawnCwd(cwd), (client) =>
      client.request<unknown>('config/read', { cwd: null, includeLayers: true }),
    );
    const layer = userConfigLayer(response);
    const servers = asObject(layer.config.mcp_servers) ?? {};
    const base = asObject(servers[normalized]);
    if (!base) {
      throw new ExtensionWriteError('extension_update_failed', '这个 MCP 服务器不在用户配置中');
    }
    return mcpConfigOf(base);
  } catch (error) {
    if (error instanceof ExtensionWriteError) throw error;
    if (error instanceof McpConfigError) throw new ExtensionWriteError('config_value_invalid', error.message);
    throw new ExtensionWriteError('extension_unavailable', `无法读取 Codex 的 MCP 配置：${errorMessage(error)}`);
  }
}

async function writeMcpServer(request: McpServerWriteRequest): Promise<ExtensionWriteOutcome> {
  let name: string;
  try {
    name = normalizeMcpServerName(request.name);
  } catch (error) {
    mcpWriteError(error);
  }
  try {
    const written = await writeUserMcpServer(name, request.cwd ?? null, (base) =>
      buildMcpServerValue(base, request.config),
    );
    invalidateInventory('codex', 'mcp');
    return written;
  } catch (error) {
    mcpWriteError(error);
  }
}

async function removeMcpServer(request: McpServerRemoveRequest): Promise<ExtensionWriteOutcome> {
  const name = normalizeMcpServerName(request.name);
  const written = await writeUserMcpServer(name, request.cwd ?? null, () => null);
  invalidateInventory('codex', 'mcp');
  return written;
}

async function readCodexSkillContent(file: string, cwd: string | null): Promise<SkillContent> {
  if (!file || path.extname(file) !== '.md') throw new Error('只能预览 Markdown 技能文件');
  let overview = peekInventoryOverview('codex');
  if (!overview) overview = await readInventory('codex', null, { overview: true });
  const allowed = new Set<string>();
  for (const skill of [...overview.skills, ...(peekInventorySkills('codex', cwd) ?? [])]) {
    if (skill.path) allowed.add(path.resolve(skill.path));
  }
  const target = path.resolve(file);
  if (!allowed.has(target)) throw new Error('文件不在 Codex 的技能清单中');
  let content: string;
  try {
    content = readFileSync(target, 'utf8');
  } catch {
    throw new Error('无法读取技能文件');
  }
  return {
    path: target,
    content: content.slice(0, SKILL_PREVIEW_LIMIT),
    truncated: content.length > SKILL_PREVIEW_LIMIT,
  };
}

/* -------------------------------- provider -------------------------------- */

function emptyView(cwd: string | null): CodexExtensionsView {
  return { cwd, skills: [], skillErrors: [], mcpServers: [], config: null, errors: [] };
}

function configSnapshot(config: CodexConfigView | null): ExtensionConfigSnapshot {
  return {
    backend: 'codex',
    available: true,
    unavailableReason: null,
    readOnly: false,
    config,
    generatedAt: serverNow(),
    timeZone: SERVER_TIME_ZONE,
  };
}

function spawnCwd(cwd: string | null): string {
  return cwd && existsSync(cwd) ? cwd : HOME;
}

function snapshot(
  view: CodexExtensionsView,
  available: boolean,
  unavailableReason: string | null,
  meta: { stale?: boolean; generatedAt?: string; moduleViews?: ExtensionModuleView[] } = {},
): CodexExtensionsSnapshot {
  const generatedAt = meta.generatedAt ?? serverNow();
  const declaredViews = meta.moduleViews ?? codexModuleViews(view, generatedAt, meta.stale === true);
  // Plugins are declared here but read on demand. A runtime that turned out
  // not to implement the plugin inventory methods drops the module instead of
  // an empty tab. A caller that already supplied the read plugin module keeps
  // it instead of getting a second, empty declaration.
  if (codexPluginsAvailable() && !declaredViews.some((declared) => declared.id === 'plugins')) {
    declaredViews.push(codexPluginModuleStub(generatedAt));
  }
  // Declared last, shown first: the shared order places plugins before skills
  // and MCP, the same as Claude's tabs.
  const moduleViews = orderModuleViews(declaredViews);
  return {
    backend: 'codex',
    available,
    unavailableReason,
    readOnly: false,
    notes: ['mcp_reload_available'],
    modules: MODULES,
    moduleViews,
    actions: ACTIONS,
    generatedAt,
    ...(meta.stale ? { stale: true } : {}),
    timeZone: SERVER_TIME_ZONE,
    claude: null,
    codex: view,
  };
}

/**
 * A module-targeted refresh maps to the inventory sections it covers. The
 * page's manual refresh sends the module ids; a full refresh sends none.
 */
function sectionsOf(modules: readonly string[] | undefined): InventoryInvalidation | undefined {
  if (!modules) return undefined;
  const skills = modules.includes('skills');
  const mcp = modules.includes('mcp');
  if (skills && !mcp) return 'skills';
  if (mcp && !skills) return 'mcp';
  return 'all';
}

/** The Codex page's management rows, projected from the shared inventory. */
function viewFromInventory(inventory: InventorySnapshot): CodexExtensionsView {
  const errors: CodexExtensionsView['errors'] = [];
  if (inventory.error) errors.push({ section: 'skills', message: inventory.error.message });
  if (inventory.mcpError) errors.push({ section: 'mcp', message: inventory.mcpError });
  return {
    cwd: inventory.cwd,
    skills: inventory.skills.map(toCodexSkillInfo),
    skillErrors: inventory.skillErrors,
    mcpServers: inventory.mcpServers,
    config: null,
    errors,
  };
}

/**
 * Names the user's own layer owns, as a list-safe projection (enabled and
 * transport only). This is deliberately not part of the inventory store: that
 * store persists to disk, and a server definition can carry credentials in
 * its command, args or URL. A failure here only removes the controls; the
 * live status rows stay usable.
 */
async function readUserMcpSummaries(): Promise<Map<string, McpServerSummary>> {
  if (!codexCliAvailable()) return new Map();
  try {
    const response = await withCodexAppServer(HOME, (client) =>
      client.request<unknown>('config/read', { cwd: null, includeLayers: true }),
    );
    return summarizeUserMcpConfig(userConfigLayer(response).config);
  } catch {
    return new Map();
  }
}

async function viewWithUserMcp(view: CodexExtensionsView): Promise<CodexExtensionsView> {
  const summaries = await readUserMcpSummaries();
  return { ...view, mcpServers: mergeMcpServers(view.mcpServers, summaries) };
}

export const codexExtensionProvider: ExtensionProvider = {
  id: 'codex',
  available: codexCliAvailable,

  async list({ cwd, overview, cwds, force, modules }): Promise<CodexExtensionsSnapshot> {
    if (!codexCliAvailable()) {
      return snapshot(emptyView(cwd), false, '找不到 Codex CLI，无法读取它的扩展。');
    }
    // A plugin switch only changes the plugin list response: the skill and MCP
    // sections are refreshed in the background by the router and arrive later.
    const pluginsOnly = modules?.length === 1 && modules[0] === 'plugins';
    // The store answers from its last snapshot at once; `force` is the manual
    // refresh path and waits for the runtime. The extension page is the
    // machine-wide overview; the composer reads the per-cwd projection.
    const inventory = await readInventory('codex', overview ? null : cwd, {
      overview: overview === true,
      cwds,
      force: force === true && !pluginsOnly,
      ...(force && !pluginsOnly && modules ? { sections: sectionsOf(modules) } : {}),
    });
    if (pluginsOnly) {
      // The snapshot was just invalidated by the write, so `stale` here means
      // "not refreshed yet", not "the read failed". Only a real read error
      // should tell the page to show its last result.
      const stale = inventory.stale && (inventory.error !== undefined || inventory.mcpError !== null);
      const generatedAt = serverNow();
      const view = await viewWithUserMcp(viewFromInventory(inventory));
      const moduleViews = codexModuleViews(view, generatedAt, stale);
      const pluginView = await readCodexPluginModule({ cwds: cwds ?? [], force: true });
      if (pluginView) moduleViews.push(pluginView);
      return snapshot(view, true, null, { stale, generatedAt, moduleViews });
    }
    return snapshot(await viewWithUserMcp(viewFromInventory(inventory)), true, null, {
      stale: inventory.stale,
      generatedAt: inventory.generatedAt,
    });
  },

  async reloadMcp({ cwd }): Promise<void> {
    if (!codexCliAvailable()) throw new Error('找不到 Codex CLI，无法重新加载 MCP 配置');
    // Reloading on the shared peer while a turn runs would drop MCP work under
    // that session. The page can ask again once the turn ends.
    if (activeExecutionConnections().some((connection) => connection.hasActiveTurn() || connection.hasRunningTasks())) {
      throw new Error('有会话正在运行，等它结束后再重新加载 MCP');
    }
    await withCodexAppServer(spawnCwd(cwd), (client) => client.request('config/mcpServer/reload', null));
    // The reload changes live status, not skill files; only the MCP section is
    // stale. The router's follow-up list uses `force` so it answers fresh.
    invalidateInventory('codex', 'mcp');
  },

  async config({ cwd }): Promise<ExtensionConfigSnapshot> {
    if (!codexCliAvailable()) {
      return {
        backend: 'codex',
        available: false,
        unavailableReason: '找不到 Codex CLI，无法读取它的配置。',
        readOnly: true,
        config: null,
        generatedAt: serverNow(),
        timeZone: SERVER_TIME_ZONE,
      };
    }
    try {
      const config = await withCodexAppServer(spawnCwd(cwd), (client) => readConfigView(client, cwd));
      return configSnapshot(config);
    } catch (error) {
      return {
        backend: 'codex',
        available: false,
        unavailableReason: `Codex 无法读取配置：${errorMessage(error)}`,
        readOnly: true,
        config: null,
        generatedAt: serverNow(),
        timeZone: SERVER_TIME_ZONE,
      };
    }
  },

  async configWrite(request): Promise<ExtensionConfigWriteResult> {
    if (!codexCliAvailable()) {
      throw new ExtensionWriteError('extension_unavailable', '找不到 Codex CLI，无法写入它的配置');
    }
    return writeConfig(request.cwd ?? null, request);
  },

  async toggle(request: ExtensionToggleRequest): Promise<ExtensionWriteOutcome> {
    if (!codexCliAvailable()) {
      throw new ExtensionWriteError('extension_unavailable', '找不到 Codex CLI，无法修改它的扩展');
    }
    if (request.kind === 'plugin') return togglePlugin(request);
    if (request.kind === 'mcp') return toggleMcpServer(request);
    if (request.kind !== 'skill') {
      throw new ExtensionWriteError('extension_type_unknown', '这个运行时只能启停技能、插件和 MCP 服务器');
    }
    const skillPath = request.id.trim();
    if (!skillPath) throw new ExtensionWriteError('extension_id_required', '缺少技能路径');
    try {
      // The runtime records the switch in the user config's `[[skills.config]]`
      // and answers with the effective value; Hermit never edits the TOML.
      await withCodexAppServer(spawnCwd(request.cwd ?? null), (client) =>
        client.request('skills/config/write', { path: skillPath, enabled: request.enabled }),
      );
    } catch (error) {
      throw new ExtensionWriteError('extension_update_failed', `修改 Codex 技能失败：${errorMessage(error)}`);
    }
    invalidateInventory('codex', 'skills');
    return { scope: 'user', path: path.join(codexHome(), 'config.toml'), version: null };
  },

  readMcpConfig(request): Promise<McpServerConfig> {
    return readUserMcpServerConfig(request.name, request.cwd ?? null);
  },

  writeMcp(request): Promise<ExtensionWriteOutcome> {
    if (!codexCliAvailable()) {
      throw new ExtensionWriteError('extension_unavailable', '找不到 Codex CLI，无法修改它的 MCP 配置');
    }
    return writeMcpServer(request);
  },

  removeMcp(request): Promise<ExtensionWriteOutcome> {
    if (!codexCliAvailable()) {
      throw new ExtensionWriteError('extension_unavailable', '找不到 Codex CLI，无法修改它的 MCP 配置');
    }
    return removeMcpServer(request);
  },

  async module({ cwds, module, force }) {
    if (module !== 'plugins') return null;
    if (!codexCliAvailable()) return null;
    return readCodexPluginModule({ cwds, force });
  },

  readSkill(file, cwd) {
    return readCodexSkillContent(file, cwd);
  },

  readPlugin(id: string, _cwd: string | null, cwds: readonly string[]): Promise<PluginDetailView> {
    return readCodexPluginDetail({ id, cwds });
  },
};
