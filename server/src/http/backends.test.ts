import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { Harness } from '../agent/registry.js';

/**
 * `/api/backends` is how the client learns a runtime's builtin prompts. The
 * list must come from the harness declaration alone: a runtime registered with
 * a new id shows up without any backend-name branch in the server or the UI.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-backends-route-test-'));
process.env.HERMIT_STATE_DIR = stateDir;

const { apiRouter } = await import('./api.js');
const { registerHarness } = await import('../agent/registry.js');
const { PromptStore } = await import('../agent/system-prompts.js');

registerHarness({
  backend: 'test-runtime',
  features: [],
  builtinPrompts: [
    { id: 'test_default', kind: 'none' },
    { id: 'test_preset', kind: 'preset' },
  ],
  availability: () => ({ available: true }),
  startRun: () => {
    throw new Error('this test does not run a harness');
  },
  transcript: {} as never,
  scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
  rootReadable: () => true,
  hasSession: () => false,
  transcriptFile: () => null,
} as unknown as Harness);

const deps = {
  runManager: {},
  transcript: { knownProjectPaths: () => [] },
  prompts: new PromptStore(stateDir),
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

test('a newly registered runtime brings its builtin prompt ids to the client', async () => {
  const payload = (await (await fetch(`${base}/backends`)).json()) as {
    backends: { backend: string; builtinPromptIds: string[] }[];
  };
  const runtime = payload.backends.find((info) => info.backend === 'test-runtime');
  assert.ok(runtime, 'the registered runtime is listed');
  assert.deepEqual(runtime.builtinPromptIds, ['test_default', 'test_preset']);
});

test('registered runtimes keep the order they declared', async () => {
  await import('../claude/backend.js');
  await import('../codex/backend.js');
  const payload = (await (await fetch(`${base}/backends`)).json()) as {
    backends: { backend: string; builtinPromptIds: string[] }[];
  };
  const ids = (backend: string) => payload.backends.find((info) => info.backend === backend)?.builtinPromptIds;
  assert.deepEqual(ids('claude-code'), ['claude_code', 'none']);
  assert.deepEqual(ids('codex'), ['runtime_default']);
});
