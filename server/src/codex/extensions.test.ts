import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isSecretConfigKey,
  mapCodexConfig,
  mapConfigWriteError,
  normalizeConfigEdits,
  redactConfigValue,
} from './extensions.js';
import { CodexRpcError } from './driver/client.js';
import { mapCodexMcpServers, mapCodexSkills } from './skills.js';

/**
 * Fixed app-server payloads: the mapper is the only part that can be wrong
 * about the wire format, and it must be testable without spawning a runtime.
 */

test('skills map keeps the runtime fields and drops duplicate cwd entries', () => {
  const response = {
    data: [
      {
        cwd: '/repo',
        errors: [{ path: '/repo/.agents/skills/broken/SKILL.md', message: 'missing frontmatter' }],
        skills: [
          {
            name: 'release',
            description: '发布新版本',
            path: '/repo/.agents/skills/release/SKILL.md',
            scope: 'repo',
            enabled: true,
            pluginId: null,
            interface: { displayName: 'Release', shortDescription: '发版' },
          },
          {
            name: 'verify',
            description: '验证改动',
            path: '/repo/.agents/skills/verify/SKILL.md',
            scope: 'repo',
            enabled: false,
          },
        ],
      },
      {
        cwd: '/repo/sub',
        errors: [],
        skills: [
          {
            name: 'release',
            description: '发布新版本',
            path: '/repo/.agents/skills/release/SKILL.md',
            scope: 'repo',
            enabled: true,
          },
        ],
      },
    ],
  };
  const mapped = mapCodexSkills(response);
  assert.equal(mapped.skills.length, 2);
  assert.deepEqual(mapped.skills[0], {
    name: 'release',
    displayName: 'Release',
    description: '发布新版本',
    shortDescription: '发版',
    path: '/repo/.agents/skills/release/SKILL.md',
    scope: 'repo',
    enabled: true,
    pluginId: null,
  });
  assert.equal(mapped.skills[1]?.enabled, false);
  assert.deepEqual(mapped.errors, [{ path: '/repo/.agents/skills/broken/SKILL.md', message: 'missing frontmatter' }]);
});

test('an unknown skill scope falls back to user instead of inventing a tier', () => {
  const mapped = mapCodexSkills({
    data: [
      {
        cwd: '/repo',
        errors: [],
        skills: [{ name: 'x', description: '', path: '/x/SKILL.md', scope: 'future', enabled: true }],
      },
    ],
  });
  assert.equal(mapped.skills[0]?.scope, 'user');
});

test('MCP servers carry live status, endpoint and tool names without credentials', () => {
  const servers = mapCodexMcpServers({
    data: [
      {
        name: 'docs',
        pluginId: null,
        httpOrigin: 'https://mcp.example.com',
        runtimeStatus: 'connected',
        authStatus: 'oAuth',
        tools: { search: { inputSchema: {} }, fetch: { inputSchema: {} } },
        toolsError: null,
      },
      {
        name: 'local',
        runtimeStatus: 'disabled',
        authStatus: 'unsupported',
        tools: {},
      },
    ],
  });
  assert.deepEqual(servers[0], {
    name: 'docs',
    pluginId: null,
    transport: 'http',
    endpoint: 'https://mcp.example.com',
    runtimeStatus: 'connected',
    authStatus: 'oAuth',
    tools: ['fetch', 'search'],
    toolsError: null,
    enabled: true,
  });
  assert.equal(servers[1]?.enabled, false);
  assert.equal(servers[1]?.transport, 'unknown');
  assert.equal(servers[1]?.endpoint, null);
});

test('configuration maps layers and redacts credential-shaped keys', () => {
  const config = mapCodexConfig({
    config: {
      model: 'gpt-5',
      model_auto_compact_token_limit: 120000,
      model_providers: {
        magpie: { experimental_bearer_token: 'sk-live-secret', base_url: 'http://127.0.0.1:3425' },
      },
      mcp_servers: { docs: { env: { OPENAI_API_KEY: 'sk-live-secret', DEBUG: '1' } } },
      features: { api_key_model_discovery: true },
      tools: null,
    },
    layers: [
      {
        name: { type: 'user', file: '/home/me/.codex/config.toml', profile: null },
        version: 'sha256:abc',
        disabledReason: null,
      },
    ],
  });

  const entries = new Map(config.entries.map((entry) => [entry.key, entry]));
  assert.equal(entries.get('model')?.redacted, false);
  assert.equal(entries.get('model_auto_compact_token_limit')?.redacted, false);
  assert.equal(entries.get('model_providers')?.redacted, true);
  const secret = 'sk-live-secret';
  assert.equal(entries.get('model_providers')?.value.includes(secret), false);
  assert.ok(entries.get('mcp_servers')?.value.includes('[redacted]'));
  assert.equal(entries.get('mcp_servers')?.value.includes(secret), false);
  // A credential-shaped name with a boolean value is a feature flag.
  assert.equal(entries.get('features')?.redacted, false);
  assert.equal(entries.get('features')?.value.includes('true'), true);
  // Null values are absent keys, not rows that say "null".
  assert.equal(entries.has('tools'), false);
  assert.deepEqual(config.layers, [
    {
      type: 'user',
      file: '/home/me/.codex/config.toml',
      profile: null,
      version: 'sha256:abc',
      disabledReason: null,
    },
  ]);
});

