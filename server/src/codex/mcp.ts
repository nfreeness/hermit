import { MCP_REDACTED_VALUE } from '@hermit/protocol';
import type { CodexMcpServerInfo, McpConfigEntry, McpServerConfig } from '@hermit/protocol';
import { asObject, stringValue } from '../json-guards.js';

/**
 * The writable half of Codex's MCP configuration.
 *
 * `config/read` returns two useful shapes: the merged effective config, which
 * fills defaults (`env_vars` expanded into `env`, timeouts, environment ids),
 * and each layer's own raw config. Only the user layer's raw object is safe to
 * read back into the editor and to write over: writing the effective view back
 * would persist runtime defaults as if the user had set them.
 *
 * Credential containers (`env`, `http_headers`) are redacted here, before the
 * rows reach the inventory store, which persists to disk. The write path
 * substitutes the placeholder with the stored value again.
 */

const MAX_NAME_LENGTH = 128;
const MAX_COMMAND_LENGTH = 4096;
const MAX_VALUE_LENGTH = 8192;
const MAX_ARGS = 64;
const MAX_ENV_VARS = 64;
const MAX_URL_LENGTH = 4096;

export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpConfigError';
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
}

/** One credential container as key/value rows, every non-empty value hidden. */
function entriesOf(value: unknown): McpConfigEntry[] {
  const object = asObject(value);
  if (!object) return [];
  return Object.entries(object)
    .flatMap(([key, raw]) => {
      if (typeof raw !== 'string') return [];
      return [{ key, value: raw ? MCP_REDACTED_VALUE : raw, redacted: raw !== '' }];
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

interface UserConfigLayer {
  version: string | null;
  file: string | null;
  config: Record<string, unknown>;
}

/**
 * The base user layer of a `config/read` answer. A profile overlay is a
 * different layer with its own version and is not what `config/batchWrite`
 * edits, so it is never chosen here.
 */
export function userConfigLayer(response: unknown): UserConfigLayer {
  const root = asObject(response);
  const layers = Array.isArray(root?.layers) ? root.layers : [];
  let base: Record<string, unknown> | null = null;
  let anyUser: Record<string, unknown> | null = null;
  for (const raw of layers) {
    const layer = asObject(raw);
    const name = asObject(layer?.name);
    if (!layer || name?.type !== 'user') continue;
    if (!anyUser) anyUser = layer;
    if (!name.profile) {
      base = layer;
      break;
    }
  }
  const selected = base ?? anyUser;
  return {
    version: typeof selected?.version === 'string' ? selected.version : null,
    file: stringValue(asObject(selected?.name)?.file),
    config: asObject(selected?.config) ?? {},
  };
}

export function mcpConfigOf(raw: Record<string, unknown>): McpServerConfig {
  return {
    command: stringValue(raw.command),
    args: stringArray(raw.args),
    env: entriesOf(raw.env),
    envVars: stringArray(raw.env_vars),
    cwd: stringValue(raw.cwd),
    url: stringValue(raw.url),
    httpHeaders: entriesOf(raw.http_headers),
    enabled: raw.enabled !== false,
  };
}

/** The user layer's `mcp_servers`, keyed by server name. */
export function mapUserMcpConfig(config: Record<string, unknown> | null | undefined): Map<string, McpServerConfig> {
  const servers = asObject(config?.mcp_servers);
  const out = new Map<string, McpServerConfig>();
  if (!servers) return out;
  for (const [name, raw] of Object.entries(servers)) {
    const value = asObject(raw);
    if (value) out.set(name, mcpConfigOf(value));
  }
  return out;
}

export interface McpServerSummary {
  enabled: boolean;
  transport: CodexMcpServerInfo['transport'];
}

/** The list-safe projection: names and booleans, never a command or URL. */
export function summarizeUserMcpConfig(
  config: Record<string, unknown> | null | undefined,
): Map<string, McpServerSummary> {
  const servers = asObject(config?.mcp_servers);
  const out = new Map<string, McpServerSummary>();
  if (!servers) return out;
  for (const [name, raw] of Object.entries(servers)) {
    const value = asObject(raw);
    if (!value) continue;
    out.set(name, {
      enabled: value.enabled !== false,
      transport: stringValue(value.url) ? 'http' : stringValue(value.command) ? 'stdio' : 'unknown',
    });
  }
  return out;
}

function withSummary(server: CodexMcpServerInfo, summary: McpServerSummary): CodexMcpServerInfo {
  return {
    ...server,
    userConfig: true,
    enabled: summary.enabled,
    transport: summary.transport === 'unknown' ? server.transport : summary.transport,
  };
}

/**
 * Merge the runtime's live status with the user layer's names. A server the
 * runtime has not listed (disabled before startup, for example) still gets a
 * row so its switch stays reachable, without reading its definition.
 * Plugin-provided servers stay read-only even if a same-named user entry
 * exists: the plugin owns their lifetime.
 */
export function mergeMcpServers(
  status: readonly CodexMcpServerInfo[],
  summaries: ReadonlyMap<string, McpServerSummary>,
): CodexMcpServerInfo[] {
  const byName = new Map<string, CodexMcpServerInfo>();
  for (const server of status) {
    const summary = server.pluginId ? null : (summaries.get(server.name) ?? null);
    byName.set(server.name, summary ? withSummary(server, summary) : server);
  }
  for (const [name, summary] of summaries) {
    if (byName.has(name)) continue;
    byName.set(name, {
      name,
      pluginId: null,
      transport: summary.transport,
      endpoint: null,
      runtimeStatus: null,
      authStatus: null,
      tools: [],
      toolsError: null,
      enabled: summary.enabled,
      userConfig: true,
    });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The `keyPath` for one server. The name is always a quoted TOML key, so a
 * dot (or any other punctuation) stays part of the name instead of becoming a
 * path separator.
 */
export function mcpServerKeyPath(name: string, field?: string): string {
  const base = `mcp_servers.${JSON.stringify(name)}`;
  return field ? `${base}.${field}` : base;
}

export function normalizeMcpServerName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw : '';
  if (!name || name.length > MAX_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new McpConfigError('MCP 服务器名称无效');
  }
  return name;
}

function cleanCommand(value: string | null): string | null {
  const command = value?.trim() ?? '';
  if (!command) return null;
  if (command.length > MAX_COMMAND_LENGTH || command.includes('\u0000')) {
    throw new McpConfigError('启动命令过长');
  }
  return command;
}

function cleanCwd(value: string | null): string | null {
  const cwd = value?.trim() ?? '';
  if (!cwd) return null;
  if (cwd.length > MAX_COMMAND_LENGTH || cwd.includes('\u0000')) {
    throw new McpConfigError('工作目录无效');
  }
  return cwd;
}

function cleanUrl(value: string | null): string | null {
  const url = value?.trim() ?? '';
  if (!url) return null;
  if (url.length > MAX_URL_LENGTH) throw new McpConfigError('服务器地址过长');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new McpConfigError('服务器地址不是有效 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new McpConfigError('服务器地址只支持 HTTP 或 HTTPS');
  }
  return url;
}

function cleanList(values: readonly string[], label: string, limit: number): string[] {
  const out: string[] = [];
  for (const value of values) {
    const item = typeof value === 'string' ? value.trim() : '';
    if (!item) continue;
    if (item.length > MAX_VALUE_LENGTH) throw new McpConfigError(`${label}过长`);
    out.push(item);
  }
  if (out.length > limit) throw new McpConfigError(`${label}过多`);
  return out;
}

/**
 * Rebuild one entry bag from the editor's rows. A redacted row keeps the value
 * already stored; a row the editor dropped is removed because the request is
 * the whole bag. `base` is the user layer's raw object, never the effective
 * config.
 */
function mergeEntries(
  entries: readonly McpConfigEntry[],
  baseValue: unknown,
  label: string,
  keyPattern: RegExp | null,
): Record<string, string> {
  const base = asObject(baseValue) ?? {};
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const key = typeof entry?.key === 'string' ? entry.key.trim() : '';
    if (!key) continue;
    if (key.length > 256 || key.includes('\u0000') || (keyPattern && !keyPattern.test(key))) {
      throw new McpConfigError(`${label}名 "${key}" 无效`);
    }
    if (Object.hasOwn(out, key)) throw new McpConfigError(`${label} "${key}" 重复`);
    const value = typeof entry.value === 'string' ? entry.value : '';
    if (entry.redacted && value === MCP_REDACTED_VALUE) {
      const stored = base[key];
      if (typeof stored !== 'string') {
        throw new McpConfigError(`${label} "${key}" 的原值已不可用，请重新填写`);
      }
      out[key] = stored;
      continue;
    }
    if (value.length > MAX_VALUE_LENGTH) throw new McpConfigError(`${label} "${key}" 的值过长`);
    out[key] = value;
  }
  return out;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_KEY = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/**
 * Build the object written with `replace`. Unknown keys from the user's own
 * entry (timeouts, environment ids) are kept; the fields this editor owns are
 * cleared first so switching transport does not leave stale keys behind.
 */
export function buildMcpServerValue(base: Record<string, unknown>, config: McpServerConfig): Record<string, unknown> {
  const command = cleanCommand(config.command);
  const url = cleanUrl(config.url);
  if (Boolean(command) === Boolean(url)) {
    throw new McpConfigError('启动命令和服务器地址只能填一个');
  }

  const next: Record<string, unknown> = { ...base };
  for (const key of ['command', 'args', 'env', 'env_vars', 'cwd', 'url', 'http_headers']) {
    delete next[key];
  }

  if (url) {
    next.url = url;
    const headers = mergeEntries(config.httpHeaders, base.http_headers, 'HTTP 头', HEADER_KEY);
    if (Object.keys(headers).length > 0) next.http_headers = headers;
  } else {
    next.command = command;
    const args = cleanList(config.args, '参数', MAX_ARGS);
    if (args.length > 0) next.args = args;
    const env = mergeEntries(config.env, base.env, '环境变量', ENV_KEY);
    if (Object.keys(env).length > 0) next.env = env;
    const envVars = cleanList(config.envVars, '透传环境变量', MAX_ENV_VARS);
    if (envVars.length > 0) next.env_vars = envVars;
    const cwd = cleanCwd(config.cwd);
    if (cwd) next.cwd = cwd;
  }

  next.enabled = config.enabled !== false;
  return next;
}
