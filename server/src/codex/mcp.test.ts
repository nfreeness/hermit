import assert from 'node:assert/strict';
import test from 'node:test';
import { MCP_REDACTED_VALUE } from '@hermit/protocol';
import type { CodexMcpServerInfo, McpServerConfig } from '@hermit/protocol';
import {
  McpConfigError,
  buildMcpServerValue,
  mapUserMcpConfig,
  mcpServerKeyPath,
  mergeMcpServers,
  normalizeMcpServerName,
  summarizeUserMcpConfig,
  userConfigLayer,
} from './mcp.js';

/**
 * These functions are the only place the user's own MCP config is read and
 * rebuilt. They are pure, so the wire format is tested without a runtime.
 */

const config: McpServerConfig = {
  command: 'npx',
  args: ['-y', '@example/server'],
  env: [{ key: 'API_KEY', value: MCP_REDACTED_VALUE, redacted: true }],
  envVars: ['PATH'],
  cwd: '/work',
  url: null,
  httpHeaders: [],
  enabled: true,
};

test('the base user layer is chosen over a profile overlay', () => {
  const layer = userConfigLayer({
    layers: [
      {
        name: { type: 'user', file: '/home/me/.codex/work.toml', profile: 'work' },
        version: 'sha256:profile',
        config: { model: 'profile-model' },
      },
      {
        name: { type: 'user', file: '/home/me/.codex/config.toml', profile: null },
        version: 'sha256:base',
        config: { model: 'base-model' },
      },
    ],
  });
  assert.equal(layer.version, 'sha256:base');
  assert.equal(layer.file, '/home/me/.codex/config.toml');
  assert.equal(layer.config.model, 'base-model');
});

test('MCP config rows keep keys and hide every credential value', () => {
  const configs = mapUserMcpConfig({
    mcp_servers: {
      local: {
        command: 'npx',
        args: ['-y', 'demo'],
        env: { API_KEY: 'sk-secret', EMPTY: '' },
        env_vars: ['PATH'],
        cwd: '.',
        startup_timeout_sec: 120,
      },
      remote: {
        url: 'https://mcp.example.com',
        http_headers: { Authorization: 'Bearer secret' },
        enabled: false,
      },
    },
  });
  const local = configs.get('local');
  assert.equal(local?.command, 'npx');
  assert.deepEqual(local?.args, ['-y', 'demo']);
  assert.deepEqual(local?.env, [
    { key: 'API_KEY', value: MCP_REDACTED_VALUE, redacted: true },
    { key: 'EMPTY', value: '', redacted: false },
  ]);
  assert.deepEqual(local?.envVars, ['PATH']);
  assert.equal(local?.enabled, true);
  const remote = configs.get('remote');
  assert.equal(remote?.url, 'https://mcp.example.com');
  assert.equal(remote?.enabled, false);
  assert.deepEqual(remote?.httpHeaders, [{ key: 'Authorization', value: MCP_REDACTED_VALUE, redacted: true }]);
});

test('the list projection carries names, transport and enabled only', () => {
  const summaries = summarizeUserMcpConfig({
    mcp_servers: {
      local: { command: 'npx', args: ['--api-key', 'sk-secret'], env: { TOKEN: 'secret' } },
      remote: { url: 'https://mcp.example.com?api_key=secret', enabled: false },
    },
  });
  assert.deepEqual(summaries.get('local'), { enabled: true, transport: 'stdio' });
  assert.deepEqual(summaries.get('remote'), { enabled: false, transport: 'http' });
  const serialized = JSON.stringify([...summaries]);
  assert.equal(serialized.includes('sk-secret'), false);
  assert.equal(serialized.includes('api_key'), false);
});

test('a configured server the runtime did not list still gets a row', () => {
  const status: CodexMcpServerInfo = {
    name: 'docs',
    pluginId: null,
    transport: 'unknown',
    endpoint: null,
    runtimeStatus: null,
    authStatus: null,
    tools: [],
    toolsError: null,
    enabled: true,
  };
  const merged = mergeMcpServers([status], new Map([['docs', { enabled: true, transport: 'stdio' }]]));
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.transport, 'stdio');
  assert.equal(merged[0]?.userConfig, true);
  assert.equal(merged[0]?.enabled, true);

  const onlyConfig = mergeMcpServers([], new Map([['hidden', { enabled: false, transport: 'stdio' }]]));
  assert.equal(onlyConfig[0]?.name, 'hidden');
  assert.equal(onlyConfig[0]?.runtimeStatus, null);
  assert.equal(onlyConfig[0]?.enabled, false);
  assert.equal(onlyConfig[0]?.userConfig, true);
  // A row the runtime has not listed carries no endpoint or tool data.
  assert.equal(onlyConfig[0]?.endpoint, null);
});