test('credential detection is key-shaped, not substring-of-token', () => {
  assert.equal(isSecretConfigKey('experimental_bearer_token'), true);
  assert.equal(isSecretConfigKey('OPENAI_API_KEY'), true);
  assert.equal(isSecretConfigKey('GITHUB_TOKEN'), true);
  assert.equal(isSecretConfigKey('client_secret'), true);
  assert.equal(isSecretConfigKey('model_auto_compact_token_limit'), false);
  assert.equal(isSecretConfigKey('tokenizer'), false);
});

test('HTTP header credentials are redacted whatever the header spelling', () => {
  const secret = 'Bearer sk-live-secret';
  const config = mapCodexConfig({
    config: {
      mcp_servers: {
        remote: {
          url: 'https://example.test/mcp',
          http_headers: { Authorization: secret, 'X-Api-Key': 'sk-live-secret' },
        },
      },
      model_providers: { gateway: { http_headers: { authorization: secret }, base_url: 'https://gw.test' } },
      profiles: { work: { headers: { 'X-Org-Token': 'org-secret' }, level: 'high' } },
    },
  });
  const entries = new Map(config.entries.map((entry) => [entry.key, entry]));
  for (const key of ['mcp_servers', 'model_providers', 'profiles']) {
    const value = entries.get(key)?.value ?? '';
    assert.equal(value.includes('sk-live-secret'), false, key);
    assert.equal(value.includes('org-secret'), false, key);
    assert.equal(entries.get(key)?.redacted, true, key);
  }
  // Non-credential values beside the headers stay readable.
  assert.ok(entries.get('model_providers')?.value.includes('https://gw.test'));
  assert.ok(entries.get('profiles')?.value.includes('high'));
});

test('redaction reaches into arrays and leaves ordinary values alone', () => {
  assert.deepEqual(redactConfigValue(['plain', { api_key: 'x' }, 3]), {
    value: ['plain', { api_key: '[redacted]' }, 3],
    redacted: true,
  });
  assert.deepEqual(redactConfigValue({ level: 'high' }), { value: { level: 'high' }, redacted: false });
});

test('an env bag, a URL and a command string lose their credentials too', () => {
  const config = mapCodexConfig({
    config: {
      mcp_servers: {
        github: {
          env: { GITHUB_PAT: 'ghp_test_value', AWS_ACCESS_KEY_ID: 'AKIA_TEST_VALUE' },
          url: 'https://mcp.test/sse?api_key=url-embedded-secret',
        },
      },
      model_providers: { gateway: { base_url: 'https://user:url-userinfo-secret@gw.test/v1' } },
      notify: ['bash', '-c', "curl -H 'Authorization: Bearer notify-secret-token'"],
    },
  });
  const entries = new Map(config.entries.map((entry) => [entry.key, entry]));
  for (const key of ['mcp_servers', 'model_providers', 'notify']) {
    const value = entries.get(key)?.value ?? '';
    for (const secret of [
      'ghp_test_value',
      'AKIA_TEST_VALUE',
      'url-embedded-secret',
      'url-userinfo-secret',
      'notify-secret-token',
    ]) {
      assert.equal(value.includes(secret), false, `${key} leaks ${secret}`);
    }
    assert.equal(entries.get(key)?.redacted, true, key);
  }
  // The key names stay visible so the reader knows which variable is set.
  assert.ok(entries.get('mcp_servers')?.value.includes('GITHUB_PAT'));
});

