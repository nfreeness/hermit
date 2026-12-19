import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { ServerErrorCode, SessionControl } from '@hermit/protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-control-api-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { projectIdFor } = await import('../claude/project-id.js');

const heldControl: SessionControl = {
  holder: 'background',
  phase: 'running',
  action: 'stop',
  revision: 'background:running:stop:job',
};

type Guard = { status: 'clear' } | { status: 'held'; control: SessionControl } | { status: 'unknown'; reason: string };

let writableGuard: Guard = { status: 'clear' };
let occupancyGuard: Guard = { status: 'clear' };
let currentControl: SessionControl | null = null;
let controlActionResult: { ok: boolean; code?: ServerErrorCode; control?: SessionControl | null } = {
  ok: true,
  control: null,
};
let forkState: { status: string; token?: string; mode?: string } = {
  status: 'ready',
  token: 'token-1',
  mode: 'last-completed-turn',
};
let revalidateResult: { ok: boolean } = { ok: false };
const controlCalls: Array<{ sessionId: string; action: string; revision: string }> = [];
const forkCalls: string[] = [];

const controls = {
  assertWritable: async () => writableGuard,
  refreshOccupancy: async () => occupancyGuard,
  current: () => currentControl,
  refreshFork: async (sessionId: string) => {
    forkCalls.push(`refreshFork:${sessionId}`);
    return forkState;
  },
  revalidateForkPlan: async (sessionId: string) => {
    forkCalls.push(`revalidate:${sessionId}`);
    return revalidateResult;
  },
  verifyForkFile: async () => true,
  invalidateFork: async (sessionId: string) => {
    forkCalls.push(`invalidate:${sessionId}`);
    return { status: 'pending' };
  },
  controlAction: async (sessionId: string, action: string, revision: string) => {
    controlCalls.push({ sessionId, action, revision });
    return controlActionResult;
  },
};

const summary = {
  id: 'sess-1',
  projectId: projectIdFor('/repo/control'),
  projectPath: '/repo/control',
  backend: 'claude-code',
  title: 'Session',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  messageCount: 1,
  model: null,
  permissionMode: null,
  costUsd: null,
  size: 10,
};

const deps = {
  controls,
  runManager: {
    isWorking: () => false,
    isRunning: () => false,
    runStartedAt: () => null,
    taskSnapshot: () => null,
    abortSession: () => {},
    waitForIdle: async () => true,
  },
  transcript: {
    hasSession: (id: string) => id === 'sess-1',
    getSession: (id: string) => (id === 'sess-1' ? { summary, items: [], turns: [] } : null),
  },
  prompts: new PromptStore(),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  sessionsRevision: () => 1,
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
} as never;

const app = express();
app.use(express.json());
app.use('/api', apiRouter(deps));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function request(
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'Accept-Encoding': 'identity',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: response.status,
    headers: response.headers,
    body: (await response.json()) as Record<string, unknown>,
  };
}

test.beforeEach(() => {
  writableGuard = { status: 'clear' };
  occupancyGuard = { status: 'clear' };
  currentControl = null;
  controlActionResult = { ok: true, control: null };
  forkState = { status: 'ready', token: 'token-1', mode: 'last-completed-turn' };
  revalidateResult = { ok: false };
  controlCalls.length = 0;
  forkCalls.length = 0;
});

