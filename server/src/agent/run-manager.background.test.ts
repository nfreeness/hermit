import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// `config.ts` resolves both roots at import time, so keep this test off the
// real Claude directory and state.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-bg-session-test-'));
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_DATA_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'state', 'config.json');

const { RunManager } = await import('./run-manager.js');
const { registerHarness } = await import('./registry.js');
const { PromptStore } = await import('./system-prompts.js');

const sessionId = '01b3890b-ea95-4511-b2df-4e0c0aa5df5e';
const jobDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'jobs', '01b3890b');
fs.mkdirSync(jobDir, { recursive: true });
fs.writeFileSync(path.join(jobDir, 'state.json'), JSON.stringify({ state: 'done' }));

registerHarness({
  backend: 'claude-code',
  features: ['editResend', 'compact', 'goal'],
  builtinPrompts: [{ id: 'claude_code', kind: 'none' }],
  availability: () => ({ available: true }),
  startRun: () => {
    throw new Error('a refused run must never reach the harness');
  },
  transcript: {} as never,
  scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
  rootReadable: () => true,
  hasSession: () => false,
  transcriptFile: () => null,
  permissionModes: ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'],
} as never);

const noHarness = (() => {
  throw new Error('a refused run must never reach the harness');
}) as never;

const promptStore = new PromptStore();

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const heldControl = {
  holder: 'background' as const,
  phase: 'finished' as const,
  action: 'release' as const,
  revision: `background:finished:release:${sessionId}`,
};

function manager(guard: 'held' | 'unknown' = 'held') {
  const rm = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
      resolveBackend: () => 'claude-code',
    } as never,
    noHarness,
    promptStore,
  );
  rm.setControls({
    current: () => (guard === 'held' ? heldControl : null),
    guardSync: () =>
      guard === 'held' ? { status: 'held', control: heldControl } : { status: 'unknown', reason: 'jobs unavailable' },
    assertWritable: async () =>
      guard === 'held' ? { status: 'held', control: heldControl } : { status: 'unknown', reason: 'jobs unavailable' },
  });
  return rm;
}

test('start refuses a session held by session control', () => {
  const result = manager().start({
    runId: 'run-bg-owned',
    sessionId,
    cwd: root,
    text: 'hello',
    permissionMode: 'default',
    images: [],
  });
  assert.deepEqual(result, {
    ok: false,
    error: '会话正在被占用，暂时不能在这里继续。',
    code: 'session_controlled',
  });
});

test('start maps an unknown occupancy to a retryable error', () => {
  const result = manager('unknown').start({
    runId: 'run-bg-unknown',
    sessionId,
    cwd: root,
    text: 'hello',
    permissionMode: 'default',
    images: [],
  });
  assert.deepEqual(result, {
    ok: false,
    error: '暂时无法确认会话状态，请稍后再试。',
    code: 'session_state_unknown',
  });
});

test('interject now refuses a session held by session control', async () => {
  const result = await manager().interject({
    sessionId,
    cwd: root,
    text: 'hello',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.deepEqual(result, {
    ok: false,
    error: '会话正在被占用，暂时不能在这里继续。',
    code: 'session_controlled',
  });
});