test('writable fields are the scalar settings the page already shows', () => {
  const config = mapCodexConfig({
    config: {
      model: 'gpt-5',
      approval_policy: 'on-request',
      sandbox_mode: 'workspace-write',
      model_context_window: 200000,
      check_for_update_on_startup: false,
      instructions: 'do not expose',
      mcp_servers: { docs: { url: 'https://mcp.test' } },
      model_providers: { gateway: { api_key: 'sk-secret' } },
      model_auto_compact_token_limit: 120000,
    },
    layers: [
      {
        name: { type: 'user', file: '/home/me/.codex/config.toml', profile: 'work' },
        version: 'sha256:profile',
      },
      {
        name: { type: 'user', file: '/home/me/.codex/config.toml', profile: null },
        version: 'sha256:base',
      },
    ],
  });
  assert.equal(config.version, 'sha256:base');
  const fields = new Map(config.fields.map((field) => [field.key, field]));
  assert.deepEqual(fields.get('model'), { key: 'model', value: 'gpt-5', type: 'string' });
  assert.deepEqual(fields.get('analytics.enabled'), { key: 'analytics.enabled', value: false, type: 'boolean' });
  assert.deepEqual(fields.get('check_for_update_on_startup'), {
    key: 'check_for_update_on_startup',
    value: false,
    type: 'boolean',
  });
  assert.deepEqual(fields.get('analytics.enabled'), {
    key: 'analytics.enabled',
    value: false,
    type: 'boolean',
  });
  assert.equal(fields.get('model_context_window')?.type, 'number');
  assert.deepEqual(fields.get('approval_policy')?.options, ['untrusted', 'on-failure', 'on-request', 'never']);
  // Credential containers, instruction text and arrays stay out of the form.
  assert.equal(fields.has('mcp_servers'), false);
  assert.equal(fields.has('model_providers'), false);
  assert.equal(fields.has('instructions'), false);
});

test('a nested analytics switch reads the explicit value and defaults off when unset', () => {
  const enabled = mapCodexConfig({ config: { analytics: { enabled: true } } });
  assert.deepEqual(
    enabled.fields.find((field) => field.key === 'analytics.enabled'),
    {
      key: 'analytics.enabled',
      value: true,
      type: 'boolean',
    },
  );
  const disabled = mapCodexConfig({ config: { analytics: { enabled: false } } });
  assert.deepEqual(
    disabled.fields.find((field) => field.key === 'analytics.enabled'),
    {
      key: 'analytics.enabled',
      value: false,
      type: 'boolean',
    },
  );
  const unset = mapCodexConfig({ config: { analytics: null } });
  assert.deepEqual(
    unset.fields.find((field) => field.key === 'analytics.enabled'),
    {
      key: 'analytics.enabled',
      value: false,
      type: 'boolean',
    },
  );
});

test('config edits only accept known scalar keys with primitives', () => {
  assert.deepEqual(normalizeConfigEdits([{ key: ' model ', value: 'gpt-5-mini' }]), [
    { key: 'model', value: 'gpt-5-mini' },
  ]);
  assert.deepEqual(
    normalizeConfigEdits([
      { key: 'model', value: 'gpt-5' },
      { key: 'sandbox_mode', value: 'read-only' },
      { key: 'analytics.enabled', value: false },
      { key: 'check_for_update_on_startup', value: true },
    ]),
    [
      { key: 'model', value: 'gpt-5' },
      { key: 'sandbox_mode', value: 'read-only' },
      { key: 'analytics.enabled', value: false },
      { key: 'check_for_update_on_startup', value: true },
    ],
  );
  for (const edits of [
    [],
    [{ key: 'mcp_servers', value: 'x' }],
    [{ key: 'unknown_key', value: 'x' }],
    [{ key: 'model', value: { nested: true } }],
    [{ key: 'model', value: Number.NaN }],
    [
      { key: 'model', value: 'a' },
      { key: 'model', value: 'b' },
    ],
  ]) {
    assert.throws(
      () => normalizeConfigEdits(edits as never),
      (error: { code?: string }) => error.code === 'config_value_invalid',
    );
  }
});

test('config write errors keep the runtime code stable and carry no values', () => {
  const conflict = new CodexRpcError(-32600, 'Configuration was modified since last read.', {
    config_write_error_code: 'configVersionConflict',
  });
  assert.throws(
    () => mapConfigWriteError(conflict),
    (error: { code?: string; status?: number }) => error.code === 'config_version_conflict' && error.status === 409,
  );
  const invalid = new CodexRpcError(-32600, 'bad value', {
    config_write_error_code: 'configValidationError',
  });
  assert.throws(
    () => mapConfigWriteError(invalid),
    (error: { code?: string }) => error.code === 'config_value_invalid',
  );
  assert.throws(
    () => mapConfigWriteError(new Error('socket closed')),
    (error: { code?: string; message?: string }) =>
      error.code === 'config_write_failed' && !String(error.message).includes('sk-secret'),
  );
});