test('POST /sessions/:id/control validates the body and maps action results', async () => {
  const malformed = await request('POST', '/sessions/sess-1/control', { action: 'release' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, 'request_malformed');
  const badAction = await request('POST', '/sessions/sess-1/control', {
    action: 'pause',
    expectedRevision: 'rev',
  });
  assert.equal(badAction.status, 400);

  controlActionResult = { ok: true, control: heldControl };
  const ok = await request('POST', '/sessions/sess-1/control', {
    action: 'stop',
    expectedRevision: 'rev-1',
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true, sessionId: 'sess-1', control: heldControl });
  assert.deepEqual(controlCalls.at(-1), { sessionId: 'sess-1', action: 'stop', revision: 'rev-1' });

  for (const [code, status, retryAfter] of [
    ['session_state_unknown', 503, true],
    ['session_job_state_changed', 409, false],
    ['session_background_dirty', 409, false],
    ['session_background_action_failed', 502, false],
  ] as const) {
    controlActionResult = { ok: false, code };
    const result = await request('POST', '/sessions/sess-1/control', {
      action: 'release',
      expectedRevision: 'rev-2',
    });
    assert.equal(result.status, status, code);
    assert.equal(result.body.code, code);
    if (retryAfter) assert.equal(result.headers.get('retry-after'), '1');
  }
});

test('guarded mutation routes reject held and unknown controls', async () => {
  writableGuard = { status: 'held', control: heldControl };
  const patchHeld = await request('PATCH', '/sessions/sess-1', { title: 'new title' });
  assert.equal(patchHeld.status, 409);
  assert.equal(patchHeld.body.code, 'session_controlled');
  const deleteHeld = await request('DELETE', '/sessions/sess-1?force=1');
  assert.equal(deleteHeld.status, 409);
  assert.equal(deleteHeld.body.code, 'session_controlled');
  const approvalHeld = await request('POST', '/sessions/sess-1/plan-approval', { markdown: 'plan' });
  assert.equal(approvalHeld.status, 409);
  assert.equal(approvalHeld.body.code, 'session_controlled');

  writableGuard = { status: 'unknown', reason: 'scan failed' };
  for (const [method, url, body] of [
    ['PATCH', '/sessions/sess-1', { title: 'new title' }],
    ['DELETE', '/sessions/sess-1?force=1', undefined],
    ['POST', '/sessions/sess-1/plan-approval', { markdown: 'plan' }],
  ] as const) {
    const result = await request(method, url, body);
    assert.equal(result.status, 503, `${method} ${url}`);
    assert.equal(result.body.code, 'session_state_unknown');
    assert.equal(result.headers.get('retry-after'), '1');
  }
});

test('POST /sessions/:id/fork enforces occupancy and safe-fork preconditions', async () => {
  occupancyGuard = { status: 'unknown', reason: 'unknown' };
  const unknown = await request('POST', '/sessions/sess-1/fork', { mode: 'safe' });
  assert.equal(unknown.status, 503);
  assert.equal(unknown.body.code, 'session_state_unknown');

  occupancyGuard = { status: 'clear' };
  const safeNoControl = await request('POST', '/sessions/sess-1/fork', { mode: 'safe' });
  assert.equal(safeNoControl.status, 409);
  assert.equal(safeNoControl.body.code, 'session_fork_changed');

  currentControl = heldControl;
  occupancyGuard = { status: 'held', control: heldControl };
  const fullControlled = await request('POST', '/sessions/sess-1/fork', { upToMessageId: 'm1' });
  assert.equal(fullControlled.status, 409);
  assert.equal(fullControlled.body.code, 'session_controlled');

  const missingExpected = await request('POST', '/sessions/sess-1/fork', { mode: 'safe' });
  assert.equal(missingExpected.status, 409);
  assert.equal(missingExpected.body.code, 'session_controlled');

  const wrongRevision = await request('POST', '/sessions/sess-1/fork', {
    mode: 'safe',
    expected: { controlRevision: 'old', forkToken: 'token-1' },
  });
  assert.equal(wrongRevision.status, 409);
  assert.equal(wrongRevision.body.code, 'session_fork_changed');

  const wrongToken = await request('POST', '/sessions/sess-1/fork', {
    mode: 'safe',
    expected: { controlRevision: heldControl.revision, forkToken: 'old-token' },
  });
  assert.equal(wrongToken.status, 409);
  assert.equal(wrongToken.body.code, 'session_fork_changed');

  forkState = { status: 'none', token: 'token-none', mode: 'none' };
  currentControl = { ...heldControl, fork: { mode: 'none', token: 'token-none' } };
  const unavailable = await request('POST', '/sessions/sess-1/fork', {
    mode: 'safe',
    expected: { controlRevision: heldControl.revision, forkToken: 'token-none' },
  });
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.body.code, 'session_fork_unavailable');

  forkState = { status: 'ready', token: 'token-1', mode: 'last-completed-turn' };
  currentControl = { ...heldControl, fork: { mode: 'last-completed-turn', token: 'token-1' } };
  revalidateResult = { ok: false };
  const stale = await request('POST', '/sessions/sess-1/fork', {
    mode: 'safe',
    expected: { controlRevision: heldControl.revision, forkToken: 'token-1' },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'session_fork_changed');
  assert.ok(forkCalls.includes('refreshFork:sess-1'));
  assert.ok(forkCalls.includes('revalidate:sess-1'));
});