test('a plugin-provided row stays read-only even when the name matches user config', () => {
  const status: CodexMcpServerInfo = {
    name: 'docs',
    pluginId: 'github@bundled',
    transport: 'http',
    endpoint: 'https://plugin.example.com',
    runtimeStatus: 'connected',
    authStatus: null,
    tools: [],
    toolsError: null,
    enabled: true,
  };
  const merged = mergeMcpServers([status], new Map([['docs', { enabled: false, transport: 'stdio' }]]));
  assert.equal(merged[0]?.userConfig, undefined);
  assert.equal(merged[0]?.enabled, true);
});

test('a write keeps unknown keys, turns placeholders back into stored values and clears stale transport fields', () => {
  const base = {
    command: 'old',
    args: ['old'],
    env: { API_KEY: 'sk-secret', OLD: 'gone' },
    env_vars: ['OLD_PATH'],
    cwd: '/old',
    url: 'https://old.example.com',
    startup_timeout_sec: 120,
    environment_id: 'env-1',
  };
  const value = buildMcpServerValue(base, config);
  assert.equal(value.command, 'npx');
  assert.deepEqual(value.args, ['-y', '@example/server']);
  assert.deepEqual(value.env, { API_KEY: 'sk-secret' });
  assert.deepEqual(value.env_vars, ['PATH']);
  assert.equal(value.cwd, '/work');
  assert.equal(value.enabled, true);
  // Fields this editor does not own survive.
  assert.equal(value.startup_timeout_sec, 120);
  assert.equal(value.environment_id, 'env-1');
  // The other transport's keys were removed.
  assert.equal('url' in value, false);
  assert.equal('http_headers' in value, false);
});

test('switching to an HTTP server clears the stdio keys and keeps stored headers', () => {
  const base = {
    command: 'old',
    args: ['old'],
    env: { API_KEY: 'sk-secret' },
    env_vars: ['PATH'],
    cwd: '/old',
    http_headers: { Authorization: 'Bearer secret' },
    enabled: true,
  };
  const value = buildMcpServerValue(base, {
    ...config,
    command: null,
    args: [],
    env: [],
    envVars: [],
    cwd: null,
    url: 'https://mcp.example.com',
    httpHeaders: [{ key: 'Authorization', value: MCP_REDACTED_VALUE, redacted: true }],
  });
  assert.equal(value.url, 'https://mcp.example.com');
  assert.deepEqual(value.http_headers, { Authorization: 'Bearer secret' });
  for (const key of ['command', 'args', 'env', 'env_vars', 'cwd']) assert.equal(key in value, false);
});

test('a redacted value with no stored original is refused instead of written as the placeholder', () => {
  assert.throws(
    () => buildMcpServerValue({}, config),
    (error: unknown) => error instanceof McpConfigError && /原值/.test(error.message),
  );
});

test('exactly one transport is required and URLs must be HTTP(S)', () => {
  assert.throws(() => buildMcpServerValue({}, { ...config, command: null }), McpConfigError);
  assert.throws(() => buildMcpServerValue({}, { ...config, url: 'https://mcp.example.com' }), McpConfigError);
  assert.throws(
    () => buildMcpServerValue({}, { ...config, command: null, url: 'file:///tmp/socket' }),
    (error: unknown) => error instanceof McpConfigError && /HTTP/.test(error.message),
  );
});

test('duplicate or invalid env names are refused', () => {
  const env = [
    { key: 'A', value: '1', redacted: false },
    { key: 'A', value: '2', redacted: false },
  ];
  assert.throws(() => buildMcpServerValue({}, { ...config, env }), McpConfigError);
  assert.throws(
    () => buildMcpServerValue({}, { ...config, env: [{ key: 'A-B', value: '1', redacted: false }] }),
    McpConfigError,
  );
});

test('server names are quoted so a dot stays part of the name', () => {
  assert.equal(mcpServerKeyPath('docs'), 'mcp_servers."docs"');
  assert.equal(mcpServerKeyPath('foo.bar', 'enabled'), 'mcp_servers."foo.bar".enabled');
  assert.equal(normalizeMcpServerName('foo.bar'), 'foo.bar');
  assert.throws(() => normalizeMcpServerName('line\nbreak'), McpConfigError);
  assert.throws(() => normalizeMcpServerName(''), McpConfigError);
});
