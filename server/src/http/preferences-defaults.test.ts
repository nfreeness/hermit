import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-preferences-route-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
// A dev/app shell exports HERMIT_CONFIG_FILE to the production file; it outranks
// HERMIT_STATE_DIR, so without this the tests would write real preferences.
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { getPreferences, initializeConfigRecovery } = await import('../config.js');
await initializeConfigRecovery();
// 提示词库的内置项按注册表给；路由测试也要有真实的后端声明。
await import('../claude/backend.js');
await import('../codex/backend.js');

const prompts = new PromptStore(stateDir);
const deps = {
  runManager: {},
  transcript: { knownProjectPaths: () => [] },
  prompts,
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
};

const app = express();
app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(() => {
  server.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

async function patch(route: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${base}${route}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('the full default map replaces the stored defaults', async () => {
  const created = await prompts.create({ name: 'Route', text: 'Route text.' });
  try {
    const set = await patch('/preferences', { defaultSystemPromptIds: { 'claude-code': created.id } });
    assert.equal(set.status, 200);
    assert.equal(getPreferences().defaultSystemPromptIds?.['claude-code'], created.id);

    // An empty full map means "no defaults", not "leave the map alone".
    const cleared = await patch('/preferences', { defaultSystemPromptIds: {} });
    assert.equal(cleared.status, 200);
    assert.equal(getPreferences().defaultSystemPromptIds?.['claude-code'], undefined);
  } finally {
    await prompts.delete(created.id);
  }
});

test('the full map and the patch shape cannot be mixed', async () => {
  const response = await patch('/preferences', {
    defaultSystemPromptIds: {},
    defaultSystemPromptIdsPatch: { 'claude-code': 'none' },
  });
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { code?: string }).code, 'request_malformed');
});

test('the prompt library lists builtins for the requested backend', async () => {
  const codex = (await (await fetch(`${base}/system-prompts?backend=codex`)).json()) as {
    backend: string;
    prompts: { id: string; builtin: boolean }[];
  };
  assert.equal(codex.backend, 'codex');
  assert.deepEqual(
    codex.prompts.map((prompt) => prompt.id),
    ['runtime_default'],
  );

  const claude = (await (await fetch(`${base}/system-prompts?backend=claude-code`)).json()) as {
    backend: string;
    prompts: { id: string; builtin: boolean }[];
  };
  assert.equal(claude.backend, 'claude-code');
  assert.deepEqual(
    claude.prompts.map((prompt) => prompt.id),
    ['claude_code', 'none'],
  );
});

test('a Codex default accepts its runtime default and refuses the Claude preset', async () => {
  const accepted = await patch('/preferences', { defaultSystemPromptIdsPatch: { codex: 'runtime_default' } });
  assert.equal(accepted.status, 200);
  assert.equal(getPreferences().defaultSystemPromptIds?.codex, 'runtime_default');

  const refused = await patch('/preferences', { defaultSystemPromptIdsPatch: { codex: 'claude_code' } });
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { code?: string }).code, 'system_prompt_unknown');

  // 清除后回到 Codex 的内置默认，而不是留下 Claude 的值。
  const cleared = await patch('/preferences', { defaultSystemPromptIdsPatch: { codex: null } });
  assert.equal(cleared.status, 200);
  assert.equal(getPreferences().defaultSystemPromptIds?.codex, undefined);
});

test('the repair route removes a corrupt binding', async () => {
  prompts.saveBinding('session-repair-route', {
    backend: 'claude-code',
    kind: 'preset',
    createdAt: 'now',
  });
  const file = path.join(prompts.bindingsDir, 'session-repair-route.json');
  assert.ok(fs.existsSync(file));
  const response = await fetch(`${base}/sessions/session-repair-route/system-prompt-binding`, {
    method: 'DELETE',
  });
  assert.equal(response.status, 200);
  assert.equal(fs.existsSync(file), false);
});
