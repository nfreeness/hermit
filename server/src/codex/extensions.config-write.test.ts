import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

/**
 * The settings write path talks to the runtime, so the fake client records the
 * exact RPC the provider sends: one batch, the page's expected version, and no
 * write at all when the version moved.
 */

interface Call {
  method: string;
  params: Record<string, unknown>;
}

const calls: Call[] = [];
let config: Record<string, unknown> = {
  model: 'gpt-5',
  sandbox_mode: 'read-only',
};
let version = 'sha256:v1';

function setConfigPath(target: Record<string, unknown>, keyPath: string, value: unknown): void {
  const parts = keyPath.split('.');
  let current = target;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    current[part] =
      typeof next === 'object' && next !== null && !Array.isArray(next) ? (next as Record<string, unknown>) : {};
    current = current[part] as Record<string, unknown>;
  }
  current[parts.at(-1) ?? keyPath] = value;
}

const client = {
  async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    calls.push({ method, params });
    if (method === 'config/read') {
      return {
        config,
        layers: [{ name: { type: 'user', file: '/tmp/config.toml', profile: null }, version }],
      } as T;
    }
    if (method === 'config/batchWrite') {
      for (const edit of params.edits as { keyPath: string; value: unknown }[]) {
        setConfigPath(config, edit.keyPath, edit.value);
      }
      version = 'sha256:v2';
      return { status: 'ok' } as T;
    }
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

const { codexExtensionProvider } = await import('./extensions.js');

test('a save is one batch with the read version and every edit', async () => {
  calls.length = 0;
  config = { model: 'gpt-5', sandbox_mode: 'read-only' };
  version = 'sha256:v1';
  const result = await codexExtensionProvider.configWrite?.({
    backend: 'codex',
    cwd: null,
    expectedVersion: 'sha256:v1',
    edits: [
      { key: 'model', value: 'gpt-5-mini' },
      { key: 'sandbox_mode', value: 'workspace-write' },
    ],
  });
  assert.equal(result?.ok, true);
  assert.equal(result?.status, 'ok');
  const writes = calls.filter((call) => call.method === 'config/batchWrite');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]?.params.edits, [
    { keyPath: 'model', value: 'gpt-5-mini', mergeStrategy: 'replace' },
    { keyPath: 'sandbox_mode', value: 'workspace-write', mergeStrategy: 'replace' },
  ]);
  assert.equal(writes[0]?.params.expectedVersion, 'sha256:v1');
  assert.equal(writes[0]?.params.reloadUserConfig, true);
  // The answer is the fresh read, not the values the client sent.
  assert.equal(result?.config.config?.version, 'sha256:v2');
  assert.equal(result?.config.config?.entries.find((entry) => entry.key === 'model')?.value, 'gpt-5-mini');
});

test('the nested analytics switch is written by dotted keyPath and read back', async () => {
  calls.length = 0;
  config = { model: 'gpt-5' };
  version = 'sha256:v1';
  const result = await codexExtensionProvider.configWrite?.({
    backend: 'codex',
    cwd: null,
    expectedVersion: 'sha256:v1',
    edits: [{ key: 'analytics.enabled', value: true }],
  });
  assert.equal(result?.ok, true);
  const writes = calls.filter((call) => call.method === 'config/batchWrite');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]?.params.edits, [{ keyPath: 'analytics.enabled', value: true, mergeStrategy: 'replace' }]);
  assert.deepEqual(
    result?.config.config?.fields.find((field) => field.key === 'analytics.enabled'),
    {
      key: 'analytics.enabled',
      value: true,
      type: 'boolean',
    },
  );
});

test('a moved version is a conflict and sends no write', async () => {
  calls.length = 0;
  config = { model: 'gpt-5-mini' };
  version = 'sha256:v3';
  await assert.rejects(
    codexExtensionProvider.configWrite?.({
      backend: 'codex',
      cwd: null,
      expectedVersion: 'sha256:v2',
      edits: [{ key: 'model', value: 'gpt-5' }],
    }) ?? Promise.resolve(),
    (error: { code?: string; status?: number }) => error.code === 'config_version_conflict' && error.status === 409,
  );
  assert.equal(
    calls.some((call) => call.method === 'config/batchWrite'),
    false,
  );
  assert.equal(config.model, 'gpt-5-mini');
});
